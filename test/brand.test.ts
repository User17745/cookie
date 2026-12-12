import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_EMOJI, DEFAULT_TRIGGER, SCRIPT_BASE, SHORT_TRIGGER, SLUG, brand, docUrl, workerHome, workspaceData } from "../src/brand.ts";
import { DEFAULT_SCRIPT_BASE } from "../src/relay/relay.ts";
import fs from "node:fs";
import os from "node:os";
import { loadConfig, loadSettings } from "../src/config.ts";
import { buildBtwPrompt, buildFollowUpPrompt, buildInitialPrompt, type PromptContext } from "../src/agent/prompt.ts";
import { buildJiraFollowUp, buildRetest, buildTicketPrompt } from "../src/jira/prompt.ts";
import { ciPrompt, reviewPrompt, rereviewPrompt, triggerFollowUp, triggerPrompt } from "../src/github/text.ts";
import type { PrSnapshot } from "../src/github/snapshot.ts";
import { failureMessage } from "../src/copy/failures.ts";
import { lines, relayLines } from "../src/copy/lines.ts";

// Restored key by key: replacing process.env with a plain object cuts it off from the real environment.
const KEYS = ["BOT_NAME", "BOT_HANDLE", "BRANCH_PREFIX"] as const;
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
afterEach(() => {
  for (const k of KEYS) saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k]);
});
describe("brand", () => {
  it("defaults to Cookie, tagged by its lowercase name", () => {
    delete process.env.BOT_NAME;
    delete process.env.BOT_HANDLE;
    expect(brand.name).toBe("Cookie");
    expect(brand.handle).toBe("cookie");
    expect(SLUG).not.toBe("cookie"); // kept apart from the older cookie-slack bot's folders
  });

  it("takes BOT_NAME and BOT_HANDLE from the environment when they're read, not at import", () => {
    process.env.BOT_NAME = "Biscuit";
    process.env.BOT_HANDLE = "@cook";
    expect(brand.name).toBe("Biscuit");
    expect(brand.handle).toBe("cook");
    expect(failureMessage("quota")).toContain("`@cook retry`");
    expect(lines.stalled).toContain("`@cook continue`");
    expect(relayLines.paired).toBe(`Paired. Your Biscuit is connected: DM me or tag @cook anywhere to use it. To try it now, DM me "what's in my workspace?"`);
  });
});

describe("prompts", () => {
  const ctx: PromptContext = {
    requestId: "r1",
    ownerId: "U1",
    ownerName: "Abhishek",
    channelKind: "channel",
    channelName: "dev",
    outputsDir: "/tmp/out",
    messages: ["fix the build"],
    transcript: [
      { who: "Priya (U2)", text: "x".repeat(900) },
      { who: "Abhishek (U1)", text: "fix the build" },
    ],
    redacted: true,
    secretForm: true,
  };

  const snap = { url: "https://github.com/o/r/pull/1", number: 1, branch: "fix/x", headSha: "abcdef1234", checks: [] } as unknown as PrSnapshot;
  const trigger = { url: "https://github.com/o/r/pull/1#issuecomment-1", onPr: true, text: "please look" };
  const base = { requestId: "r1", outputsDir: "/tmp/out" };
  /** Every prompt that can start work on code: each carries the branch prefix line. */
  const working: Array<[string, () => string]> = [
    ["initial", () => buildInitialPrompt(ctx)],
    ["follow-up", () => buildFollowUpPrompt(ctx)],
    ["Jira ticket", () => buildTicketPrompt({ key: "BUG-1", profile: "p", url: "https://x/browse/BUG-1", instruction: "" }, ctx)],
    ["Jira follow-up", () => buildJiraFollowUp("BUG-1", [{ text: "ok" }], ctx, { from: "Jira", answer: false })],
    ["Jira re-test", () => buildRetest("BUG-1", "p", undefined, ctx)],
    ["GitHub trigger", () => triggerPrompt(trigger, ctx)],
    ["GitHub follow-up", () => triggerFollowUp(trigger, ctx)],
    ["GitHub re-review", () => rereviewPrompt({ url: snap.url, from: "a", to: "b" }, ctx)],
    ["GitHub AI review", () => reviewPrompt({ ...base, snap, findings: [], reviewIds: [] })],
    ["GitHub CI", () => ciPrompt({ ...base, snap })],
  ];
  /** The prompt without its `Branch prefix:` line, the one line allowed to carry the bot's name. */
  const withoutBranchPrefix = (p: string): string => p.replace(/^Branch prefix: .*$/m, "");

  // The agent gets the transcript and the request, as if pasted by its owner: no bot name, persona
  // or identity. That keeps its context clean and looks like what it is, a copy-paste relay. The one
  // exception is the `Branch prefix:` line: the owner chose to name branches after the bot, so a
  // branch shows it came through it (docs/adr/0008-branch-prefix.md).
  it.each([...working, ["btw", () => buildBtwPrompt({ history: [{ role: "user", text: "hi" }], messages: ["how's it going?"] })]] as Array<
    [string, () => string]
  >)("the %s prompt never names the bot or gives the agent an identity", (_kind, build) => {
    process.env.BOT_NAME = "Zebra";
    delete process.env.BRANCH_PREFIX;
    const p = withoutBranchPrefix(build());
    expect(p).not.toMatch(/Zebra|Cookie|Slacko/i);
    expect(p).not.toMatch(/\byou are\b|\byour name\b|\bpersonality\b|\bpersona\b/i);
  });

  it.each(working)("the %s prompt says which branch prefix to use, once", (_kind, build) => {
    process.env.BOT_NAME = "Zebra";
    delete process.env.BRANCH_PREFIX;
    expect(build().match(/^Branch prefix: .*$/gm)).toEqual(["Branch prefix: zebra/"]);
    process.env.BRANCH_PREFIX = " /team-bot/ ";
    expect(build().match(/^Branch prefix: .*$/gm)).toEqual(["Branch prefix: team-bot/"]);
  });

  it("doesn't add a branch prefix line to the side agent's prompt: it doesn't start work", () => {
    expect(buildBtwPrompt({ history: [], messages: ["hi"] })).not.toContain("Branch prefix:");
  });
});

describe("branchPrefix", () => {
  it("is the name as a branch-safe slug, unless BRANCH_PREFIX says otherwise", () => {
    delete process.env.BRANCH_PREFIX;
    delete process.env.BOT_NAME;
    expect(brand.branchPrefix).toBe("cookie");
    process.env.BOT_NAME = "Choco Chip!";
    expect(brand.branchPrefix).toBe("choco-chip");
    process.env.BOT_NAME = "!!!"; // nothing branch-safe left: the default trigger word
    expect(brand.branchPrefix).toBe(DEFAULT_TRIGGER);
    process.env.BRANCH_PREFIX = "//bots/ours//";
    expect(brand.branchPrefix).toBe("bots/ours");
    process.env.BRANCH_PREFIX = "  /  "; // only slashes: as if unset
    expect(brand.branchPrefix).toBe(DEFAULT_TRIGGER);
    // Made safe for a git branch the same way as the name, inner slashes kept.
    process.env.BRANCH_PREFIX = "My Bots";
    expect(brand.branchPrefix).toBe("my-bots");
    process.env.BRANCH_PREFIX = "team..x/Our Bot!";
    expect(brand.branchPrefix).toBe("teamx/our-bot");
  });
});

describe("names on disk", () => {
  it("keeps the worker's own files in one folder inside the workspace", () => {
    expect(workspaceData(path.join("/w", "repos"))).toBe(path.join("/w", "repos", `.${SLUG}`));
  });

  it("reads only the current setting names", () => {
    const c = loadConfig({ RELAY_URL: "https://r", WORKER_WORKSPACE: "/w", SLACKO_WORKSPACE: "/old" });
    expect(c.workspace).toBe(path.resolve("/w"));
    expect(c.dbPath).toBe(path.join(workerHome(), `${SLUG}.db`));
  });
});

describe("loadSettings", () => {
  it("lets the worker's own file beat the shell, and a checkout's .env only fill gaps", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${SLUG}-env-`));
    const own = path.join(dir, "own.env");
    const dev = path.join(dir, "dev.env");
    fs.writeFileSync(own, "RELAY_URL=https://ours\nAGENT_MODEL=m1\n");
    fs.writeFileSync(dev, "RELAY_URL=https://dev\nBOT_NAME=Dev\nAGENT_MODEL=m2\n");
    const env: NodeJS.ProcessEnv = { RELAY_URL: "https://other-tool", BOT_NAME: "Shell", PATH: "/bin" };
    loadSettings(own, dev, env);
    expect(env).toEqual({ RELAY_URL: "https://ours", AGENT_MODEL: "m1", BOT_NAME: "Shell", PATH: "/bin" });
    loadSettings(path.join(dir, "missing.env"), path.join(dir, "missing2.env"), env); // neither file: no change
    expect(env.RELAY_URL).toBe("https://ours");
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("the product name lives only in brand.ts", () => {
  const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src");
  /** The default name, whatever this shell's BOT_NAME says. */
  const NAME = /cookie/i;
  /** Code (not comments) that names the product anyway: by file under src/, the lines, and why. */
  const ALLOWED: Array<{ file: string; line: RegExp; why: string }> = [
    { file: "relay/admin.ts", line: /\bCOOKIE\b|Set-Cookie|headers\.cookie/, why: "the admin page's HTTP session cookie, not the product" },
    {
      file: "agent/result.ts",
      line: /\(\?:reply\|cookie\)-result/,
      why: "the block's older name, still read from agent threads opened before it was renamed",
    },
    {
      file: "relay/admin/admin.html",
      line: /Cookie icons created by Rohim - Flaticon/,
      why: "Flaticon's own credit line for the avatar used as the tab's icon: it names their icon set, not the product",
    },
    {
      file: "relay/admin/login.html",
      line: /Cookie icons created by Rohim - Flaticon/,
      why: "Flaticon's own credit line for the avatar used as the tab's icon: it names their icon set, not the product",
    },
    { file: "runs/supervisor.ts", line: /\(\?:reply\|cookie\)-result/, why: "the same older block name, taken out of replies" },
    {
      file: "github/text.ts",
      line: /\(\?:cook\|cookie\)/,
      why: "the command people type on GitHub: renaming it would orphan existing threads",
    },
    {
      file: "github/snapshot.ts",
      line: /<!-- cookie -->/,
      why: "the marker on GitHub comments already posted (text.ts re-exports it): renaming it would orphan existing threads",
    },
  ];

  /** Lines of code (whole-line comments skipped) that name the product, as [line number, text]. */
  function hits(text: string): Array<[number, string]> {
    return text
      .split("\n")
      .map((line, i): [number, string] => [i + 1, line])
      .filter(([, line]) => !/^\s*(?:\/\/|\/\*|\*|<!--)/.test(line) && NAME.test(line));
  }

  it("the scan finds the name in code, in strings and in links, and skips comments", () => {
    expect(hits('const guide = "https://example.com/cookie/docs";')).toHaveLength(1);
    expect(hits("  emoji: 'Cookie',")).toHaveLength(1);
    expect(hits("// Cookie does this\n * and Cookie that\n/* Cookie */")).toEqual([]);
  });

  it("names it nowhere in src/ outside brand.ts, except where allowed (with a reason)", () => {
    const files = (fs.readdirSync(SRC, { recursive: true }) as string[])
      .map((f) => f.split(path.sep).join("/"))
      .filter((f) => /\.(?:ts|js|mjs|html|css)$/.test(f) && f !== "brand.ts");
    expect(files.length).toBeGreaterThan(50);
    const found = files.flatMap((file) =>
      hits(fs.readFileSync(path.join(SRC, file), "utf8"))
        .filter(([, line]) => !ALLOWED.some((a) => a.file === file && a.line.test(line)))
        .map(([n, line]) => `src/${file}:${n}: ${line.trim()}`),
    );
    expect(found).toEqual([]);
    for (const a of ALLOWED) expect(a.why.length, a.file).toBeGreaterThan(20);
  });

  it("keeps the defaults that come from it: the signature emoji, the trigger and its short form, the repo's links", () => {
    expect(DEFAULT_EMOJI).toBe("cookie");
    expect([DEFAULT_TRIGGER, SHORT_TRIGGER]).toEqual(["cookie", "cook"]);
    expect(docUrl("docs/INSTALL.md")).toMatch(/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/blob\/main\/docs\/INSTALL\.md$/);
    expect(DEFAULT_SCRIPT_BASE).toBe(SCRIPT_BASE);
    expect(SCRIPT_BASE).toMatch(/^https:\/\/raw\.githubusercontent\.com\/[\w.-]+\/[\w.-]+\/main$/);
  });
});
