import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { Widget } from "../src/slack/widgets.ts";
import { SkillsUpdater, assetVersion, installedSkillsVersion, releaseAsset, skillsAutoUpdateOn, type SkillsThread } from "../src/worker/skills-update.ts";

let home: string;
beforeEach(() => {
  home = mkdtempSync(path.join(os.tmpdir(), "skills-update-test-"));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

/** What skill-issue's installer leaves behind: ~/.agents/skill-issue.json with the version it installed. */
function installed(version: string) {
  mkdirSync(path.join(home, ".agents"), { recursive: true });
  writeFileSync(path.join(home, ".agents", "skill-issue.json"), JSON.stringify({ version, skills: ["slack-reply"] }));
}

/**
 * GitHub: the latest release's API answer, and any release's .tar.gz download. `api: false` turns the
 * API away (rate limit).
 */
function fakeFetch(latest: string, o: { repo?: string; api?: boolean; download?: number; throws?: boolean } = {}) {
  const repo = o.repo ?? "User17745/skill-issue";
  const name = `${repo.split("/")[1]}-${latest}.tar.gz`;
  const calls: string[] = [];
  const fetch = (async (url: string) => {
    calls.push(String(url));
    if (o.throws) throw new Error("getaddrinfo ENOTFOUND api.github.com");
    if (url === `https://api.github.com/repos/${repo}/releases/latest`)
      return o.api === false
        ? new Response("rate limited", { status: 403 })
        : Response.json({ tag_name: `v${latest}`, assets: [{ name, browser_download_url: `https://example.test/${name}` }] });
    if (url === `https://github.com/${repo}/releases/latest`)
      return new Response(null, { status: 302, headers: { location: `https://github.com/${repo}/releases/tag/v${latest}` } });
    if (url.endsWith(".tar.gz")) return new Response("tarball", { status: o.download ?? 200 });
    return new Response("not found", { status: 404 });
  }) as typeof globalThis.fetch;
  return { fetch, calls };
}

/**
 * The commands installSkills runs: `tar` (makes the release folder with its install.mjs) and the
 * skills installer (writes the new version to the state file, unless `installExit` says it failed).
 */
function fakeRun(writes: string | null, installExit = 0) {
  const calls: Array<{ cmd: string; args: string[] }> = [];
  const run = async (cmd: string, args: string[]) => {
    calls.push({ cmd, args });
    if (cmd === "tar") {
      const dir = path.join(args[args.indexOf("-C") + 1]!, "skill-issue");
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, "install.mjs"), "");
      return { code: 0, stdout: "", stderr: "" };
    }
    if (installExit === 0 && writes) installed(writes);
    return { code: installExit, stdout: "", stderr: "" };
  };
  return { run, calls };
}

type Post = { text: string; widget?: Widget; thread?: SkillsThread };

/**
 * A SkillsUpdater wired to fakes. Its state file is always in the test's temp folder, so no test
 * touches the real worker home. `restart` makes a new one on the same files (a worker restart).
 */
function updater(o: { fetch: typeof globalThis.fetch; run: ReturnType<typeof fakeRun>["run"]; repo?: string; button?: boolean; postFails?: boolean }) {
  const posts: Post[] = [];
  const logs: string[] = [];
  let failPosts = !!o.postFails;
  const make = () =>
    new SkillsUpdater({
      home,
      repo: o.repo,
      stateFile: path.join(home, "worker", "skills-update.json"),
      nodePath: "/usr/bin/node",
      fetch: o.fetch,
      run: o.run,
      canOfferButton: () => o.button ?? true,
      installCommand: "node /app/scripts/install.mjs",
      post: async (text, p = {}) => {
        if (failPosts) throw new Error("channel_not_found");
        posts.push({ text, ...p });
      },
      log: (m: string) => logs.push(m),
    });
  return {
    u: make(),
    restart: make,
    posts,
    logs,
    postsWork: () => {
      failPosts = false;
    },
  };
}

const thread = { channel: "D0OWNER01", ts: "1700000000.000100" };
const nodeCalls = (r: ReturnType<typeof fakeRun>) => r.calls.filter((c) => c.cmd === "/usr/bin/node");

describe("the daily skills check", () => {
  test("a newer release: nothing is downloaded or run, and the owner gets one DM with the version, notes and button", async () => {
    installed("2.1.0");
    const gh = fakeFetch("2.2.0");
    const runner = fakeRun("2.2.0");
    const { u, posts } = updater({ fetch: gh.fetch, run: runner.run });

    expect(await u.check()).toBe("notified");
    // The audit's finding: a release published upstream must not run here unattended.
    expect(runner.calls).toEqual([]);
    expect(gh.calls.some((c) => c.endsWith(".tar.gz"))).toBe(false);
    expect(installedSkillsVersion(home)).toBe("2.1.0");
    expect(posts).toHaveLength(1);
    expect(posts[0]!.text).toContain("Team skills 2.2.0 is out (you have 2.1.0), from User17745/skill-issue");
    expect(posts[0]!.text).toContain("<https://github.com/User17745/skill-issue/releases/tag/v2.2.0|release notes>");
    expect(posts[0]!.widget).toEqual({ buttons: [{ action: "skills_install", label: "Install update", ref: "skills:2.2.0", style: "primary" }] });
    // Buttons expire (a relay restart, or two weeks) and no second DM comes for this version: the
    // DM names the command too. Before: an expired press only said to reply `approve` or `test`.
    expect(posts[0]!.text).toContain("If the button has expired, run `node /app/scripts/install.mjs` on this machine.");
    expect(posts[0]!.thread).toBeUndefined();
  });

  test("told once per version: no second DM the next day, nor after a restart; a newer release gets its own", async () => {
    installed("2.1.0");
    const runner = fakeRun("2.2.0");
    const first = updater({ fetch: fakeFetch("2.2.0").fetch, run: runner.run });
    expect(await first.u.check()).toBe("notified");
    expect(await first.u.check()).toBe("already-notified");
    expect(await first.restart().check()).toBe("already-notified");
    expect(first.posts).toHaveLength(1);

    const later = updater({ fetch: fakeFetch("2.3.0").fetch, run: runner.run });
    expect(await later.u.check()).toBe("notified");
    expect(later.posts[0]!.widget?.buttons?.[0]?.ref).toBe("skills:2.3.0");
    expect(runner.calls).toEqual([]);
  });

  test("a relay too old for the button (or no widgets, or standalone): the DM says which command installs it", async () => {
    installed("2.1.0");
    const { u, posts } = updater({ fetch: fakeFetch("2.2.0").fetch, run: fakeRun("2.2.0").run, button: false });
    expect(await u.check()).toBe("notified");
    expect(posts[0]!.widget).toBeUndefined();
    expect(posts[0]!.text).toContain("run `node /app/scripts/install.mjs`");
    expect(posts[0]!.text).toContain("|release notes>");
  });

  test("the DM fails: not remembered, so the next check tells them again", async () => {
    installed("2.1.0");
    const t = updater({ fetch: fakeFetch("2.2.0").fetch, run: fakeRun("2.2.0").run, postFails: true });
    expect(await t.u.check()).toBe("failed");
    expect(t.logs.join("\n")).toContain("couldn't tell the owner");
    t.postsWork();
    expect(await t.u.check()).toBe("notified");
    expect(t.posts).toHaveLength(1);
  });

  test("the same version: no DM", async () => {
    installed("2.2.0");
    const { u, posts } = updater({ fetch: fakeFetch("2.2.0").fetch, run: fakeRun("2.2.0").run });
    expect(await u.check()).toBe("current");
    expect(posts).toEqual([]);
  });

  test("an older 'latest' (a stale cache) is never offered", async () => {
    installed("2.2.0");
    const { u, posts } = updater({ fetch: fakeFetch("2.1.1").fetch, run: fakeRun("2.1.1").run });
    expect(await u.check()).toBe("current");
    expect(posts).toEqual([]);
  });

  test("skills the installer never installed here (--no-skills) are left alone: no lookup at all", async () => {
    const gh = fakeFetch("2.2.0");
    const { u, posts } = updater({ fetch: gh.fetch, run: fakeRun("2.2.0").run });
    expect(await u.check()).toBe("not-installed");
    expect(gh.calls).toEqual([]);
    expect(posts).toEqual([]);
  });

  test("an unreadable state file counts as not installed", async () => {
    mkdirSync(path.join(home, ".agents"), { recursive: true });
    writeFileSync(path.join(home, ".agents", "skill-issue.json"), "{ not json");
    expect(installedSkillsVersion(home)).toBeNull();
  });

  test("an unreadable 'told about' file counts as not told", async () => {
    installed("2.1.0");
    mkdirSync(path.join(home, "worker"), { recursive: true });
    writeFileSync(path.join(home, "worker", "skills-update.json"), "garbage");
    const { u } = updater({ fetch: fakeFetch("2.2.0").fetch, run: fakeRun("2.2.0").run });
    expect(await u.check()).toBe("notified");
  });

  test("SKILLS_REPO's releases are used instead of skill-issue's, and the DM names that repo", async () => {
    installed("1.0.0");
    const gh = fakeFetch("1.1.0", { repo: "acme/team-skills" });
    const { u, posts } = updater({ fetch: gh.fetch, run: fakeRun("1.1.0").run, repo: "acme/team-skills" });
    expect(await u.check()).toBe("notified");
    expect(gh.calls[0]).toBe("https://api.github.com/repos/acme/team-skills/releases/latest");
    expect(posts[0]!.text).toContain("from acme/team-skills");
    expect(posts[0]!.text).toContain("https://github.com/acme/team-skills/releases/tag/v1.1.0");
  });

  test("the API turned away (shared office IP): the release page's redirect still finds the version", async () => {
    installed("2.1.0");
    const { u } = updater({ fetch: fakeFetch("2.2.0", { api: false }).fetch, run: fakeRun("2.2.0").run });
    expect(await u.check()).toBe("notified");
  });

  test("no network: logged, no DM, and no throw", async () => {
    installed("2.1.0");
    const { u, posts, logs } = updater({ fetch: fakeFetch("2.2.0", { throws: true }).fetch, run: fakeRun("2.2.0").run });
    expect(await u.check()).toBe("failed");
    expect(posts).toEqual([]);
    expect(logs.join("\n")).toContain("ENOTFOUND");
  });
});

describe("the Install update button", () => {
  test("installs the version on the button, with the installer's flags, and reports in the DM's thread", async () => {
    installed("2.1.0");
    const gh = fakeFetch("2.2.0");
    const runner = fakeRun("2.2.0");
    const { u, posts } = updater({ fetch: gh.fetch, run: runner.run });

    expect(await u.install("skills:2.2.0", thread)).toBe("updated");
    const node = nodeCalls(runner)[0]!;
    expect(node.args.slice(1)).toEqual(["--skills-only", "--keep-existing", "--yes"]);
    expect(node.args[0]).toMatch(/skill-issue[\\/]install\.mjs$/);
    // Exactly that release's file, with no "latest" lookup at click time.
    expect(gh.calls).toEqual(["https://github.com/User17745/skill-issue/releases/download/v2.2.0/skill-issue-2.2.0.tar.gz"]);
    expect(posts.map((p) => p.thread)).toEqual([thread, thread]);
    expect(posts[0]!.text).toContain("Installing team skills 2.2.0");
    expect(posts[1]!.text).toContain("to 2.2.0 (was 2.1.0)");
  });

  test("a newer release out since the DM: the approved version is what goes in, never the newer one", async () => {
    installed("2.1.0");
    const gh = fakeFetch("2.3.0");
    const { u } = updater({ fetch: gh.fetch, run: fakeRun("2.2.0").run });
    expect(await u.install("skills:2.2.0", thread)).toBe("updated");
    expect(gh.calls.some((c) => c.includes("2.3.0") || c.includes("/latest"))).toBe(false);
    expect(installedSkillsVersion(home)).toBe("2.2.0");
  });

  test("pressed again after it went in: nothing is run, and it says so", async () => {
    installed("2.1.0");
    const runner = fakeRun("2.2.0");
    const { u, posts } = updater({ fetch: fakeFetch("2.2.0").fetch, run: runner.run });
    expect(await u.install("skills:2.2.0", thread)).toBe("updated");
    expect(await u.install("skills:2.2.0", thread)).toBe("current");
    expect(nodeCalls(runner)).toHaveLength(1);
    expect(posts.at(-1)!.text).toContain("You already have team skills 2.2.0");
  });

  test("an older version's button never downgrades", async () => {
    installed("2.2.0");
    const runner = fakeRun("2.1.0");
    const { u } = updater({ fetch: fakeFetch("2.2.0").fetch, run: runner.run });
    expect(await u.install("skills:2.1.0", thread)).toBe("current");
    expect(runner.calls).toEqual([]);
  });

  test("two presses at once: one install", async () => {
    installed("2.1.0");
    const runner = fakeRun("2.2.0");
    const { u, posts } = updater({ fetch: fakeFetch("2.2.0").fetch, run: runner.run });
    const results = await Promise.all([u.install("skills:2.2.0", thread), u.install("skills:2.2.0", thread)]);
    expect(results.sort()).toEqual(["busy", "updated"]);
    expect(nodeCalls(runner)).toHaveLength(1);
    expect(posts.some((p) => p.text.startsWith("Already installing"))).toBe(true);
  });

  test("a malformed ref (anything but skills:X.Y.Z) runs nothing", async () => {
    installed("2.1.0");
    const runner = fakeRun("2.2.0");
    const gh = fakeFetch("2.2.0");
    const { u, posts } = updater({ fetch: gh.fetch, run: runner.run });
    for (const ref of ["skills:latest", "skills:2.2", "skills:2.2.0/../x", "gh:r1:2", ""]) expect(await u.install(ref, thread)).toBe("invalid");
    expect(runner.calls).toEqual([]);
    expect(gh.calls).toEqual([]);
    expect(posts).toEqual([]);
  });

  test("the download fails: it says so in the thread, and a second press tries again", async () => {
    installed("2.1.0");
    const failing = updater({ fetch: fakeFetch("2.2.0", { download: 502 }).fetch, run: fakeRun("2.2.0").run });
    expect(await failing.u.install("skills:2.2.0", thread)).toBe("failed");
    expect(failing.posts.at(-1)!.text).toContain("Couldn't install team skills 2.2.0");
    const retry = updater({ fetch: fakeFetch("2.2.0").fetch, run: fakeRun("2.2.0").run });
    expect(await retry.u.install("skills:2.2.0", thread)).toBe("updated");
  });

  test("the skills installer exits non-zero: reported, and the installed version is unchanged", async () => {
    installed("2.1.0");
    const { u, posts, logs } = updater({ fetch: fakeFetch("2.2.0").fetch, run: fakeRun("2.2.0", 1).run });
    expect(await u.install("skills:2.2.0", thread)).toBe("failed");
    expect(installedSkillsVersion(home)).toBe("2.1.0");
    expect(posts.at(-1)!.text).toContain("Couldn't install");
    expect(logs.join("\n")).toContain("didn't finish");
  });

  test("the install throws (e.g. the runner can't start): reported in the thread, no throw, and a later press works", async () => {
    installed("2.1.0");
    const good = fakeRun("2.2.0");
    let broken = true;
    const run: typeof good.run = async (cmd, args) => {
      if (broken && cmd === "tar") throw new Error("spawn tar ENOENT");
      return good.run(cmd, args);
    };
    const { u, posts, logs } = updater({ fetch: fakeFetch("2.2.0").fetch, run });
    expect(await u.install("skills:2.2.0", thread)).toBe("failed");
    expect(posts.at(-1)).toMatchObject({ thread, text: expect.stringContaining("Couldn't install team skills 2.2.0") });
    expect(logs.join("\n")).toContain("installing 2.2.0 failed");
    broken = false;
    expect(await u.install("skills:2.2.0", thread)).toBe("updated");
  });

  test("after a DM, the press installs the file the check found (a repo that names its files differently)", async () => {
    installed("2.1.0");
    const gh = fakeFetch("2.2.0");
    const { u } = updater({ fetch: gh.fetch, run: fakeRun("2.2.0").run });
    expect(await u.check()).toBe("notified");
    gh.calls.length = 0;
    expect(await u.install("skills:2.2.0", thread)).toBe("updated");
    // The API's own download link (fakeFetch serves it from example.test), not a guessed one.
    expect(gh.calls).toEqual(["https://example.test/skill-issue-2.2.0.tar.gz"]);
  });

  test("an older DM's button installs its own version, not the file saved for a newer DM", async () => {
    installed("2.1.0");
    let latest = "2.2.0";
    const calls: string[] = [];
    const fetch = (async (url: string) => {
      calls.push(String(url));
      return fakeFetch(latest).fetch(url);
    }) as typeof globalThis.fetch;
    const { u } = updater({ fetch, run: fakeRun("2.2.0").run });
    expect(await u.check()).toBe("notified");
    latest = "2.3.0";
    expect(await u.check()).toBe("notified");
    calls.length = 0;
    // The 2.2.0 DM's button is still in Slack. It must fetch 2.2.0, never 2.3.0's saved file.
    expect(await u.install("skills:2.2.0", thread)).toBe("updated");
    expect(calls).toEqual([releaseAsset("User17745/skill-issue", "2.2.0").browser_download_url]);
  });

  test("the installer says it worked but the version didn't move: treated as a failure", async () => {
    installed("2.1.0");
    const { u } = updater({ fetch: fakeFetch("2.2.0").fetch, run: fakeRun(null).run });
    expect(await u.install("skills:2.2.0", thread)).toBe("failed");
  });

  test("the result can't be posted: the install still counts, and nothing throws", async () => {
    installed("2.1.0");
    const { u, logs } = updater({ fetch: fakeFetch("2.2.0").fetch, run: fakeRun("2.2.0").run, postFails: true });
    expect(await u.install("skills:2.2.0", thread)).toBe("updated");
    expect(logs.join("\n")).toContain("couldn't tell the owner");
  });

  test("no thread on the click: the result goes to a new DM", async () => {
    installed("2.1.0");
    const { u, posts } = updater({ fetch: fakeFetch("2.2.0").fetch, run: fakeRun("2.2.0").run });
    expect(await u.install("skills:2.2.0")).toBe("updated");
    expect(posts.every((p) => p.thread === undefined)).toBe(true);
  });
});

describe("helpers", () => {
  test("assetVersion reads the version from the release file's name", () => {
    expect(assetVersion("skill-issue-2.2.0.tar.gz")).toBe("2.2.0");
    expect(assetVersion("team-skills-10.0.12.tar.gz")).toBe("10.0.12");
    expect(assetVersion("skill-issue.tar.gz")).toBeNull();
    expect(assetVersion("skill-issue-2.2.0.zip")).toBeNull();
  });

  test("releaseAsset names one version's file the way skill-issue releases are named", () => {
    expect(releaseAsset("acme/team-skills", "1.2.3")).toEqual({
      name: "team-skills-1.2.3.tar.gz",
      browser_download_url: "https://github.com/acme/team-skills/releases/download/v1.2.3/team-skills-1.2.3.tar.gz",
    });
  });

  test("SKILLS_AUTO_UPDATE=off (or false, 0, no) turns the check off; anything else, or unset (an old 'on' too), leaves it on", () => {
    for (const v of ["off", "OFF", "false", "0", "no", " off "]) expect(skillsAutoUpdateOn({ SKILLS_AUTO_UPDATE: v })).toBe(false);
    for (const v of [undefined, "", "on", "notify", "yes", "1"]) expect(skillsAutoUpdateOn({ SKILLS_AUTO_UPDATE: v })).toBe(true);
  });
});
