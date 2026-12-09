import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { agentAccessCheck, formatDoctor, requiredSkills, runDoctor, skillToolsCheck, type DoctorDeps, type DoctorExec } from "../src/worker/doctor.ts";
import type { Config } from "../src/config.ts";
import { workspaceData } from "../src/brand.ts";

/** What `jira profile list --json` prints, with two generic profiles on two sites. */
const PROFILES = JSON.stringify({
  active_profile: "site-b",
  profiles: [
    { name: "site-a", site: "https://a.example.atlassian.net", project: "BUG" },
    { name: "site-b", site: "https://b.example.atlassian.net/", project: "OPS" },
  ],
});

/** What `t3 thread list --json` prints (some of each thread's fields), newest first, in this mode. */
const THREADS = (mode = "approval-required") =>
  JSON.stringify([
    { threadId: "t2", title: "fix the CTA", runtimeMode: mode, createdAt: "2026-02-01T00:00:00.000Z" },
    { threadId: "t1", title: "older", runtimeMode: mode, createdAt: "2026-01-01T00:00:00.000Z" },
  ]);

function setup(
  over: {
    relay?: Record<string, { status: number; body: unknown }>;
    exec?: Record<string, { code: number; stdout?: string; stderr?: string }>;
    skills?: string[];
    jira?: boolean | { profiles?: string[]; projects?: string[] };
    keyMode?: number;
    sequences?: Record<string, Array<{ status: number; body: unknown }>>;
  } = {},
) {
  const home = mkdtempSync(path.join(os.tmpdir(), "doctor-"));
  const workspace = path.join(home, "ws");
  mkdirSync(path.join(workspaceData(workspace), "inbox"), { recursive: true });
  const keyFile = path.join(home, "key");
  writeFileSync(keyFile, "k".repeat(43));
  chmodSync(keyFile, over.keyMode ?? 0o600);
  for (const s of over.skills ?? ["slack-reply", "github-issue-support", "github-pr-support"]) {
    mkdirSync(path.join(home, ".agents", "skills", s), { recursive: true });
    writeFileSync(path.join(home, ".agents", "skills", s, "SKILL.md"), "x");
  }
  const config = {
    relayUrl: "https://relay.example",
    keyFile,
    workspace,
    t3Bin: "t3",
    github: { enabled: true },
    jira: over.jira
      ? {
          bin: "jira",
          profiles: (typeof over.jira === "object" && over.jira.profiles) || [],
          projects: new Map(((typeof over.jira === "object" && over.jira.projects) || []).map((p) => [p, {}])),
        }
      : undefined,
  } as unknown as Config;
  const calls: string[] = [];
  const exec: DoctorExec = async (bin, args) => {
    const k = `${bin} ${args.join(" ")}`;
    calls.push(k);
    const hit = Object.entries(over.exec ?? {}).find(([p]) => k.startsWith(p))?.[1];
    const fallback =
      bin === "launchctl"
        ? "state = running"
        : k.startsWith("jira profile list")
          ? PROFILES
          : k.startsWith("jira auth status")
            ? '{"authenticated": true}'
            : k.startsWith("t3 thread list")
              ? THREADS()
              : "";
    return { code: hit?.code ?? 0, stdout: hit?.stdout ?? fallback, stderr: hit?.stderr ?? "" };
  };
  const relay = {
    "/ready": { status: 200, body: { ready: true, checks: { slack: true, db: true } } },
    "/me": { status: 200, body: { paired: true, online: true } },
    ...over.relay,
  };
  const fetched: Array<{ url: string; auth?: string }> = [];
  const slept: number[] = [];
  const sequences: Record<string, Array<{ status: number; body: unknown }>> = { ...over.sequences };
  const deps: DoctorDeps = {
    config,
    exec,
    key: "k".repeat(43),
    home,
    platform: "darwin",
    uid: 501,
    sleep: async (ms) => void slept.push(ms),
    fetch: async (url, init) => {
      fetched.push({ url, auth: init?.headers?.Authorization });
      const path = new URL(url).pathname;
      // A list of answers is given out in turn (the last one repeats): a worker that reconnects.
      const seq = sequences[path];
      if (seq) {
        const r = seq.length > 1 ? seq.shift()! : seq[0]!;
        return { ok: r.status < 300, status: r.status, json: async () => r.body, text: async () => String(r.body) };
      }
      const r = relay[path as keyof typeof relay] ?? { status: 404, body: "not found" };
      if (r.status === -1) throw new Error("ECONNREFUSED");
      return { ok: r.status < 300, status: r.status, json: async () => r.body, text: async () => String(r.body) };
    },
  };
  return { deps, calls, fetched, home, slept };
}

describe("doctor", () => {
  it("says all good when everything checks out, and changes nothing", async () => {
    const { deps, calls, fetched } = setup();
    const checks = await runDoctor(deps);
    expect(checks.filter((c) => c.status !== "ok")).toEqual([]);
    expect(formatDoctor(checks).split("\n").at(-1)).toBe("All good.");
    // Read-only: T3 is asked to list, never to add a project; the relay is asked about this key only.
    expect(calls).toContain(`t3 thread list --project ${deps.config.workspace} --json`);
    expect(calls.some((c) => c.includes("project add"))).toBe(false);
    expect(fetched.find((f) => f.url.endsWith("/me"))!.auth).toBe(`Bearer ${"k".repeat(43)}`);
  });

  it("names each problem with the one thing to do next", async () => {
    const { deps } = setup({
      relay: { "/ready": { status: 503, body: { ready: false, checks: { slack: false, db: true } } }, "/me": { status: 200, body: { paired: false } } },
      exec: { "launchctl print": { code: 113 }, "t3 thread": { code: 1, stderr: "connect ECONNREFUSED 127.0.0.1:3773" }, "gh auth": { code: 1 } },
      skills: ["slack-reply"],
      keyMode: 0o644,
    });
    const out = formatDoctor(await runDoctor(deps));
    // Windows has no Unix file modes, so the key check is skipped there.
    if (process.platform !== "win32") {
      expect(out).toContain("⚠️  Key:");
      expect(out).toContain("chmod 600");
    }
    expect(out).toContain("❌ Relay: https://relay.example is up but not ready (Slack is disconnected)");
    expect(out).toContain("❌ Pairing: this machine's key isn't paired");
    // Pairing by code needs Confirm too: before, this stopped at "DM the code".
    expect(out).toContain("→ Run `node src/index.ts --pair`, DM the code it shows, then press Confirm on the bot's reply");
    expect(out).toContain("⚠️  Service: com.cookiebot.worker isn't loaded");
    expect(out).toContain("❌ T3 Code: connect ECONNREFUSED 127.0.0.1:3773");
    expect(out).toContain("→ Open T3 Code");
    expect(out).toContain("❌ Skills: missing: github-issue-support, github-pr-support");
    expect(out).toContain("⚠️  GitHub login:");
    expect(out.split("\n").at(-1)).toBe(`4 problems to fix, ${process.platform === "win32" ? 2 : 3} warnings.`);
  });

  it("tells 'paired but not running' apart from 'not paired', and falls back to /health on an older relay", async () => {
    const a = setup({ relay: { "/me": { status: 200, body: { paired: true, online: false } } } });
    expect((await runDoctor(a.deps)).find((c) => c.name === "Pairing")).toMatchObject({
      status: "fail",
      detail: "paired, but no worker is connected with this key right now",
    });
    const b = setup({ relay: { "/ready": { status: 404, body: "" }, "/health": { status: 200, body: "ok" }, "/me": { status: 404, body: "" } } });
    const checks = await runDoctor(b.deps);
    expect(checks.find((c) => c.name === "Relay")).toMatchObject({ status: "ok" });
    expect(checks.find((c) => c.name === "Pairing")).toMatchObject({ status: "warn" });
  });

  it("waits for a worker that's running but still reconnecting after a restart (#113)", async () => {
    const offline = { status: 200, body: { paired: true, online: false } };
    const a = setup({ sequences: { "/me": [offline, offline, { status: 200, body: { paired: true, online: true } }] } });
    const checks = await runDoctor(a.deps);
    expect(checks.find((c) => c.name === "Pairing")).toMatchObject({ status: "ok" });
    expect(a.slept).toEqual([3000, 3000]);
    expect(formatDoctor(checks).split("\n").at(-1)).toBe("All good.");

    // Still not connected after the wait: fails as before, having waited no more than 15 s.
    const b = setup({ relay: { "/me": offline } });
    expect((await runDoctor(b.deps)).find((c) => c.name === "Pairing")).toMatchObject({ status: "fail" });
    expect(b.slept.reduce((x, y) => x + y, 0)).toBe(15_000);

    // No service running: nothing to wait for, so it fails at once.
    const c = setup({ relay: { "/me": offline }, exec: { "launchctl print": { code: 113 } } });
    expect((await runDoctor(c.deps)).find((c) => c.name === "Pairing")).toMatchObject({ status: "fail" });
    expect(c.slept).toEqual([]);

    // Windows: the Service check only sees the scheduled task, not a running worker, so no wait.
    const w = setup({ relay: { "/me": offline } });
    w.deps.platform = "win32";
    await runDoctor(w.deps);
    expect(w.slept).toEqual([]);

    // Not paired at all: no wait either.
    const d = setup({ relay: { "/me": { status: 200, body: { paired: false } } } });
    await runDoctor(d.deps);
    expect(d.slept).toEqual([]);
  });

  it("shows which account GitHub is watched as, and warns only when GITHUB_ACCOUNT has no gh login (#112)", async () => {
    const active = (login: string) => ({ code: 0, stdout: `github.com\n  ✓ Logged in to github.com account ${login} (keyring)\n  - Active account: true\n` });
    const github = async (account: string | undefined, exec: Record<string, { code: number; stdout?: string; stderr?: string }>) => {
      const s = setup({ exec });
      (s.deps.config.github as { account?: string }).account = account;
      return { check: (await runDoctor(s.deps)).find((c) => c.name === "GitHub login")!, calls: s.calls };
    };

    // Pinned to gh's active account.
    expect((await github("work-login", { "gh auth status --active": active("work-login") })).check).toMatchObject({
      status: "ok",
      detail: "gh is signed in; watching GitHub as work-login",
    });

    // gh switched since the install: shown, with how to follow it, but not a warning (it may be on purpose).
    const switched = await github("old-login", { "gh auth status --active": active("work-login") });
    expect(switched.check.status).toBe("ok");
    expect(switched.check.detail).toContain("watching GitHub as old-login (GITHUB_ACCOUNT), while gh's active account is work-login");
    expect(switched.check.detail).toContain("set GITHUB_ACCOUNT=work-login in");
    expect(switched.calls).toContain("gh auth token --hostname github.com --user old-login");

    // No gh login for the pinned account: the worker can't use GitHub.
    const gone = await github("old-login", { "gh auth status --active": active("work-login"), "gh auth token": { code: 1, stderr: "no oauth token found" } });
    expect(gone.check).toMatchObject({ status: "warn" });
    expect(gone.check.detail).toContain("gh has no login for old-login");
    expect(gone.check.fix).toContain("gh auth login");

    // Nothing pinned: whichever account gh has active. Older gh with no --active: still fine.
    expect((await github(undefined, { "gh auth status --active": active("work-login") })).check.detail).toBe(
      "gh is signed in; watching GitHub as gh's active account (work-login)",
    );
    expect((await github("old-login", { "gh auth status --active": { code: 1, stderr: "unknown flag: --active" } })).check).toMatchObject({
      status: "ok",
      detail: "gh is signed in; watching GitHub as old-login",
    });
  });

  it("checks the tools installed skills need, as one line, and only for skills that are installed (#115)", async () => {
    const { home, deps } = setup({
      skills: ["slack-reply", "github-issue-support", "github-pr-support", "say-it-aloud", "walkthrough", "sentry-cli", "review-fix"],
    });
    const check = skillToolsCheck(home, (n) => n === "sentry");
    expect(check).toMatchObject({ name: "Skill tools", status: "warn", detail: "missing: ffmpeg (for say-it-aloud, walkthrough)" });
    expect(check!.fix).toContain("brew install ffmpeg");
    expect(check!.fix).not.toContain("coderabbit");
    expect(skillToolsCheck(home, () => true)).toEqual({ name: "Skill tools", status: "ok", detail: "ffmpeg, sentry" });
    // Wired into the report.
    deps.onPath = () => false;
    expect((await runDoctor(deps)).find((c) => c.name === "Skill tools")?.status).toBe("warn");
    // review-fix's coderabbit is optional (the skill falls back without it): never warned about.
    expect(check!.detail).not.toContain("coderabbit");
    // No skill that needs a tool: no line at all.
    expect(skillToolsCheck(setup().home, () => false)).toBeUndefined();
  });

  it("can't reach the relay: says so once, and checks the rest", async () => {
    const { deps } = setup({ relay: { "/ready": { status: -1, body: null }, "/me": { status: -1, body: null } } });
    const checks = await runDoctor(deps);
    expect(checks.find((c) => c.name === "Relay")).toMatchObject({ status: "fail", detail: "can't reach https://relay.example: ECONNREFUSED" });
    expect(checks.some((c) => c.name === "Pairing")).toBe(false);
    expect(checks.some((c) => c.name === "Skills")).toBe(true);
  });

  it("no relay set: fails, says how to get one, and asks the relay nothing (there's no standalone mode)", async () => {
    const { deps, fetched } = setup();
    deps.config.relayUrl = undefined;
    const checks = await runDoctor(deps);
    const relay = checks.find((c) => c.name === "Relay");
    expect(relay?.status).toBe("fail");
    expect(relay?.fix).toMatch(/--relay <address>.*--own-relay/);
    expect(fetched).toEqual([]);
    expect(checks.some((c) => c.name === "Skills")).toBe(true);
  });

  it("checks the Jira login and skills only when Jira is on", async () => {
    expect(requiredSkills({ jira: undefined, github: { enabled: false } } as unknown as Config)).toEqual(["slack-reply"]);
    const { deps } = setup({ jira: true, exec: { "jira auth": { code: 0, stdout: '{"authenticated": false}' } } });
    const checks = await runDoctor(deps);
    expect(checks.find((c) => c.name === "Jira login")).toMatchObject({ status: "warn" });
    expect(checks.find((c) => c.name === "Skills")!.detail).toContain("missing: jira-build-support, jira-test-support");
  });

  it("shows which Jira profiles and projects are watched: all by default, narrowed by settings", async () => {
    const all = await runDoctor(
      setup({ jira: true, skills: ["slack-reply", "jira-build-support", "jira-test-support", "github-issue-support", "github-pr-support"] }).deps,
    );
    expect(all.find((c) => c.name === "Jira")).toMatchObject({ status: "ok", detail: "watching profiles site-a, site-b (all projects)" });
    expect(all.filter((c) => c.name === "Jira login").map((c) => c.detail)).toEqual([
      "profile site-a (https://a.example.atlassian.net)",
      "profile site-b (https://b.example.atlassian.net)",
    ]);
    expect(all.find((c) => c.name === "Skills")).toMatchObject({ status: "ok" });

    const narrow = await runDoctor(setup({ jira: { profiles: ["site-b"], projects: ["OPS", "RD"] } }).deps);
    expect(narrow.find((c) => c.name === "Jira")!.detail).toBe("watching profiles site-b (projects OPS, RD)");
    expect(narrow.filter((c) => c.name === "Jira login")).toHaveLength(1);

    const unknown = await runDoctor(setup({ jira: { profiles: ["nope"] } }).deps);
    expect(unknown.find((c) => c.name === "Jira")).toMatchObject({ status: "warn" });
    expect(unknown.find((c) => c.name === "Jira")!.detail).toContain("nope");
  });

  it("Jira without a jira CLI, or set off, is off quietly and needs no Jira skills", async () => {
    const { deps } = setup({ jira: true, exec: { "jira profile": { code: 127, stderr: "spawn jira ENOENT" } } });
    const checks = await runDoctor(deps);
    expect(checks.find((c) => c.name === "Jira")).toMatchObject({ status: "ok" });
    expect(checks.find((c) => c.name === "Jira")!.detail).toMatch(/no jira CLI.*off/);
    expect(checks.some((c) => c.name === "Jira login")).toBe(false);
    expect(checks.find((c) => c.name === "Skills")).toMatchObject({ status: "ok" });
    const off = await runDoctor(setup().deps);
    expect(off.find((c) => c.name === "Jira")).toMatchObject({ status: "ok", detail: "off (JIRA=off)" });
  });

  it("macOS: says whether the watchdog that reloads an unloaded worker is there (#110)", async () => {
    const on = await runDoctor(setup().deps);
    expect(on.find((c) => c.name === "Watchdog")).toMatchObject({ status: "ok" });
    const off = await runDoctor(setup({ exec: { "launchctl print gui/501/com.cookiebot.watchdog": { code: 113 } } }).deps);
    expect(off.find((c) => c.name === "Watchdog")).toMatchObject({ status: "warn", fix: "Run the installer again" });
    // The worker itself still counts as running, so the pairing check still waits for a reconnect.
    expect(off.find((c) => c.name === "Service")).toMatchObject({ status: "ok" });
    const lin = await runDoctor({ ...setup().deps, platform: "linux" });
    expect(lin.some((c) => c.name === "Watchdog")).toBe(false);
  });

  it("checks systemd on Linux and the scheduled task on Windows", async () => {
    const lin = setup({ exec: { systemctl: { code: 3, stdout: "inactive\n" } } });
    expect((await runDoctor({ ...lin.deps, platform: "linux" })).find((c) => c.name === "Service")).toMatchObject({
      status: "warn",
      detail: "cookiebot.service is inactive",
    });
    const win = setup();
    expect((await runDoctor({ ...win.deps, platform: "win32" })).find((c) => c.name === "Service")).toMatchObject({ status: "ok" });
  });

  it("warns when the agent's threads run with full access, from the newest thread, without failing", async () => {
    const access = async (stdout: string) => {
      const { deps, calls } = setup({ exec: { "t3 thread list": { code: 0, stdout } } });
      const checks = await runDoctor(deps);
      // The thread list doctor already reads: nothing else is asked of T3, and nothing changed.
      expect(calls.filter((c) => c.startsWith("t3 "))).toEqual([`t3 thread list --project ${deps.config.workspace} --json`]);
      expect(checks.filter((c) => c.status === "fail")).toEqual([]);
      return checks.find((c) => c.name === "Agent access")!;
    };
    expect(await access(THREADS())).toMatchObject({ status: "ok", detail: "your agent's newest thread runs as approval-required" });
    const full = await access(THREADS("full-access"));
    expect(full.status).toBe("warn");
    expect(full.detail).toContain("Full access");
    expect(full.fix).toContain("Supervised");
    expect(full.fix).toContain('"Agent access" in docs/INSTALL.md');
    // Switched to Supervised: older threads keep full access, the newest one counts.
    const switched = JSON.stringify([
      { runtimeMode: "full-access", createdAt: "2026-01-01T00:00:00.000Z" },
      { runtimeMode: "approval-required", createdAt: "2026-02-01T00:00:00.000Z" },
      { runtimeMode: "full-access", createdAt: "2025-12-01T00:00:00.000Z" },
    ]);
    expect(await access(switched)).toMatchObject({ status: "ok" });
  });

  it("says so when it can't tell: no threads yet, or output it doesn't know", async () => {
    expect(agentAccessCheck("[]")).toMatchObject({ status: "warn", detail: "no agent threads in the workspace yet, so it can't tell" });
    expect(agentAccessCheck('[{"title":"x"}, null, 3]')).toMatchObject({ status: "warn", detail: "no agent threads in the workspace yet, so it can't tell" });
    expect(agentAccessCheck('{"threads": []}')).toMatchObject({ status: "warn" });
    for (const odd of ["", "not json", "Error: something"])
      expect(agentAccessCheck(odd)).toMatchObject({ status: "warn", detail: "couldn't read the workspace's T3 threads to check" });
  });

  it("doesn't check agent access when T3 can't list the threads, or there's no T3 CLI", async () => {
    const down = setup({ exec: { "t3 thread": { code: 1, stderr: "connect ECONNREFUSED 127.0.0.1:3773" } } });
    expect((await runDoctor(down.deps)).find((c) => c.name === "Agent access")).toBeUndefined();
    const { deps } = setup();
    const checks = await runDoctor({ ...deps, config: { ...deps.config, t3Bin: path.join(deps.home!, "missing", "t3") } });
    expect(checks.find((c) => c.name === "Agent access")).toBeUndefined();
  });
});
