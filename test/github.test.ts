import { readFileSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import {
  parseSnapshot,
  severityOf,
  bodyFindings,
  ticketKey,
  parsePrUrl,
  botsCaughtUp,
  isReviewBot,
  type PrSnapshot,
  type Finding,
} from "../src/github/snapshot.ts";
import { parseTrigger, slackToMarkdown, githubBody, MARKER, CARD_FOOTER, ghLines, reviewFallback } from "../src/github/text.ts";
import { looksSecret } from "../src/shared/secrets.ts";
import type { Widget, WidgetEvent } from "../src/slack/widgets.ts";
import { GithubStore } from "../src/github/store.ts";
import { GithubWatcher, MAX_REREVIEWS, type GithubRuns, type GithubSlack } from "../src/github/watcher.ts";
import type { GhComment, GhIssue, GhPort, GhReviewInfo, GhReviewRequest } from "../src/github/gh.ts";
import type { ReviewPayload } from "../src/github/text.ts";
import { runIdsOf, GhCli, newSideLines, parseReviewInfo, REVIEW_INFO_QUERY } from "../src/github/gh.ts";
import { Store, type RequestRow } from "../src/store/db.ts";
import type { NewRequestInput, Requester } from "../src/runs/supervisor.ts";
import { Supervisor, combineHooks, type SlackPort } from "../src/runs/supervisor.ts";
import type { StartOptions, T3Port, ThreadView } from "../src/agent/t3.ts";
import type { PromptContext } from "../src/agent/prompt.ts";
import { parseAgentReply } from "../src/agent/result.ts";
import { loadConfig } from "../src/config.ts";

const BOTS = new Set(["coderabbitai", "greptile-apps", "macroscopeapp"]);
const fixture = (name: string) => JSON.parse(readFileSync(path.join(import.meta.dirname, "fixtures/github", `${name}.json`), "utf8"));

describe("parseSnapshot on real reviewer payloads", () => {
  it("reads a CodeRabbit review thread with its severity", () => {
    const s = parseSnapshot(fixture("coderabbit"), BOTS);
    expect(s.findings).toHaveLength(1);
    expect(s.findings[0]).toMatchObject({ bot: "coderabbitai", severity: "major", resolved: false, path: "catalog/catalog-patch.yaml" });
    expect(s.botReviews[0]!.commit).toBe(s.headSha);
    expect(s.ci).toBe("FAILURE");
  });

  it("reads Greptile's P1 as major and P2 as minor", () => {
    expect(parseSnapshot(fixture("greptile"), BOTS).findings[0]!.severity).toBe("major");
    expect(parseSnapshot(fixture("mixed"), BOTS).findings[0]!.severity).toBe("minor");
  });

  it("reads Macroscope threads", () => {
    const s = parseSnapshot(fixture("macroscope"), BOTS);
    expect(s.findings[0]).toMatchObject({ bot: "macroscopeapp", severity: "major", resolved: true });
  });

  it("ignores reviewers that aren't allow-listed", () => {
    expect(parseSnapshot(fixture("coderabbit"), new Set(["greptile-apps"])).findings).toHaveLength(0);
  });

  it("ignores a person whose login matches a bot (greptile-apps is also a user account)", () => {
    const raw = fixture("greptile");
    const thread = raw.data.repository.pullRequest.reviewThreads.nodes[0];
    thread.comments.nodes[0].author.__typename = "User";
    expect(parseSnapshot(raw, BOTS).findings).toHaveLength(0);
    expect(isReviewBot({ login: "greptile-apps", __typename: "User" }, BOTS)).toBe(false);
    expect(isReviewBot({ login: "greptile-apps", __typename: "Bot" }, BOTS)).toBe(true);
  });

  it("collects people's open review threads", () => {
    const raw = fixture("coderabbit");
    const first = raw.data.repository.pullRequest.reviewThreads.nodes[0].comments.nodes[0];
    first.author = { login: "maria", __typename: "User" };
    const s = parseSnapshot(raw, BOTS);
    expect(s.findings).toHaveLength(0);
    expect(s.humanThreads).toEqual([{ url: first.url, author: "maria", path: "catalog/catalog-patch.yaml" }]);
  });

  it("doesn't count the owner's own review comments as threads from people", () => {
    const raw = fixture("coderabbit");
    const first = raw.data.repository.pullRequest.reviewThreads.nodes[0].comments.nodes[0];
    first.author = { login: "owner-gh", __typename: "User" };
    first.body = `**Must fix** · x\n${MARKER}`;
    expect(parseSnapshot(raw, BOTS).humanThreads).toEqual([]);
  });

  it("throws when the PR isn't there", () => {
    expect(() => parseSnapshot({ data: { repository: { pullRequest: null } } }, BOTS)).toThrow();
  });
});

describe("snapshot helpers", () => {
  it("grades severity from each reviewer's label", () => {
    expect(severityOf("**<picture></picture> Major** · bug")).toBe("major");
    expect(severityOf("_🧹 Nitpick_ **Minor** spacing")).toBe("minor");
    expect(severityOf("**Trivial** typo")).toBe("minor");
    expect(severityOf('<img alt="P0" src="x/badges/p0.svg">')).toBe("major");
    expect(severityOf('<img alt="P3" src="x/badges/p3.svg">')).toBe("minor");
    expect(severityOf("🟡 **Medium** `a.ts:3`")).toBe("major");
    expect(severityOf("🟢 **Low** `a.ts:3`")).toBe("minor");
    expect(severityOf("something unlabelled")).toBe("major");
  });

  it("finds review bodies that list findings outside the diff", () => {
    expect(bodyFindings("**Actionable comments posted: 1**\n<details><summary>⚠️ Outside diff range comments (2)</summary>")).toBe("major");
    expect(bodyFindings("<h3>Comments Outside Diff</h3>\n\nNo findings outside the diff remain.")).toBeNull();
    expect(bodyFindings("<details><summary>🧹 Nitpick comments (0)</summary>")).toBeNull();
    expect(bodyFindings("<details><summary>🧹 Nitpick comments (3)</summary>")).toBe("minor");
    expect(bodyFindings("")).toBeNull();
  });

  it("finds a ticket key and parses PR links", () => {
    expect(ticketKey({ branch: "bug-123-fix-login", title: "Fix login" })).toBe("BUG-123");
    expect(ticketKey({ branch: "feat/x", title: "RD-9: thing" })).toBe("RD-9");
    expect(ticketKey({ branch: "feat/x", title: "thing" })).toBeNull();
    expect(parsePrUrl("https://github.com/o/r/pull/12")).toEqual({ repo: "o/r", number: 12 });
    expect(parsePrUrl("https://github.com/o/r/pull/12/files")).toEqual({ repo: "o/r", number: 12 });
    expect(parsePrUrl("https://github.com/o/r/issues/12")).toBeNull();
  });

  it("knows when every reviewer has looked at the head commit", () => {
    const r = (bot: string, commit: string, id: number) => ({ id, bot, state: "COMMENTED", body: "", commit });
    expect(botsCaughtUp({ headSha: "b", botReviews: [r("x", "a", 1), r("x", "b", 2)] })).toBe(true);
    expect(botsCaughtUp({ headSha: "b", botReviews: [r("x", "b", 1), r("y", "a", 2)] })).toBe(false);
    expect(botsCaughtUp({ headSha: "b", botReviews: [] })).toBe(true);
  });

  it("finds Actions run ids in check links", () => {
    expect(
      runIdsOf(["https://github.com/o/r/actions/runs/11/job/5", "https://github.com/o/r/actions/runs/11/job/6", null, "https://ci.example.com/x"]),
    ).toEqual([11]);
  });
});

describe("the /cook trigger", () => {
  it("matches /cook or /cookie anywhere, keeping the rest of the comment", () => {
    expect(parseTrigger("/cook fix the flaky test")).toBe("fix the flaky test");
    expect(parseTrigger("/cookie: why does this fail?")).toBe("why does this fail?");
    expect(parseTrigger("Context first.\n\n/cook take this one")).toBe("Context first.\n\ntake this one");
    expect(parseTrigger("  /COOK please")).toBe("please");
    expect(parseTrigger("/cook")).toBe("");
    expect(parseTrigger("you could ask /cook for this")).toBe("you could ask for this");
    expect(parseTrigger("Priya, can you check? /cook you too.")).toBe("Priya, can you check? you too.");
    expect(parseTrigger("Looks off to me (/cook, please check)")).toBe("Looks off to me (please check)");
    expect(parseTrigger("can you check this /cook")).toBe("can you check this");
  });

  it("ignores it inside words, links and paths, in quotes, in code, and in Cookie's own comments", () => {
    expect(parseTrigger("> /cook do the thing")).toBeNull();
    expect(parseTrigger("```\n/cook do the thing\n```")).toBeNull();
    expect(parseTrigger("reply with `/cook` to start one")).toBeNull();
    expect(parseTrigger(`/cook do it\n${MARKER}`)).toBeNull();
    expect(parseTrigger("/cooking tips")).toBeNull();
    expect(parseTrigger("/cookies")).toBeNull();
    expect(parseTrigger("see https://example.com/cook for it")).toBeNull();
    expect(parseTrigger("the /cook/recipes folder")).toBeNull();
    expect(parseTrigger("ask @cook about it")).toBeNull();
    expect(parseTrigger("see the [/cook docs](https://example.com) first")).toBeNull();
  });

  it("takes the first /cook outside code when a quote or code mentions one too", () => {
    expect(parseTrigger("> /cook old ask\n\n`/cook` again: /cook new ask")).toBe("> /cook old ask\n\n`/cook` again: new ask");
  });
});

describe("posting on GitHub", () => {
  it("turns Slack formatting into GitHub Markdown", () => {
    expect(slackToMarkdown("*Done.* See <https://x.io/a|the PR> and <https://x.io/b>. <@U123> ~old~")).toBe(
      "**Done.** See [the PR](https://x.io/a) and https://x.io/b.  ~~old~~",
    );
  });

  it("turns • bullets into real lists, nested ones included, and leaves code alone", () => {
    expect(slackToMarkdown("*Checked*\n• one\n• two\n  • under two\n```\n• in code\n```")).toBe(
      "**Checked**\n- one\n- two\n  - under two\n```\n• in code\n```",
    );
  });

  it("keeps the fallback comment under GitHub's limit, saying how many didn't fit, with paths masked", () => {
    const big = "x".repeat(4000);
    const comments = Array.from({ length: 30 }, (_, i) => ({ path: `src/f${i}.ts`, line: i + 1, side: "RIGHT" as const, body: big }));
    const text = reviewFallback({ body: "sig", sig: "sig", comments });
    expect(text.length).toBeLessThan(65_536);
    expect(text).toMatch(/…and \d+ more comments, too long for one GitHub comment/);
    expect(text.endsWith("sig")).toBe(true);
    expect(reviewFallback({ body: "sig", sig: "sig", comments: [{ path: "users/jane@example.com.ts", line: 1, side: "RIGHT", body: "b" }] })).not.toContain(
      "jane@example.com",
    );
  });

  it("reads which new-version lines a diff shows", () => {
    const patch = "@@ -1,3 +1,4 @@\n line one\n-old two\n+new two\n+added\n line three\n@@ -40,2 +41,2 @@\n ctx\n-x\n+y\n\\ No newline at end of file";
    expect([...newSideLines(patch)]).toEqual([1, 2, 3, 4, 41, 42]);
    expect(newSideLines("").size).toBe(0);
  });

  it("keeps a table apart from the lines around it, so they don't become rows", () => {
    // Seen in a real review: two bullets right after a table were read as two more rows.
    expect(slackToMarkdown("*TypeScript*\n| | Base | PR |\n|---|---|---|\n| Errors | 316 | 358 |\n• 41 of the new errors are StatusBar props")).toBe(
      "**TypeScript**\n\n| | Base | PR |\n|---|---|---|\n| Errors | 316 | 358 |\n\n- 41 of the new errors are StatusBar props",
    );
    // Already apart: unchanged.
    expect(slackToMarkdown("Intro\n\n| A |\n|---|\n| 1 |\n\nAfter")).toBe("Intro\n\n| A |\n|---|\n| 1 |\n\nAfter");
  });

  it("masks personal details and adds the marker", () => {
    const body = githubBody("Mailed priya@example.com about it")!;
    expect(body).toContain("[email]");
    expect(body).not.toContain("priya@example.com");
    expect(body).toContain(MARKER);
  });

  it("signs with the owner's name and a linked login, never an @mention", () => {
    expect(githubBody("ok", { login: "ada-l", name: "Ada Lovelace" })).toContain(
      "<sub>Cookie, on behalf of Ada Lovelace ([ada-l](https://github.com/ada-l))</sub>",
    );
    expect(githubBody("ok", { login: "ada-l" })).toContain("on behalf of [ada-l](https://github.com/ada-l)</sub>");
    expect(githubBody("ok")).toContain("on behalf of its owner</sub>");
    // A profile name is free text: no links, mentions or HTML get through.
    const odd = githubBody("ok", { login: "ada-l", name: "Ada <img src=x> [click](https://evil) @team" })!;
    expect(odd).toContain("on behalf of Ada img srcx clickhttpsevil team ([ada-l]");
    expect(githubBody("ok", { login: "bad login" })).toContain("on behalf of its owner</sub>");
  });

  it("opens an automatic review with a fixed notice, before the agent's text", () => {
    const body = githubBody("**Verdict:** fine", { login: "ada-l", name: "Ada" }, { autoReview: true })!;
    expect(
      body.startsWith(
        "> [!NOTE]\n> This is an automatic AI review, written on behalf of Ada ([ada-l](https://github.com/ada-l)) because their review was requested.",
      ),
    ).toBe(true);
    expect(body).toContain("validate them before acting on them.\n\n**Verdict:** fine");
    expect(githubBody("ok", { login: "ada-l" })).not.toContain("[!NOTE]");
  });

  it("refuses to post anything that looks like a token or key", () => {
    expect(githubBody(`token: ghp_${"a".repeat(36)}`)).toBeNull();
    expect(githubBody("-----BEGIN OPENSSH PRIVATE KEY-----")).toBeNull();
    expect(looksSecret(`AKIA${"A".repeat(16)}`)).toBe(true);
    expect(looksSecret("sk-ant-" + "x".repeat(30))).toBe(true);
    expect(githubBody("all good")).not.toBeNull();
  });
});

describe("the agent's findings report", () => {
  it("reads fixed and pushed-back findings, dropping malformed ones", () => {
    const text =
      'ok\n```json reply-result\n{"status":"done","findings":[{"url":"u1","outcome":"fixed"},{"url":"u2","outcome":"pushed_back","reason":"style only"},{"url":"u3","outcome":"maybe"},{"outcome":"fixed"}]}\n```';
    expect(parseAgentReply(text).result?.findings).toEqual([
      { url: "u1", outcome: "fixed" },
      { url: "u2", outcome: "pushed_back", reason: "style only" },
    ]);
  });
});

describe("GithubStore", () => {
  it("adds new columns to a database made by an older version", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const file = path.join(mkdtempSync(path.join(os.tmpdir(), "gh-store-")), "w.db");
    const old = new DatabaseSync(file);
    old.exec(
      `CREATE TABLE gh_origin (requestId TEXT PRIMARY KEY, kind TEXT NOT NULL, repo TEXT NOT NULL, number INTEGER NOT NULL, commentId INTEGER, commentKind TEXT);`,
    );
    old.exec(`CREATE TABLE gh_watch (requestId TEXT PRIMARY KEY, prUrl TEXT NOT NULL, updatedAt INTEGER NOT NULL);`);
    old.close();
    const g = new GithubStore(file);
    g.setOrigin({ requestId: "r", kind: "trigger", repo: "o/r", number: 1, commentId: null, commentKind: null });
    g.joinOrigin("r");
    expect(g.origin("r")!.joined).toBe(1);
    g.addWatch("r", PR, false);
    expect(g.updateWatch("r", { lastAuto: "ci" }).lastAuto).toBe("ci");
  });

  it("moves CI's stuck values from an older database to their own column, once", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const file = path.join(mkdtempSync(path.join(os.tmpdir(), "gh-store-")), "w.db");
    const old = new DatabaseSync(file);
    old.exec(`CREATE TABLE gh_watch (requestId TEXT PRIMARY KEY, prUrl TEXT NOT NULL, stuck TEXT, updatedAt INTEGER NOT NULL);`);
    old.exec(`INSERT INTO gh_watch VALUES ('a', '${PR}', 'base:h1', 0), ('b', '${PR}', 'rounds', 0), ('c', '${PR}', 'failed', 0), ('d', '${PR}', 'ci', 0)`);
    old.close();
    new GithubStore(file).close();
    const g = new GithubStore(file);
    expect(["a", "b", "c", "d"].map((id) => [g.watch(id)!.stuck, g.watch(id)!.ciStuck])).toEqual([
      [null, "base:h1"],
      ["rounds", null],
      ["failed", null],
      [null, "ci"],
    ]);
  });
});

describe("combineHooks", () => {
  it("runs every integration's hooks", async () => {
    const seen: string[] = [];
    const h = combineHooks(
      { afterReply: async () => void seen.push("a"), isQuiet: () => false, announcePr: async () => false },
      { afterReply: async () => void seen.push("b"), isQuiet: () => true, announcePr: async () => true },
    );
    await h.afterReply!({} as RequestRow, { reply: "", result: null, media: [], prOpened: false, quiet: false, auto: false });
    expect(seen).toEqual(["a", "b"]);
    expect(h.isQuiet!("x")).toBe(true);
    expect(await h.announcePr!({} as RequestRow, PR)).toBe(true);
  });

  it("joins notes and calls every prChanged (GitHub's hooks, then Jira's)", async () => {
    const seen: string[] = [];
    const h = combineHooks(
      { notes: () => undefined, prChanged: async (_r, s) => void seen.push(`github ${s}`) },
      { notes: () => ["This conversation is about Jira ticket BUG-1."], prChanged: async (_r, s) => void seen.push(`jira ${s}`) },
    );
    expect(h.notes!({} as RequestRow)).toEqual(["This conversation is about Jira ticket BUG-1."]);
    expect(combineHooks({}, {}).notes!({} as RequestRow)).toBeUndefined();
    await h.prChanged!({} as RequestRow, "MERGED");
    expect(seen).toEqual(["github MERGED", "jira MERGED"]);
  });
});

describe("GitHub settings", () => {
  const base = { RELAY_URL: "wss://x", WORKER_WORKSPACE: "/tmp/ws" };
  it("defaults to on with the three reviewers", () => {
    const c = loadConfig(base as NodeJS.ProcessEnv).github;
    expect(c).toMatchObject({ enabled: true, pollMs: 60_000, maxRounds: 3, maxCiFixes: 3 });
    expect([...c.bots]).toEqual(["coderabbitai", "greptile-apps", "macroscopeapp"]);
  });
  it("reads reviewers, and can be turned off", () => {
    const c = loadConfig({ ...base, GITHUB: "off", GITHUB_REPOS: "Org/App, org/web", GITHUB_REVIEW_BOTS: "coderabbitai[bot]" } as NodeJS.ProcessEnv).github;
    expect(c.enabled).toBe(false);
    expect([...c.bots]).toEqual(["coderabbitai"]);
  });
  it("reads GITHUB_ACCOUNT and rejects one that isn't a login", () => {
    expect(loadConfig(base as NodeJS.ProcessEnv).github.account).toBeUndefined();
    expect(loadConfig({ ...base, GITHUB_ACCOUNT: " work-login " } as NodeJS.ProcessEnv).github.account).toBe("work-login");
    expect(() => loadConfig({ ...base, GITHUB_ACCOUNT: "a b" } as NodeJS.ProcessEnv)).toThrow(/GITHUB_ACCOUNT/);
  });
  it("no longer reads GITHUB_REPOS, even a bad value", () => {
    expect(() => loadConfig({ ...base, GITHUB_REPOS: "just-a-name" } as NodeJS.ProcessEnv)).not.toThrow();
  });
  it("reads GITHUB_AUTO_REVIEW_PUBLIC as lower-case owner/repo names, empty by default, and rejects anything else", () => {
    expect([...loadConfig(base as NodeJS.ProcessEnv).github.autoReviewPublic]).toEqual([]);
    expect([...loadConfig({ ...base, GITHUB_AUTO_REVIEW_PUBLIC: " Acme/Docs, acme/site.io " } as NodeJS.ProcessEnv).github.autoReviewPublic]).toEqual([
      "acme/docs",
      "acme/site.io",
    ]);
    expect(() => loadConfig({ ...base, GITHUB_AUTO_REVIEW_PUBLIC: "acme" } as NodeJS.ProcessEnv)).toThrow(/GITHUB_AUTO_REVIEW_PUBLIC/);
    expect(() => loadConfig({ ...base, GITHUB_AUTO_REVIEW_PUBLIC: "acme/*" } as NodeJS.ProcessEnv)).toThrow(/GITHUB_AUTO_REVIEW_PUBLIC/);
  });
});

describe("parseReviewInfo (who asked for the owner's review)", () => {
  const reply = (nodes: unknown[], authorAssociation = "MEMBER") => ({
    data: { repository: { pullRequest: { authorAssociation, reviewRequests: { nodes } } } },
  });
  const user = (login: string, asCodeOwner = false) => ({ asCodeOwner, requestedReviewer: { __typename: "User", login } });
  const team = (asCodeOwner = false) => ({ asCodeOwner, requestedReviewer: { __typename: "Team" } });

  it("a person asking the owner by name is direct (login in any case)", () => {
    expect(parseReviewInfo(reply([team(), user("Owner-GH")]), "owner-gh")).toEqual({ authorAssociation: "MEMBER", request: "direct" });
  });
  it("CODEOWNERS naming the owner is a code-owner request", () => {
    expect(parseReviewInfo(reply([user("owner-gh", true)]), "owner-gh").request).toBe("codeowner");
  });
  it("only a team (or a code-owner team) is a team request", () => {
    expect(parseReviewInfo(reply([team(), team(true), user("someone-else")]), "owner-gh").request).toBe("team");
  });
  it("no request for the owner is none", () => {
    expect(parseReviewInfo(reply([user("someone-else")]), "owner-gh").request).toBe("none");
  });
  it("an unexpected reply gives no association and no request", () => {
    expect(parseReviewInfo(null, "owner-gh")).toEqual({ authorAssociation: "", request: "none" });
    expect(parseReviewInfo({ data: { repository: null } }, "owner-gh")).toEqual({ authorAssociation: "", request: "none" });
  });
});

describe("GhCli", () => {
  it("sends comment bodies through stdin, never as arguments", async () => {
    const calls: Array<{ args: string[]; stdin?: string }> = [];
    const gh = new GhCli("gh", async (_bin, args, stdin) => {
      calls.push({ args, stdin });
      return { stdout: "4242\n", stderr: "", code: 0 };
    });
    expect(await gh.comment("o/r", 5, "hello `$(rm -rf ~)`")).toBe(4242);
    expect(calls[0]!.args).toEqual(["api", "-X", "POST", "repos/o/r/issues/5/comments", "--input", "-", "--jq", ".id"]);
    expect(JSON.parse(calls[0]!.stdin!)).toEqual({ body: "hello `$(rm -rf ~)`" });
  });
  it("posts a comment-only review on the reviewed commit", async () => {
    const calls: Array<{ args: string[]; stdin?: string }> = [];
    const gh = new GhCli("gh", async (_bin, args, stdin) => {
      calls.push({ args, stdin });
      return { stdout: "77\n", stderr: "", code: 0 };
    });
    const comments = [{ path: "a.ts", line: 3, side: "RIGHT" as const, body: "x" }];
    expect(await gh.review("o/r", 5, { body: "notes", sig: "sig", commit_id: "c".repeat(40), comments })).toBe(77);
    expect(calls[0]!.args).toEqual(["api", "-X", "POST", "repos/o/r/pulls/5/reviews", "--input", "-", "--jq", ".id"]);
    // Only GitHub's fields: the signature-only copy stays local.
    expect(JSON.parse(calls[0]!.stdin!)).toEqual({ event: "COMMENT", body: "notes", comments, commit_id: "c".repeat(40) });
    await gh.review("o/r", 5, { body: "notes", sig: "sig", comments });
    expect(JSON.parse(calls[1]!.stdin!)).not.toHaveProperty("commit_id");
  });

  it("edits a comment it posted, in the conversation or a review thread", async () => {
    const calls: Array<{ args: string[]; stdin?: string }> = [];
    const gh = new GhCli("gh", async (_bin, args, stdin) => {
      calls.push({ args, stdin });
      return { stdout: "7\n", stderr: "", code: 0 };
    });
    expect(await gh.replyToReview("o/r", 5, 3, "on it")).toBe(7);
    await gh.editComment("o/r", "issue", 11, "answer");
    await gh.editComment("o/r", "review", 7, "answer");
    expect(calls.map((c) => c.args.slice(0, 4))).toEqual([
      ["api", "-X", "POST", "repos/o/r/pulls/5/comments/3/replies"],
      ["api", "-X", "PATCH", "repos/o/r/issues/comments/11"],
      ["api", "-X", "PATCH", "repos/o/r/pulls/comments/7"],
    ]);
    expect(JSON.parse(calls[2]!.stdin!)).toEqual({ body: "answer" });
  });
  it("uses the GITHUB_ACCOUNT login's token for every call, looked up once", async () => {
    const calls: Array<{ args: string[]; env?: NodeJS.ProcessEnv }> = [];
    const gh = new GhCli(
      "gh",
      async (_b, args, _stdin, env) => {
        calls.push({ args, env });
        if (args[0] === "auth") return { stdout: "tok-work\n", stderr: "", code: 0 };
        return { stdout: "work-login\n", stderr: "", code: 0 };
      },
      "work-login",
    );
    expect(await gh.viewer()).toBe("work-login");
    await gh.viewer();
    expect(calls.map((c) => c.args.slice(0, 2))).toEqual([
      ["auth", "token"],
      ["api", "user"],
      ["api", "user"],
    ]);
    expect(calls[0]!.args).toEqual(["auth", "token", "--hostname", "github.com", "--user", "work-login"]);
    expect(calls[0]!.env?.GH_TOKEN).toBeUndefined();
    expect(calls[1]!.env?.GH_TOKEN).toBe("tok-work");
    expect(calls[2]!.env?.GH_TOKEN).toBe("tok-work");
  });
  it("says which login is missing when gh has no token for GITHUB_ACCOUNT", async () => {
    const gh = new GhCli(
      "gh",
      async (_b, args) => (args[0] === "auth" ? { stdout: "", stderr: "no account found", code: 1 } : { stdout: "x", stderr: "", code: 0 }),
      "gone-login",
    );
    await expect(gh.viewer()).rejects.toThrow(/GITHUB_ACCOUNT=gone-login/);
  });
  it("leaves gh's environment alone without GITHUB_ACCOUNT", async () => {
    const envs: Array<NodeJS.ProcessEnv | undefined> = [];
    const gh = new GhCli("gh", async (_b, _a, _s, env) => (envs.push(env), { stdout: "me", stderr: "", code: 0 }));
    await gh.viewer();
    expect(envs).toEqual([undefined]);
  });
  it("reports gh failures", async () => {
    const gh = new GhCli("gh", async () => ({ stdout: "", stderr: "HTTP 404", code: 1 }));
    await expect(gh.viewer()).rejects.toThrow(/404/);
  });
  it("reads the owner's comments from their activity feed: issue, inline and review comments, from `since` on", async () => {
    const calls: string[][] = [];
    const at = (m: number) => new Date(Date.parse("2026-11-26T10:00:00Z") + m * 60_000).toISOString();
    const comment = (id: number, url: string, m: number) => ({
      id,
      node_id: `N${id}`,
      user: { login: "me", type: "User" },
      body: "/cook hi",
      html_url: url,
      created_at: at(m),
      updated_at: at(m),
    });
    const page1 = [
      {
        type: "IssueCommentEvent",
        created_at: at(5),
        repo: { name: "Org/Repo" },
        payload: { action: "created", issue: { number: 3, pull_request: {} }, comment: comment(30, "https://github.com/Org/Repo/pull/3#issuecomment-30", 5) },
      },
      { type: "PushEvent", created_at: at(4), repo: { name: "Org/Repo" }, payload: {} },
      {
        type: "PullRequestReviewEvent",
        created_at: at(3),
        repo: { name: "Org/Repo" },
        payload: { action: "created", review: { id: 77 }, pull_request: { number: 8 } },
      },
      {
        type: "PullRequestReviewCommentEvent",
        created_at: at(2),
        repo: { name: "Org/Other" },
        payload: { action: "created", comment: comment(20, "https://github.com/Org/Other/pull/9#discussion_r20", 2) },
      },
      {
        type: "IssueCommentEvent",
        created_at: at(1),
        repo: { name: "Org/Repo" },
        payload: { action: "created", issue: { number: 4 }, comment: comment(10, "https://github.com/Org/Repo/issues/4#issuecomment-10", 1) },
      },
      {
        type: "IssueCommentEvent",
        created_at: at(-5),
        repo: { name: "Org/Repo" },
        payload: { action: "created", issue: { number: 4 }, comment: comment(1, "https://github.com/Org/Repo/issues/4#issuecomment-1", -5) },
      },
    ];
    const gh = new GhCli("gh", async (_b, args) => {
      calls.push(args);
      if (args[1]!.startsWith("users/")) return { stdout: JSON.stringify(page1), stderr: "", code: 0 };
      return { stdout: JSON.stringify([comment(25, "https://github.com/Org/Repo/pull/8#discussion_r25", 3)]), stderr: "", code: 0 };
    });
    const list = await gh.myComments("me", Date.parse(at(0)));
    expect(calls.map((c) => c[1])).toEqual(["users/me/events?per_page=100&page=1", "repos/Org/Repo/pulls/8/reviews/77/comments?per_page=100"]);
    expect(list.map((c) => [c.id, c.kind, c.repo, c.number, c.onPr])).toEqual([
      [10, "issue", "Org/Repo", 4, false],
      [20, "review", "Org/Other", 9, true],
      [25, "review", "Org/Repo", 8, true],
      [30, "issue", "Org/Repo", 3, true],
    ]);
    await expect(gh.myComments("me; rm -rf", 0)).rejects.toThrow(/bad login/);
  });

  it("searches open PRs waiting for the owner's review", async () => {
    const calls: string[][] = [];
    const gh = new GhCli("gh", async (_b, args) => {
      calls.push(args);
      const items = [
        { number: 508, title: "Dev wm api", repository_url: "https://api.github.com/repos/Org/Repo" },
        { number: 9, title: "no repo" },
      ];
      return { stdout: JSON.stringify({ total_count: 2, items }), stderr: "", code: 0 };
    });
    expect(await gh.requestedReviews()).toEqual([{ repo: "Org/Repo", number: 508, title: "Dev wm api" }]);
    // Requests made to the owner by name only: a team's request isn't found.
    expect(calls[0]).toEqual(["api", "-X", "GET", "search/issues", "-f", "q=is:pr is:open user-review-requested:@me archived:false", "-f", "per_page=100"]);
  });

  it("reads a PR's review requests and author association in one GraphQL call", async () => {
    const calls: string[][] = [];
    const gh = new GhCli("gh", async (_b, args) => {
      calls.push(args);
      const nodes = [{ asCodeOwner: false, requestedReviewer: { __typename: "User", login: "me" } }];
      return {
        stdout: JSON.stringify({ data: { repository: { pullRequest: { authorAssociation: "COLLABORATOR", reviewRequests: { nodes } } } } }),
        stderr: "",
        code: 0,
      };
    });
    expect(await gh.reviewInfo("Org/Repo", 7, "me")).toEqual({ authorAssociation: "COLLABORATOR", request: "direct" });
    expect(calls[0]).toEqual(["api", "graphql", "-F", "owner=Org", "-F", "name=Repo", "-F", "number=7", "-f", `query=${REVIEW_INFO_QUERY}`]);
    await expect(gh.reviewInfo("Org/Repo; rm -rf", 7, "me")).rejects.toThrow(/bad repo/);
  });

  it("tells private and internal repos from public ones", async () => {
    let repo: Record<string, unknown> = {};
    const gh = new GhCli("gh", async () => ({ stdout: JSON.stringify(repo), stderr: "", code: 0 }));
    repo = { private: true, visibility: "private" };
    expect(await gh.repoPrivate("Org/Repo")).toBe(true);
    repo = { private: false, visibility: "internal" };
    expect(await gh.repoPrivate("Org/Repo")).toBe(true);
    repo = { private: false, visibility: "public" };
    expect(await gh.repoPrivate("Org/Repo")).toBe(false);
    await expect(gh.repoPrivate("bad name")).rejects.toThrow(/bad repo/);
    await expect(new GhCli("gh", async () => ({ stdout: "", stderr: "HTTP 404", code: 1 })).repoPrivate("Org/Gone")).rejects.toThrow(/HTTP 404/);
  });

  it("deletes a conversation comment", async () => {
    const calls: string[][] = [];
    const gh = new GhCli("gh", async (_b, args) => {
      calls.push(args);
      return { stdout: "", stderr: "", code: 0 };
    });
    await gh.deleteComment("Org/Repo", 42);
    expect(calls[0]).toEqual(["api", "-X", "DELETE", "repos/Org/Repo/issues/comments/42"]);
    await expect(gh.deleteComment("bad name", 42)).rejects.toThrow(/bad repo/);
  });

  it("reads a PR's head commit and whether it's open", async () => {
    const calls: string[][] = [];
    let pr: Record<string, unknown> = {};
    const gh = new GhCli("gh", async (_b, args) => {
      calls.push(args);
      return { stdout: JSON.stringify(pr), stderr: "", code: 0 };
    });
    const sha = "0123456789abcdef0123456789abcdef01234567";
    pr = { state: "open", head: { sha } };
    expect(await gh.prHead("Org/Repo", 7)).toEqual({ sha, open: true });
    expect(calls[0]).toEqual(["api", "repos/Org/Repo/pulls/7"]);
    pr = { state: "closed", merged: true, head: { sha } };
    expect(await gh.prHead("Org/Repo", 7)).toEqual({ sha, open: false });
    pr = { state: "open", head: {} };
    await expect(gh.prHead("Org/Repo", 7)).rejects.toThrow(/no head commit/);
    await expect(gh.prHead("bad name", 7)).rejects.toThrow(/bad repo/);
  });

  it("lists the repos in the owner's feed, newest first, once each", async () => {
    const events = [{ repo: { name: "Org/Repo" } }, { repo: { name: "org/other" } }, { repo: { name: "org/repo" } }, { repo: { name: "bad name" } }];
    const gh = new GhCli("gh", async () => ({ stdout: JSON.stringify(events), stderr: "", code: 0 }));
    expect(await gh.activeRepos("me")).toEqual(["Org/Repo", "org/other"]);
    await expect(gh.activeRepos("me; rm -rf")).rejects.toThrow(/bad login/);
  });

  it("reads a repo's issue and inline comments updated since a time", async () => {
    const calls: string[][] = [];
    const c = (id: number, url: string, extra: Record<string, string>, m: number) => ({
      id,
      body: "/cook hi",
      html_url: url,
      user: { login: "me", type: "User" },
      created_at: new Date(Date.UTC(2026, 11, 3, 10, m)).toISOString(),
      node_id: `N${id}`,
      ...extra,
    });
    const gh = new GhCli("gh", async (_b, args) => {
      calls.push(args);
      const page = args.at(-1)!.includes("issues/comments")
        ? [c(2, "https://github.com/Org/Repo/pull/5#issuecomment-2", { issue_url: "https://api.github.com/repos/Org/Repo/issues/5" }, 2)]
        : [c(1, "https://github.com/Org/Repo/pull/5#discussion_r1", { pull_request_url: "https://api.github.com/repos/Org/Repo/pulls/5" }, 1)];
      return { stdout: JSON.stringify([page]), stderr: "", code: 0 };
    });
    const list = await gh.repoComments("Org/Repo", "2026-12-03T10:00:00.000Z");
    expect(calls.map((a) => a.at(-1))).toEqual([
      "repos/Org/Repo/issues/comments?since=2026-12-03T10%3A00%3A00.000Z&per_page=100&sort=updated&direction=asc",
      "repos/Org/Repo/pulls/comments?since=2026-12-03T10%3A00%3A00.000Z&per_page=100&sort=updated&direction=asc",
    ]);
    expect(list.map((x) => [x.id, x.kind, x.repo, x.number, x.onPr])).toEqual([
      [1, "review", "Org/Repo", 5, true],
      [2, "issue", "Org/Repo", 5, true],
    ]);
    await expect(gh.repoComments("org/repo; rm -rf", "t")).rejects.toThrow(/bad repo/);
  });

  it("resolves a review thread through GraphQL", async () => {
    const calls: string[][] = [];
    const gh = new GhCli("gh", async (_b, args) => {
      calls.push(args);
      return { stdout: "{}", stderr: "", code: 0 };
    });
    await gh.resolveThread("PRRT_1");
    expect(calls[0]).toContain("id=PRRT_1");
    expect(calls[0]!.join(" ")).toContain("resolveReviewThread");
  });
});

// ---- The watcher, with fakes ----------------------------------------------------------------

const PR = "https://github.com/acme/app/pull/7";
let fid = 0;
function finding(over: Partial<Finding> = {}): Finding {
  const id = ++fid;
  return {
    threadId: `T${id}`,
    commentId: id,
    bot: "coderabbitai",
    path: "a.ts",
    line: 3,
    url: `${PR}#discussion_r${id}`,
    body: "**Major** bug",
    severity: "major",
    resolved: false,
    outdated: false,
    ...over,
  };
}
function snapOf(over: Partial<PrSnapshot> = {}): PrSnapshot {
  return {
    url: PR,
    number: 7,
    title: "Add retry",
    state: "OPEN",
    isDraft: false,
    author: "owner-gh",
    createdAt: 2_000_000,
    branch: "bug-42-retry",
    headSha: "h1",
    headAt: null,
    ci: "PENDING",
    checks: [],
    baseFailing: [],
    findings: [],
    botReviews: [],
    changesRequested: [],
    changesPending: false,
    humanComments: 0,
    humanThreads: [],
    ...over,
  };
}

class FakeGh implements GhPort {
  snap = snapOf();
  comments_: GhComment[] = [];
  // Off unless a test sets them (as for a GhPort without them).
  requestedReviews?: () => Promise<GhReviewRequest[]>;
  activeRepos?: (login: string) => Promise<string[]>;
  repoComments?: (repo: string, since: string) => Promise<GhComment[]>;
  posted: Array<{ repo: string; number: number; body: string }> = [];
  replies: Array<{ commentId: number; body: string }> = [];
  reactions: number[] = [];
  reruns: number[][] = [];
  readied: string[] = [];
  login = "owner-gh";
  name = "Owner Name";
  async viewer() {
    return this.login;
  }
  async viewerName() {
    return this.name;
  }
  /** Runs while a PR is being read (to test what happens meanwhile). */
  duringPr: (() => Promise<void>) | null = null;
  prReads = 0;
  async pr() {
    this.prReads++;
    const run = this.duringPr;
    this.duringPr = null;
    if (run) await run();
    return structuredClone(this.snap);
  }
  feedCalls: number[] = [];
  failFeed = 0;
  /** The feed: every comment here, as if the owner's activity (the watcher checks the author). */
  async myComments(_login: string, since: number) {
    this.feedCalls.push(since);
    if (this.failFeed > 0) {
      this.failFeed--;
      throw new Error("HTTP 502");
    }
    return this.comments_.filter((c) => c.createdAt >= since).sort((a, b) => a.createdAt - b.createdAt);
  }
  resolved: string[] = [];
  failResolves = 0;
  async resolveThread(id: string) {
    if (this.failResolves > 0) {
      this.failResolves--;
      throw new Error("HTTP 502");
    }
    this.resolved.push(id);
  }
  editors = new Map<string, string | null>();
  async editedBy(nodeId: string) {
    if (this.failEditedBy) throw new Error("HTTP 403 rate limit");
    return this.editors.get(nodeId) ?? null;
  }
  issueOver: Partial<GhIssue> = {};
  async issue(repo: string, number: number): Promise<GhIssue> {
    return { title: "Login breaks", isPr: false, url: `https://github.com/${repo}/issues/${number}`, author: "someone", open: true, ...this.issueOver };
  }
  /** By default every requested PR passes the automatic-review checks: asked by name, a member's PR. */
  reviewInfoOver: Partial<GhReviewInfo> = {};
  reviewInfoCalls: string[] = [];
  async reviewInfo(repo: string, number: number): Promise<GhReviewInfo> {
    this.reviewInfoCalls.push(`${repo}#${number}`);
    return { authorAssociation: "MEMBER", request: "direct", ...this.reviewInfoOver };
  }
  /** Repos treated as public (every other one is private); a repo in `visibilityFails` can't be read. */
  publicRepos = new Set<string>();
  visibilityFails = new Set<string>();
  visibilityCalls = 0;
  async repoPrivate(repo: string) {
    this.visibilityCalls++;
    if (this.visibilityFails.has(repo)) throw new Error("HTTP 502");
    return !this.publicRepos.has(repo);
  }
  /** Each PR's head commit and whether it's open ("owner/repo#12"); one not listed can't be read. */
  heads = new Map<string, { sha: string; open: boolean }>();
  headCalls = 0;
  async prHead(repo: string, number: number) {
    this.headCalls++;
    const h = this.heads.get(`${repo}#${number}`);
    if (!h) throw new Error("HTTP 502");
    return h;
  }
  reviewRequests_: GhReviewRequest[] = [];
  reviewSince: Array<string | null> = [];
  async reviewRequests(since: string | null) {
    this.reviewSince.push(since);
    return this.reviewRequests_;
  }
  failEditedBy = false;
  failPosts = 0;
  async comment(repo: string, number: number, body: string) {
    if (this.failPosts > 0) {
      this.failPosts--;
      throw new Error("HTTP 502");
    }
    this.posted.push({ repo, number, body });
    return 9000 + this.posted.length;
  }
  async replyToReview(_r: string, _n: number, commentId: number, body: string) {
    this.replies.push({ commentId, body });
    return 8000 + this.replies.length;
  }
  reviews: Array<{ repo: string; number: number; review: ReviewPayload }> = [];
  /** The error the next `review` calls throw (one per entry). */
  reviewErrors: string[] = [];
  /** What `diffLines` returns ("owner/repo#12"): a file's lines the diff shows. Unset: no diff read. */
  diff: Map<string, Map<string, Set<number>>> | null = null;
  async diffLines(repo: string, number: number) {
    if (!this.diff) throw new Error("HTTP 502");
    return this.diff.get(`${repo}#${number}`) ?? new Map();
  }
  async review(repo: string, number: number, review: ReviewPayload) {
    const err = this.reviewErrors.shift();
    if (err) throw new Error(err);
    this.reviews.push({ repo, number, review });
    return 7000 + this.reviews.length;
  }
  deleted: number[] = [];
  /** The error the next `deleteComment` calls throw (one per entry). */
  deleteErrors: string[] = [];
  async deleteComment(_repo: string, id: number) {
    const err = this.deleteErrors.shift();
    if (err) throw new Error(err);
    this.deleted.push(id);
  }
  edits: Array<{ repo: string; kind: string; id: number; body: string }> = [];
  /** Conversation comments as they read now: posted, then edited (the "working on it" one becomes the answer). */
  get postedNow() {
    return this.posted.map((p, i) => ({ ...p, body: this.edits.filter((e) => e.kind === "issue" && e.id === 9001 + i).at(-1)?.body ?? p.body }));
  }
  /** Review-thread replies as they read now. */
  get repliesNow() {
    return this.replies.map((r, i) => ({ ...r, body: this.edits.filter((e) => e.kind === "review" && e.id === 8001 + i).at(-1)?.body ?? r.body }));
  }
  failEdits = 0;
  editError = "HTTP 502";
  async editComment(repo: string, kind: string, id: number, body: string) {
    if (this.failEdits > 0) {
      this.failEdits--;
      throw new Error(this.editError);
    }
    this.edits.push({ repo, kind, id, body });
  }
  async react(_r: string, c: { id: number }) {
    this.reactions.push(c.id);
  }
  async rerunFailed(_r: string, ids: number[]) {
    this.reruns.push(ids);
  }
  async ready(url: string) {
    this.readied.push(url);
    this.snap.isDraft = false;
  }
}

type MsgOpts = { footer?: string; widget?: Widget; broadcast?: boolean };
class FakeSlack implements GithubSlack {
  posts: Array<{ channel: string; threadTs: string | null; text: string; ts: string; opts: MsgOpts }> = [];
  updates: Array<{ ts: string; text: string; opts: MsgOpts }> = [];
  #n = 0;
  /** Messages Slack doesn't take (post returns no ts). */
  refuse: (text: string) => boolean = () => false;
  /** Channels it can't post in (Slack's error for each). */
  lost = new Map<string, string>();
  async post(channel: string, threadTs: string | null, text: string, opts: MsgOpts = {}): Promise<string | undefined> {
    const lost = this.lost.get(channel);
    if (lost) throw new Error(lost);
    if (this.refuse(text)) return undefined;
    const ts = `s${++this.#n}`;
    this.posts.push({ channel, threadTs, text, ts, opts });
    return ts;
  }
  async update(_c: string, ts: string, text: string, widget?: Widget, footer?: string) {
    this.updates.push({ ts, text, opts: { footer, widget } });
  }
  /** The card as last sent (posted, then edited). */
  card() {
    const ts = this.posts[0]!.ts;
    return this.updates.filter((u) => u.ts === ts).at(-1) ?? this.posts[0]!;
  }
  async openDm() {
    return "D1";
  }
  async userName() {
    return "Owner";
  }
  async permalink(channel: string, ts: string) {
    return `https://acme.slack.com/archives/${channel}/p${ts}`;
  }
}

class FakeRuns implements GithubRuns {
  autos: Array<{ id: string; prompt: string }> = [];
  news: NewRequestInput[] = [];
  followUps: Array<{ id: string; messages: string[] }> = [];
  readonly store: Store;
  constructor(store: Store) {
    this.store = store;
  }
  /** Every submitAuto call, refused ones too. */
  autoAsks = 0;
  /** As the supervisor while a turn's end is being handled (its #ending): every automatic turn refused. */
  refuse = false;
  async submitAuto(row: RequestRow, prompt: string) {
    this.autoAsks++;
    if (this.refuse) return false;
    const cur = this.store.get(row.id)!;
    if (cur.status === "running" || cur.status === "queued" || cur.status === "needs_input") return false;
    // As the supervisor: the owner's prompt that never reached the agent isn't replaced.
    if (this.holdsPrompt(cur)) return false;
    this.autos.push({ id: row.id, prompt });
    // A turn that couldn't start keeps its prompt, for `retry` (as the supervisor's #fail does).
    this.store.update(row.id, this.failStart ? { status: "failed", pendingPrompt: prompt } : { status: "running" });
    return true;
  }
  /** As the supervisor: a prompt left unsent holds, unless an automatic turn (one of `autos`) left it. */
  holdsPrompt(row: RequestRow) {
    const cur = this.store.get(row.id)!;
    return cur.status === "failed" && !!cur.pendingPrompt && !this.autos.some((a) => a.id === row.id && a.prompt === cur.pendingPrompt);
  }
  /** The prompts the agent would get, rendered with a sample context. */
  prompts: string[] = [];
  ctx = (id: string): PromptContext => ({
    requestId: id,
    ownerId: "U1",
    ownerName: "Owner",
    channelKind: "dm",
    outputsDir: `/tmp/out/${id}`,
    messages: [],
    redacted: true,
  });
  async submitNew(input: NewRequestInput) {
    this.news.push(input);
    if (input.prompt) this.prompts.push(input.prompt(this.ctx(`new${this.news.length}`)));
    const row = this.store.create({
      id: `new${this.news.length}`,
      channel: input.channel,
      threadTs: input.threadTs,
      requesterId: input.requester.id,
      requesterName: input.requester.name,
      channelKind: input.channelKind,
      channelName: null,
      permalink: input.permalink ?? null,
    });
    input.onCreated?.(row);
    return row;
  }
  sources: string[] = [];
  async submitFollowUp(
    row: RequestRow,
    _r: Requester,
    messages: string[],
    _a?: unknown[],
    _s?: unknown,
    source = "slack",
    custom?: (ctx: PromptContext) => string,
  ) {
    if (this.failFollowUp) throw new Error("relay_disconnected");
    this.followUps.push({ id: row.id, messages });
    if (custom) this.prompts.push(custom(this.ctx(row.id)));
    this.sources.push(source);
  }
  /** submitFollowUp throws, as when the relay connection is down. */
  failFollowUp = false;
  failStart = false;
  retried: string[] = [];
  async retry(row: RequestRow) {
    this.retried.push(row.id);
    this.store.update(row.id, { status: "queued" });
  }
  outputsDir(id: string) {
    return `/tmp/out/${id}`;
  }
}

describe("GithubWatcher", () => {
  let now: number;
  let store: Store;
  let gstore: GithubStore;
  let gh: FakeGh;
  let slack: FakeSlack;
  let runs: FakeRuns;
  let w: GithubWatcher;
  let row: RequestRow;

  // (Repos used to be listed; /cook now works in any repo, so the argument is ignored.)
  const make = (_repos: string[] = [], ui: { widgets?: () => boolean; answerForm?: () => boolean } = {}) =>
    new GithubWatcher({
      gh,
      gstore,
      store,
      runs,
      slack,
      settings: { bots: BOTS, maxRounds: 2, maxCiFixes: 2 },
      ownerId: () => "U1",
      now: () => now,
      log: () => {},
      ...ui,
    });
  const idle = () => store.update(row.id, { status: "done" });
  const minutes = (n: number) => (now += n * 60_000);

  beforeEach(async () => {
    now = 2_000_000;
    store = new Store(":memory:", () => now);
    gstore = new GithubStore(":memory:", () => now);
    gh = new FakeGh();
    slack = new FakeSlack();
    runs = new FakeRuns(store);
    row = store.create({
      id: "r1",
      channel: "C1",
      threadTs: "100.1",
      requesterId: "U1",
      requesterName: "Owner",
      channelKind: "dm",
      channelName: null,
      permalink: null,
    });
    row = store.update("r1", { status: "done", prUrl: PR, prState: "OPEN" });
    w = make();
  });

  it("logs a missing gh in one line, without a stack trace; other gh errors keep theirs", async () => {
    const logs: unknown[][] = [];
    const missing = Object.assign(new Error("spawn gh ENOENT"), { code: "ENOENT" });
    gh.viewer = async () => {
      throw missing;
    };
    await new GithubWatcher({
      gh,
      gstore,
      store,
      runs,
      slack,
      settings: { bots: BOTS, maxRounds: 2, maxCiFixes: 2 },
      ownerId: () => "U1",
      now: () => now,
      log: (...a: unknown[]) => logs.push(a),
    }).viewer();
    expect(logs).toEqual([["gh isn't installed"]]);

    const other = new Error("HTTP 401");
    gh.viewer = async () => {
      throw other;
    };
    logs.length = 0;
    await new GithubWatcher({
      gh,
      gstore,
      store,
      runs,
      slack,
      settings: { bots: BOTS, maxRounds: 2, maxCiFixes: 2 },
      ownerId: () => "U1",
      now: () => now,
      log: (...a: unknown[]) => logs.push(a),
    }).viewer();
    expect(logs).toEqual([["can't read the gh login; is gh signed in?", other]]);
  });

  it("posts one PR card when the agent opens a PR, instead of the plain message", async () => {
    store.update("r1", { status: "running" });
    expect(await w.announcePr(store.get("r1")!, PR)).toBe(true);
    expect(slack.posts).toHaveLength(1);
    expect(slack.posts[0]!.text).toContain("<@U1> 🍪 <https://github.com/acme/app/pull/7|PR #7> · Add retry · BUG-42");
    // Nothing changed: no edit.
    idle();
    await w.poll();
    expect(slack.updates).toHaveLength(0);
  });

  it("starts a quiet review turn for new AI findings, once", async () => {
    await w.announcePr(row, PR);
    gh.snap.findings = [finding(), finding({ bot: "greptile-apps" })];
    await w.poll();
    expect(runs.autos).toHaveLength(1);
    // Pointers only: the agent reads each finding itself; the skill says how to judge it.
    expect(runs.autos[0]!.prompt).toContain("Can you please handle them?");
    expect(runs.autos[0]!.prompt).not.toContain(gh.snap.findings[0]!.body.trim());
    expect(runs.autos[0]!.prompt).toContain("Use the 'github-pr-support' and 'slack-reply' skills.");
    expect(w.isQuiet("r1")).toBe(true);
    expect(gstore.watch("r1")!.rounds).toBe(1);
    expect(slack.updates.at(-1)!.text).toContain("Working through the review comments");
    // Seen: the next poll doesn't start another turn, even when idle again.
    idle();
    await w.poll();
    expect(runs.autos).toHaveLength(1);
  });

  it("doesn't act on findings that were there before it started watching", async () => {
    gh.snap.findings = [finding()];
    await w.poll(); // first sight of an open PR from before: baseline
    idle();
    await w.poll();
    expect(runs.autos).toHaveLength(0);
    expect(slack.posts).toHaveLength(0); // no card into an old thread until something changes
    gh.snap.findings.push(finding());
    await w.poll();
    expect(runs.autos).toHaveLength(1);
    expect(slack.posts).toHaveLength(1);
  });

  it("waits while the conversation is busy, then picks the findings up", async () => {
    await w.announcePr(row, PR);
    store.update("r1", { status: "running" });
    gh.snap.findings = [finding()];
    await w.poll();
    expect(runs.autos).toHaveLength(0);
    idle();
    await w.poll();
    expect(runs.autos).toHaveLength(1);
  });

  it("only fixes the owner's own PR, opened in this conversation", async () => {
    await w.announcePr(row, PR);
    gh.snap.author = "someone-else";
    gh.snap.findings = [finding()];
    await w.poll();
    expect(runs.autos).toHaveLength(0);
    expect(slack.updates.at(-1)?.text ?? slack.posts.at(-1)!.text).toContain("only watching");

    gh.snap.author = "owner-gh";
    gh.snap.createdAt = row.createdAt - 3_600_000; // older than the conversation: not opened by it
    gh.snap.findings = [finding()];
    await w.poll();
    expect(runs.autos).toHaveLength(0);
  });

  it("ignores findings from accounts that aren't allow-listed Apps", async () => {
    // A spoofed user is dropped by parseSnapshot (tested above), so it never reaches the watcher.
    const raw = fixture("coderabbit");
    raw.data.repository.pullRequest.reviewThreads.nodes[0].comments.nodes[0].author.__typename = "User";
    expect(parseSnapshot(raw, BOTS).findings).toHaveLength(0);
  });

  it("stops after the review-round budget and says so once", async () => {
    await w.announcePr(row, PR);
    for (let i = 0; i < 2; i++) {
      gh.snap.findings.push(finding());
      await w.poll();
      idle();
    }
    expect(runs.autos).toHaveLength(2);
    gh.snap.findings.push(finding());
    await w.poll();
    await w.poll();
    expect(runs.autos).toHaveLength(2);
    const stuck = slack.posts.filter((p) => p.text.includes("keep finding things"));
    expect(stuck).toHaveLength(1);
    expect(stuck[0]!.text).toContain("<@U1>");
    // resume: a fresh budget, and the waiting findings are handled.
    expect(await w.command(store.get("r1")!, "resume")).toContain("Back on");
    await w.poll();
    expect(runs.autos).toHaveLength(3);
  });

  it("handles minor findings without using up review rounds", async () => {
    await w.announcePr(row, PR);
    gh.snap.findings = [finding({ severity: "minor" })];
    await w.poll();
    expect(runs.autos).toHaveLength(1);
    expect(gstore.watch("r1")).toMatchObject({ rounds: 0, polish: 1 });
    idle();
    gh.snap.findings.push(finding({ severity: "minor" }));
    await w.poll();
    idle();
    gh.snap.findings.push(finding({ severity: "minor" }));
    await w.poll();
    // Polish turns used up: the third batch of minor ones is left for the owner, quietly.
    expect(runs.autos).toHaveLength(2);
    expect(slack.posts.filter((p) => p.text.includes("keep finding"))).toHaveLength(0);
  });

  it("starts a review turn for a review body with findings outside the diff", async () => {
    await w.announcePr(row, PR);
    gh.snap.botReviews = [{ id: 55, bot: "coderabbitai", state: "COMMENTED", body: "⚠️ Outside diff range comments (1)", commit: "h1" }];
    await w.poll();
    expect(runs.autos).toHaveLength(1);
    expect(runs.autos[0]!.prompt).toContain("/reviews/55");
  });

  it("reruns failed CI once before asking the agent to fix it", async () => {
    await w.announcePr(row, PR);
    gh.snap.ci = "FAILURE";
    gh.snap.checks = [{ name: "test", state: "FAILURE", url: "https://github.com/acme/app/actions/runs/9/job/1" }];
    await w.poll();
    expect(gh.reruns).toEqual([[9]]);
    expect(runs.autos).toHaveLength(0);
    await w.poll(); // too soon after the rerun
    expect(runs.autos).toHaveLength(0);
    minutes(4);
    await w.poll();
    expect(runs.autos).toHaveLength(1);
    expect(runs.autos[0]!.prompt).toContain("CI is failing");
    expect(runs.autos[0]!.prompt).toContain("test: FAILURE");
    // Same commit after the fix turn: nothing more until there's a new commit.
    idle();
    minutes(4);
    await w.poll();
    expect(runs.autos).toHaveLength(1);
  });

  it("stops fixing CI after the budget", async () => {
    await w.announcePr(row, PR);
    gh.snap.ci = "FAILURE";
    gh.snap.checks = [{ name: "test", state: "FAILURE", url: null }];
    for (const sha of ["h2", "h3", "h4"]) {
      gh.snap.headSha = sha;
      await w.poll(); // stage 0: nothing to rerun
      minutes(4);
      await w.poll();
      idle();
    }
    expect(runs.autos).toHaveLength(2);
    expect(slack.posts.filter((p) => p.text.includes("still failing after 2 fixes"))).toHaveLength(1);
  });

  it("leaves CI alone when the same checks fail on the base branch", async () => {
    await w.announcePr(row, PR);
    gh.snap.ci = "FAILURE";
    gh.snap.checks = [{ name: "lint", state: "FAILURE", url: null }];
    gh.snap.baseFailing = ["lint"];
    await w.poll();
    minutes(5);
    await w.poll();
    expect(runs.autos).toHaveLength(0);
    expect(slack.posts.filter((p) => p.text.includes("also fails on the base branch"))).toHaveLength(1);
  });

  it("doesn't spend fixes on cancelled or timed-out jobs", async () => {
    await w.announcePr(row, PR);
    gh.snap.ci = "FAILURE";
    gh.snap.checks = [{ name: "e2e", state: "TIMED_OUT", url: null }];
    await w.poll();
    minutes(5);
    await w.poll();
    expect(runs.autos).toHaveLength(0);
  });

  it("says the PR is ready once, after the reviewers had their look", async () => {
    await w.announcePr(row, PR);
    gh.snap.ci = "SUCCESS";
    gh.snap.botReviews = [{ id: 1, bot: "coderabbitai", state: "COMMENTED", body: "", commit: "h1" }];
    await w.poll();
    expect(slack.posts.filter((p) => p.text.includes("ready for you"))).toHaveLength(0); // too soon
    minutes(4);
    await w.poll();
    await w.poll();
    const ready = slack.posts.filter((p) => p.text.includes("ready for you"));
    expect(ready).toHaveLength(1);
    expect(ready[0]!.text).toContain("<@U1>");
  });

  it("waits for a reviewer that hasn't looked at the new commit", async () => {
    await w.announcePr(row, PR);
    gh.snap.ci = "SUCCESS";
    gh.snap.headSha = "h2";
    gh.snap.botReviews = [{ id: 1, bot: "greptile-apps", state: "COMMENTED", body: "", commit: "h1" }];
    await w.poll();
    minutes(5);
    await w.poll();
    expect(slack.posts.filter((p) => p.text.includes("ready for you"))).toHaveLength(0);
    minutes(20);
    await w.poll();
    expect(slack.posts.filter((p) => p.text.includes("ready for you"))).toHaveLength(1);
  });

  it("lists pushed-back findings when it's ready, and shows them on the card", async () => {
    await w.announcePr(row, PR);
    const f = finding();
    gh.snap.findings = [f];
    await w.poll();
    await w.afterReply(store.get("r1")!, {
      reply: "done",
      result: { status: "done", findings: [{ url: f.url, outcome: "pushed_back", reason: "false positive" }] },
    });
    idle();
    gh.snap.ci = "SUCCESS";
    minutes(25);
    await w.poll();
    // The worker posted the agent's reply on the thread (marked), and left the thread open.
    expect(gh.replies).toEqual([{ commentId: f.commentId, body: expect.stringContaining("Not changed: false positive") }]);
    expect(gh.replies[0]!.body).toContain(MARKER);
    expect(gh.replies[0]!.body).toContain("on behalf of Owner Name ([owner-gh]");
    expect(gh.resolved).toEqual([]);
    const ready = slack.posts.find((p) => p.text.includes("ready for you"))!;
    expect(ready.text).toContain("Still open, for you to decide");
    expect(ready.text).toContain("false positive");
    expect(slack.updates.at(-1)!.text).toContain("Pushed back on 1: false positive");
    expect(gstore.scorecard(0)).toEqual([{ bot: "coderabbitai", fixed: 0, pushedBack: 1 }]);
  });

  it("pings once when a person asks for changes", async () => {
    await w.announcePr(row, PR);
    gh.snap.changesRequested = [{ id: 9, author: "maria", url: `${PR}#pullrequestreview-9` }];
    await w.poll();
    await w.poll();
    const pings = slack.posts.filter((p) => p.text.includes("maria asked for changes"));
    expect(pings).toHaveLength(1);
  });

  it("updates the card when the PR is merged", async () => {
    await w.announcePr(row, PR);
    gh.snap.state = "MERGED";
    await w.poll();
    expect(slack.updates.at(-1)!.text).toContain("merged 🎉");
  });

  describe("a note on the issue the conversation started from, once its PR is merged", () => {
    const issueNotes = () => gh.posted.filter((p) => p.body.includes("the PR for this issue, is merged"));

    it("posts once on the linked issue, signed and marked", async () => {
      gstore.link("acme/app#3", "r1");
      await w.announcePr(row, PR);
      gh.snap.state = "MERGED";
      await w.poll();
      expect(issueNotes()).toEqual([{ repo: "acme/app", number: 3, body: expect.stringContaining(`✅ [#7](${PR}), the PR for this issue, is merged.`) }]);
      expect(issueNotes()[0]!.body).toContain("<!-- cookie -->");
      await w.poll();
      expect(issueNotes()).toHaveLength(1);
    });

    it("says nothing for a PR that was closed without merging, or one already merged at the first look", async () => {
      gstore.link("acme/app#3", "r1");
      await w.announcePr(row, PR);
      gh.snap.state = "CLOSED";
      await w.poll();
      expect(issueNotes()).toEqual([]);
      // A PR enrolled while already merged: nothing new happened while it was watched.
      gstore.addWatch("r1", PR, true);
      gh.snap.state = "MERGED";
      await w.poll();
      expect(issueNotes()).toEqual([]);
    });

    it("skips links that are PRs (the PR itself, or another the owner enrolled), with no GitHub call", async () => {
      gstore.link("acme/app#7", "r1");
      gstore.link("acme/app#9", "r1");
      gstore.addWatch("r9", "https://github.com/acme/app/pull/9", false);
      gh.issue = async () => {
        throw new Error("HTTP 502");
      };
      await w.announcePr(row, PR);
      gh.snap.state = "MERGED";
      await w.poll();
      expect(issueNotes()).toEqual([]);
    });

    it("isn't lost when GitHub refuses the post: it's sent on a later try", async () => {
      gstore.link("acme/app#3", "r1");
      await w.announcePr(row, PR);
      gh.snap.state = "MERGED";
      gh.failPosts = 1;
      await w.poll();
      expect(issueNotes()).toEqual([]);
      minutes(5);
      await w.poll();
      expect(issueNotes()).toHaveLength(1);
    });

    it("doesn't depend on GitHub answering about the issue", async () => {
      gstore.link("acme/app#3", "r1");
      gh.issue = async () => {
        throw new Error("HTTP 502");
      };
      await w.announcePr(row, PR);
      gh.snap.state = "MERGED";
      await w.poll();
      expect(issueNotes()).toHaveLength(1);
    });

    it("a conversation with no linked issue posts nothing", async () => {
      await w.announcePr(row, PR);
      gh.snap.state = "MERGED";
      await w.poll();
      expect(issueNotes()).toEqual([]);
    });
  });

  it("pause stops automatic turns; stop pauses too", async () => {
    await w.announcePr(row, PR);
    expect(await w.command(row, "pause")).toContain("Paused");
    gh.snap.findings = [finding()];
    await w.poll();
    expect(runs.autos).toHaveLength(0);
    expect(slack.updates.at(-1)!.text).toContain("Auto-fix paused");
    await w.command(row, "resume");
    w.pause("r1");
    await w.poll();
    expect(runs.autos).toHaveLength(0);
  });

  it("rerun and ready commands act on GitHub; other words aren't commands", async () => {
    await w.announcePr(row, PR);
    gh.snap.checks = [{ name: "t", state: "FAILURE", url: "https://github.com/acme/app/actions/runs/4/job/2" }];
    expect(await w.command(row, "rerun")).toContain("Rerunning 1");
    expect(gh.reruns).toEqual([[4]]);
    gh.snap.isDraft = true;
    expect(await w.command(row, "Ready!")).toContain("Marked ready");
    expect(gh.readied).toEqual([PR]);
    expect(await w.command(row, "ready to go?")).toBeNull();
    expect(await w.command(row, "please pause the deploy")).toBeNull();
    const noPr = store.create({
      id: "r2",
      channel: "C1",
      threadTs: "200.1",
      requesterId: "U1",
      requesterName: "O",
      channelKind: "dm",
      channelName: null,
      permalink: null,
    });
    expect(await w.command(noPr, "pause")).toBeNull();
  });

  describe("buttons", () => {
    const press = (command: string, ts?: string, pr = 7, ref = `gh:r1:${pr}`): WidgetEvent => ({
      action: `gh_${command}` as WidgetEvent["action"],
      ref,
      channel: "C1",
      ...(ts ? { ts } : {}),
    });
    const cmds = () => slack.card().opts.widget?.buttons?.map((b) => b.action.slice(3));
    const withWidgets = () =>
      (w = new GithubWatcher({
        gh,
        gstore,
        store,
        runs,
        slack,
        settings: { bots: BOTS, maxRounds: 2, maxCiFixes: 2 },
        ownerId: () => "U1",
        now: () => now,
        log: () => {},
        widgets: () => true,
      }));
    beforeEach(withWidgets);

    it("the card names the reply commands and carries buttons that follow its state", async () => {
      await w.announcePr(row, PR);
      const first = slack.posts[0]!;
      expect(first.opts.footer).toBe(CARD_FOOTER);
      expect(first.opts.footer).toMatch(/`pause`, `resume`, `rerun` or `ready`/);
      expect(first.opts.widget).toEqual({
        buttons: [{ action: "gh_pause", label: "⏸️ Pause auto-fix", ref: "gh:r1:7" }],
        links: [{ label: "Open on GitHub ↗", url: PR }],
      });
      // Red CI, after the automatic rerun: Rerun is offered.
      gh.snap.ci = "FAILURE";
      gh.snap.checks = [{ name: "t", state: "FAILURE", url: "https://github.com/acme/app/actions/runs/4/job/2" }];
      await w.poll();
      expect(cmds()).toEqual(["rerun", "pause"]);
      // Green draft: Mark ready.
      gh.snap.ci = "SUCCESS";
      gh.snap.checks = [{ name: "t", state: "SUCCESS", url: null }];
      gh.snap.isDraft = true;
      await w.poll();
      expect(cmds()).toEqual(["ready", "pause"]);
      // Working on review comments: only Pause.
      gh.snap.findings = [finding()];
      await w.poll();
      expect(cmds()).toEqual(["pause"]);
      // Merged: no buttons, no footer.
      idle();
      gh.snap.state = "MERGED";
      await w.poll();
      expect(slack.card().opts).toEqual({ footer: undefined, widget: undefined });
    });

    it("without the relay's widgets, the card keeps its footer and has no buttons", async () => {
      w = make();
      await w.announcePr(row, PR);
      expect(slack.posts[0]!.opts.footer).toBe(CARD_FOOTER);
      expect(slack.posts[0]!.opts.widget).toBeUndefined();
    });

    it("a typed command redraws the card, so its buttons match", async () => {
      await w.announcePr(row, PR);
      await w.poll();
      await w.command(row, "pause");
      expect(slack.card().text).toContain("Auto-fix paused");
      expect(cmds()).toEqual(["resume"]);
      await w.command(row, "resume");
      expect(cmds()).toEqual(["pause"]);
    });

    it("doesn't edit the card when nothing on it changed", async () => {
      await w.announcePr(row, PR);
      await w.poll();
      await w.poll();
      expect(slack.updates).toHaveLength(0);
    });

    it("a press on the card runs the command, redraws it, and answers in the thread", async () => {
      await w.announcePr(row, PR);
      await w.poll();
      await w.onAction(press("pause", slack.posts[0]!.ts));
      expect(gstore.watch("r1")!.paused).toBe(1);
      expect(cmds()).toEqual(["resume"]);
      expect(slack.posts.at(-1)!).toMatchObject({ threadTs: "100.1", text: ghLines.paused });
      // Mark ready on a draft goes to GitHub, and the card drops "draft" at once.
      gh.snap.isDraft = true;
      await w.onAction(press("ready", slack.posts[0]!.ts));
      expect(gh.readied).toEqual([PR]);
      expect(slack.card().text).not.toContain("draft");
    });

    it("a double click acts once", async () => {
      await w.announcePr(row, PR);
      gh.snap.isDraft = true;
      await Promise.all([w.onAction(press("ready", slack.posts[0]!.ts)), w.onAction(press("ready", slack.posts[0]!.ts))]);
      expect(gh.readied).toEqual([PR]);
      expect(slack.posts.at(-1)!.text).toBe(ghLines.alreadyReady);
    });

    it("a press on a ping replaces its buttons with what happened", async () => {
      await w.announcePr(row, PR);
      for (let i = 0; i < 2; i++) {
        gh.snap.findings.push(finding());
        await w.poll();
        idle();
      }
      gh.snap.findings.push(finding());
      await w.poll();
      const ping = slack.posts.find((p) => p.text.includes("keep finding things"))!;
      expect(ping.opts.widget?.buttons?.map((b) => b.action)).toEqual(["gh_resume"]);
      const before = slack.posts.length;
      await w.onAction(press("resume", ping.ts));
      const edited = slack.updates.find((u) => u.ts === ping.ts)!;
      expect(edited.text).toBe(`${ping.text}\n→ ${ghLines.resumed(2)}`);
      expect(edited.opts.widget).toBeUndefined();
      expect(slack.posts).toHaveLength(before); // shown on the ping, not posted again
    });

    it("the ready ping offers Mark ready only on a draft", async () => {
      await w.announcePr(row, PR);
      gh.snap.ci = "SUCCESS";
      gh.snap.isDraft = true;
      minutes(25);
      await w.poll();
      const ready = slack.posts.find((p) => p.text.includes("ready for you"))!;
      expect(ready.opts.widget?.buttons?.map((b) => b.action)).toEqual(["gh_ready"]);
    });

    it("a button for a PR the conversation no longer watches, or a merged one, does nothing", async () => {
      await w.announcePr(row, PR);
      await w.poll();
      await w.onAction(press("pause", slack.posts[0]!.ts, 6));
      expect(slack.posts.at(-1)!.text).toBe(ghLines.buttonStale);
      expect(gstore.watch("r1")!.paused).toBe(0);
      gh.snap.state = "MERGED";
      await w.poll();
      await w.onAction(press("rerun", "s9"));
      expect(slack.posts.at(-1)!.text).toBe(ghLines.buttonStale);
      expect(gh.reruns).toEqual([]);
    });

    it("ignores a press on someone else's conversation, an unknown one, or a forged ref", async () => {
      await w.announcePr(row, PR);
      store.create({
        id: "theirs",
        channel: "C1",
        threadTs: "300.1",
        requesterId: "U9",
        requesterName: "B",
        channelKind: "channel",
        channelName: null,
        permalink: null,
      });
      const before = slack.posts.length;
      await w.onAction(press("pause", undefined, 7, "gh:theirs:7"));
      await w.onAction(press("pause", undefined, 7, "gh:nope:7"));
      await w.onAction(press("pause", undefined, 7, "jira:r1"));
      await w.onAction({ ...press("pause"), channel: "C2" });
      await w.onAction({ ...press("deploy") });
      expect(slack.posts).toHaveLength(before);
      expect(gstore.watch("r1")!.paused).toBe(0);
    });

    it("someone else's PR gets no buttons, not even the link", async () => {
      gh.snap.author = "someone-else";
      await w.announcePr(row, PR);
      expect(slack.posts[0]!.opts).toEqual({ footer: undefined, widget: undefined, broadcast: false });
    });

    it("a pause pressed while a poll reads GitHub isn't undone by that poll", async () => {
      await w.announcePr(row, PR);
      gh.snap.findings = [finding()];
      gh.duringPr = async () => void (await w.command(row, "pause"));
      await w.poll();
      expect(runs.autos).toHaveLength(0);
      expect(gstore.watch("r1")!.paused).toBe(1);
      expect(cmds()).toEqual(["resume"]);
    });

    it("a card from before buttons existed gains them on the next poll, once", async () => {
      await w.announcePr(row, PR);
      gstore.updateWatch("r1", { cardKey: null });
      await w.poll();
      expect(slack.updates).toHaveLength(1);
      expect(slack.updates[0]!.opts.widget?.buttons?.map((b) => b.action)).toEqual(["gh_pause"]);
      await w.poll();
      expect(slack.updates).toHaveLength(1);
    });

    it("Retry runs a failed fix again, and only a failed one", async () => {
      await w.announcePr(row, PR);
      await w.poll();
      await w.onAction(press("retry", slack.posts[0]!.ts));
      expect(slack.posts.at(-1)!.text).toBe(ghLines.nothingToRetry);
      expect(runs.retried).toEqual([]);
      store.update("r1", { status: "failed" });
      gstore.updateWatch("r1", { stuck: "failed" });
      await w.poll();
      expect(cmds()).toEqual(["retry", "resume"]);
      await w.onAction(press("retry", slack.posts[0]!.ts));
      expect(slack.posts.at(-1)!.text).toBe(ghLines.retrying);
      expect(runs.retried).toEqual(["r1"]);
    });

    it("routes only gh_ actions here", () => {
      expect(GithubWatcher.handles("gh_pause")).toBe(true);
      expect(GithubWatcher.handles("jira_approve")).toBe(false);
    });
  });

  it("the owner writing in the thread makes a quiet turn's reply theirs", async () => {
    await w.announcePr(row, PR);
    gh.snap.findings = [finding()];
    await w.poll();
    expect(w.isQuiet("r1")).toBe(true);
    w.ownerJoined("r1");
    expect(w.isQuiet("r1")).toBe(false);
  });

  it("posts the agent's replies itself, masked and marked, and resolves only fixed threads", async () => {
    await w.announcePr(row, PR);
    const fixed = finding();
    const kept = finding();
    gh.snap.findings = [fixed, kept];
    await w.poll();
    expect(runs.autos[0]!.prompt).toContain("github-pr-support");
    await w.afterReply(store.get("r1")!, {
      reply: "done",
      result: {
        status: "done",
        findings: [
          { url: fixed.url, outcome: "fixed", reply: "Fixed in abc123; mailed ops@example.com" },
          { url: kept.url, outcome: "pushed_back", reason: "style only", reply: `Leaving it: ghp_${"z".repeat(36)}` },
          { url: `${PR}#pullrequestreview-5`, outcome: "fixed", reply: "Moved the import." },
        ],
      },
    });
    expect(gh.replies).toHaveLength(1); // the one with a token in it isn't posted
    expect(gh.replies[0]).toEqual({ commentId: fixed.commentId, body: expect.stringContaining("[email]") });
    expect(gh.resolved).toEqual([fixed.threadId]);
    // A link this turn wasn't given (review 5) is ignored: nothing posted, nothing counted.
    expect(gh.posted).toEqual([]);
    expect(gstore.scorecard(0)).toEqual([{ bot: "coderabbitai", fixed: 1, pushedBack: 1 }]);
  });

  it("tries a ping again when Slack didn't take it", async () => {
    await w.announcePr(row, PR);
    gh.snap.changesRequested = [{ id: 9, author: "maria", url: null }];
    const post = slack.post.bind(slack);
    slack.post = async () => undefined;
    await w.poll();
    slack.post = post;
    await w.poll();
    expect(slack.posts.filter((p) => p.text.includes("maria asked for changes"))).toHaveLength(1);
  });

  it("says once when a CI fix turn changed nothing", async () => {
    await w.announcePr(row, PR);
    gh.snap.ci = "FAILURE";
    gh.snap.checks = [{ name: "test", state: "FAILURE", url: null }];
    await w.poll();
    minutes(4);
    await w.poll();
    expect(runs.autos).toHaveLength(1);
    await w.afterReply(store.get("r1")!, {
      reply: "Flaky: the date test depends on the timezone.",
      result: { status: "done", summary: "Flaky date test, not this change." },
    });
    idle();
    await w.poll();
    await w.poll();
    const said = slack.posts.filter((p) => p.text.includes("I didn't change anything"));
    expect(said).toHaveLength(1);
    expect(said[0]!.text).toContain("Flaky date test");
  });

  it("says once when CI only has cancelled or timed-out jobs after a rerun", async () => {
    await w.announcePr(row, PR);
    gh.snap.ci = "FAILURE";
    gh.snap.checks = [{ name: "e2e", state: "TIMED_OUT", url: "https://github.com/acme/app/actions/runs/3/job/1" }];
    await w.poll();
    minutes(4);
    await w.poll();
    await w.poll();
    expect(runs.autos).toHaveLength(0);
    expect(slack.posts.filter((p) => p.text.includes("didn't finish"))).toHaveLength(1);
  });

  it("goes straight to another fix (no rerun) when the agent's own fix is still red", async () => {
    await w.announcePr(row, PR);
    gh.snap.ci = "FAILURE";
    gh.snap.checks = [{ name: "test", state: "FAILURE", url: "https://github.com/acme/app/actions/runs/9/job/1" }];
    await w.poll();
    minutes(4);
    await w.poll();
    expect(runs.autos).toHaveLength(1);
    gh.snap.headSha = "h2"; // the agent's fix, still red
    await w.afterReply(store.get("r1")!, { reply: "fixed", result: { status: "done" } });
    idle();
    await w.poll();
    expect(gh.reruns).toEqual([[9]]); // only the first rerun
    expect(runs.autos).toHaveLength(2);
  });

  it("reruns first when someone else pushed after a CI fix", async () => {
    await w.announcePr(row, PR);
    gh.snap.ci = "FAILURE";
    gh.snap.checks = [{ name: "test", state: "FAILURE", url: "https://github.com/acme/app/actions/runs/9/job/1" }];
    await w.poll();
    minutes(4);
    await w.poll();
    gh.snap.headSha = "h2";
    await w.afterReply(store.get("r1")!, { reply: "fixed", result: { status: "done" } });
    idle();
    gh.snap.headSha = "h3"; // the owner's own push, red again
    gh.snap.checks = [{ name: "test", state: "FAILURE", url: "https://github.com/acme/app/actions/runs/14/job/1" }];
    await w.poll();
    expect(gh.reruns).toEqual([[9], [14]]);
    expect(runs.autos).toHaveLength(1);
  });

  it("doesn't rerun a failed review turn by itself; resume hands its findings to a fresh one", async () => {
    await w.announcePr(row, PR);
    gh.snap.findings = [finding()];
    await w.poll();
    await w.afterReply(store.get("r1")!, { reply: "API Error", result: null });
    expect(w.isQuiet("r1")).toBe(true); // kept, so `retry` reruns it quietly
    expect(gstore.watch("r1")).toMatchObject({ stuck: "failed", rounds: 0 });
    idle();
    await w.poll();
    await w.poll();
    expect(runs.autos).toHaveLength(1);
    expect(await w.command(store.get("r1")!, "resume")).toContain("Back on");
    await w.poll();
    expect(runs.autos).toHaveLength(2);
    expect(runs.autos[1]!.prompt).toContain("AI reviewers left comments");
  });

  it("a retried review turn that succeeds posts its replies and clears the stop", async () => {
    await w.announcePr(row, PR);
    const f = finding();
    gh.snap.findings = [f];
    await w.poll();
    await w.afterReply(store.get("r1")!, { reply: "API Error", result: null });
    // `retry` reruns the same prompt; the origin is still there, so it ends here again.
    await w.afterReply(store.get("r1")!, { reply: "ok", result: { status: "done", findings: [{ url: f.url, outcome: "fixed", reply: "Fixed." }] } });
    expect(gh.replies).toHaveLength(1);
    expect(gstore.watch("r1")!.stuck).toBeNull();
  });

  it("gives a failed review turn's budget back once, however often its retry fails; a retry that works uses it again", async () => {
    await w.announcePr(row, PR);
    gstore.updateWatch("r1", { rounds: 1 }); // a round used earlier
    const f = finding();
    gh.snap.findings = [f];
    await w.poll();
    const rounds = [gstore.watch("r1")!.rounds];
    await w.afterReply(store.get("r1")!, { reply: "API Error", result: null });
    rounds.push(gstore.watch("r1")!.rounds);
    // `retry` fails too: the earlier round stays used.
    await w.afterReply(store.get("r1")!, { reply: "API Error", result: null });
    rounds.push(gstore.watch("r1")!.rounds);
    expect(gstore.seen(`finding:${f.commentId}`)).toBe(false);
    // Then `retry` works.
    await w.afterReply(store.get("r1")!, { reply: "ok", result: { status: "done", findings: [{ url: f.url, outcome: "fixed", reply: "Fixed." }] } });
    rounds.push(gstore.watch("r1")!.rounds);
    expect(rounds).toEqual([2, 1, 1, 2]);
    expect(gstore.watch("r1")!.stuck).toBeNull();
  });

  it("marks findings the agent didn't answer in the ready ping", async () => {
    await w.announcePr(row, PR);
    const a = finding();
    const b = finding();
    gh.snap.findings = [a, b];
    await w.poll();
    await w.afterReply(store.get("r1")!, { reply: "done", result: { status: "done", findings: [{ url: a.url, outcome: "pushed_back", reason: "wrong" }] } });
    idle();
    gh.snap.ci = "SUCCESS";
    minutes(25);
    await w.poll();
    const ready = slack.posts.find((p) => p.text.includes("ready for you"))!.text;
    expect(ready).toContain("except 1 the agent didn't answer");
    expect(ready.indexOf("(not answered)")).toBeLessThan(ready.indexOf(": wrong"));
  });

  it("doesn't say ready while a review body is unhandled, and says it again only after something new", async () => {
    await w.announcePr(row, PR);
    gh.snap.ci = "SUCCESS";
    gh.snap.botReviews = [{ id: 1, bot: "coderabbitai", state: "COMMENTED", body: "", commit: "h1" }];
    minutes(4);
    await w.poll();
    expect(slack.posts.filter((p) => p.text.includes("ready for you"))).toHaveLength(1);
    // A new commit with nothing new: no second ping.
    gh.snap.headSha = "h2";
    gh.snap.botReviews.push({ id: 2, bot: "coderabbitai", state: "COMMENTED", body: "", commit: "h2" });
    minutes(4);
    await w.poll();
    await w.poll();
    expect(slack.posts.filter((p) => p.text.includes("ready for you"))).toHaveLength(1);
    // New findings, fixed: ready again.
    gh.snap.findings = [finding()];
    await w.poll();
    idle();
    gh.snap.findings[0]!.resolved = true;
    minutes(4);
    await w.poll();
    expect(slack.posts.filter((p) => p.text.includes("ready for you"))).toHaveLength(2);
  });

  it("tells a draft PR's owner how to mark it ready", async () => {
    await w.announcePr(row, PR);
    gh.snap.ci = "SUCCESS";
    gh.snap.isDraft = true;
    minutes(11);
    await w.poll();
    expect(slack.posts.find((p) => p.text.includes("ready for you"))!.text).toContain("still a draft");
  });

  it("says ready after a person's change request was settled", async () => {
    await w.announcePr(row, PR);
    gh.snap.ci = "SUCCESS";
    gh.snap.changesRequested = [{ id: 9, author: "maria", url: null }];
    gh.snap.changesPending = true;
    minutes(11);
    await w.poll();
    expect(slack.posts.filter((p) => p.text.includes("ready for you"))).toHaveLength(0);
    gh.snap.changesPending = false; // maria approved later
    await w.poll();
    expect(slack.posts.filter((p) => p.text.includes("ready for you"))).toHaveLength(1);
  });

  it("still posts the thread replies when the owner joined during the automatic turn", async () => {
    await w.announcePr(row, PR);
    const f = finding();
    gh.snap.findings = [f];
    await w.poll();
    w.ownerJoined("r1");
    expect(w.isQuiet("r1")).toBe(false);
    await w.afterReply(store.get("r1")!, { reply: "done", result: { status: "done", findings: [{ url: f.url, outcome: "fixed", reply: "Fixed." }] } });
    expect(gh.replies).toHaveLength(1);
    expect(gh.resolved).toEqual([f.threadId]);
  });

  it("leaves red CI on an already-open PR alone, silently", async () => {
    gh.snap.ci = "FAILURE";
    gh.snap.checks = [{ name: "test", state: "FAILURE", url: null }];
    await w.poll();
    minutes(5);
    await w.poll();
    await w.poll();
    expect(runs.autos).toHaveLength(0);
    expect(slack.posts).toHaveLength(0);
  });

  it("doesn't ping twice when a CI fix turn failed (the failure already tagged the owner)", async () => {
    await w.announcePr(row, PR);
    gh.snap.ci = "FAILURE";
    gh.snap.checks = [{ name: "test", state: "FAILURE", url: null }];
    await w.poll();
    minutes(4);
    await w.poll();
    await w.afterReply(store.get("r1")!, { reply: "I couldn't run the tests.", result: { status: "failed" } });
    idle();
    await w.poll();
    expect(slack.posts.filter((p) => p.text.includes("didn't change anything"))).toHaveLength(0);
  });

  it("handles a nitpick-only review body as minor", async () => {
    await w.announcePr(row, PR);
    gh.snap.botReviews = [{ id: 56, bot: "coderabbitai", state: "COMMENTED", body: "🧹 Nitpick comments (2)", commit: "h1" }];
    await w.poll();
    expect(runs.autos).toHaveLength(1);
    expect(gstore.watch("r1")).toMatchObject({ rounds: 0, polish: 1 });
  });

  it("says ready on a repo with no CI", async () => {
    await w.announcePr(row, PR);
    gh.snap.ci = null;
    minutes(11);
    await w.poll();
    expect(slack.posts.filter((p) => p.text.includes("ready for you"))).toHaveLength(1);
  });

  it("doesn't ping twice when a CI turn crashed without a result", async () => {
    await w.announcePr(row, PR);
    gh.snap.ci = "FAILURE";
    gh.snap.checks = [{ name: "test", state: "FAILURE", url: null }];
    await w.poll();
    minutes(4);
    await w.poll();
    await w.afterReply(store.get("r1")!, { reply: "API Error: overloaded", result: null });
    idle();
    await w.poll();
    expect(slack.posts.filter((p) => p.text.includes("didn't change anything"))).toHaveLength(0);
  });

  it("lists people's open threads in the ready ping, and says when the list is cut", async () => {
    await w.announcePr(row, PR);
    gh.snap.ci = "SUCCESS";
    gh.snap.humanThreads = Array.from({ length: 6 }, (_, i) => ({ url: `${PR}#discussion_r9${i}`, author: "maria", path: "a.ts" }));
    minutes(11);
    await w.poll();
    const ready = slack.posts.find((p) => p.text.includes("ready for you"))!.text;
    expect(ready).toContain("maria on a.ts> (a person)");
    expect(ready).toContain("…and 1 more");
  });

  it("reruns a flaky failure after a review-fix push, even after an earlier CI fix", async () => {
    await w.announcePr(row, PR);
    gh.snap.ci = "FAILURE";
    gh.snap.checks = [{ name: "test", state: "FAILURE", url: "https://github.com/acme/app/actions/runs/9/job/1" }];
    await w.poll();
    minutes(4);
    await w.poll(); // CI fix turn
    idle();
    gh.snap.ci = "SUCCESS";
    gh.snap.headSha = "h2";
    gh.snap.findings = [finding()];
    await w.poll(); // review turn, which pushes h3
    idle();
    gh.snap.headSha = "h3";
    gh.snap.ci = "FAILURE";
    gh.snap.checks = [{ name: "test", state: "FAILURE", url: "https://github.com/acme/app/actions/runs/12/job/1" }];
    await w.poll();
    expect(gh.reruns).toEqual([[9], [12]]);
    expect(runs.autos).toHaveLength(2);
  });

  it("keeps a GitHub post that failed and sends it later; gives up after 6 hours and tags the owner", async () => {
    w = make(["acme/app"]);
    const c = {
      id: 501,
      kind: "issue" as const,
      author: "owner-gh",
      authorType: "User",
      body: "/cook hi",
      url: "https://github.com/acme/app/issues/3#issuecomment-501",
      repo: "acme/app",
      number: 3,
      onPr: false,
      createdAt: now,
      updatedAt: now,
      nodeId: "IC_501",
    };
    gh.comments_ = [c];
    await w.poll();
    // The answer replaces the "working on it" comment: that edit is what fails here.
    gh.failEdits = 1;
    await w.afterReply(store.get("new1")!, { reply: "Answer one", result: { status: "answered" } });
    expect(gh.edits).toHaveLength(0);
    await w.poll(); // backing off: not yet
    expect(gh.edits).toHaveLength(0);
    minutes(2);
    await w.poll();
    expect(gh.edits.map((x) => x.body)).toEqual([expect.stringContaining("Answer one")]);

    gh.failEdits = 99;
    store.update("new1", { status: "done" });
    gh.comments_.push({ ...c, id: 502, body: "/cook again" });
    await w.poll();
    await w.afterReply(store.get("new1")!, { reply: "Answer two", result: { status: "answered" } });
    for (let i = 0; i < 5; i++) {
      minutes(61);
      await w.poll();
    }
    expect(slack.posts.filter((x) => x.text.includes("couldn't post my answer"))).toHaveLength(0); // still trying
    minutes(120);
    await w.poll();
    const told = slack.posts.filter((x) => x.text.includes("couldn't post my answer"));
    expect(told).toHaveLength(1);
    expect(told[0]!.text).toContain("<@U1>");
  });

  it("finishes the polish budget without blocking ready on a nitpick review body", async () => {
    await w.announcePr(row, PR);
    gstore.updateWatch("r1", { polish: 2 });
    gh.snap.ci = "SUCCESS";
    gh.snap.botReviews = [{ id: 57, bot: "coderabbitai", state: "COMMENTED", body: "🧹 Nitpick comments (4)", commit: "h1" }];
    minutes(4);
    await w.poll();
    expect(runs.autos).toHaveLength(0);
    expect(slack.posts.filter((x) => x.text.includes("ready for you"))).toHaveLength(1);
  });

  it("posts a finding's reply once even when resolving its thread fails", async () => {
    await w.announcePr(row, PR);
    const f = finding();
    gh.snap.findings = [f];
    await w.poll();
    gh.failResolves = 1;
    await w.afterReply(store.get("r1")!, { reply: "done", result: { status: "done", findings: [{ url: f.url, outcome: "fixed", reply: "Fixed." }] } });
    expect(gh.replies).toHaveLength(1);
    expect(gh.resolved).toEqual([]);
    minutes(2);
    await w.poll();
    expect(gh.replies).toHaveLength(1);
    expect(gh.resolved).toEqual([f.threadId]);
  });

  it("doesn't post a finding's reply again when its thread is gone by the time the resolve is retried", async () => {
    await w.announcePr(row, PR);
    const f = finding();
    gh.snap.findings = [f];
    await w.poll();
    gh.failResolves = 1;
    await w.afterReply(store.get("r1")!, { reply: "done", result: { status: "done", findings: [{ url: f.url, outcome: "fixed", reply: "Fixed." }] } });
    expect(gh.replies).toHaveLength(1);
    gh.snap.findings = []; // no longer in the PR's last 100 review threads
    for (let i = 0; i < 3; i++) {
      minutes(61);
      await w.poll();
    }
    expect(gh.replies).toHaveLength(1);
    expect(gh.posted).toEqual([]);
  });

  it("keeps a post it gave up on until the owner has been told", async () => {
    const c = {
      id: 503,
      kind: "issue" as const,
      author: "owner-gh",
      authorType: "User",
      body: "/cook hi",
      url: "https://github.com/acme/app/issues/3#issuecomment-503",
      repo: "acme/app",
      number: 3,
      onPr: false,
      createdAt: now,
      updatedAt: now,
      nodeId: "IC_503",
    };
    gh.comments_ = [c];
    await w.poll();
    gh.failPosts = 99;
    gh.failEdits = 99;
    slack.refuse = (t) => t.includes("couldn't post my answer");
    await w.afterReply(store.get("new1")!, { reply: "Answer", result: { status: "answered" } });
    for (let i = 0; i < 7; i++) {
      minutes(61);
      await w.poll();
    }
    const told = () => slack.posts.filter((x) => x.text.includes("couldn't post my answer"));
    expect(told()).toHaveLength(0); // given up, but Slack didn't take the ping
    slack.refuse = () => false;
    minutes(2);
    await w.poll();
    minutes(2);
    await w.poll();
    expect(told()).toHaveLength(1);
  });

  it("drops a post it gave up on after a day of Slack refusing the ping", async () => {
    const c = {
      id: 504,
      kind: "issue" as const,
      author: "owner-gh",
      authorType: "User",
      body: "/cook hi",
      url: "https://github.com/acme/app/issues/3#issuecomment-504",
      repo: "acme/app",
      number: 3,
      onPr: false,
      createdAt: now,
      updatedAt: now,
      nodeId: "IC_504",
    };
    gh.comments_ = [c];
    await w.poll();
    gh.failPosts = 999;
    gh.failEdits = 999;
    slack.refuse = (t) => t.includes("couldn't post my answer");
    await w.afterReply(store.get("new1")!, { reply: "Answer", result: { status: "answered" } });
    for (let i = 0; i < 32; i++) {
      minutes(61);
      await w.poll();
    }
    const tries = gh.failPosts + gh.failEdits;
    minutes(61);
    await w.poll();
    expect(gh.failPosts + gh.failEdits).toBe(tries); // nothing left to post
  });

  it("answers review-body findings it was given with a PR comment", async () => {
    await w.announcePr(row, PR);
    gh.snap.botReviews = [{ id: 55, bot: "coderabbitai", state: "COMMENTED", body: "⚠️ Outside diff range comments (1)", commit: "h1" }];
    await w.poll();
    await w.afterReply(store.get("r1")!, {
      reply: "done",
      result: { status: "done", findings: [{ url: `${PR}#pullrequestreview-55`, outcome: "fixed", reply: "Moved the import." }] },
    });
    expect(gh.posted).toEqual([{ repo: "acme/app", number: 7, body: expect.stringContaining("Moved the import.") }]);
  });

  it("doesn't say ready while a review turn failed or the agent is waiting on the owner", async () => {
    await w.announcePr(row, PR);
    gh.snap.ci = "SUCCESS";
    store.update("r1", { status: "needs_input" });
    minutes(11);
    await w.poll();
    expect(slack.posts.filter((p) => p.text.includes("ready for you"))).toHaveLength(0);
    gstore.updateWatch("r1", { stuck: "failed" });
    store.update("r1", { status: "done" });
    await w.poll();
    expect(slack.posts.filter((p) => p.text.includes("ready for you"))).toHaveLength(0);
    gstore.updateWatch("r1", { stuck: null });
    await w.poll();
    expect(slack.posts.filter((p) => p.text.includes("ready for you"))).toHaveLength(1);
  });

  it("after a failed review turn: no extra ping, a card line, every automatic fix waits, and the budget given back to match", async () => {
    await w.announcePr(row, PR);
    gh.snap.findings = [finding({ severity: "minor" })];
    await w.poll();
    expect(gstore.watch("r1")).toMatchObject({ polish: 1, rounds: 0 });
    await w.afterReply(store.get("r1")!, { reply: "API Error", result: null });
    expect(gstore.watch("r1")).toMatchObject({ polish: 0, rounds: 0, stuck: "failed" });
    expect(slack.posts.filter((p) => p.text.includes("review fix"))).toHaveLength(0); // the supervisor posts the failure itself
    idle();
    gh.snap.ci = "FAILURE";
    gh.snap.checks = [{ name: "test", state: "FAILURE", url: null }];
    await w.poll();
    minutes(4);
    await w.poll();
    expect(runs.autos.map((a) => a.prompt.split(" ")[0])).toEqual(["AI"]); // CI waits too
    expect(slack.updates.at(-1)!.text).toContain("last review fix failed");
    expect(gh.reruns).toEqual([]);
  });

  it("after a failed review turn, the owner writing in Slack lets a fresh turn take its findings", async () => {
    await w.announcePr(row, PR);
    gh.snap.findings = [finding()];
    await w.poll();
    await w.afterReply(store.get("r1")!, { reply: "API Error", result: null });
    idle();
    w.ownerJoined("r1"); // the owner asks "what happened?"
    expect(gstore.watch("r1")!.stuck).toBeNull();
    await w.poll();
    expect(runs.autos).toHaveLength(2);
  });

  it("doesn't start automatic turns while the agent waits on the owner", async () => {
    await w.announcePr(row, PR);
    store.update("r1", { status: "needs_input" });
    gh.snap.findings = [finding()];
    await w.poll();
    expect(runs.autos).toHaveLength(0);
    store.update("r1", { status: "done" });
    await w.poll();
    expect(runs.autos).toHaveLength(1);
  });

  it("a review turn that can't reach the agent is handled like a failed one, nothing used or lost", async () => {
    await w.announcePr(row, PR);
    runs.failStart = true;
    gh.snap.findings = [finding()];
    await w.poll();
    // The supervisor's failure path tells the watcher (as Supervisor.#fail does for a quiet turn).
    await w.afterReply(store.get("r1")!, { reply: "T3 refused", result: null });
    expect(gstore.watch("r1")).toMatchObject({ rounds: 0, stuck: "failed" });
    runs.failStart = false;
    idle();
    expect(await w.command(store.get("r1")!, "resume")).toContain("Back on");
    await w.poll();
    expect(runs.autos).toHaveLength(2); // the same finding, handed out again
  });

  it("resume after a review turn that couldn't reach the agent drops its unsent prompt, so fixes really are back on", async () => {
    await w.announcePr(row, PR);
    runs.failStart = true;
    gh.snap.findings = [finding()];
    await w.poll();
    await w.afterReply(store.get("r1")!, { reply: "T3 refused", result: null });
    runs.failStart = false;
    // Still failed (nobody retried), holding the review prompt for `retry`.
    expect(store.get("r1")!.pendingPrompt).toBeTruthy();
    expect(await w.command(store.get("r1")!, "resume")).toContain("Back on");
    expect(store.get("r1")!.pendingPrompt).toBeNull();
    await w.poll();
    expect(runs.autos).toHaveLength(2);
  });

  it("leaves the owner's prompt that never reached the agent alone: no automatic turn tried until it's retried or the owner writes", async () => {
    await w.announcePr(row, PR);
    // The owner's follow-up couldn't be sent; the supervisor kept it for `retry`.
    store.update("r1", { status: "failed", pendingPrompt: "Also fix the footer." });
    gh.snap.findings = [finding()];
    await w.poll();
    await w.poll();
    // Not even asked: no booking to roll back, every poll.
    expect(runs.autoAsks).toBe(0);
    expect(store.get("r1")!.pendingPrompt).toBe("Also fix the footer.");
    // `retry` sent it and that turn ended: fixes carry on.
    store.update("r1", { status: "done", pendingPrompt: null });
    await w.poll();
    expect(runs.autos).toHaveLength(1);
  });

  it("a CI turn that couldn't reach the agent doesn't hold every later automatic fix", async () => {
    await w.announcePr(row, PR);
    gh.snap.ci = "FAILURE";
    gh.snap.checks = [{ name: "test", state: "FAILURE", url: null }];
    runs.failStart = true;
    await w.poll();
    minutes(4);
    await w.poll();
    expect(runs.autos).toHaveLength(1);
    await w.afterReply(store.get("r1")!, { reply: "T3 refused", result: null });
    runs.failStart = false;
    // The CI turn's origin is gone, and its prompt is still on the failed row.
    expect(gstore.origin("r1")).toBeUndefined();
    expect(store.get("r1")!.pendingPrompt).toBeTruthy();
    gh.snap.ci = "SUCCESS";
    gh.snap.checks = [{ name: "test", state: "SUCCESS", url: null }];
    gh.snap.findings = [finding()];
    await w.poll();
    expect(runs.autos).toHaveLength(2);
  });

  it("a review turn that asks the owner something stays attached: the answer's turn posts the outcomes", async () => {
    await w.announcePr(row, PR);
    const f = finding();
    gh.snap.findings = [f];
    await w.poll();
    await w.afterReply(store.get("r1")!, { reply: "Should the retry be 3 or 5?", result: { status: "needs_input" } });
    store.update("r1", { status: "needs_input" });
    w.ownerJoined("r1"); // the owner answers in Slack
    expect(w.isQuiet("r1")).toBe(false); // their answer's reply is posted for them
    store.update("r1", { status: "running" });
    await w.afterReply(store.get("r1")!, {
      reply: "Used 3.",
      result: { status: "done", findings: [{ url: f.url, outcome: "fixed", reply: "Now 3 retries." }] },
    });
    expect(gh.replies).toEqual([{ commentId: f.commentId, body: expect.stringContaining("Now 3 retries.") }]);
  });

  it("a review turn that asked something, whose answer's turn fails, doesn't reply to the same findings again", async () => {
    await w.announcePr(row, PR);
    const f1 = finding();
    const f2 = finding();
    gh.snap.findings = [f1, f2];
    await w.poll();
    // f1 answered now; a question about f2.
    await w.afterReply(store.get("r1")!, {
      reply: "Fixed one. For the other: 3 retries or 5?",
      result: { status: "needs_input", findings: [{ url: f1.url, outcome: "fixed", reply: "Fixed." }] },
    });
    expect(gh.replies.map((r) => r.commentId)).toEqual([f1.commentId]);
    store.update("r1", { status: "needs_input" });
    w.ownerJoined("r1");
    store.update("r1", { status: "running" });
    // The answer's turn fails.
    await w.afterReply(store.get("r1")!, { reply: "T3 refused", result: null });
    store.update("r1", { status: "failed" });
    w.ownerJoined("r1"); // the owner moves on in Slack
    store.update("r1", { status: "done" });
    minutes(4);
    await w.poll();
    // Before: f1 was counted as not handled again, so the next turn got it and replied a second time.
    expect(runs.autos).toHaveLength(2);
    const next = runs.autos.at(-1)!.prompt;
    expect(next).toContain(f2.url);
    expect(next).not.toContain(f1.url);
  });

  it("the answer's turn replies to the findings still open, not again to one replied to before the question", async () => {
    await w.announcePr(row, PR);
    const f1 = finding();
    const f2 = finding();
    gh.snap.findings = [f1, f2];
    await w.poll();
    await w.afterReply(store.get("r1")!, {
      reply: "Fixed one. For the other: 3 retries or 5?",
      result: { status: "needs_input", findings: [{ url: f1.url, outcome: "fixed", reply: "Fixed." }] },
    });
    store.update("r1", { status: "needs_input" });
    w.ownerJoined("r1");
    store.update("r1", { status: "running" });
    // The agent lists every finding again in its final result.
    await w.afterReply(store.get("r1")!, {
      reply: "Used 3.",
      result: {
        status: "done",
        findings: [
          { url: f1.url, outcome: "fixed", reply: "Fixed." },
          { url: f2.url, outcome: "fixed", reply: "Now 3 retries." },
        ],
      },
    });
    expect(gh.replies.map((r) => r.commentId)).toEqual([f1.commentId, f2.commentId]);
  });

  it("a refused automatic turn leaves the origin of a turn whose end is still being handled", async () => {
    await w.announcePr(row, PR);
    const f1 = finding();
    gh.snap.findings = [f1];
    await w.poll();
    expect(runs.autos).toHaveLength(1);
    // The supervisor has marked the turn failed and refuses automatic turns until its afterReply ran.
    store.update("r1", { status: "failed" });
    runs.refuse = true;
    gh.snap.findings = [f1, finding()];
    minutes(4);
    await w.poll();
    runs.refuse = false;
    expect(runs.autos).toHaveLength(1);
    // Before: the refused turn's origin replaced it and was then cleared, so the late afterReply below
    // found nothing: f1 stayed handled and its round was never given back.
    expect(JSON.parse(gstore.origin("r1")!.items!)).toEqual([`finding:${f1.commentId}`]);
    await w.afterReply(store.get("r1")!, { reply: "T3 refused", result: null });
    expect(gstore.watch("r1")!.stuck).toBe("failed");
    expect(gstore.seen(`finding:${f1.commentId}`)).toBe(false);
  });

  it("doesn't say ready while automatic fixes are paused", async () => {
    await w.announcePr(row, PR);
    await w.command(row, "pause");
    gh.snap.ci = "SUCCESS";
    minutes(11);
    await w.poll();
    expect(slack.posts.filter((p) => p.text.includes("ready for you"))).toHaveLength(0);
  });

  it("a second PR in the conversation: the first card says it's no longer watched", async () => {
    await w.announcePr(row, PR);
    const firstCard = slack.posts[0]!.ts;
    gh.snap = snapOf({ url: "https://github.com/acme/app/pull/8", number: 8 });
    await w.announcePr(store.get("r1")!, "https://github.com/acme/app/pull/8");
    expect(slack.updates.find((u) => u.ts === firstCard)!.text).toContain("No longer watched");
  });

  describe("a kept origin waiting for retry", () => {
    let n = 600;
    // On an issue linked to the conversation that watches the PR (a /cook on the PR itself starts a fresh one).
    const cookOnIssue = (body = "/cook look at this") => {
      gstore.link("acme/app#3", "r1");
      const id = ++n;
      gh.comments_.push({
        id,
        kind: "issue",
        author: "owner-gh",
        authorType: "User",
        body,
        url: `https://github.com/acme/app/issues/3#issuecomment-${id}`,
        repo: "acme/app",
        number: 3,
        onPr: false,
        createdAt: now,
        updatedAt: now,
        nodeId: `IC_${id}`,
      });
    };

    it("a /cook after a failed review turn moves on from it: no dead Retry, and its findings go to a fresh turn", async () => {
      await w.announcePr(row, PR);
      gh.snap.findings = [finding()];
      await w.poll();
      store.update("r1", { status: "failed" });
      await w.afterReply(store.get("r1")!, { reply: "API Error", result: null });
      expect(gstore.watch("r1")!.stuck).toBe("failed");
      cookOnIssue();
      await w.poll();
      expect(runs.followUps).toHaveLength(1);
      expect(gstore.origin("r1")!.kind).toBe("trigger");
      expect(gstore.watch("r1")!.stuck).toBeNull(); // the card offers no Retry that would find nothing
      await w.afterReply(store.get("r1")!, { reply: "Here's what I found.", result: { status: "answered" } });
      expect(gh.postedNow.map((p) => p.body)).toEqual([expect.stringContaining("Here's what I found.")]);
      idle();
      await w.poll();
      expect(runs.autos).toHaveLength(2);
    });

    it("a failed /cook keeps its place: automatic turns wait until it's retried, the owner writes, or resume", async () => {
      await w.announcePr(row, PR);
      cookOnIssue();
      await w.poll();
      store.update("r1", { status: "failed" });
      await w.afterReply(store.get("r1")!, { reply: "API Error", result: null });
      gh.snap.findings = [finding()];
      await w.poll();
      expect(runs.autos).toHaveLength(0);
      expect(gstore.origin("r1")!.kind).toBe("trigger");
      // retry: the answer still goes to GitHub, then automatic fixes carry on.
      await w.afterReply(store.get("r1")!, { reply: "The answer.", result: { status: "answered" } });
      expect(gh.postedNow.map((p) => p.body)).toEqual([expect.stringContaining("The answer.")]);
      idle();
      await w.poll();
      expect(runs.autos).toHaveLength(1);

      // Another failed /cook, then the owner writes in Slack: it's dropped and fixes carry on.
      await w.afterReply(store.get("r1")!, { reply: "ok", result: { status: "done" } });
      idle();
      cookOnIssue("/cook and this");
      await w.poll();
      store.update("r1", { status: "failed" });
      await w.afterReply(store.get("r1")!, { reply: "API Error", result: null });
      gh.snap.findings.push(finding());
      w.ownerJoined("r1");
      await w.poll();
      expect(runs.autos).toHaveLength(2);

      // And a third, then `resume`.
      await w.afterReply(store.get("r1")!, { reply: "ok", result: { status: "done" } });
      idle();
      cookOnIssue("/cook one more");
      await w.poll();
      store.update("r1", { status: "failed" });
      await w.afterReply(store.get("r1")!, { reply: "API Error", result: null });
      gh.snap.findings.push(finding());
      expect(await w.command(store.get("r1")!, "resume")).toContain("Back on");
      await w.poll();
      expect(runs.autos).toHaveLength(3);
    });
  });

  it("watches a closed PR again when it's reopened, and the conversation hears its merge again", async () => {
    await w.announcePr(row, PR);
    gh.snap.state = "CLOSED";
    await w.poll();
    expect(gstore.watch("r1")!.state).toBe("CLOSED");
    store.update("r1", { prState: "CLOSED" }); // what the supervisor's PR check records
    await w.poll();
    const reads = gh.prReads;
    await w.poll();
    expect(gh.prReads).toBe(reads); // read again now and then, not every poll
    gh.snap.state = "OPEN";
    gh.snap.findings = [finding()];
    minutes(15);
    await w.poll();
    expect(gstore.watch("r1")!.state).toBe("OPEN");
    expect(store.get("r1")!.prState).toBe("OPEN");
    expect(store.openPrRequests().map((r) => r.id)).toEqual(["r1"]);
    expect(runs.autos).toHaveLength(1);
  });

  it("stops looking for a reopen a week after a PR closed, and never for a merged one", async () => {
    await w.announcePr(row, PR);
    gh.snap.state = "CLOSED";
    await w.poll();
    minutes(7 * 24 * 60 + 1);
    const reads = gh.prReads;
    await w.poll();
    expect(gh.prReads).toBe(reads);
    gstore.updateWatch("r1", { state: "MERGED" });
    minutes(60);
    await w.poll();
    expect(gh.prReads).toBe(reads);
  });

  it("with the round budget used up and CI red on the base branch, says each once", async () => {
    await w.announcePr(row, PR);
    gstore.updateWatch("r1", { rounds: 2 });
    gh.snap.findings = [finding()];
    gh.snap.ci = "FAILURE";
    gh.snap.checks = [{ name: "lint", state: "FAILURE", url: null }];
    gh.snap.baseFailing = ["lint"];
    for (let i = 0; i < 3; i++) await w.poll();
    expect(runs.autos).toHaveLength(0);
    expect(slack.posts.filter((p) => p.text.includes("keep finding things"))).toHaveLength(1);
    expect(slack.posts.filter((p) => p.text.includes("also fails on the base branch"))).toHaveLength(1);
    expect(gstore.watch("r1")!.stuck).toBe("rounds");
  });

  describe("review requests (GITHUB_AUTO_REVIEW)", () => {
    let logs: string[] = [];
    beforeEach(() => {
      logs = [];
    });
    const auto = (autoReviewPublic: string[] = []) =>
      new GithubWatcher({
        gh,
        gstore,
        store,
        runs,
        slack,
        settings: { bots: BOTS, autoReview: true, autoReviewPublic: new Set(autoReviewPublic), maxRounds: 2, maxCiFixes: 2 },
        ownerId: () => "U1",
        now: () => now,
        log: (msg) => logs.push(msg),
      });
    const req = (number: number, repo = "acme/api"): GhReviewRequest => ({ repo, number, title: `PR ${number}` });
    const prOf = (number: number, repo = "acme/api") => ({
      isPr: true,
      url: `https://github.com/${repo}/pull/${number}`,
      author: "teammate",
      title: `PR ${number}`,
    });

    it("is off unless turned on: notifications aren't read", async () => {
      gh.reviewRequests_ = [req(1)];
      await w.poll();
      await w.poll();
      expect(gh.reviewSince).toEqual([]);
      expect(runs.news).toHaveLength(0);
    });

    it("leaves the requests already there alone, then reviews each new one once, in the owner's DM", async () => {
      w = auto();
      gh.reviewRequests_ = [req(1)]; // backlog
      await w.poll();
      expect(gh.reviewSince).toEqual([null]);
      expect(runs.news).toHaveLength(0);
      gh.issueOver = prOf(2);
      gh.reviewRequests_ = [req(1), req(2)];
      minutes(1);
      await w.poll();
      expect(gh.reviewSince[1]).toBe(new Date(now - 2 * 60_000).toISOString());
      expect(runs.news).toHaveLength(1);
      expect(runs.news[0]!.channel).toBe("D1");
      // The DM thread's link is kept, so the admin page's "needs input" arrow opens it in Slack.
      expect(runs.news[0]!.permalink).toBe(`https://acme.slack.com/archives/D1/p${slack.posts.at(-1)!.ts}`);
      expect(slack.posts.at(-1)!.text).toContain("Your review was requested on <https://github.com/acme/api/pull/2|acme/api#2>");
      expect(runs.prompts[0]).toContain("Can you please check this GitHub PR? https://github.com/acme/api/pull/2");
      expect(runs.prompts[0]).toContain("For you:\nshare a triage of this PR and review it.");
      expect(runs.prompts[0]).toContain("Use the 'github-pr-support' skill.");
      expect(w.isAuto("new1")).toBe(true);
      // Requested again (a new push): not reviewed twice.
      minutes(1);
      await w.poll();
      expect(runs.news).toHaveLength(1);
    });

    it("posts the review on the PR, opening with the notice", async () => {
      w = auto();
      await w.poll();
      gh.issueOver = prOf(2);
      gh.reviewRequests_ = [req(2)];
      await w.poll();
      // "Working on it" is on the PR straight away, with the notice; the review replaces it.
      expect(gh.posted).toEqual([{ repo: "acme/api", number: 2, body: expect.stringContaining("> [!NOTE]") }]);
      expect(gh.posted[0]!.body).toContain("Working on it.");
      await w.afterReply(store.get("new1")!, { reply: "*Verdict:* needs work", result: { status: "answered" } });
      expect(gh.postedNow).toEqual([{ repo: "acme/api", number: 2, body: expect.stringContaining("> [!NOTE]") }]);
      expect(gh.postedNow[0]!.body).toContain("**Verdict:** needs work");
      expect(gh.postedNow[0]!.body).toContain("on behalf of Owner Name ([owner-gh]");
    });

    it("an automatic review opens with its verdict and risk, and puts findings on their lines", async () => {
      w = auto();
      await w.poll();
      gh.issueOver = prOf(2);
      gh.reviewRequests_ = [req(2)];
      await w.poll();
      const { reply, result } = parseAgentReply(
        'Two small fixes.\n\n```json reply-result\n{"status":"answered","merge":"fix_first","risk":"medium","comments":[{"path":"src/a.ts","line":4,"body":"*Must fix* · x"}]}\n```',
      );
      await w.afterReply(store.get("new1")!, { reply, result });
      // One review: the summary as its body, the finding on its line; the "working on it" comment goes.
      expect(gh.reviews).toEqual([
        { repo: "acme/api", number: 2, review: expect.objectContaining({ comments: [expect.objectContaining({ path: "src/a.ts", line: 4 })] }) },
      ]);
      const body = gh.reviews[0]!.review.body;
      // The notice first, then the verdict and risk lines.
      expect(body.indexOf("> [!NOTE]")).toBeLessThan(body.indexOf("⚠️ **Merge after fixes**"));
      // Only the automatic note: never the /cook one as well.
      expect(body).not.toContain("This is an AI review,");
      expect(body.match(/\[!NOTE\]/g)).toHaveLength(1);
      expect(body).toContain("⚠️ **Merge after fixes**\n🟡 **Risk: medium**\n\nTwo small fixes.");
      expect(gh.deleted).toEqual([9001]);
      expect(gh.posted).toHaveLength(1); // only the "working on it" comment, now deleted
    });

    it("a later /cook on that PR starts a fresh conversation, and its answer has no notice", async () => {
      w = auto();
      await w.poll();
      gh.issueOver = prOf(2);
      gh.reviewRequests_ = [req(2)];
      await w.poll();
      await w.afterReply(store.get("new1")!, { reply: "Review", result: { status: "answered" } });
      store.update("new1", { status: "done" });
      gh.comments_ = [
        {
          id: 900,
          kind: "issue",
          author: "owner-gh",
          authorType: "User",
          body: "/cook what about the tests?",
          url: "https://github.com/acme/api/pull/2#issuecomment-900",
          repo: "acme/api",
          number: 2,
          onPr: true,
          createdAt: now,
          updatedAt: now,
          nodeId: "IC_900",
        },
      ];
      await w.poll();
      // A new DM thread and agent thread, not a follow-up in the review's conversation.
      expect(runs.followUps).toEqual([]);
      expect(runs.news).toHaveLength(2);
      expect(runs.news[1]!.messages).toEqual(["what about the tests?"]);
      expect(slack.posts.at(-1)!.text).toContain("`/cook` on <https://github.com/acme/api/pull/2|acme/api#2>");
      expect(runs.prompts[1]).toMatch(/^Can you please check this GitHub PR\? https:\/\/github\.com\/acme\/api\/pull\/2#issuecomment-900\n/);
      expect(w.isAuto("new2")).toBe(false);
      // Someone else.s PR isn.t watched, so neither review links it: each /cook there is fresh anyway.
      expect(gstore.linked("acme/api#2")).toBeUndefined();
      await w.afterReply(store.get("new2")!, { reply: "Tests are missing", result: { status: "answered" } });
      expect(gh.posted).toHaveLength(2);
      expect(gh.postedNow[1]!.body).toContain("Tests are missing");
      expect(gh.postedNow[1]!.body).not.toContain("[!NOTE]");
    });

    it("keeps a question, or a review the owner joined in Slack, off the PR", async () => {
      w = auto();
      await w.poll();
      gh.issueOver = prOf(2);
      gh.reviewRequests_ = [req(2), req(3)];
      await w.poll();
      await w.afterReply(store.get("new1")!, { reply: "Which environment should I check?", result: { status: "needs_input" } });
      w.ownerJoined("new2");
      await w.afterReply(store.get("new2")!, { reply: "Here's the review you asked about", result: { status: "answered" } });
      // Only the "working on it" comments, which now say it carries on in Slack.
      expect(gh.postedNow.map((p) => p.body)).toEqual([
        expect.stringContaining("continues with its owner in Slack"),
        expect.stringContaining("continues with its owner in Slack"),
      ]);
      expect(gh.postedNow.map((p) => p.body).join()).not.toMatch(/Which environment|Here's the review/);
    });

    it("skips the owner's own PRs and closed ones", async () => {
      w = auto();
      await w.poll();
      gh.reviewRequests_ = [req(2), req(3)];
      gh.issue = async (repo: string, number: number) => ({ ...prOf(number, repo), author: number === 2 ? "owner-gh" : "teammate", open: number !== 3 });
      await w.poll();
      expect(runs.news).toHaveLength(0);
      expect(gstore.seen("review-request:acme/api#2")).toBe(true);
      expect(logs).toEqual(
        expect.arrayContaining(["automatic review of acme/api#2 skipped: your own PR", "automatic review of acme/api#3 skipped: closed or merged"]),
      );
      expect(gstore.seen("review-request:acme/api#3")).toBe(true);
    });

    it("reviews a PR that already has a conversation in a fresh one, once, and the PR keeps its link", async () => {
      w = auto();
      await w.poll();
      gstore.link("acme/api#4", "r1");
      gh.issueOver = prOf(4);
      gh.reviewRequests_ = [req(4)];
      await w.poll();
      expect(runs.news).toHaveLength(1);
      expect(runs.news[0]!.channel).toBe("D1");
      expect(runs.followUps).toEqual([]);
      expect(w.isAuto("new1")).toBe(true);
      expect(gstore.linked("acme/api#4")).toBe("r1");
      minutes(1);
      await w.poll();
      expect(runs.news).toHaveLength(1);
    });

    describe("re-reviews after new commits", () => {
      const A = "a".repeat(40);
      const B = "b".repeat(40);
      const C = "c".repeat(40);
      const head = (sha: string, open = true) => gh.heads.set("acme/api#2", { sha, open });
      /** The review of acme/api#2 at commit A, finished. */
      const reviewed = async () => {
        w = auto();
        await w.poll();
        gh.issueOver = prOf(2);
        gh.reviewRequests_ = [req(2)];
        head(A);
        await w.poll();
        expect(runs.news).toHaveLength(1);
        await w.afterReply(store.get("new1")!, { reply: "*Verdict:* needs work", result: { status: "answered" } });
        store.update("new1", { status: "done" });
      };

      it("reviews what changed once a push has settled, in the same conversation, and posts it on the PR with the notice", async () => {
        await reviewed();
        expect(gstore.rereviews()).toEqual([expect.objectContaining({ target: "acme/api#2", requestId: "new1", sha: A, count: 0 })]);
        head(B);
        minutes(3);
        await w.poll();
        expect(runs.followUps).toEqual([]);
        minutes(9); // 9 minutes since B was seen: not settled yet
        await w.poll();
        expect(runs.followUps).toEqual([]);
        minutes(3);
        await w.poll();
        expect(runs.followUps).toEqual([{ id: "new1", messages: ["New commits on acme/api#2"] }]);
        expect(runs.sources.at(-1)).toBe("github");
        const prompt = runs.prompts.at(-1)!;
        expect(prompt).toContain("New commits were pushed to the GitHub PR you reviewed: https://github.com/acme/api/pull/2");
        expect(prompt).toContain(`what changed since your last review (${A}..${B})`);
        expect(prompt).toContain("which of your earlier findings are now fixed and which are still open");
        expect(prompt).toContain("Use the 'github-pr-support' skill.");
        expect(slack.posts.at(-1)!.text).toContain("🔄 New commits on <https://github.com/acme/api/pull/2|acme/api#2> since my last review");
        expect(slack.posts.at(-1)!.threadTs).toBe(store.get("new1")!.threadTs);
        expect(gstore.rereviews()[0]).toEqual(expect.objectContaining({ sha: B, pendingSha: null, count: 1 }));
        // A new "working on it" comment with the notice, which becomes the re-review.
        expect(gh.posted).toHaveLength(2);
        expect(gh.posted[1]!.body).toContain("> [!NOTE]");
        await w.afterReply(store.get("new1")!, { reply: "Fixed: 2 of 3. Still open: the retry loop.", result: { status: "answered" } });
        expect(gh.postedNow[1]!.body).toContain("Still open: the retry loop.");
        expect(gh.postedNow[1]!.body).toContain("> [!NOTE]");
        // Nothing new after that: no second re-review.
        store.update("new1", { status: "done" });
        minutes(30);
        await w.poll();
        expect(runs.followUps).toHaveLength(1);
      });

      it("waits for a burst of pushes to stop, then reviews them together", async () => {
        await reviewed();
        head(B);
        minutes(3);
        await w.poll();
        minutes(6);
        head(C); // pushed again before B settled: the wait starts again from C
        await w.poll();
        minutes(6);
        await w.poll();
        expect(runs.followUps).toEqual([]);
        minutes(6);
        await w.poll();
        expect(runs.followUps).toHaveLength(1);
        expect(runs.prompts.at(-1)).toContain(`(${A}..${C})`);
      });

      it("doesn't review a push that was reset back to the reviewed commit", async () => {
        await reviewed();
        head(B);
        minutes(3);
        await w.poll();
        head(A);
        minutes(3);
        await w.poll();
        expect(gstore.rereviews()[0]).toEqual(expect.objectContaining({ sha: A, pendingSha: null }));
        minutes(30);
        await w.poll();
        expect(runs.followUps).toEqual([]);
      });

      it("waits while the conversation is working or waiting for the owner's answer", async () => {
        await reviewed();
        store.update("new1", { status: "needs_input" });
        head(B);
        minutes(3);
        await w.poll();
        minutes(15);
        await w.poll();
        expect(runs.followUps).toEqual([]);
        store.update("new1", { status: "running" });
        minutes(3);
        await w.poll();
        expect(runs.followUps).toEqual([]);
        store.update("new1", { status: "done" });
        minutes(3);
        await w.poll();
        expect(runs.followUps).toHaveLength(1);
      });

      it("reads each PR's head at most every 3 minutes", async () => {
        await reviewed();
        const calls = gh.headCalls;
        for (let i = 0; i < 6; i++) {
          minutes(1);
          await w.poll();
        }
        expect(gh.headCalls - calls).toBe(2);
      });

      it("stops following a PR once it's closed or merged", async () => {
        await reviewed();
        head(B, false);
        minutes(3);
        await w.poll();
        expect(gstore.rereviews()).toEqual([]);
        expect(logs).toContain("acme/api#2 is closed or merged: no more re-reviews");
        minutes(30);
        await w.poll();
        expect(runs.followUps).toEqual([]);
      });

      it("keeps following when GitHub can't say the head for a while", async () => {
        await reviewed();
        gh.heads.clear();
        minutes(3);
        await w.poll();
        expect(gstore.rereviews()).toHaveLength(1);
        head(B);
        minutes(3);
        await w.poll();
        minutes(12);
        await w.poll();
        expect(runs.followUps).toHaveLength(1);
      });

      it(`stops after ${MAX_REREVIEWS} re-reviews and says so in the DM thread`, async () => {
        await reviewed();
        for (let i = 1; i <= MAX_REREVIEWS + 1; i++) {
          head(i % 2 ? B : C);
          minutes(3);
          await w.poll();
          minutes(12);
          await w.poll();
          store.update("new1", { status: "done" });
        }
        expect(runs.followUps).toHaveLength(MAX_REREVIEWS);
        expect(gstore.rereviews()).toEqual([]);
        expect(slack.posts.at(-1)!.text).toContain(`I've re-reviewed <https://github.com/acme/api/pull/2|acme/api#2> ${MAX_REREVIEWS} times`);
        expect(slack.posts.at(-1)!.text).toContain("`/cook`");
      });

      it("says so in the thread and on the PR when the re-review can't start, and still follows the next push", async () => {
        await reviewed();
        runs.failFollowUp = true;
        head(B);
        minutes(3);
        await w.poll();
        minutes(12);
        await w.poll();
        expect(runs.followUps).toEqual([]);
        expect(slack.posts.at(-1)!.text).toBe("<@U1> I couldn't start on this (see the worker log). Reply here to try again.");
        expect(gh.postedNow[1]!.body).toContain("I couldn't finish this.");
        expect(logs).toContain("re-review of acme/api#2 didn't start");
        // Not retried on its own…
        runs.failFollowUp = false;
        minutes(30);
        await w.poll();
        expect(runs.followUps).toEqual([]);
        // …but the next push is reviewed from where it left off.
        head(C);
        minutes(3);
        await w.poll();
        minutes(12);
        await w.poll();
        expect(runs.followUps).toHaveLength(1);
        expect(runs.prompts.at(-1)).toContain(`(${B}..${C})`);
      });

      it("stops following once the owner takes the review over in Slack", async () => {
        await reviewed();
        w.ownerJoined("new1", ["let's talk about the retry loop here"]);
        expect(gstore.rereviews()).toEqual([]);
        expect(logs).toContain("acme/api#2: the owner joined new1 in Slack, no more re-reviews");
      });

      it("keeps following when the owner only sends a private-form value", async () => {
        await reviewed();
        w.ownerJoined("new1");
        expect(gstore.rereviews()).toHaveLength(1);
      });

      it("after the owner takes it over, new commits aren't reviewed", async () => {
        await reviewed();
        w.ownerJoined("new1", ["let's talk about the retry loop here"]);
        head(B);
        minutes(3);
        await w.poll();
        minutes(12);
        await w.poll();
        expect(runs.followUps).toEqual([]);
      });

      it("stops following when the conversation's Slack thread can't be reached", async () => {
        await reviewed();
        slack.lost.set("D1", "channel_not_found");
        head(B);
        minutes(3);
        await w.poll();
        minutes(12);
        await w.poll();
        expect(runs.followUps).toEqual([]);
        expect(gstore.rereviews()).toEqual([]);
      });

      it("isn't set up when the PR's head couldn't be read at the first review (the review still runs)", async () => {
        w = auto();
        await w.poll();
        gh.issueOver = prOf(2);
        gh.reviewRequests_ = [req(2)];
        await w.poll();
        expect(runs.news).toHaveLength(1);
        expect(gstore.rereviews()).toEqual([]);
      });

      it("a /cook conversation on someone else's PR isn't followed", async () => {
        w = auto();
        await w.poll();
        head(A);
        gh.issueOver = prOf(2);
        gh.comments_ = [
          {
            id: 901,
            kind: "issue",
            author: "owner-gh",
            authorType: "User",
            body: "/cook have a look",
            url: "https://github.com/acme/api/pull/2#issuecomment-901",
            repo: "acme/api",
            number: 2,
            onPr: true,
            createdAt: now,
            updatedAt: now,
            nodeId: "IC_901",
          },
        ];
        await w.poll();
        expect(runs.news).toHaveLength(1);
        expect(gstore.rereviews()).toEqual([]);
      });
    });

    describe("who and where it starts for", () => {
      /** Nothing at all happened for the request: no run, no DM, nothing on GitHub. */
      const nothingStarted = () => {
        expect(runs.news).toHaveLength(0);
        expect(slack.posts).toHaveLength(0);
        expect(gh.posted).toHaveLength(0);
        expect(gh.replies).toHaveLength(0);
      };

      it("skips a request made only to a team, then reviews the PR once the owner is asked by name", async () => {
        w = auto();
        await w.poll();
        gh.issueOver = prOf(2);
        gh.reviewInfoOver = { request: "team" };
        gh.reviewRequests_ = [req(2)];
        minutes(1);
        await w.poll();
        nothingStarted();
        expect(logs).toContain("automatic review of acme/api#2 skipped: requested from a team, not from you");
        expect(gstore.seen("review-request:acme/api#2")).toBe(false);
        // Later someone asks the owner directly: reviewed.
        gh.reviewInfoOver = {};
        minutes(1);
        await w.poll();
        expect(runs.news).toHaveLength(1);
      });

      it("skips a PR with no open request for the owner, without holding the notifications cursor", async () => {
        w = auto();
        await w.poll();
        gh.issueOver = prOf(2);
        gh.reviewInfoOver = { request: "none" };
        gh.reviewRequests_ = [req(2)];
        minutes(1);
        await w.poll();
        nothingStarted();
        minutes(1);
        await w.poll();
        expect(gh.reviewSince.at(-1)).toBe(new Date(now - 60_000 - 60_000).toISOString());
      });

      it("skips a request CODEOWNERS made, for good", async () => {
        w = auto();
        await w.poll();
        gh.issueOver = prOf(2);
        gh.reviewInfoOver = { request: "codeowner" };
        gh.reviewRequests_ = [req(2)];
        minutes(1);
        await w.poll();
        nothingStarted();
        expect(logs).toContain("automatic review of acme/api#2 skipped: requested by CODEOWNERS, not by a person");
        expect(gstore.seen("review-request:acme/api#2")).toBe(true);
      });

      it.each(["CONTRIBUTOR", "FIRST_TIME_CONTRIBUTOR", "FIRST_TIMER", "NONE", "MANNEQUIN", ""])(
        "skips a PR whose author is an outsider (%s), even when asked by name",
        async (association) => {
          w = auto();
          await w.poll();
          gh.issueOver = prOf(2);
          gh.reviewInfoOver = { authorAssociation: association };
          gh.reviewRequests_ = [req(2)];
          minutes(1);
          await w.poll();
          nothingStarted();
          expect(logs).toContain(`automatic review of acme/api#2 skipped: its author isn't a member or collaborator (${association || "unknown"})`);
          expect(gstore.seen("review-request:acme/api#2")).toBe(true);
        },
      );

      it.each(["OWNER", "MEMBER", "COLLABORATOR"])("reviews a PR by a %s", async (association) => {
        w = auto();
        await w.poll();
        gh.issueOver = prOf(2);
        gh.reviewInfoOver = { authorAssociation: association };
        gh.reviewRequests_ = [req(2)];
        minutes(1);
        await w.poll();
        expect(runs.news).toHaveLength(1);
      });

      it("skips a public repo unless GITHUB_AUTO_REVIEW_PUBLIC lists it", async () => {
        gh.publicRepos.add("acme/site").add("Acme/Docs");
        w = auto(["acme/docs"]);
        await w.poll();
        gh.issue = async (repo: string, number: number) => ({ ...prOf(number, repo), open: true });
        gh.reviewRequests_ = [req(2, "acme/site")];
        minutes(1);
        await w.poll();
        nothingStarted();
        expect(logs).toContain("automatic review of acme/site#2 skipped: public repo, not in GITHUB_AUTO_REVIEW_PUBLIC");
        expect(gstore.seen("review-request:acme/site#2")).toBe(true);
        // Listed (any case): reviewed.
        gh.reviewRequests_ = [req(3, "Acme/Docs")];
        minutes(1);
        await w.poll();
        expect(runs.news).toHaveLength(1);
      });

      it("starts nothing when GitHub can't say who asked or whether the repo is public, and tries again next time", async () => {
        w = auto();
        await w.poll();
        gh.issueOver = prOf(2);
        gh.reviewRequests_ = [req(2)];
        const reviewInfo = gh.reviewInfo.bind(gh);
        gh.reviewInfo = async () => {
          throw new Error("HTTP 502");
        };
        minutes(1);
        await w.poll();
        nothingStarted();
        gh.reviewInfo = reviewInfo;
        gh.visibilityFails.add("acme/api");
        minutes(1);
        await w.poll();
        nothingStarted();
        expect(gstore.seen("review-request:acme/api#2")).toBe(false);
        gh.visibilityFails.clear();
        minutes(1);
        await w.poll();
        expect(runs.news).toHaveLength(1);
      });

      it("a team request found in the notifications and an outsider's PR found by search start nothing", async () => {
        let searched: GhReviewRequest[] = [];
        gh.requestedReviews = async () => searched;
        w = auto();
        await w.poll();
        gh.issue = async (repo: string, number: number) => ({ ...prOf(number, repo), open: true });
        gh.reviewInfo = async (_repo, number) =>
          number === 2 ? { authorAssociation: "MEMBER", request: "team" } : { authorAssociation: "NONE", request: "direct" };
        gh.reviewRequests_ = [req(2)];
        searched = [req(3)];
        minutes(1);
        await w.poll();
        nothingStarted();
      });
    });

    it("tries again next time when GitHub fails, and never starts twice when starting fails", async () => {
      w = auto();
      await w.poll();
      gh.reviewRequests_ = [req(2)];
      const issue = gh.issue.bind(gh);
      gh.issue = async () => {
        throw new Error("HTTP 502");
      };
      await w.poll();
      expect(runs.news).toHaveLength(0);
      gh.issue = async (repo: string, number: number) => ({ ...(await issue(repo, number)), ...prOf(number, repo) });
      runs.submitNew = async () => {
        throw new Error("T3 down");
      };
      await w.poll();
      await w.poll();
      expect(slack.posts.filter((p) => p.text.includes("Your review was requested"))).toHaveLength(1);
      expect(slack.posts.at(-1)!.text).toContain("couldn't start on this");
    });

    it("picks a review request up again when the worker stopped before its conversation existed, and never starts it twice", async () => {
      w = auto();
      await w.poll();
      gh.issue = async (repo: string, number: number) => ({ ...prOf(number, repo), open: true });
      gh.reviewRequests_ = [req(2)];
      // The worker stops while posting the "working on it" comment: the DM heading is posted, the request isn't made.
      const post = gh.comment.bind(gh);
      gh.comment = () => new Promise<number>(() => {});
      void auto().poll();
      await new Promise((r) => setTimeout(r, 0));
      expect(slack.posts.filter((p) => p.text.includes("Your review was requested"))).toHaveLength(1);
      expect(runs.news).toHaveLength(0);
      gh.comment = post;
      // Restarted: the PR is still reviewed.
      await auto().poll();
      expect(runs.news).toHaveLength(1);

      // A worker that stops once the request is made: restarted, it doesn't start it again.
      gh.reviewRequests_ = [req(2), req(3)];
      const submit = runs.submitNew.bind(runs);
      runs.submitNew = (input) => {
        void submit(input);
        return new Promise<RequestRow>(() => {});
      };
      void auto().poll();
      await new Promise((r) => setTimeout(r, 0));
      expect(runs.news).toHaveLength(2);
      runs.submitNew = submit;
      await auto().poll();
      expect(runs.news).toHaveLength(2);
    });
  });

  describe("review requests found by search (the owner's own requests send no notification)", () => {
    const auto = () =>
      new GithubWatcher({
        gh,
        gstore,
        store,
        runs,
        slack,
        settings: { bots: BOTS, autoReview: true, maxRounds: 2, maxCiFixes: 2 },
        ownerId: () => "U1",
        now: () => now,
        log: () => {},
      });
    const req = (number: number, repo = "acme/api"): GhReviewRequest => ({ repo, number, title: `PR ${number}` });
    const prOf = (number: number, repo = "acme/api") => ({
      isPr: true,
      url: `https://github.com/${repo}/pull/${number}`,
      author: "teammate",
      title: `PR ${number}`,
    });
    let searched: GhReviewRequest[];
    let searches: number;

    beforeEach(() => {
      searched = [];
      searches = 0;
      gh.requestedReviews = async () => {
        searches++;
        return searched;
      };
    });

    it("leaves what's waiting the first time alone, then reviews a request found only by search, once", async () => {
      w = auto();
      searched = [req(1)]; // backlog
      await w.poll();
      expect(runs.news).toHaveLength(0);
      // The owner requests their own review: no notification, but search has it.
      gh.issueOver = prOf(2);
      searched = [req(1), req(2)];
      minutes(1);
      await w.poll();
      expect(runs.news).toHaveLength(1);
      expect(slack.posts.at(-1)!.text).toContain("acme/api#2");
      // Then a notification for the same PR as well, and search still has it: no second review.
      gh.reviewRequests_ = [req(2)];
      minutes(1);
      await w.poll();
      expect(runs.news).toHaveLength(1);
      expect(searches).toBe(3);
    });

    it("a request in both the notifications and the search is reviewed once", async () => {
      w = auto();
      await w.poll();
      gh.issueOver = prOf(3);
      gh.reviewRequests_ = [req(3)];
      searched = [req(3)];
      minutes(1);
      await w.poll();
      expect(runs.news).toHaveLength(1);
    });

    it("search failing leaves the notifications working", async () => {
      w = auto();
      await w.poll();
      gh.requestedReviews = async () => {
        throw new Error("HTTP 403 secondary rate limit");
      };
      gh.issueOver = prOf(4);
      gh.reviewRequests_ = [req(4)];
      minutes(1);
      await w.poll();
      expect(runs.news).toHaveLength(1);
    });

    it("notifications failing leaves search working, and they're read from the same time next time", async () => {
      w = auto();
      await w.poll();
      minutes(1);
      await w.poll();
      const cursor = gh.reviewSince.at(-1);
      const reviewRequests = gh.reviewRequests.bind(gh);
      gh.reviewRequests = async () => {
        throw new Error("HTTP 502");
      };
      gh.issueOver = prOf(5);
      searched = [req(5)];
      minutes(1);
      await w.poll();
      expect(runs.news).toHaveLength(1);
      gh.reviewRequests = reviewRequests;
      minutes(1);
      await w.poll();
      expect(gh.reviewSince.at(-1)).toBe(new Date(Date.parse(cursor!) + 60_000).toISOString());
    });

    it("the owner's own PR isn't reviewed", async () => {
      w = auto();
      await w.poll();
      gh.issueOver = { ...prOf(6), author: "owner-gh" };
      searched = [req(6)];
      minutes(1);
      await w.poll();
      expect(runs.news).toHaveLength(0);
    });
  });

  describe("/cook from the repos' comment lists (the feed can lag)", () => {
    const comment = (over: Partial<GhComment> = {}): GhComment => ({
      id: 701,
      kind: "issue",
      author: "owner-gh",
      authorType: "User",
      body: "/cook please review this PR",
      url: "https://github.com/acme/app/pull/8#issuecomment-701",
      repo: "acme/app",
      number: 8,
      onPr: true,
      createdAt: now,
      updatedAt: now,
      nodeId: "IC_701",
      ...over,
    });
    let inRepo: Map<string, GhComment[]>;
    let read: Array<{ repo: string; since: string }>;
    let listed: number;

    beforeEach(() => {
      inRepo = new Map();
      read = [];
      listed = 0;
      gh.activeRepos = async () => {
        listed++;
        return ["acme/app", "acme/other"];
      };
      gh.repoComments = async (repo, since) => {
        read.push({ repo, since });
        return inRepo.get(repo) ?? [];
      };
    });

    it("picks up a /cook that isn't in the feed yet, and once the feed has it, doesn't start it again", async () => {
      w = make();
      await w.poll();
      minutes(1);
      inRepo.set("acme/app", [comment()]);
      await w.poll();
      expect(runs.news).toHaveLength(1);
      expect(runs.news[0]!.messages[0]).toContain("please review this PR");
      // The feed catches up.
      gh.comments_ = [comment()];
      minutes(1);
      await w.poll();
      expect(runs.news).toHaveLength(1);
    });

    it("reads only the last 10 minutes, ignores other people's comments, and lists repos every 10 minutes", async () => {
      w = make();
      await w.poll();
      expect(read.map((r) => r.repo)).toEqual(["acme/app", "acme/other"]);
      expect(read[0]!.since).toBe(new Date(Math.max(now - 60_000, now - 10 * 60_000)).toISOString());
      minutes(30);
      inRepo.set("acme/app", [comment({ author: "teammate", id: 702, nodeId: "IC_702" })]);
      await w.poll();
      expect(read.at(-1)!.since).toBe(new Date(now - 10 * 60_000).toISOString());
      expect(runs.news).toHaveLength(0);
      expect(listed).toBe(2);
      minutes(1);
      await w.poll();
      expect(listed).toBe(2);
    });

    it("one repo failing doesn't stop the others", async () => {
      w = make();
      await w.poll();
      gh.repoComments = async (repo) => {
        if (repo === "acme/app") throw new Error("HTTP 404");
        return [comment({ repo: "acme/other", url: "https://github.com/acme/other/pull/2#issuecomment-703", number: 2, id: 703, nodeId: "IC_703" })];
      };
      minutes(1);
      await w.poll();
      expect(runs.news).toHaveLength(1);
    });

    it("also reads the repos of the PRs being watched", async () => {
      // The fixture watches acme/app#7.
      gh.activeRepos = async () => [];
      w = make();
      await w.poll();
      expect(read.map((r) => r.repo)).toEqual(["acme/app"]);
    });
  });

  describe("/cook comments", () => {
    const comment = (over: Partial<GhComment> = {}): GhComment => ({
      id: 501,
      kind: "issue",
      author: "owner-gh",
      authorType: "User",
      body: "/cook why does login break on Safari?",
      url: "https://github.com/acme/app/issues/3#issuecomment-501",
      repo: "acme/app",
      number: 3,
      onPr: false,
      createdAt: now,
      updatedAt: now,
      nodeId: "IC_501",
      ...over,
    });

    it("starts a conversation in the owner's DM and answers on GitHub too", async () => {
      w = make(["acme/app"]);
      gh.comments_ = [comment()];
      await w.poll();
      expect(runs.news).toHaveLength(1);
      expect(runs.news[0]!.channel).toBe("D1");
      // The DM thread's link is kept, so the admin page's "needs input" arrow opens it in Slack.
      expect(runs.news[0]!.permalink).toBe(`https://acme.slack.com/archives/D1/p${slack.posts[0]!.ts}`);
      expect(store.get("new1")!.permalink).toBe(`https://acme.slack.com/archives/D1/p${slack.posts[0]!.ts}`);
      expect(runs.news[0]!.messages[0]).toContain("why does login break on Safari?");
      // Written as the owner would type it: the ask and the link, their note, the skill. No title or issue text.
      expect(runs.prompts[0]).toMatch(
        /^Can you please check this GitHub issue\? https:\/\/github\.com\/acme\/app\/issues\/3#issuecomment-501\n\nFor you:\nwhy does login break on Safari\?\n\nUse the 'github-issue-support' skill\.\n/,
      );
      expect(runs.prompts[0]).not.toContain("slack chat transcript");
      expect(slack.posts[0]!.text).toContain("`/cook` on <https://github.com/acme/app/issues/3|acme/app#3>");
      expect(gh.reactions).toEqual([501]);
      // Handled once.
      await w.poll();
      expect(runs.news).toHaveLength(1);
      // The answer goes back on GitHub, marked, formatted for GitHub.
      const created = store.get("new1")!;
      await w.afterReply(created, { reply: "*Cause:* the cookie is `SameSite=None`.", result: { status: "answered" } });
      // The "working on it" comment became the answer: one comment.
      expect(gh.posted).toHaveLength(1);
      expect(gh.postedNow[0]!.body).toContain("**Cause:**");
      expect(gh.postedNow[0]!.body).toContain(MARKER);
      expect(gh.postedNow[0]!.body).toContain("on behalf of Owner Name ([owner-gh](https://github.com/owner-gh))");
      // The next /cook on the same issue continues that conversation.
      store.update("new1", { status: "done" });
      gh.comments_.push(comment({ id: 502, body: "/cook and on Firefox?" }));
      await w.poll();
      expect(runs.news).toHaveLength(1);
      expect(runs.followUps).toEqual([{ id: "new1", messages: ["and on Firefox?"] }]);
      expect(runs.prompts[1]).toMatch(
        /^A new comment on the GitHub issue: \S+\nYour reply is posted there too\.\n\nFor you:\nand on Firefox\?\n\nUse the 'github-issue-support' skill\./,
      );
      expect(slack.posts.at(-1)!.text).toContain("↪️ From GitHub");
    });

    it("masks personal details in the /cook note, and a bare /cook sends just the ask", async () => {
      w = make(["acme/app"]);
      gh.comments_ = [
        comment({ body: "/cook mail jane@example.com about it" }),
        comment({ id: 502, number: 4, url: "https://github.com/acme/app/issues/4#issuecomment-502", body: "/cook" }),
      ];
      await w.poll();
      expect(runs.prompts[0]).toContain("For you:\nmail [email] about it");
      expect(runs.prompts[0]).not.toContain("jane@example.com");
      expect(runs.prompts[1]).toMatch(/^Can you please check this GitHub issue\? \S+\n\nUse the 'github-issue-support' skill\./);
    });

    it("a plain Slack reply to a /cook question reaches the agent but copies nothing to GitHub", async () => {
      w = make(["acme/app"]);
      gh.comments_ = [comment()];
      await w.poll();
      store.update("new1", { status: "needs_input" });
      await w.afterReply(store.get("new1")!, { reply: "Which browser version?", result: { status: "needs_input" } });
      expect(gh.postedNow.at(-1)!.body).toContain("Which browser version?");
      const before = gh.posted.length;
      // The owner replies in the Slack thread: nothing goes on GitHub.
      w.ownerJoined("new1", ["Safari 17, ask jane@example.com"]);
      await new Promise((r) => setTimeout(r, 0));
      expect(gh.posted).toHaveLength(before);
      // The reply to it stays in Slack too: GitHub only hears it was answered there.
      store.update("new1", { status: "running" });
      await w.afterReply(store.get("new1")!, { reply: "Fixed for Safari 17.", result: { status: "answered" } });
      const bodies = gh.postedNow.map((p) => p.body).join("\n");
      expect(gh.posted.at(-1)!.body).toContain(ghLines.answeredInSlack);
      expect(bodies).not.toContain("Safari 17");
      expect(bodies).not.toContain("jane");
    });

    describe("the ✍️ Answer form", () => {
      const asked = async (ui = { widgets: () => true, answerForm: () => true }, extra: Record<string, unknown> = {}) => {
        w = make(["acme/app"], ui);
        gh.comments_ = [comment()];
        await w.poll();
        store.update("new1", { status: "needs_input" });
        await w.afterReply(store.get("new1")!, {
          reply: "Two questions.",
          result: { status: "needs_input", questions: ["Which browser?", "Which page?"], options: [["Safari", "Chrome"], []], ...extra },
        });
        return slack.posts.find((p) => p.opts.widget?.buttons?.[0]?.action === "gh_answer");
      };

      it("is offered under a /cook turn's questions, built like Jira's", async () => {
        const form = await asked();
        expect(form!.text).toContain("<https://github.com/acme/app/issues/3|acme/app#3>");
        const b = form!.opts.widget!.buttons![0]!;
        expect(b.ref).toBe("gh:new1:1");
        expect(b.form!.fields.map((f) => f.label)).toEqual(["Which browser?", "Which page?", "Anything else (optional)"]);
        expect(b.form!.fields[0]!.choices).toEqual(["Safari", "Chrome"]);
      });

      it("copies the answer to GitHub (masked), sends it to the agent, and the reply goes to GitHub too", async () => {
        const form = await asked();
        const ref = form!.opts.widget!.buttons![0]!.ref;
        await w.onAction({ action: "gh_answer", ref, values: { q0: "Safari", q1: "Login", more: "ask jane@example.com" }, channel: "D1" });
        const copied = gh.posted.at(-1)!.body;
        expect(copied).toContain("Answered in Slack:\n\n> Which browser?\n> → Safari");
        expect(copied).toContain("[email]");
        expect(copied).not.toContain("jane@example.com");
        expect(copied).toContain(MARKER);
        // Sent to the agent as the /cook's own turn (not the owner joining in Slack), masked.
        expect(runs.followUps.at(-1)).toEqual({ id: "new1", messages: [expect.stringContaining("Which page?\n→ Login")] });
        expect(runs.followUps.at(-1)!.messages[0]).not.toContain("jane@example.com");
        expect(runs.sources.at(-1)).toBe("github");
        // The form is closed, and the thread says where the answer went.
        expect(slack.updates.find((u) => u.ts === form!.ts)!.text).toContain(ghLines.answerClosed);
        expect(slack.posts.at(-1)!.text).toContain("copied to <https://github.com/acme/app/issues/3|acme/app#3>");
        // The agent's reply to it goes to GitHub as well.
        store.update("new1", { status: "running" });
        await w.afterReply(store.get("new1")!, { reply: "Fixed for Safari.", result: { status: "answered" } });
        expect(gh.posted.at(-1)!.body).toContain("Fixed for Safari.");
      });

      it("refuses a second send of the same form, and a form from an older round", async () => {
        const form = await asked();
        const ref = form!.opts.widget!.buttons![0]!.ref;
        await w.onAction({ action: "gh_answer", ref, values: { q0: "Safari", q1: "Login" } });
        const posted = gh.posted.length;
        await w.onAction({ action: "gh_answer", ref, values: { q0: "Chrome", q1: "Home" } });
        expect(gh.posted).toHaveLength(posted);
        expect(runs.followUps).toHaveLength(1);
        expect(slack.posts.at(-1)!.text).toBe(ghLines.staleAsk);
        // A new round of questions: the first round's form stays refused.
        await w.afterReply(store.get("new1")!, { reply: "One more: which OS?", result: { status: "needs_input", questions: ["Which OS?"] } });
        await w.onAction({ action: "gh_answer", ref, values: { q0: "macOS" } });
        expect(runs.followUps).toHaveLength(1);
        expect(slack.posts.at(-1)!.text).toBe(ghLines.staleAsk);
        const second = slack.posts.filter((p) => p.opts.widget?.buttons?.[0]?.action === "gh_answer").at(-1)!;
        expect(second.opts.widget!.buttons![0]!.ref).toBe("gh:new1:2");
      });

      it("a plain Slack reply closes the form: a later send is refused and nothing is copied", async () => {
        const form = await asked();
        const ref = form!.opts.widget!.buttons![0]!.ref;
        const posted = gh.posted.length;
        w.ownerJoined("new1", ["Safari, on the login page"]);
        await new Promise((r) => setTimeout(r, 0));
        expect(slack.updates.find((u) => u.ts === form!.ts)!.text).toContain(ghLines.answerInThread);
        await w.onAction({ action: "gh_answer", ref, values: { q0: "Safari", q1: "Login" } });
        expect(gh.posted).toHaveLength(posted);
        expect(runs.followUps).toHaveLength(0);
        expect(slack.posts.at(-1)!.text).toBe(ghLines.staleAsk);
      });

      it("ignores a press on someone else's conversation", async () => {
        const form = await asked();
        store.update("new1", { requesterId: "U2" });
        await w.onAction({ action: "gh_answer", ref: form!.opts.widget!.buttons![0]!.ref, values: { q0: "Safari", q1: "Login" } });
        expect(runs.followUps).toHaveLength(0);
      });

      it("isn't offered with an older relay (or none with buttons), or a private-value ask; then nothing is copied", async () => {
        // A relay with buttons but from before the form (revision 2), and one with no buttons at all.
        for (const ui of [{ widgets: () => true, answerForm: () => false }, {}]) {
          gh = new FakeGh();
          slack = new FakeSlack();
          store = new Store(":memory:", () => now);
          gstore = new GithubStore(":memory:", () => now);
          runs = new FakeRuns(store);
          expect(await asked(ui as never)).toBeUndefined();
          const before = gh.posted.length;
          w.ownerJoined("new1", ["Safari"]);
          await new Promise((r) => setTimeout(r, 0));
          expect(gh.posted).toHaveLength(before);
        }
        gh = new FakeGh();
        slack = new FakeSlack();
        store = new Store(":memory:", () => now);
        gstore = new GithubStore(":memory:", () => now);
        runs = new FakeRuns(store);
        expect(await asked(undefined, { secret: { label: "Staging password" } })).toBeUndefined();
      });

      it("an answer that looks like a token isn't copied, but still reaches the agent", async () => {
        const form = await asked();
        const posted = gh.posted.length;
        await w.onAction({
          action: "gh_answer",
          ref: form!.opts.widget!.buttons![0]!.ref,
          values: { q0: "Safari", q1: "use ghp_abcdefghijklmnopqrstuvwxyz0123456789" },
        });
        expect(gh.posted).toHaveLength(posted);
        expect(slack.posts.some((p) => p.text.includes("I didn't copy your answer"))).toBe(true);
        expect(runs.followUps).toHaveLength(1);
      });
    });

    it("never copies a private-form value to GitHub, but still answers there", async () => {
      w = make(["acme/app"]);
      gh.comments_ = [comment()];
      await w.poll();
      store.update("new1", { status: "needs_input" });
      await w.afterReply(store.get("new1")!, { reply: "I need the staging password.", result: { status: "needs_input" } });
      const before = gh.posted.length;
      w.ownerJoined("new1");
      await new Promise((r) => setTimeout(r, 0));
      expect(gh.posted).toHaveLength(before);
      store.update("new1", { status: "running" });
      await w.afterReply(store.get("new1")!, { reply: "Logged in; it works.", result: { status: "answered" } });
      expect(gh.posted.at(-1)!.body).toContain("Logged in; it works.");
    });

    it("replies in the review thread when the /cook was an inline comment", async () => {
      w = make(["acme/app"]);
      gh.comments_ = [comment({ kind: "review", onPr: true, number: 8, id: 77 })];
      await w.poll();
      await w.afterReply(store.get("new1")!, { reply: "Fixed in abc123.", result: { status: "done" } });
      expect(gh.repliesNow).toEqual([{ commentId: 77, body: expect.stringContaining("Fixed in abc123.") }]);
    });

    it("an inline /cook's answer stays a reply in its thread, with the line comments as their own review", async () => {
      w = make(["acme/app"]);
      gh.comments_ = [comment({ kind: "review", onPr: true, number: 8, id: 77 })];
      await w.poll();
      const comments = [{ path: "src/a.ts", line: 12, body: "*Must fix* · `x` can be null here." }];
      await w.afterReply(store.get("new1")!, { reply: "Summary.", result: { status: "answered", comments } });
      expect(gh.repliesNow).toEqual([{ commentId: 77, body: expect.stringContaining("Summary.") }]);
      expect(gh.reviews).toHaveLength(1);
      expect(gh.reviews[0]!.review.body).not.toContain("Summary.");
      expect(gh.deleted).toEqual([]);
    });

    describe("the AI-review note on a /cook review", () => {
      const start = async () => {
        w = make(["acme/app"]);
        gh.issueOver = { isPr: true, author: "someone" };
        gh.comments_ = [comment({ number: 8, onPr: true, body: "/cook please review this PR" })];
        await w.poll();
      };

      it("opens a review (an answer with a verdict or risk) with the note, above the verdict", async () => {
        await start();
        const { reply, result } = parseAgentReply('Looks fine.\n\n```json reply-result\n{"status":"answered","merge":"ok","risk":"low"}\n```');
        await w.afterReply(store.get("new1")!, { reply, result });
        const body = gh.postedNow[0]!.body;
        expect(body).toMatch(/^> \[!NOTE\]\n> This is an AI review, written on behalf of Owner Name \(\[owner-gh\]/);
        expect(body).toContain("> AI can make mistakes: validate its findings before acting on them.");
        expect(body.indexOf("[!NOTE]")).toBeLessThan(body.indexOf("✅ **Fine to merge**"));
      });

      it("goes on a single review with line comments too", async () => {
        await start();
        const comments = [{ path: "src/a.ts", line: 12, body: "*Must fix* · x" }];
        await w.afterReply(store.get("new1")!, { reply: "Summary.", result: { status: "answered", merge: "fix_first", risk: "medium", comments } });
        expect(gh.reviews[0]!.review.body).toMatch(/^> \[!NOTE\]\n> This is an AI review/);
      });

      it("isn't on an answer that isn't a review", async () => {
        await start();
        await w.afterReply(store.get("new1")!, { reply: "Fixed in abc123.", result: { status: "done" } });
        expect(gh.postedNow[0]!.body).not.toContain("[!NOTE]");
      });
    });

    describe("a review's comments on lines", () => {
      const lineComments = [
        { path: "src/a.ts", line: 12, body: "*Must fix* · `x` can be null here." },
        { path: "src/b.ts", line: 30, startLine: 28, body: "*Nit* · This block repeats the one above." },
      ];
      const start = async () => {
        w = make(["acme/app"]);
        gh.issueOver = { isPr: true, author: "someone" };
        gh.comments_ = [comment({ number: 8, onPr: true, body: "/cook please review this PR" })];
        await w.poll();
      };

      it("go on the diff with the summary as one comment-only review, which replaces the 'working on it' comment", async () => {
        await start();
        await w.afterReply(store.get("new1")!, { reply: "Summary.", result: { status: "answered", comments: lineComments } });
        expect(gh.reviews).toHaveLength(1);
        expect(gh.reviews[0]!.review.body).toMatch(/^Summary\.\n\n<sub>/);
        // The "working on it" comment is gone; nothing else was posted or edited.
        expect(gh.deleted).toEqual([9001]);
        expect(gh.posted).toHaveLength(1);
        expect(gh.edits.filter((e) => e.body.includes("Summary."))).toEqual([]);
        const { review } = gh.reviews[0]!;
        expect(gh.reviews[0]).toMatchObject({ repo: "acme/app", number: 8 });
        expect(review.comments).toEqual([
          { path: "src/a.ts", line: 12, side: "RIGHT", body: `**Must fix** · \`x\` can be null here.\n${MARKER}` },
          {
            path: "src/b.ts",
            line: 30,
            side: "RIGHT",
            start_line: 28,
            start_side: "RIGHT",
            body: `**Nit** · This block repeats the one above.\n${MARKER}`,
          },
        ]);
        // Whose AI wrote them, and marked so they're never read as a /cook.
        expect(review.body).toContain("on behalf of Owner Name ([owner-gh](https://github.com/owner-gh))");
        expect(review.body).toContain(MARKER);
      });

      it("go in one PR comment when GitHub can't place a line on the diff", async () => {
        await start();
        gh.reviewErrors = ["gh api failed (1): Unprocessable Entity (HTTP 422): Line could not be resolved"];
        await w.afterReply(store.get("new1")!, { reply: "Summary.", result: { status: "answered", comments: lineComments } });
        expect(gh.reviews).toHaveLength(0);
        // As before the single review: the summary in the "working on it" comment, kept.
        expect(gh.postedNow[0]!.body).toContain("Summary.");
        expect(gh.deleted).toEqual([]);
        expect(gh.posted).toHaveLength(2);
        const fallback = gh.posted[1]!.body;
        expect(fallback).toContain("**`src/a.ts:12`**");
        expect(fallback).toContain("**`src/b.ts:28-30`**");
        expect(fallback).toContain("`x` can be null here.");
        expect(fallback.match(new RegExp(MARKER, "g"))).toHaveLength(1);
      });

      it("are tried again after a passing GitHub error, not turned into a comment", async () => {
        await start();
        gh.reviewErrors = ["HTTP 502"];
        await w.afterReply(store.get("new1")!, { reply: "Summary.", result: { status: "answered", comments: lineComments } });
        expect(gh.reviews).toHaveLength(0);
        expect(gh.posted).toHaveLength(1);
        expect(gstore.outbox()).toHaveLength(0); // backing off: not due yet
        minutes(10);
        await w.poll();
        expect(gh.reviews).toHaveLength(1);
      });

      it("leave out a comment that looks like it holds a secret", async () => {
        await start();
        const leaky = [{ path: "src/a.ts", line: 1, body: "The key is ghp_abcdefghijklmnopqrstuvwxyz0123456789" }, lineComments[0]!];
        await w.afterReply(store.get("new1")!, { reply: "Summary.", result: { status: "answered", comments: leaky } });
        expect(gh.reviews[0]!.review.comments.map((c) => c.path)).toEqual(["src/a.ts"]);
        expect(gh.reviews[0]!.review.comments[0]!.body).toContain("can be null");
      });

      it("put only the lines the diff shows on it; the rest go in one PR comment", async () => {
        await start();
        // src/a.ts line 12 is in the diff; src/b.ts shows 29-30 but not 28, so its range can't go there.
        gh.diff = new Map([
          [
            "acme/app#8",
            new Map([
              ["src/a.ts", new Set([11, 12, 13])],
              ["src/b.ts", new Set([29, 30])],
            ]),
          ],
        ]);
        await w.afterReply(store.get("new1")!, { reply: "Summary.", result: { status: "answered", comments: lineComments } });
        expect(gh.reviews.map((r) => r.review.comments.map((c) => c.path))).toEqual([["src/a.ts"]]);
        expect(gh.posted).toHaveLength(2);
        expect(gh.posted[1]!.body).toContain("**`src/b.ts:28-30`**");
        expect(gh.posted[1]!.body).not.toContain("src/a.ts");
      });

      it("go in one PR comment when none of the lines is in the diff, with no empty review", async () => {
        await start();
        gh.diff = new Map([["acme/app#8", new Map([["README.md", new Set([1])]])]]);
        await w.afterReply(store.get("new1")!, { reply: "Summary.", result: { status: "answered", comments: lineComments } });
        expect(gh.reviews).toHaveLength(0);
        expect(gh.posted[1]!.body).toContain("**`src/a.ts:12`**");
      });

      it("a retry after the review posted posts exactly the saved rest: none lost, none twice", async () => {
        await start();
        gh.diff = new Map([["acme/app#8", new Map([["src/a.ts", new Set([12])]])]]);
        gh.failPosts = 1; // the fallback comment fails once (the summary was an edit, so it's unaffected)
        await w.afterReply(store.get("new1")!, { reply: "Summary.", result: { status: "answered", comments: lineComments } });
        expect(gh.reviews).toHaveLength(1);
        expect(gh.posted).toHaveLength(1); // only the "working on it" comment
        // On the retry the diff can't be read, and src/a.ts has moved out of it: neither changes what's posted.
        gh.diff = null;
        minutes(10);
        await w.poll();
        expect(gh.reviews).toHaveLength(1);
        expect(gh.posted).toHaveLength(2);
        expect(gh.posted[1]!.body).toContain("**`src/b.ts:28-30`**");
        expect(gh.posted[1]!.body).not.toContain("src/a.ts");
        expect(gstore.outbox()).toHaveLength(0);
      });

      it("delete the 'working on it' comment on the retry when the worker stopped right after the review posted", async () => {
        await start();
        // As saved by a worker that stopped between posting the review and deleting the comment.
        gstore.enqueue({ requestId: "new1", kind: "review", repo: "acme/app", number: 8, commentId: null, url: null, outcome: null, body: "{}" });
        const item = gstore.outbox().at(-1)!;
        gstore.reviewPosted(item.id, JSON.stringify({ body: "sig", sig: "sig", comments: [], summary: "Summary.", progressId: 9001 }));
        await w.poll();
        expect(gh.deleted).toEqual([9001]);
        expect(gh.reviews).toEqual([]);
        expect(gstore.outbox()).toHaveLength(0);
      });

      it("a retry for the comments left after the review doesn't touch the deleted 'working on it' comment again", async () => {
        await start();
        gh.diff = new Map([["acme/app#8", new Map([["src/a.ts", new Set([12])]])]]);
        gh.failPosts = 1; // the off-diff comment fails once, after the review and the delete
        await w.afterReply(store.get("new1")!, { reply: "Summary.", result: { status: "answered", comments: lineComments } });
        expect(gh.deleted).toEqual([9001]);
        gh.deleteErrors = ["HTTP 404"];
        minutes(10);
        await w.poll();
        expect(gh.deleted).toEqual([9001]);
        expect(gh.deleteErrors).toEqual(["HTTP 404"]); // never asked
        expect(gh.edits.filter((e) => e.id === 9001)).toEqual([]);
        expect(gh.posted).toHaveLength(2);
      });

      it("leave a pointer in the 'working on it' comment when GitHub won't delete it", async () => {
        await start();
        gh.deleteErrors = ["HTTP 403"];
        await w.afterReply(store.get("new1")!, { reply: "Summary.", result: { status: "answered", comments: lineComments } });
        expect(gh.reviews).toHaveLength(1);
        expect(gh.deleted).toEqual([]);
        expect(gh.postedNow[0]!.body).toContain("✅ The review is posted below.");
        expect(gh.postedNow[0]!.body).not.toContain("Working on it");
        expect(gstore.outbox()).toHaveLength(0);
      });

      it("when nothing fits the diff and the summary's edit fails for now, a retry posts each part once", async () => {
        await start();
        gh.diff = new Map([["acme/app#8", new Map([["README.md", new Set([1])]])]]);
        gh.failPosts = 1; // the line comments' PR comment fails once, after the summary went in
        await w.afterReply(store.get("new1")!, { reply: "Summary.", result: { status: "answered", comments: lineComments } });
        expect(gh.postedNow[0]!.body).toContain("Summary.");
        expect(gh.posted).toHaveLength(1);
        minutes(10);
        await w.poll();
        expect(gh.edits.filter((e) => e.body.includes("Summary."))).toHaveLength(1);
        expect(gh.posted).toHaveLength(2);
        expect(gh.posted[1]!.body).toContain("**`src/a.ts:12`**");
        expect(gstore.outbox()).toHaveLength(0);
      });

      it("a passing error on the review keeps the 'working on it' comment until the review is posted", async () => {
        await start();
        gh.reviewErrors = ["HTTP 502"];
        await w.afterReply(store.get("new1")!, { reply: "Summary.", result: { status: "answered", comments: lineComments } });
        expect(gh.deleted).toEqual([]);
        minutes(10);
        await w.poll();
        expect(gh.reviews).toHaveLength(1);
        expect(gh.reviews[0]!.review.body).toContain("Summary.");
        expect(gh.deleted).toEqual([9001]);
      });

      it("put the left-out notes in the review above its signature", async () => {
        await start();
        await w.afterReply(store.get("new1")!, { reply: "Summary.", result: { status: "answered", comments: lineComments, commentsOverCap: 2 } });
        const body = gh.reviews[0]!.review.body;
        expect(body.indexOf("Summary.")).toBeLessThan(body.indexOf("2 more comments weren't posted"));
        expect(body.indexOf("2 more comments weren't posted")).toBeLessThan(body.indexOf("<sub>"));
        expect(body.match(new RegExp(MARKER, "g"))).toHaveLength(1);
      });

      it("are placed on the commit the agent reviewed, else on the head when the turn ended", async () => {
        await start();
        const sha = "a".repeat(40);
        await w.afterReply(store.get("new1")!, { reply: "Summary.", result: { status: "answered", comments: lineComments, commit: sha } });
        expect(gh.reviews[0]!.review.commit_id).toBe(sha);
        gh.reviews = [];
        store.update("new1", { status: "done" });
        gh.heads.set("acme/app#8", { sha: "b".repeat(40), open: true });
        gh.comments_.push(comment({ id: 502, number: 8, onPr: true, body: "/cook again please" }));
        await w.poll();
        const second = store.get("new2")!;
        await w.afterReply(second, { reply: "Again.", result: { status: "answered", comments: lineComments } });
        expect(gh.reviews[0]!.review.commit_id).toBe("b".repeat(40));
      });

      it("say so on the PR when every line comment was left out", async () => {
        await start();
        const leaky = [{ path: "src/a.ts", line: 1, body: "The key is ghp_abcdefghijklmnopqrstuvwxyz0123456789" }];
        await w.afterReply(store.get("new1")!, { reply: "Summary.", result: { status: "answered", comments: leaky } });
        expect(gh.reviews).toHaveLength(0);
        expect(gh.posted).toHaveLength(2);
        expect(gh.posted[1]!.body).toContain("1 line comment was left out: it looked like it held a token or key.");
        expect(gh.posted[1]!.body).not.toContain("ghp_");
      });

      it("don't repeat the left-out notes in a fallback posted beside the review", async () => {
        await start();
        gh.diff = new Map([["acme/app#8", new Map([["src/a.ts", new Set([12])]])]]);
        await w.afterReply(store.get("new1")!, { reply: "Summary.", result: { status: "answered", comments: lineComments, commentsOverCap: 2 } });
        expect(gh.reviews[0]!.review.body).toContain("2 more comments weren't posted");
        expect(gh.posted[1]!.body).toContain("src/b.ts:28-30");
        expect(gh.posted[1]!.body).not.toContain("weren't posted");
        expect(gh.posted[1]!.body).toContain("on behalf of");
      });

      it("mask a comment before cutting it to length", async () => {
        await start();
        const body = `${"y".repeat(3990)} jane@example.com and more`;
        await w.afterReply(store.get("new1")!, { reply: "Summary.", result: { status: "answered", comments: [{ path: "src/a.ts", line: 12, body }] } });
        const posted = gh.reviews[0]!.review.comments[0]!.body;
        expect(posted).not.toContain("jane");
        expect(posted).toContain("… (cut short)");
      });

      it("say how many comments were left out, and why", async () => {
        await start();
        const leaky = { path: "src/a.ts", line: 1, body: "The key is ghp_abcdefghijklmnopqrstuvwxyz0123456789" };
        await w.afterReply(store.get("new1")!, { reply: "Summary.", result: { status: "answered", comments: [leaky, lineComments[0]!], commentsOverCap: 3 } });
        const body = gh.reviews[0]!.review.body;
        expect(body).toContain("1 more comment was left out: it looked like it held a token or key.");
        expect(body).toContain("3 more comments weren't posted (over the limit of 30)");
      });

      it("aren't posted when the owner answered in Slack", async () => {
        await start();
        w.ownerJoined("new1");
        await w.afterReply(store.get("new1")!, { reply: "Summary.", result: { status: "answered", comments: lineComments } });
        expect(gh.reviews).toHaveLength(0);
        expect(gh.postedNow.map((p) => p.body).join("\n")).not.toContain("can be null");
      });
    });

    it("ignores other people, bots, its own comments, quotes and old ones", async () => {
      w = make(["acme/app"]);
      gh.comments_ = [
        comment({ id: 1, author: "stranger" }),
        comment({ id: 2, author: "owner-gh", authorType: "Bot" }),
        comment({ id: 3, body: `/cook again\n${MARKER}` }),
        comment({ id: 4, createdAt: now - 7 * 3600_000 }),
        comment({ id: 6, body: "> /cook quoted" }),
      ];
      await w.poll();
      expect(runs.news).toHaveLength(0);
      expect(runs.followUps).toHaveLength(0);
    });

    it("marks its own follow-up as from GitHub, so it doesn't count as the owner writing in Slack", async () => {
      await w.announcePr(row, PR);
      gstore.link("acme/app#3", "r1");
      gh.comments_ = [comment()];
      await w.poll();
      expect(runs.sources).toEqual(["github"]);
    });

    it("an enrolled PR is recorded on the conversation, so its merge is reported", async () => {
      w = make(["acme/app"]);
      gh.issueOver = { isPr: true, author: "owner-gh" };
      gh.comments_ = [comment({ number: 22, onPr: true })];
      await w.poll();
      expect(store.get("new1")).toMatchObject({ prUrl: "https://github.com/acme/app/pull/22", prState: "OPEN" });
    });

    it("a /cook on a PR it watches starts a fresh conversation, even when the repo isn't listed", async () => {
      await w.announcePr(row, PR);
      gh.issueOver = { isPr: true, author: "owner-gh", url: PR };
      gh.comments_ = [comment({ number: 7, onPr: true, url: `${PR}#issuecomment-9`, body: "/cookie address the reviews" })];
      await w.poll();
      expect(runs.followUps).toEqual([]);
      expect(runs.news).toEqual([expect.objectContaining({ channel: "D1", messages: [expect.stringContaining("address the reviews")] })]);
      expect(runs.prompts[0]).toMatch(/^Can you please check this GitHub PR\? /);
      expect(w.isQuiet("new1")).toBe(false);
      // The conversation that watches it is left alone.
      expect(gstore.origin("r1")).toBeUndefined();
      expect(gstore.watch("r1")).toMatchObject({ prUrl: PR });
    });

    it("a /cook on a PR that a busy conversation watches starts a fresh DM conversation at once, and leaves that conversation's turn alone", async () => {
      await w.announcePr(row, PR);
      // r1 is running a /cook from an issue, with its own "working on it" comment.
      gstore.link("acme/app#3", "r1");
      gh.comments_ = [comment()];
      await w.poll();
      store.update("r1", { status: "running" });
      const before = gstore.origin("r1")!;
      expect(before).toMatchObject({ kind: "trigger", number: 3, commentId: 501 });

      gh.issueOver = { isPr: true, author: "owner-gh", url: PR };
      gh.comments_.push(comment({ id: 502, nodeId: "IC_502", number: 7, onPr: true, url: `${PR}#issuecomment-502`, body: "/cook review this" }));
      await w.poll();
      // Started straight away, not queued behind r1.
      expect(runs.news).toEqual([expect.objectContaining({ channel: "D1", messages: ["review this"] })]);
      expect(runs.followUps).toHaveLength(1);
      expect(gstore.pending()).toEqual([]);
      expect(slack.posts.some((p) => p.text.includes("next after what I'm on now"))).toBe(false);
      expect(slack.posts.at(-1)!.text).toContain(`\`/cook\` on <${PR}|acme/app#7>`);
      expect(gh.reactions).toEqual([501, 502]);
      // r1's turn is untouched: same origin, not joined, and its progress still goes to its own comment.
      expect(gstore.origin("r1")).toEqual(before);
      expect(w.isQuiet("r1")).toBe(false);
      await w.progress(store.get("r1")!, { steps: ["Reading the issue"], elapsedMs: 20_000 });
      expect(gh.edits.at(-1)).toMatchObject({ id: before.progressId, body: expect.stringContaining("Reading the issue") });
    });

    it("a follow-up /cook on the same PR starts yet another fresh conversation", async () => {
      w = make(["acme/app"]);
      gh.issueOver = { isPr: true, author: "teammate", url: "https://github.com/acme/app/pull/8" };
      const onPr = (id: number, body: string) =>
        comment({ id, nodeId: `IC_${id}`, number: 8, onPr: true, url: `https://github.com/acme/app/pull/8#issuecomment-${id}`, body });
      gh.comments_ = [onPr(501, "/cook review this")];
      await w.poll();
      await w.afterReply(store.get("new1")!, { reply: "Looks fine.", result: { status: "answered" } });
      store.update("new1", { status: "done" });
      gh.comments_.push(onPr(502, "/cook and the tests?"));
      await w.poll();
      expect(runs.followUps).toEqual([]);
      expect(runs.news.map((n) => n.messages)).toEqual([["review this"], ["and the tests?"]]);
      expect(slack.posts.filter((p) => p.threadTs === null && p.text.includes("`/cook` on"))).toHaveLength(2);
      // Each one is a first message to a new agent thread, not "a new comment on…".
      expect(runs.prompts[1]).toMatch(/^Can you please check this GitHub PR\? https:\/\/github\.com\/acme\/app\/pull\/8#issuecomment-502\n/);
      expect(gstore.linked("acme/app#8")).toBeUndefined();
      // Each answers on the PR from its own conversation.
      await w.afterReply(store.get("new2")!, { reply: "Tests are missing.", result: { status: "answered" } });
      expect(gh.postedNow.map((p) => p.body)).toEqual([expect.stringContaining("Looks fine."), expect.stringContaining("Tests are missing.")]);
    });

    it("a fresh /cook on a PR keeps the PR linked to its first conversation, and adds no second card while another conversation watches it", async () => {
      await w.announcePr(row, PR);
      gstore.link("acme/app#7", "r1");
      gh.issueOver = { isPr: true, author: "owner-gh", url: PR };
      gh.comments_ = [comment({ number: 7, onPr: true, url: `${PR}#issuecomment-501` })];
      await w.poll();
      expect(runs.news).toHaveLength(1);
      expect(gstore.linked("acme/app#7")).toBe("r1");
      expect(gstore.watch("r1")).toMatchObject({ prUrl: PR });
      expect(gstore.watch("new1")).toBeUndefined();
      expect(store.get("new1")!.prUrl).toBeNull();
      // Findings are still fixed from r1 alone.
      store.update("new1", { status: "done" });
      gh.snap.findings = [finding()];
      await w.poll();
      expect(runs.autos.map((a) => a.id)).toEqual(["r1"]);
    });

    it("a /cook on the owner's PR that no conversation watches enrolls it once; a later /cook there adds no second card", async () => {
      w = make(["acme/app"]);
      const own = "https://github.com/acme/app/pull/20";
      gh.issueOver = { isPr: true, author: "owner-gh", url: own };
      gh.snap = snapOf({ url: own, number: 20, createdAt: 1 });
      const onPr = (id: number) => comment({ id, nodeId: `IC_${id}`, number: 20, onPr: true, url: `${own}#issuecomment-${id}` });
      gh.comments_ = [onPr(501)];
      await w.poll();
      expect(gstore.watch("new1")).toMatchObject({ prUrl: own, enrolled: 1 });
      store.update("new1", { status: "done" });
      gh.comments_.push(onPr(502));
      await w.poll();
      expect(runs.news).toHaveLength(2);
      expect(gstore.watch("new2")).toBeUndefined();
      expect(
        gstore
          .watches()
          .filter((x) => x.prUrl === own)
          .map((x) => x.requestId),
      ).toEqual(["new1"]);
      expect(gstore.linked("acme/app#20")).toBe("new1");
    });

    it("a /cook on an issue still continues the conversation linked to it", async () => {
      gstore.link("acme/app#3", "r1");
      gh.comments_ = [comment()];
      await w.poll();
      expect(runs.news).toHaveLength(0);
      expect(runs.followUps).toEqual([{ id: "r1", messages: ["why does login break on Safari?"] }]);
      expect(gstore.origin("r1")).toMatchObject({ kind: "trigger", number: 3, commentId: 501 });
      expect(runs.prompts[0]).toMatch(/^A new comment on the GitHub issue: /);
      await w.afterReply(store.get("r1")!, { reply: "Fixed.", result: { status: "answered" } });
      idle();
      gh.comments_.push(comment({ id: 502, nodeId: "IC_502", body: "/cook and on Firefox?" }));
      await w.poll();
      expect(runs.news).toHaveLength(0);
      expect(runs.followUps.map((f) => f.id)).toEqual(["r1", "r1"]);
      expect(gstore.linked("acme/app#3")).toBe("r1");
    });

    it("comes back to a /cook whose conversation was busy", async () => {
      await w.announcePr(row, PR);
      gstore.link("acme/app#3", "r1");
      store.update("r1", { status: "running" });
      gh.comments_ = [comment()];
      await w.poll();
      expect(runs.followUps).toHaveLength(0);
      idle();
      await w.poll();
      expect(runs.followUps).toHaveLength(1);
    });

    it("acknowledges a /cook on a busy conversation at once, and runs it when it's free", async () => {
      await w.announcePr(row, PR);
      gstore.link("acme/app#3", "r1");
      store.update("r1", { status: "running" });
      gh.comments_ = [comment()];
      await w.poll();
      expect(gh.reactions).toEqual([501]);
      expect(slack.posts.at(-1)!.text).toContain("next after what I'm on now");
      expect(runs.followUps).toHaveLength(0);
      minutes(7 * 60); // still waiting hours later: not dropped
      await w.poll();
      expect(gh.reactions).toEqual([501]);
      idle();
      await w.poll();
      expect(runs.followUps).toHaveLength(1);
    });

    it("copies only a link into a channel conversation", async () => {
      store.update("r1", { channelKind: "channel" });
      row = store.get("r1")!;
      await w.announcePr(row, PR);
      gstore.link("acme/app#3", "r1");
      gh.comments_ = [comment({ body: "/cook private repo detail" })];
      await w.poll();
      const note = slack.posts.find((p) => p.text.startsWith("↪️"))!;
      expect(note.text).not.toContain("private repo detail");
      expect(runs.prompts[0]).toContain("Your reply is posted there too.");
      expect(runs.prompts[0]).toContain("Use the 'github-issue-support' skill.");
    });

    it("never starts two conversations for one /cook, even if starting fails", async () => {
      w = make(["acme/app"]);
      gh.comments_ = [comment()];
      const submit = runs.submitNew.bind(runs);
      runs.submitNew = async () => {
        throw new Error("T3 down");
      };
      await w.poll();
      runs.submitNew = submit;
      await w.poll();
      expect(runs.news).toHaveLength(0);
      expect(slack.posts.filter((p) => p.text.includes("`/cook` on"))).toHaveLength(1);
      expect(slack.posts.at(-1)!.text).toContain("couldn't start on this");
      expect(gh.reactions).toEqual([]); // no 👀 for work that isn't queued
    });

    it("picks a /cook up again when the worker stopped before its conversation existed, and never starts it twice", async () => {
      gh.comments_ = [comment()];
      // The worker stops while posting the "working on it" comment: the DM heading is posted, the request isn't made.
      const post = gh.comment.bind(gh);
      gh.comment = () => new Promise<number>(() => {});
      void make().poll();
      await new Promise((r) => setTimeout(r, 0));
      expect(slack.posts.filter((p) => p.text.includes("`/cook` on"))).toHaveLength(1);
      expect(runs.news).toHaveLength(0);
      gh.comment = post;
      // Restarted: the /cook still runs.
      await make().poll();
      expect(runs.news).toHaveLength(1);

      // A worker that stops once the request is made: restarted, it doesn't start it again.
      gh.comments_.push(comment({ id: 502, number: 4, url: "https://github.com/acme/app/issues/4#issuecomment-502" }));
      const submit = runs.submitNew.bind(runs);
      runs.submitNew = (input) => {
        void submit(input);
        return new Promise<RequestRow>(() => {});
      };
      void make().poll();
      await new Promise((r) => setTimeout(r, 0));
      expect(runs.news).toHaveLength(2);
      runs.submitNew = submit;
      await make().poll();
      expect(runs.news).toHaveLength(2);
    });

    it("a /cook on an existing conversation is picked up again when the worker stopped before handing it over, and runs once when it stopped after", async () => {
      gstore.link("acme/app#3", "r1");
      gh.comments_ = [comment()];
      // The worker stops while posting the "working on it" comment: nothing was handed over yet.
      const post = gh.comment.bind(gh);
      gh.comment = () => new Promise<number>(() => {});
      void make().poll();
      await new Promise((r) => setTimeout(r, 0));
      expect(runs.followUps).toHaveLength(0);
      gh.comment = post;
      // Restarted: the /cook still runs.
      w = make();
      await w.poll();
      expect(runs.followUps).toHaveLength(1);
      store.update("r1", { status: "running" });
      await w.afterReply(store.get("r1")!, { reply: "First.", result: { status: "answered" } });
      idle();

      // The worker stops once the follow-up is accepted (the conversation is queued for it), before the call returns.
      gh.comments_.push(comment({ id: 502, body: "/cook and on Firefox?", url: "https://github.com/acme/app/issues/3#issuecomment-502", nodeId: "IC_502" }));
      const followUp = runs.submitFollowUp.bind(runs);
      runs.submitFollowUp = (...args: Parameters<typeof followUp>) => {
        void followUp(...args);
        store.update(args[0].id, { status: "queued" });
        return new Promise<void>(() => {});
      };
      void make().poll();
      await new Promise((r) => setTimeout(r, 0));
      expect(runs.followUps).toHaveLength(2);
      runs.submitFollowUp = followUp;
      // Restarted: the conversation is busy with that /cook's turn, which then ends. It isn't run again.
      w = make();
      await w.poll();
      store.update("r1", { status: "running" });
      await w.afterReply(store.get("r1")!, { reply: "Firefox too.", result: { status: "answered" } });
      idle();
      await w.poll();
      await w.poll();
      expect(runs.followUps).toHaveLength(2);
    });

    it("still answers on GitHub when the worker stopped while that answer was being written", async () => {
      gh.comments_ = [comment()];
      await w.poll();
      // Just after a restart: the turn's end is handled before GitHub has said who the owner is, and
      // the worker stops again while it waits.
      const name = gh.viewerName.bind(gh);
      gh.viewerName = () => new Promise<string>(() => {});
      void make().afterReply(store.get("new1")!, { reply: "The answer.", result: { status: "answered" } });
      await new Promise((r) => setTimeout(r, 0));
      gh.viewerName = name;
      // Restarted again: the supervisor sees the finished run once more.
      await make().afterReply(store.get("new1")!, { reply: "The answer.", result: { status: "answered" } });
      expect(gh.postedNow.map((p) => p.body)).toEqual([expect.stringContaining("The answer.")]);
    });

    it("ignores a /cook added by editing the comment later", async () => {
      w = make(["acme/app"]);
      gh.editors.set("IC_501", "someone-else");
      gh.comments_ = [comment({ createdAt: now - 60_000, updatedAt: now })];
      await w.poll();
      expect(runs.news).toHaveLength(0);
    });

    it("works in any repo, with no list of repos", async () => {
      gh.comments_ = [comment({ repo: "elsewhere/tool", url: "https://github.com/elsewhere/tool/issues/3#issuecomment-501" })];
      await w.poll();
      expect(runs.news).toHaveLength(1);
      expect(gh.reactions).toEqual([501]);
    });

    it("reads the feed from when it was first read, with no backlog, and never more than 6 hours back", async () => {
      gh.comments_ = [comment({ id: 1, createdAt: now - 5 * 60_000, updatedAt: now - 5 * 60_000 })];
      await w.poll();
      expect(gstore.cursor("feed")).toBe(new Date(now - 60_000).toISOString());
      expect(gh.feedCalls[0]).toBe(now - 60_000);
      expect(runs.news).toHaveLength(0); // written before the feed was first read
      minutes(8 * 60);
      await w.poll();
      expect(gh.feedCalls[1]).toBe(now - 6 * 3600_000);
    });

    it("a /cook still waiting is kept, even once it's gone from the feed, and a failed read loses nothing", async () => {
      await w.announcePr(row, PR);
      gstore.link("acme/app#3", "r1");
      store.update("r1", { status: "running" });
      gh.comments_ = [comment()];
      await w.poll();
      expect(gstore.pending().map((c) => c.id)).toEqual([501]);
      gh.comments_ = []; // dropped off the feed
      gh.failFeed = 1; // and GitHub fails this time
      idle();
      await w.poll();
      expect(runs.followUps).toHaveLength(1);
      expect(gstore.pending()).toEqual([]);
    });

    it("doesn't send a later Slack turn's reply to GitHub when a /cook turn never finished", async () => {
      await w.announcePr(row, PR);
      gstore.link("acme/app#3", "r1");
      gh.comments_ = [comment()];
      await w.poll();
      expect(runs.followUps).toHaveLength(1);
      // That turn failed (no afterReply, but `ended`); then the owner writes in Slack.
      await w.ended(store.get("r1")!, "failed");
      w.ownerJoined("r1");
      await w.afterReply(store.get("r1")!, { reply: "private Slack answer", result: { status: "answered" } });
      expect(gh.postedNow.map((x) => x.body)).toEqual([expect.stringContaining("couldn't finish this")]);
    });

    it("ignores a comment someone else edited, but not one from a submitted review or edited by the owner", async () => {
      w = make(["acme/app"]);
      gh.editors.set("N1", "intruder");
      gh.editors.set("N2", "");
      gh.editors.set("N4", "owner-gh");
      gh.comments_ = [
        comment({ id: 1, number: 11, updatedAt: now + 1000, nodeId: "N1" }), // edited by someone else
        comment({ id: 2, number: 12, updatedAt: now + 1000, nodeId: "N2" }), // edited, GitHub won't say who
        comment({ id: 3, number: 13, updatedAt: now + 27_000, nodeId: "N3" }), // in a review submitted later: never edited
        comment({ id: 4, number: 14, updatedAt: now + 1000, nodeId: "N4" }), // edited by the owner
      ];
      await w.poll();
      expect(runs.news).toHaveLength(2);
      expect(slack.posts.map((p) => p.text.match(/^🍪 `\/cook` on <[^|]+\|acme\/app#(\d+)>/)?.[1]).filter(Boolean)).toEqual(["13", "14"]);
    });

    it("keeps Slack text off GitHub when the owner writes in Slack during a /cook run", async () => {
      await w.announcePr(row, PR);
      gstore.link("acme/app#3", "r1");
      gh.comments_ = [comment()];
      await w.poll();
      store.update("r1", { status: "running" });
      w.ownerJoined("r1"); // the owner adds something in Slack; it joins the running turn
      await w.afterReply(store.get("r1")!, { reply: "Answer using what you said in Slack", result: { status: "answered" } });
      expect(gh.postedNow.map((x) => x.body)).toEqual([expect.stringContaining("Answered in Slack")]);
      expect(gh.postedNow[0]!.body).not.toContain("what you said");
    });

    it("keeps a /cook for later when GitHub can't say who edited it", async () => {
      w = make(["acme/app"]);
      gh.failEditedBy = true;
      gh.comments_ = [comment({ updatedAt: now + 1000 })];
      await w.poll();
      expect(runs.news).toHaveLength(0);
      gh.failEditedBy = false;
      await w.poll();
      expect(runs.news).toHaveLength(1);
    });

    it("a /cook on the owner's own PR turns on automatic handling for it", async () => {
      w = make(["acme/app"]);
      const own = "https://github.com/acme/app/pull/20";
      gh.issueOver = { isPr: true, author: "owner-gh", url: own };
      gh.comments_ = [comment({ number: 20, onPr: true, url: `${own}#issuecomment-1` })];
      gh.snap = snapOf({ url: own, number: 20, createdAt: 1 }); // opened long before
      await w.poll();
      expect(gstore.watch("new1")).toMatchObject({ prUrl: own, enrolled: 1 });
      store.update("new1", { status: "done" });
      await w.poll(); // first look: baseline
      gh.snap.findings = [finding({ url: `${own}#discussion_r1` })];
      await w.poll();
      expect(runs.autos.map((a) => a.id)).toEqual(["new1"]);
    });

    it("starts a new DM conversation when the issue's conversation is in a channel it can't post in", async () => {
      store.update("r1", { channel: "C9", channelKind: "private_channel" });
      row = store.get("r1")!;
      await w.announcePr(row, PR);
      gstore.link("acme/app#3", "r1");
      slack.lost.set("C9", "not_in_channel");
      gh.comments_ = [comment()];
      await w.poll();
      expect(runs.followUps).toHaveLength(0);
      expect(runs.news).toHaveLength(1);
      expect(runs.news[0]!.channel).toBe("D1");
      // The issue moves to the new conversation; r1's own PR isn't touched.
      expect(gstore.linked("acme/app#3")).toBe("new1");
      expect(gstore.watch("r1")).toMatchObject({ prUrl: PR });
      expect(gh.reactions).toEqual([501]);
      expect(gh.posted.map((p) => p.body)).toEqual([expect.stringContaining("Working on it.")]);
      // Handled once.
      await w.poll();
      expect(runs.news).toHaveLength(1);
    });

    it("a /cook on a PR whose conversation is in a channel it can't post in starts a fresh DM one, and the PR keeps one card", async () => {
      store.update("r1", { channel: "C9", channelKind: "private_channel" });
      row = store.get("r1")!;
      await w.announcePr(row, PR);
      slack.lost.set("C9", "not_in_channel");
      gh.issueOver = { isPr: true, author: "owner-gh", url: PR };
      gh.comments_ = [comment({ number: 7, onPr: true, url: `${PR}#issuecomment-501` })];
      await w.poll();
      // The unreachable channel isn't tried: a PR's /cook never goes to an existing conversation.
      expect(runs.followUps).toHaveLength(0);
      expect(runs.news).toEqual([expect.objectContaining({ channel: "D1" })]);
      expect(gh.reactions).toEqual([501]);
      // Still watched by the conversation that opened it; the fresh one adds no second card.
      await w.poll();
      expect(gstore.watch("r1")).toMatchObject({ prUrl: PR });
      expect(gstore.watch("new1")).toBeUndefined();
      expect(runs.news).toHaveLength(1);
    });

    it("keeps trying a /cook when Slack fails for another reason", async () => {
      await w.announcePr(row, PR);
      gstore.link("acme/app#3", "r1");
      slack.lost.set("C1", "ratelimited");
      gh.comments_ = [comment()];
      await w.poll();
      expect(runs.news).toHaveLength(0);
      expect(gh.reactions).toEqual([]);
      slack.lost.clear();
      await w.poll();
      expect(runs.followUps).toHaveLength(1);
    });

    it("doesn't enroll someone else's PR", async () => {
      w = make(["acme/app"]);
      gh.issueOver = { isPr: true, author: "teammate" };
      gh.comments_ = [comment({ number: 21, onPr: true })];
      await w.poll();
      expect(gstore.watch("new1")).toBeUndefined();
    });

    it("ties the GitHub destination before the turn starts, so a Slack message while it starts stays in Slack", async () => {
      w = make(["acme/app"]);
      gh.comments_ = [comment()];
      // The owner replies in the new DM thread the moment the conversation exists.
      const submit = runs.submitNew.bind(runs);
      runs.submitNew = async (input) => {
        const created = await submit(input);
        w.ownerJoined(created.id);
        store.update(created.id, { status: "running" });
        w.ownerJoined(created.id);
        return created;
      };
      await w.poll();
      await w.afterReply(store.get("new1")!, { reply: "uses the Slack note", result: { status: "answered" } });
      expect(gh.postedNow.map((x) => x.body)).toEqual([expect.stringContaining("Answered in Slack")]);
    });

    it("in a channel conversation, a /cook answer goes to GitHub and the thread gets a link", async () => {
      store.update("r1", { channelKind: "channel" });
      row = store.get("r1")!;
      await w.announcePr(row, PR);
      gstore.link("acme/app#3", "r1");
      gh.comments_ = [comment()];
      await w.poll();
      expect(w.isQuiet("r1")).toBe(true);
      await w.afterReply(store.get("r1")!, { reply: "Private detail about the repo", result: { status: "answered" }, quiet: true });
      expect(gh.postedNow.map((x) => x.body)).toEqual([expect.stringContaining("Private detail")]);
      const last = slack.posts.at(-1)!.text;
      expect(last).toContain("Answered on GitHub");
      expect(last).not.toContain("Private detail");
    });

    it("a channel /cook that asks something posts a link in the channel, and counts as the owner's own (not auto)", async () => {
      store.update("r1", { channelKind: "channel" });
      row = store.get("r1")!;
      await w.announcePr(row, PR);
      gstore.link("acme/app#3", "r1");
      gh.comments_ = [comment()];
      await w.poll();
      expect(w.isQuiet("r1")).toBe(true);
      expect(w.isAuto("r1")).toBe(false);
      expect(w.slackReplacement("r1", false)).toContain("I need something from you");
      expect(w.slackReplacement("r1", true)).toContain("couldn't answer");
    });

    it("doesn't post an answer that looks like it holds a secret", async () => {
      w = make(["acme/app"]);
      gh.comments_ = [comment()];
      await w.poll();
      await w.afterReply(store.get("new1")!, { reply: `use ghp_${"b".repeat(36)}`, result: { status: "answered" } });
      // Only the "working on it" comment, which now says the answer stayed in Slack.
      expect(gh.postedNow.map((x) => x.body)).toEqual([expect.stringContaining("The answer stayed in Slack")]);
      expect(JSON.stringify(gh.edits)).not.toContain("ghp_");
      expect(slack.posts.at(-1)!.text).toContain("looked like it contained a token");
    });

    describe('the "working on it" comment', () => {
      it("is posted straight away, shows the first step at once and then every 2 minutes, then becomes the answer", async () => {
        w = make(["acme/app"]);
        gh.comments_ = [comment()];
        await w.poll();
        expect(gh.posted.map((p) => p.body)).toEqual([expect.stringContaining("Working on it.")]);
        const row = store.get("new1")!;
        await w.progress(row, { steps: [], elapsedMs: 10_000 });
        expect(gh.edits).toHaveLength(0); // no step yet, and under 2 minutes
        await w.progress(row, { steps: ["Reading the issue"], elapsedMs: 20_000 });
        expect(gh.edits).toHaveLength(1); // the first step: at once
        expect(gh.edits[0]).toMatchObject({ repo: "acme/app", kind: "issue", id: 9001 });
        expect(gh.edits[0]!.body).toContain("**Working on it**\n\n⏳ _Reading the issue_ (1 min)\n\nThe answer replaces this comment.");
        expect(gh.edits[0]!.body).toContain(MARKER);
        minutes(1);
        await w.progress(row, { steps: ["Reading the issue", "Checking the cookie code"], elapsedMs: 80_000 });
        expect(gh.edits).toHaveLength(1); // then at most every 2 minutes
        minutes(1);
        await w.progress(row, { steps: ["Reading the issue", "Checking the cookie code"], elapsedMs: 140_000 });
        expect(gh.edits).toHaveLength(2);
        // The Slack status line's layout: the current step on top, then the finished ones, latest first.
        expect(gh.edits[1]!.body).toContain("⏳ _Checking the cookie code_ (2 min)\n_Done so far, latest first:_\n✅ Reading the issue");
        minutes(1);
        await w.progress(row, { steps: ["Reading the issue", "Checking the cookie code", "Writing it up"], elapsedMs: 200_000 });
        expect(gh.edits).toHaveLength(2);
        minutes(1);
        await w.progress(row, { steps: ["Reading the issue", "Checking the cookie code", "Writing it up"], elapsedMs: 260_000 });
        expect(gh.edits).toHaveLength(3);
        await w.afterReply(store.get("new1")!, { reply: "The cookie is SameSite=None.", result: { status: "answered" } });
        expect(gh.posted).toHaveLength(1);
        expect(gh.postedNow[0]!.body).toContain("The cookie is SameSite=None.");
        expect(gh.postedNow[0]!.body).not.toContain("Working on it");
      });

      it("on a public repo shows only the minutes, never the agent's steps", async () => {
        w = make(["acme/app"]);
        gh.publicRepos.add("acme/app");
        gh.comments_ = [comment()];
        await w.poll();
        expect(gh.posted[0]!.body).toContain("**Working on it.** The answer replaces this comment.");
        expect(gh.posted[0]!.body).not.toContain("My steps show here");
        const row = store.get("new1")!;
        await w.progress(row, { steps: ["Reading private-org/secret-repo/src/auth.ts"], elapsedMs: 20_000 });
        minutes(2);
        await w.progress(row, { steps: ["Reading private-org/secret-repo/src/auth.ts", "Checking OPS-12 on internal.example"], elapsedMs: 140_000 });
        expect(gh.edits).toHaveLength(2);
        for (const e of gh.edits) expect(e.body).toContain("⏳ Still working");
        expect(JSON.stringify(gh.edits)).not.toMatch(/secret-repo|OPS-12|internal\.example/);
        // Visibility is read once, then reused.
        expect(gh.visibilityCalls).toBe(1);
      });

      it("reads visibility again after 10 minutes, so a repo made public stops showing steps", async () => {
        w = make(["acme/app"]);
        gh.comments_ = [comment()];
        await w.poll();
        const row = store.get("new1")!;
        await w.progress(row, { steps: ["Reading private-org/secret-repo"], elapsedMs: 20_000 });
        expect(gh.edits.at(-1)!.body).toContain("secret-repo");
        const calls = gh.visibilityCalls;
        // Made public while the agent works: within the 10 minutes, the cached answer stands.
        gh.publicRepos.add("acme/app");
        minutes(3);
        await w.progress(row, { steps: ["Reading private-org/secret-repo", "Checking OPS-12"], elapsedMs: 200_000 });
        expect(gh.visibilityCalls).toBe(calls);
        expect(gh.edits.at(-1)!.body).toContain("OPS-12");
        // Past them, it's read again. Before: "private" was kept until the worker restarted.
        minutes(8);
        await w.progress(row, { steps: ["Reading private-org/secret-repo", "Checking OPS-12", "Writing to internal.example"], elapsedMs: 700_000 });
        expect(gh.visibilityCalls).toBe(calls + 1);
        expect(gh.edits.at(-1)!.body).not.toMatch(/secret-repo|OPS-12|internal\.example/);
      });

      it("shows no steps when the repo's visibility can't be read (counted as public), and asks again next time", async () => {
        w = make(["acme/app"]);
        gh.visibilityFails.add("acme/app");
        gh.comments_ = [comment()];
        await w.poll();
        expect(gh.posted[0]!.body).not.toContain("My steps show here");
        await w.progress(store.get("new1")!, { steps: ["Reading private-org/secret-repo"], elapsedMs: 20_000 });
        expect(gh.edits).toHaveLength(1);
        expect(gh.edits[0]!.body).not.toContain("secret-repo");
        // GitHub answers again: a private repo's steps show.
        gh.visibilityFails.clear();
        minutes(2);
        await w.progress(store.get("new1")!, { steps: ["Reading private-org/secret-repo"], elapsedMs: 140_000 });
        expect(gh.edits[1]!.body).toContain("⏳ _Reading private-org/secret-repo_");
      });

      it("shows only the latest steps, and nothing once the owner joined in Slack", async () => {
        w = make(["acme/app"]);
        gh.comments_ = [comment()];
        await w.poll();
        minutes(2);
        await w.progress(store.get("new1")!, { steps: ["s1", "s2", "s3", "s4", "s5", "s6", "s7", "s8"], elapsedMs: 120_000 });
        expect(gh.edits[0]!.body).not.toContain("✅ s2");
        expect(gh.edits[0]!.body).toContain("✅ s3");
        expect(gh.edits[0]!.body).toContain("⏳ _s8_");
        store.update("new1", { status: "running" });
        w.ownerJoined("new1");
        minutes(5);
        await w.progress(store.get("new1")!, { steps: ["s9"], elapsedMs: 420_000 });
        expect(gh.edits).toHaveLength(1);
      });

      it("says when the owner stopped it or it failed, and a retry updates it straight away", async () => {
        w = make(["acme/app"]);
        gh.comments_ = [comment()];
        await w.poll();
        await w.ended(store.get("new1")!, "stopped");
        expect(gh.postedNow[0]!.body).toContain("Stopped by its owner.");
        // `retry`: the same comment, no 2-minute wait for the first update.
        await w.progress(store.get("new1")!, { steps: ["Trying again"], elapsedMs: 10_000 });
        expect(gh.postedNow[0]!.body).toContain("⏳ _Trying again_");
        minutes(1);
        await w.afterReply(store.get("new1")!, { reply: "Gave up", result: { status: "failed" } });
        expect(gh.postedNow[0]!.body).toContain("couldn't finish this");
        await w.ended(store.get("new1")!, "failed");
        expect(gh.edits.filter((e) => e.body.includes("couldn't finish this"))).toHaveLength(2);
      });

      it('a late "stopped" edit that failed never replaces the answer of the retry that followed', async () => {
        gh.comments_ = [comment()];
        await w.poll();
        // Stopped: editing the comment fails, so it waits a minute in the outbox.
        gh.failEdits = 1;
        await w.ended(store.get("new1")!, "stopped");
        await w.afterReply(store.get("new1")!, { reply: "Stopped by you.", result: null });
        // `retry` answers before then.
        await w.afterReply(store.get("new1")!, { reply: "The answer.", result: { status: "answered" } });
        expect(gh.postedNow[0]!.body).toContain("The answer.");
        minutes(2);
        await w.poll();
        expect(gh.postedNow[0]!.body).toContain("The answer.");
      });

      it("shows a retry's first step at once, as on the first try", async () => {
        gh.comments_ = [comment()];
        await w.poll();
        await w.progress(store.get("new1")!, { steps: ["Reading the issue"], elapsedMs: 20_000 });
        // Stopped, then `retry`: no step yet on its first poll, then its first step.
        await w.ended(store.get("new1")!, "stopped");
        await w.afterReply(store.get("new1")!, { reply: "Stopped by you.", result: null });
        await w.progress(store.get("new1")!, { steps: [], elapsedMs: 5_000 });
        await w.progress(store.get("new1")!, { steps: ["Trying again"], elapsedMs: 20_000 });
        expect(gh.postedNow[0]!.body).toContain("⏳ _Trying again_");
      });

      it("a requested review's comment carries the AI notice from the start", async () => {
        // Covered with the answer in "posts the review on the PR"; here, the progress edit keeps it.
        w = make(["acme/app"]);
        gh.comments_ = [comment()];
        await w.poll();
        gstore.setOrigin({ ...gstore.origin("new1")!, auto: 1 });
        minutes(2);
        await w.progress(store.get("new1")!, { steps: ["Reading the diff"], elapsedMs: 120_000 });
        expect(gh.edits[0]!.body).toMatch(/^> \[!NOTE\]/);
      });

      it('posts the answer as a new comment when the "working on it" one was deleted or never posted', async () => {
        w = make(["acme/app"]);
        gh.comments_ = [comment()];
        await w.poll();
        gh.failEdits = 1;
        gh.editError = "gh: Not Found (HTTP 404)";
        await w.afterReply(store.get("new1")!, { reply: "Answer after delete", result: { status: "answered" } });
        expect(gh.posted.map((p) => p.body)).toEqual([expect.stringContaining("Working on it."), expect.stringContaining("Answer after delete")]);

        // Posting it failed: the answer is a new comment, as before.
        store.update("new1", { status: "done" });
        gh.failPosts = 1;
        gh.comments_.push(comment({ id: 502, body: "/cook again" }));
        await w.poll();
        expect(runs.followUps).toHaveLength(1);
        await w.afterReply(store.get("new1")!, { reply: "Second answer", result: { status: "answered" } });
        expect(gh.posted.at(-1)!.body).toContain("Second answer");
        expect(gh.edits).toHaveLength(0);
      });

      it("posts it once when a follow-up /cook can't be queued and is tried again", async () => {
        await w.announcePr(row, PR);
        gstore.link("acme/app#3", "r1");
        gh.comments_ = [comment()];
        const submit = runs.submitFollowUp.bind(runs);
        let fails = 2;
        runs.submitFollowUp = async (...args: Parameters<typeof submit>) => {
          if (fails-- > 0) throw new Error("T3 down");
          return submit(...args);
        };
        await w.poll();
        await w.poll();
        await w.poll();
        expect(runs.followUps).toHaveLength(1);
        expect(gh.posted.filter((p) => p.body.includes("Working on it."))).toHaveLength(1);
        // It said "couldn't finish" while failing; the next update replaces that straight away.
        expect(gh.postedNow[0]!.body).toContain("couldn't finish this");
        await w.progress(store.get("r1")!, { steps: [], elapsedMs: 5_000 });
        expect(gh.postedNow[0]!.body).toContain("**Working on it**\n\n⏳ Still working (1 min)\n\nThe answer replaces this comment.");
      });

      it("shows the minutes when the agent hasn't written a step yet", async () => {
        w = make(["acme/app"]);
        gh.comments_ = [comment()];
        await w.poll();
        minutes(4);
        await w.progress(store.get("new1")!, { steps: [], elapsedMs: 240_000 });
        expect(gh.edits.map((e) => e.body)).toEqual([
          expect.stringContaining("**Working on it**\n\n⏳ Still working (4 min)\n\nThe answer replaces this comment."),
        ]);
      });

      it("is a reply in the review thread for an inline /cook, edited there", async () => {
        w = make(["acme/app"]);
        gh.comments_ = [comment({ kind: "review", onPr: true, number: 8, id: 77 })];
        await w.poll();
        expect(gh.replies).toEqual([{ commentId: 77, body: expect.stringContaining("Working on it.") }]);
        minutes(2);
        await w.progress(store.get("new1")!, { steps: ["Looking"], elapsedMs: 120_000 });
        expect(gh.edits[0]).toMatchObject({ kind: "review", id: 8001 });
      });
    });

    it("doesn't answer on GitHub for turns Slack started", async () => {
      await w.afterReply(row, { reply: "private Slack stuff", result: { status: "answered" } });
      expect(gh.posted).toHaveLength(0);
    });
  });
});

// ---- The supervisor with GitHub support -----------------------------------------------------

class SupSlack implements SlackPort {
  posts: Array<{ threadTs: string | null; text: string }> = [];
  #n = 0;
  async post(_c: string, threadTs: string | null, text: string) {
    this.posts.push({ threadTs, text });
    return `p${++this.#n}`;
  }
  async update() {}
  async remove() {}
  async upload() {}
}

class SupT3 implements T3Port {
  view: ThreadView = { threadId: "t1", status: "running", latestRunId: null, pendingRequestCount: 0, messages: [] };
  sent: string[] = [];
  async ensureProject() {}
  async start(_d: string, _p: string, _o?: StartOptions) {
    return { threadId: "t1" };
  }
  async send(_t: string, prompt: string) {
    this.sent.push(prompt);
    this.view = { ...this.view, status: "running" };
  }
  async show() {
    return structuredClone(this.view);
  }
  async ask() {
    return "QUEUE";
  }
  finish(runId: string, text: string, status = "completed") {
    this.view = { ...this.view, status, latestRunId: runId, messages: [{ role: "assistant", runId, text }] };
  }
}

/** A real Supervisor wired to a watcher, with an idle conversation that opened PR. */
async function supWorld() {
  let now = 5_000_000;
  const store = new Store(":memory:", () => now);
  const gstore = new GithubStore(":memory:", () => now);
  const gh = new FakeGh();
  gh.snap.createdAt = now;
  const slack = new SupSlack();
  const t3 = new SupT3();
  let watcher: GithubWatcher;
  const sup = new Supervisor({
    config: {
      botName: "Cookie",
      workspace: mkdtempSync(path.join(os.tmpdir(), "gh-supw-")),
      agent: { provider: "claudeAgent", model: "m" },
      maxConcurrentRuns: 2,
      heartbeatMs: 1e9,
      longRunNoticeMs: 1e9,
      statusDelayMs: 0,
      draftFollowUpMs: 1e9,
    },
    store,
    t3,
    slack,
    usage: () => null,
    now: () => now,
    log: () => {},
    hooks: {
      isQuiet: (id) => watcher.isQuiet(id),
      isAuto: (id) => watcher.isAuto(id),
      ownerJoined: (id) => watcher.ownerJoined(id),
      afterReply: (r, e) => watcher.afterReply(r, e),
      announcePr: (r, u) => watcher.announcePr(r, u),
    },
  });
  const ghSlack: GithubSlack = {
    post: (c, t, x) => slack.post(c, t, x),
    update: async () => {},
    openDm: async () => "D1",
    userName: async () => "Owner",
    permalink: async () => undefined,
  };
  watcher = new GithubWatcher({
    gh,
    gstore,
    store,
    runs: sup,
    slack: ghSlack,
    settings: { bots: BOTS, maxRounds: 3, maxCiFixes: 3 },
    ownerId: () => "U1",
    now: () => now,
    log: () => {},
  });
  await sup.submitNew({ channel: "D1", threadTs: "1.1", requester: { id: "U1", name: "Owner" }, channelKind: "dm", messages: ["add retry"] });
  t3.finish("run:1", `Opened it.\n\`\`\`json reply-result\n${JSON.stringify({ status: "done", prUrl: PR })}\n\`\`\``);
  now += 1000;
  await sup.tick();
  const id = store.listByStatus("done")[0]!.id;
  return { store, gstore, gh, slack, t3, sup, watcher, id, advance: (ms: number) => (now += ms) };
}

/** A Supervisor and watcher on these databases, wired as the worker does (built again for a restart). */
function bootWorker(w: { store: Store; gstore: GithubStore; gh: FakeGh; slack: SupSlack; t3: SupT3; now: () => number }) {
  let watcher: GithubWatcher;
  const sup = new Supervisor({
    config: {
      botName: "Cookie",
      workspace: mkdtempSync(path.join(os.tmpdir(), "gh-boot-")),
      agent: { provider: "claudeAgent", model: "m" },
      maxConcurrentRuns: 2,
      heartbeatMs: 1e9,
      longRunNoticeMs: 1e9,
      statusDelayMs: 0,
      draftFollowUpMs: 1e9,
    },
    store: w.store,
    t3: w.t3,
    slack: w.slack,
    usage: () => null,
    now: w.now,
    log: () => {},
    hooks: combineHooks({
      isQuiet: (id) => watcher.isQuiet(id),
      isAuto: (id) => watcher.isAuto(id),
      slackReplacement: (id, f) => watcher.slackReplacement(id, f),
      ownerJoined: (id) => watcher.ownerJoined(id),
      afterReply: (r, e) => watcher.afterReply(r, e),
      announcePr: (r, u) => watcher.announcePr(r, u),
      progress: (r, p) => watcher.progress(r, p),
      ended: (r, how) => watcher.ended(r, how),
    }),
  });
  const ghSlack: GithubSlack = {
    post: (c, t, x) => w.slack.post(c, t, x),
    update: async () => {},
    openDm: async () => "D1",
    userName: async () => "Owner",
    permalink: async () => undefined,
  };
  watcher = new GithubWatcher({
    gh: w.gh,
    gstore: w.gstore,
    store: w.store,
    runs: sup,
    slack: ghSlack,
    settings: { bots: BOTS, maxRounds: 3, maxCiFixes: 3 },
    ownerId: () => "U1",
    now: w.now,
    log: () => {},
  });
  return { sup, watcher };
}

describe("Supervisor with GitHub support", () => {
  describe("a worker that stops after a /cook turn's answer was handed to GitHub, before the turn's end was saved", () => {
    /**
     * A /cook answered in `kind` of conversation: an existing channel one linked to the issue, or a
     * new DM one. The worker stops while GitHub is being sent the answer (the hook has run, the
     * turn's end isn't saved), then restarts on the same databases and sees the finished run again.
     */
    async function stopWhileAnswering(kind: "channel" | "dm", reply: string, status: string, opts: { followUp?: boolean } = {}) {
      let now = 5_000_000;
      const world = {
        store: new Store(":memory:", () => now),
        gstore: new GithubStore(":memory:", () => now),
        gh: new FakeGh(),
        slack: new SupSlack(),
        t3: new SupT3(),
        now: () => now,
      };
      const { store, gstore, gh, slack, t3 } = world;
      let { sup, watcher } = bootWorker(world);
      let run = 1;
      if (kind === "channel") {
        await sup.submitNew({ channel: "C1", threadTs: "1.1", requester: { id: "U1", name: "Owner" }, channelKind: "channel", messages: ["look at #3"] });
        t3.finish(`run:${run++}`, `Looked.\n\`\`\`json reply-result\n${JSON.stringify({ status: "answered" })}\n\`\`\``);
        now += 1000;
        await sup.tick();
        gstore.link("acme/app#3", store.listByStatus("done")[0]!.id);
      }
      gh.comments_ = [
        {
          id: 9,
          kind: "issue",
          author: "owner-gh",
          authorType: "User",
          body: "/cook why?",
          url: "https://github.com/acme/app/issues/3#issuecomment-9",
          repo: "acme/app",
          number: 3,
          onPr: false,
          createdAt: now,
          updatedAt: now,
          nodeId: "N9",
        },
      ];
      await watcher.poll();
      const id = store.listByStatus("running")[0]!.id;
      // The owner writes in the thread while it runs: sent on to T3, its run follows this one.
      if (opts.followUp) await sup.submitFollowUp(store.get(id)!, { id: "U1", name: "Owner" }, ["also check Firefox"]);
      const before = slack.posts.length;
      t3.finish(`run:${run}`, `${reply}\n\`\`\`json reply-result\n${JSON.stringify({ status })}\n\`\`\``);
      now += 1000;
      // Stops while the answer is being sent to GitHub.
      const edit = gh.editComment.bind(gh);
      gh.editComment = () => new Promise<void>(() => {});
      void sup.tick();
      await new Promise((r) => setTimeout(r, 0));
      expect(store.get(id)!.status).toBe("running");
      gh.editComment = edit;
      // Restarted on the same databases: the run is seen again, and the next GitHub poll sends what's waiting.
      ({ sup, watcher } = bootWorker(world));
      await sup.recover();
      // The follow-up's run finished meanwhile: it's the one the restarted worker sees end.
      if (opts.followUp)
        t3.view = {
          ...t3.view,
          messages: [
            ...t3.view.messages,
            { role: "assistant", runId: `run:${run + 1}`, text: `Firefox too.\n\`\`\`json reply-result\n${JSON.stringify({ status: "answered" })}\n\`\`\`` },
          ],
          latestRunId: `run:${run + 1}`,
        };
      await sup.tick();
      await watcher.poll();
      return { store, gh, slack, t3, sup, watcher, id, slackAfter: slack.posts.slice(before).map((p) => p.text), advance: (ms: number) => (now += ms) };
    }

    it("a channel /cook stays quiet: the answer goes on GitHub once, never in the channel", async () => {
      const { store, gh, slack, t3, sup, watcher, id, slackAfter, advance } = await stopWhileAnswering("channel", "The secret plan is X.", "answered");
      expect(slackAfter.some((t) => t.includes("secret plan is X"))).toBe(false);
      expect(gh.postedNow.map((p) => p.body)).toEqual([expect.stringContaining("The secret plan is X.")]);
      expect(store.get(id)!.status).toBe("done");
      // The next /cook there is a turn of its own: answered on GitHub too, still not in the channel.
      const before = slack.posts.length;
      gh.comments_.push({ ...gh.comments_[0]!, id: 10, body: "/cook and then?", url: "https://github.com/acme/app/issues/3#issuecomment-10", nodeId: "N10" });
      await watcher.poll();
      t3.finish("run:3", `Then Y.\n\`\`\`json reply-result\n${JSON.stringify({ status: "answered" })}\n\`\`\``);
      advance(1000);
      await sup.tick();
      expect(gh.postedNow.map((p) => p.body)).toEqual([expect.stringContaining("The secret plan is X."), expect.stringContaining("Then Y.")]);
      expect(slack.posts.slice(before).some((p) => p.text.includes("Then Y."))).toBe(false);
    });

    it("a DM /cook's reply is posted once", async () => {
      const { store, gh, id, slackAfter } = await stopWhileAnswering("dm", "The answer.", "answered");
      expect(slackAfter.filter((t) => t.includes("The answer."))).toHaveLength(1);
      expect(gh.postedNow.map((p) => p.body)).toEqual([expect.stringContaining("The answer.")]);
      expect(store.get(id)!.status).toBe("done");
    });

    it("a follow-up's run that ends after the restart still has its reply posted", async () => {
      const { store, id, slackAfter } = await stopWhileAnswering("channel", "Safari is fine.", "answered", { followUp: true });
      expect(slackAfter.filter((t) => t.includes("Firefox too."))).toHaveLength(1);
      expect(store.get(id)!.status).toBe("done");
    });

    it("a /cook question is asked on GitHub once", async () => {
      for (const kind of ["channel", "dm"] as const) {
        const { store, gh, id } = await stopWhileAnswering(kind, "Which browser version?", "needs_input");
        expect(gh.postedNow.filter((p) => p.body.includes("Which browser version?"))).toHaveLength(1);
        expect(store.get(id)!.status).toBe("needs_input");
      }
    });
  });

  it("a /cook on an existing conversation that the worker stopped before T3 had it: failed after the restart, not run again by itself, and `retry` sends it once", async () => {
    let now = 5_000_000;
    const world = {
      store: new Store(":memory:", () => now),
      gstore: new GithubStore(":memory:", () => now),
      gh: new FakeGh(),
      slack: new SupSlack(),
      t3: new SupT3(),
      now: () => now,
    };
    const { store, gstore, gh, t3 } = world;
    let { sup, watcher } = bootWorker(world);
    await sup.submitNew({ channel: "D1", threadTs: "1.1", requester: { id: "U1", name: "Owner" }, channelKind: "dm", messages: ["look at #3"] });
    t3.finish("run:1", `Looked.\n\`\`\`json reply-result\n${JSON.stringify({ status: "answered" })}\n\`\`\``);
    now += 1000;
    await sup.tick();
    const id = store.listByStatus("done")[0]!.id;
    gstore.link("acme/app#3", id);
    gh.comments_ = [
      {
        id: 9,
        kind: "issue",
        author: "owner-gh",
        authorType: "User",
        body: "/cook check Safari",
        url: "https://github.com/acme/app/issues/3#issuecomment-9",
        repo: "acme/app",
        number: 3,
        onPr: false,
        createdAt: now,
        updatedAt: now,
        nodeId: "N9",
      },
    ];
    // The worker stops while the /cook's prompt is being sent to T3.
    const send = t3.send.bind(t3);
    t3.send = () => new Promise<void>(() => {});
    void watcher.poll();
    await new Promise((r) => setTimeout(r, 0));
    expect(store.get(id)!.status).toBe("running");
    t3.send = send;
    // Restarted: that turn fails (the owner is told, as for any turn that couldn't start), and the /cook isn't sent again by itself.
    ({ sup, watcher } = bootWorker(world));
    await sup.recover();
    await watcher.poll();
    await watcher.poll();
    expect(store.get(id)!.status).toBe("failed");
    expect(t3.sent).toEqual([]);
    await sup.retry(store.get(id)!);
    expect(t3.sent).toHaveLength(1);
    expect(t3.sent[0]!.match(/check Safari/g)).toHaveLength(1);
  });

  it("a review turn that fails with red CI: one try and one tag, and CI waits in that poll too", async () => {
    // With the same checks red on the base branch (a ping each poll used to replace the failed state),
    // and without (the flaky-job rerun used to start in the same poll).
    for (const baseFailing of [["lint"], []]) {
      const { gstore, gh, slack, t3, watcher, id } = await supWorld();
      let sends = 0;
      t3.send = async () => {
        sends++;
        throw new Error("T3 isn't running");
      };
      gh.snap.findings = [finding()];
      gh.snap.ci = "FAILURE";
      gh.snap.checks = [{ name: "lint", state: "FAILURE", url: "https://github.com/acme/app/actions/runs/9/job/1" }];
      gh.snap.baseFailing = baseFailing;
      for (let i = 0; i < 3; i++) await watcher.poll();
      expect(sends).toBe(1);
      expect(slack.posts.filter((p) => p.text.startsWith("<@U1> ⚠️"))).toHaveLength(1);
      expect(gstore.watch(id)!.stuck).toBe("failed");
      expect(gstore.origin(id)?.kind).toBe("review");
      expect(gh.reruns).toEqual([]);
    }
  });

  it("a review turn the owner joined still undoes what it booked when stopped, or lost to a restart", async () => {
    const { store, gstore, gh, t3, sup, watcher, id } = await supWorld();
    const f = finding();
    gh.snap.findings = [f];
    await watcher.poll();
    expect(store.get(id)!.status).toBe("running");
    watcher.ownerJoined(id); // the owner wrote in the thread while it ran
    watcher.pause(id);
    await sup.stop(store.get(id)!);
    expect(gstore.watch(id)).toMatchObject({ rounds: 0, stuck: "failed" });
    expect(gstore.seen(`finding:${f.commentId}`)).toBe(false);
    // resume: the finding goes to a fresh turn.
    expect(await watcher.command(store.get(id)!, "resume")).toContain("Back on");
    await watcher.poll();
    expect(t3.sent).toHaveLength(2);

    // A restart: a joined turn left running before it reached T3 is failed by recover(), with the same undo.
    watcher.ownerJoined(id);
    store.update(id, { status: "running", t3ThreadId: null });
    await sup.recover();
    expect(gstore.watch(id)).toMatchObject({ rounds: 0, stuck: "failed" });
    expect(gstore.seen(`finding:${f.commentId}`)).toBe(false);
  });

  it("stop during an automatic review turn undoes what it booked: findings back, no false Ready", async () => {
    let now = 5_000_000;
    const store = new Store(":memory:", () => now);
    const gstore = new GithubStore(":memory:", () => now);
    const gh = new FakeGh();
    gh.snap.createdAt = now;
    const slack = new SupSlack();
    const t3 = new SupT3();
    let watcher: GithubWatcher;
    const sup = new Supervisor({
      config: {
        botName: "Cookie",
        workspace: mkdtempSync(path.join(os.tmpdir(), "gh-sup4-")),
        agent: { provider: "claudeAgent", model: "m" },
        maxConcurrentRuns: 2,
        heartbeatMs: 1e9,
        longRunNoticeMs: 1e9,
        statusDelayMs: 0,
        draftFollowUpMs: 1e9,
      },
      store,
      t3,
      slack,
      usage: () => null,
      now: () => now,
      log: () => {},
      hooks: {
        isQuiet: (id) => watcher.isQuiet(id),
        isAuto: (id) => watcher.isAuto(id),
        ownerJoined: (id) => watcher.ownerJoined(id),
        afterReply: (r, e) => watcher.afterReply(r, e),
        announcePr: (r, u) => watcher.announcePr(r, u),
      },
    });
    const ghSlack: GithubSlack = {
      post: (c, t, x) => slack.post(c, t, x),
      update: async () => {},
      openDm: async () => "D1",
      userName: async () => "Owner",
      permalink: async () => undefined,
    };
    watcher = new GithubWatcher({
      gh,
      gstore,
      store,
      runs: sup,
      slack: ghSlack,
      settings: { bots: BOTS, maxRounds: 3, maxCiFixes: 3 },
      ownerId: () => "U1",
      now: () => now,
      log: () => {},
    });
    await sup.submitNew({ channel: "D1", threadTs: "1.1", requester: { id: "U1", name: "Owner" }, channelKind: "dm", messages: ["add retry"] });
    t3.finish("run:1", `Opened it.\n\`\`\`json reply-result\n${JSON.stringify({ status: "done", prUrl: PR })}\n\`\`\``);
    now += 1000;
    await sup.tick();
    const id = store.listByStatus("done")[0]!.id;
    const f = finding();
    gh.snap.findings = [f];
    await watcher.poll();
    expect(store.get(id)!.status).toBe("running");
    watcher.pause(id); // what the worker does on `stop`
    await sup.stop(store.get(id)!);
    expect(gstore.watch(id)).toMatchObject({ rounds: 0, stuck: "failed" });
    expect(gstore.seen(`finding:${f.commentId}`)).toBe(false);
    gh.snap.ci = "SUCCESS";
    now += 30 * 60_000;
    await watcher.poll();
    expect(slack.posts.some((p) => p.text.includes("ready for you"))).toBe(false);
  });

  it("retry after a failed channel /cook still answers on GitHub, with only a link in the channel", async () => {
    let now = 5_000_000;
    const store = new Store(":memory:", () => now);
    const gstore = new GithubStore(":memory:", () => now);
    const gh = new FakeGh();
    const slack = new SupSlack();
    const t3 = new SupT3();
    let watcher: GithubWatcher;
    const sup = new Supervisor({
      config: {
        botName: "Cookie",
        workspace: mkdtempSync(path.join(os.tmpdir(), "gh-sup5-")),
        agent: { provider: "claudeAgent", model: "m" },
        maxConcurrentRuns: 2,
        heartbeatMs: 1e9,
        longRunNoticeMs: 1e9,
        statusDelayMs: 0,
        draftFollowUpMs: 1e9,
      },
      store,
      t3,
      slack,
      usage: () => null,
      now: () => now,
      log: () => {},
      hooks: combineHooks({
        isQuiet: (id) => watcher.isQuiet(id),
        isAuto: (id) => watcher.isAuto(id),
        slackReplacement: (id, f) => watcher.slackReplacement(id, f),
        ownerJoined: (id) => watcher.ownerJoined(id),
        afterReply: (r, e) => watcher.afterReply(r, e),
        announcePr: (r, u) => watcher.announcePr(r, u),
        progress: (r, p) => watcher.progress(r, p),
        ended: (r, how) => watcher.ended(r, how),
      }),
    });
    const ghSlack: GithubSlack = {
      post: (c, t, x) => slack.post(c, t, x),
      update: async () => {},
      openDm: async () => "D1",
      userName: async () => "Owner",
      permalink: async () => undefined,
    };
    watcher = new GithubWatcher({
      gh,
      gstore,
      store,
      runs: sup,
      slack: ghSlack,
      settings: { bots: BOTS, maxRounds: 3, maxCiFixes: 3 },
      ownerId: () => "U1",
      now: () => now,
      log: () => {},
    });
    // A channel conversation linked to issue #3, idle.
    await sup.submitNew({ channel: "C1", threadTs: "1.1", requester: { id: "U1", name: "Owner" }, channelKind: "channel", messages: ["look at #3"] });
    t3.finish("run:1", `Looked.\n\`\`\`json reply-result\n${JSON.stringify({ status: "answered" })}\n\`\`\``);
    now += 1000;
    await sup.tick();
    const id = store.listByStatus("done")[0]!.id;
    gstore.link("acme/app#3", id);
    gh.comments_ = [
      {
        id: 9,
        kind: "issue",
        author: "owner-gh",
        authorType: "User",
        body: "/cook secret plan?",
        url: "https://github.com/acme/app/issues/3#issuecomment-9",
        repo: "acme/app",
        number: 3,
        onPr: false,
        createdAt: now,
        updatedAt: now,
        nodeId: "N9",
      },
    ];
    await watcher.poll();
    t3.finish("run:2", "API Error: overloaded", "failed");
    await sup.tick();
    expect(store.get(id)!.status).toBe("failed");
    const before = slack.posts.length;
    await sup.retry(store.get(id)!);
    t3.finish("run:3", `The secret plan is X.\n\`\`\`json reply-result\n${JSON.stringify({ status: "answered" })}\n\`\`\``);
    now += 1000;
    await sup.tick();
    const after = slack.posts.slice(before).map((p) => p.text);
    expect(after.some((t) => t.includes("secret plan is X"))).toBe(false);
    expect(after.some((t) => t.includes("Answered on GitHub"))).toBe(true);
    // One comment on GitHub: "working on it", then "couldn't finish", then the retry's answer.
    expect(gh.edits.map((e) => e.body)).toEqual([expect.stringContaining("couldn't finish this"), expect.stringContaining("The secret plan is X.")]);
    expect(gh.postedNow.map((x) => x.body)).toEqual([expect.stringContaining("The secret plan is X.")]);
  });

  it("a channel /cook's \"working on it\" comment shows the agent's notes, and says when the owner stops it", async () => {
    let now = 5_000_000;
    const store = new Store(":memory:", () => now);
    const gstore = new GithubStore(":memory:", () => now);
    const gh = new FakeGh();
    const slack = new SupSlack();
    const t3 = new SupT3();
    let watcher: GithubWatcher;
    const sup = new Supervisor({
      config: {
        botName: "Cookie",
        workspace: mkdtempSync(path.join(os.tmpdir(), "gh-sup6-")),
        agent: { provider: "claudeAgent", model: "m" },
        maxConcurrentRuns: 2,
        heartbeatMs: 1e9,
        longRunNoticeMs: 1e9,
        statusDelayMs: 0,
        draftFollowUpMs: 1e9,
      },
      store,
      t3,
      slack,
      usage: () => null,
      now: () => now,
      log: () => {},
      hooks: combineHooks({
        isQuiet: (id) => watcher.isQuiet(id),
        isAuto: (id) => watcher.isAuto(id),
        ownerJoined: (id) => watcher.ownerJoined(id),
        afterReply: (r, e) => watcher.afterReply(r, e),
        progress: (r, p) => watcher.progress(r, p),
        ended: (r, how) => watcher.ended(r, how),
      }),
    });
    const ghSlack: GithubSlack = {
      post: (c, t, x) => slack.post(c, t, x),
      update: async () => {},
      openDm: async () => "D1",
      userName: async () => "Owner",
      permalink: async () => undefined,
    };
    watcher = new GithubWatcher({
      gh,
      gstore,
      store,
      runs: sup,
      slack: ghSlack,
      settings: { bots: BOTS, maxRounds: 3, maxCiFixes: 3 },
      ownerId: () => "U1",
      now: () => now,
      log: () => {},
    });
    await sup.submitNew({ channel: "C1", threadTs: "1.1", requester: { id: "U1", name: "Owner" }, channelKind: "channel", messages: ["look at #3"] });
    t3.finish("run:1", `Looked.\n\`\`\`json reply-result\n${JSON.stringify({ status: "answered" })}\n\`\`\``);
    now += 1000;
    await sup.tick();
    const id = store.listByStatus("done")[0]!.id;
    gstore.link("acme/app#3", id);
    gh.comments_ = [
      {
        id: 9,
        kind: "issue",
        author: "owner-gh",
        authorType: "User",
        body: "/cook why?",
        url: "https://github.com/acme/app/issues/3#issuecomment-9",
        repo: "acme/app",
        number: 3,
        onPr: false,
        createdAt: now,
        updatedAt: now,
        nodeId: "N9",
      },
    ];
    await watcher.poll();
    expect(gh.posted.map((p) => p.body)).toEqual([expect.stringContaining("Working on it.")]);
    expect(watcher.isQuiet(id)).toBe(true); // no Slack status line, but GitHub still shows progress
    t3.view = { ...t3.view, status: "running", activeRunId: "run:2", messages: [{ role: "assistant", runId: "run:2", text: "Reading the login code" }] };
    now += 30_000;
    await sup.tick();
    // The agent's first note shows straight away; the next edit waits 2 minutes.
    expect(gh.edits.map((e) => e.body)).toEqual([expect.stringContaining("⏳ _Reading the login code_")]);
    t3.view = { ...t3.view, messages: [{ role: "assistant", runId: "run:2", text: "Running the tests" }] };
    now += 30_000;
    await sup.tick();
    expect(gh.edits).toHaveLength(1);
    now += 2 * 60_000;
    await sup.tick();
    expect(gh.edits.at(-1)!.body).toContain("⏳ _Running the tests_ (3 min)\n_Done so far, latest first:_\n✅ Reading the login code");
    await sup.stop(store.get(id)!);
    expect(gh.postedNow.map((p) => p.body)).toEqual([expect.stringContaining("Stopped by its owner.")]);
  });

  it("a check-in while a turn runs doesn't count as the owner joining it", async () => {
    const joined: string[] = [];
    const t3 = new SupT3();
    const store = new Store(":memory:");
    const sup = new Supervisor({
      config: {
        botName: "Cookie",
        workspace: mkdtempSync(path.join(os.tmpdir(), "gh-sup3-")),
        agent: { provider: "claudeAgent", model: "m" },
        maxConcurrentRuns: 2,
        heartbeatMs: 1e9,
        longRunNoticeMs: 1e9,
        statusDelayMs: 0,
        draftFollowUpMs: 1e9,
      },
      store,
      t3,
      slack: new SupSlack(),
      usage: () => null,
      log: () => {},
      hooks: { ownerJoined: (id) => void joined.push(id) },
    });
    const row = await sup.submitNew({ channel: "D1", threadTs: "1.1", requester: { id: "U1", name: "Owner" }, channelKind: "dm", messages: ["go"] });
    await sup.submitFollowUp(store.get(row.id)!, { id: "U1", name: "Owner" }, ["how's it going?"]);
    expect(joined).toEqual([]);
    await sup.submitFollowUp(store.get(row.id)!, { id: "U1", name: "Owner" }, ["also handle the empty case"]);
    expect(joined).toEqual([row.id]);
  });

  it("a Jira message joins the running turn like a Slack one; a /cook comment doesn't", async () => {
    const joined: string[] = [];
    const t3 = new SupT3();
    const store = new Store(":memory:");
    const sup = new Supervisor({
      config: {
        botName: "Cookie",
        workspace: mkdtempSync(path.join(os.tmpdir(), "gh-sup6-")),
        agent: { provider: "claudeAgent", model: "m" },
        maxConcurrentRuns: 2,
        heartbeatMs: 1e9,
        longRunNoticeMs: 1e9,
        statusDelayMs: 0,
        draftFollowUpMs: 1e9,
      },
      store,
      t3,
      slack: new SupSlack(),
      usage: () => null,
      log: () => {},
      hooks: { ownerJoined: (id) => void joined.push(id) },
    });
    const owner = { id: "U1", name: "Owner" };
    const row = await sup.submitNew({ channel: "D1", threadTs: "1.1", requester: owner, channelKind: "dm", messages: ["go"] });
    await sup.submitFollowUp(store.get(row.id)!, owner, ["/cook look again"], undefined, undefined, "github");
    expect(joined).toEqual([]);
    await sup.submitFollowUp(store.get(row.id)!, owner, ["Blue."], undefined, undefined, "jira", () => "Answers to your questions: Blue.");
    expect(joined).toEqual([row.id]);
    expect(t3.sent.at(-1)).toBe("Answers to your questions: Blue.");
  });

  it("opens a PR with a card, then fixes AI findings without posting in the thread", async () => {
    let now = 5_000_000;
    const workspace = mkdtempSync(path.join(os.tmpdir(), "gh-sup-"));
    const store = new Store(":memory:", () => now);
    const gstore = new GithubStore(":memory:", () => now);
    const gh = new FakeGh();
    gh.snap.createdAt = now;
    const slack = new SupSlack();
    const t3 = new SupT3();
    let watcher: GithubWatcher;
    const sup = new Supervisor({
      config: {
        botName: "Cookie",
        workspace,
        agent: { provider: "claudeAgent", model: "m" },
        maxConcurrentRuns: 2,
        heartbeatMs: 1e9,
        longRunNoticeMs: 1e9,
        statusDelayMs: 0,
        draftFollowUpMs: 1e9,
      },
      store,
      t3,
      slack,
      usage: () => null,
      now: () => now,
      log: () => {},
      hooks: {
        isQuiet: (id) => watcher.isQuiet(id),
        ownerJoined: (id) => watcher.ownerJoined(id),
        afterReply: (r, e) => watcher.afterReply(r, e),
        announcePr: (r, u) => watcher.announcePr(r, u),
      },
    });
    const ghSlack: GithubSlack = {
      post: (c, t, x) => slack.post(c, t, x),
      update: async () => {},
      openDm: async () => "D1",
      userName: async () => "Owner",
      permalink: async () => undefined,
    };
    watcher = new GithubWatcher({
      gh,
      gstore,
      store,
      runs: sup,
      slack: ghSlack,
      settings: { bots: BOTS, maxRounds: 3, maxCiFixes: 3 },
      ownerId: () => "U1",
      now: () => now,
      log: () => {},
    });

    await sup.submitNew({ channel: "D1", threadTs: "1.1", requester: { id: "U1", name: "Owner" }, channelKind: "dm", messages: ["add retry"] });
    t3.finish("run:1", `Opened it.\n\`\`\`json reply-result\n${JSON.stringify({ status: "done", prUrl: PR })}\n\`\`\``);
    now += 1000;
    await sup.tick();
    const texts = () => slack.posts.map((p) => p.text);
    expect(texts()).toContain("Opened it.");
    expect(texts().some((t) => t.includes("your PR is ready for review"))).toBe(false);
    expect(texts().filter((t) => t.includes("🍪 <https://github.com/acme/app/pull/7|PR #7>"))).toHaveLength(1);

    // CodeRabbit comments: the next GitHub poll starts a quiet turn in the same T3 thread.
    const f = finding();
    gh.snap.findings = [f];
    const before = slack.posts.length;
    await watcher.poll();
    expect(t3.sent).toHaveLength(1);
    expect(t3.sent[0]).toContain("AI reviewers left comments");
    now += 60_000;
    await sup.tick(); // running: no status line for a quiet turn
    t3.finish("run:2", `Fixed one.\n\`\`\`json reply-result\n${JSON.stringify({ status: "done", findings: [{ url: f.url, outcome: "fixed" }] })}\n\`\`\``);
    await sup.tick();
    expect(slack.posts.slice(before).map((p) => p.text)).toEqual([]);
    expect(store.get(store.listByStatus("done")[0]!.id)!.status).toBe("done");
    expect(gstore.findings(PR)).toEqual([{ url: f.url, prUrl: PR, bot: "coderabbitai", outcome: "fixed", reason: null }]);
    expect(gh.resolved).toEqual([f.threadId]);

    // A quiet turn that needs the owner isn't quiet: its reply is posted, tagging them.
    const g = finding();
    gh.snap.findings.push(g);
    await watcher.poll();
    expect(t3.sent).toHaveLength(2);
    t3.finish("run:3", `I need to know which API version to target.\n\`\`\`json reply-result\n${JSON.stringify({ status: "needs_input" })}\n\`\`\``);
    await sup.tick();
    expect(slack.posts.at(-1)!.text).toBe("<@U1> I need to know which API version to target.");

    // A failed automatic turn, then `retry`: quiet (no queue notice or status line) until it finishes.
    const h = finding();
    gh.snap.findings.push(h);
    store.update(store.listByStatus("needs_input")[0]!.id, { status: "done" });
    await watcher.poll();
    t3.finish("run:4", "API Error: overloaded", "failed");
    await sup.tick();
    const failedRow = store.listByStatus("failed")[0]!;
    const posted = slack.posts.length;
    await sup.retry(failedRow);
    now += 60_000;
    await sup.tick();
    expect(slack.posts.slice(posted).map((p) => p.text)).toEqual([]);
  });

  it("a queued automatic turn that fails to start (or is lost to a restart) undoes what it booked: no false Ready", async () => {
    let now = 5_000_000;
    const workspace = mkdtempSync(path.join(os.tmpdir(), "gh-sup2-"));
    const store = new Store(":memory:", () => now);
    const gstore = new GithubStore(":memory:", () => now);
    const gh = new FakeGh();
    gh.snap.createdAt = now;
    const slack = new SupSlack();
    const t3 = new SupT3();
    let watcher: GithubWatcher;
    const sup = new Supervisor({
      config: {
        botName: "Cookie",
        workspace,
        agent: { provider: "claudeAgent", model: "m" },
        maxConcurrentRuns: 1,
        heartbeatMs: 1e9,
        longRunNoticeMs: 1e9,
        statusDelayMs: 0,
        draftFollowUpMs: 1e9,
      },
      store,
      t3,
      slack,
      usage: () => null,
      now: () => now,
      log: () => {},
      hooks: {
        isQuiet: (id) => watcher.isQuiet(id),
        ownerJoined: (id) => watcher.ownerJoined(id),
        afterReply: (r, e) => watcher.afterReply(r, e),
        announcePr: (r, u) => watcher.announcePr(r, u),
      },
    });
    const ghSlack: GithubSlack = {
      post: (c, t, x) => slack.post(c, t, x),
      update: async () => {},
      openDm: async () => "D1",
      userName: async () => "Owner",
      permalink: async () => undefined,
    };
    watcher = new GithubWatcher({
      gh,
      gstore,
      store,
      runs: sup,
      slack: ghSlack,
      settings: { bots: BOTS, maxRounds: 3, maxCiFixes: 3 },
      ownerId: () => "U1",
      now: () => now,
      log: () => {},
    });

    await sup.submitNew({ channel: "D1", threadTs: "1.1", requester: { id: "U1", name: "Owner" }, channelKind: "dm", messages: ["add retry"] });
    t3.finish("run:1", `Opened it.\n\`\`\`json reply-result\n${JSON.stringify({ status: "done", prUrl: PR })}\n\`\`\``);
    now += 1000;
    await sup.tick();
    const id = store.listByStatus("done")[0]!.id;

    // The only slot is busy with another conversation, so the review turn waits in the queue.
    await sup.submitNew({ channel: "D1", threadTs: "2.1", requester: { id: "U1", name: "Owner" }, channelKind: "dm", messages: ["other work"] });
    gh.snap.findings = [finding()];
    await watcher.poll();
    expect(store.get(id)!.status).toBe("queued");
    expect(gstore.watch(id)!.rounds).toBe(1);
    // The other work ends; the queued review turn's send then fails.
    t3.send = async () => {
      throw new Error("T3 isn't running");
    };
    const other = store.listByStatus("running")[0]!;
    store.update(other.id, { status: "done" });
    await sup.pump();
    expect(store.get(id)!.status).toBe("failed");
    expect(gstore.watch(id)).toMatchObject({ rounds: 0, stuck: "failed" });
    gh.snap.ci = "SUCCESS";
    now += 30 * 60_000;
    await watcher.poll();
    expect(slack.posts.some((p) => p.text.includes("ready for you"))).toBe(false);

    // recover() after a restart fails a quiet turn that never reached T3: the same undo.
    store.update(id, { status: "done" });
    gstore.updateWatch(id, { stuck: null });
    gh.snap.findings.push(finding());
    await watcher.poll(); // queued (slot free now) and its send fails again
    expect(gstore.watch(id)).toMatchObject({ rounds: 0, stuck: "failed" });

    // A real restart: a quiet turn left "running" with no T3 thread is failed by recover().
    gstore.updateWatch(id, { stuck: null, rounds: 1 });
    gstore.setOrigin({
      requestId: id,
      kind: "review",
      repo: "acme/app",
      number: 7,
      commentId: null,
      commentKind: null,
      items: JSON.stringify([`finding:${gh.snap.findings[1]!.commentId}`]),
      major: 1,
    });
    gstore.markSeen(`finding:${gh.snap.findings[1]!.commentId}`);
    store.update(id, { status: "running", t3ThreadId: null });
    await sup.recover();
    expect(gstore.watch(id)).toMatchObject({ rounds: 0, stuck: "failed" });
    expect(gstore.seen(`finding:${gh.snap.findings[1]!.commentId}`)).toBe(false);
  });
});
