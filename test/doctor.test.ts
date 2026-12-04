import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { formatDoctor, requiredSkills, runDoctor, type DoctorDeps, type DoctorExec } from "../src/worker/doctor.ts";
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

/** Some of what `t3 policy settings` prints, with this default runtime mode. */
const SETTINGS = (mode: string) => `defaultModelSelection = null\ndefaultRuntimeMode = "${mode}"\ndefaultTheme = ""\n`;

function setup(
  over: {
    relay?: Record<string, { status: number; body: unknown }>;
    exec?: Record<string, { code: number; stdout?: string; stderr?: string }>;
    skills?: string[];
    jira?: boolean | { profiles?: string[]; projects?: string[] };
    keyMode?: number;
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
            : k.startsWith("t3 policy settings")
              ? SETTINGS("approval-required")
              : "";
    return { code: hit?.code ?? 0, stdout: hit?.stdout ?? fallback, stderr: hit?.stderr ?? "" };
  };
  const relay = {
    "/ready": { status: 200, body: { ready: true, checks: { slack: true, db: true } } },
    "/me": { status: 200, body: { paired: true, online: true } },
    ...over.relay,
  };
  const fetched: Array<{ url: string; auth?: string }> = [];
  const deps: DoctorDeps = {
    config,
    exec,
    key: "k".repeat(43),
    home,
    platform: "darwin",
    uid: 501,
    fetch: async (url, init) => {
      fetched.push({ url, auth: init?.headers?.Authorization });
      const r = relay[new URL(url).pathname as keyof typeof relay] ?? { status: 404, body: "not found" };
      if (r.status === -1) throw new Error("ECONNREFUSED");
      return { ok: r.status < 300, status: r.status, json: async () => r.body, text: async () => String(r.body) };
    },
  };
  return { deps, calls, fetched, home };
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
    expect(out).toContain("→ Run `node src/index.ts --pair`");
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

  it("can't reach the relay: says so once, and checks the rest", async () => {
    const { deps } = setup({ relay: { "/ready": { status: -1, body: null }, "/me": { status: -1, body: null } } });
    const checks = await runDoctor(deps);
    expect(checks.find((c) => c.name === "Relay")).toMatchObject({ status: "fail", detail: "can't reach https://relay.example: ECONNREFUSED" });
    expect(checks.some((c) => c.name === "Pairing")).toBe(false);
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

  it("checks systemd on Linux and the scheduled task on Windows", async () => {
    const lin = setup({ exec: { systemctl: { code: 3, stdout: "inactive\n" } } });
    expect((await runDoctor({ ...lin.deps, platform: "linux" })).find((c) => c.name === "Service")).toMatchObject({
      status: "warn",
      detail: "cookiebot.service is inactive",
    });
    const win = setup();
    expect((await runDoctor({ ...win.deps, platform: "win32" })).find((c) => c.name === "Service")).toMatchObject({ status: "ok" });
  });

  it("warns when T3 Code gives new threads full access, read-only and without failing", async () => {
    const access = async (exec: Parameters<typeof setup>[0]) => {
      const { deps, calls } = setup(exec);
      const checks = await runDoctor(deps);
      // Read with `policy settings`; never anything that changes T3's settings.
      expect(calls.filter((c) => c.startsWith("t3 policy"))).toEqual(["t3 policy settings"]);
      return checks.find((c) => c.name === "Agent access")!;
    };
    expect(await access({})).toMatchObject({ status: "ok", detail: "new T3 threads start as approval-required" });
    const full = await access({ exec: { "t3 policy settings": { code: 0, stdout: SETTINGS("full-access") } } });
    expect(full.status).toBe("warn");
    expect(full.detail).toContain("Full access");
    expect(full.fix).toContain("Supervised");
    expect(full.fix).toContain('"Agent access" in docs/INSTALL.md');
  });

  it("says so when T3's settings can't be read: an old t3, a failure, or output it doesn't know", async () => {
    for (const exec of [
      { "t3 policy settings": { code: 1, stderr: "Unknown command: policy" } },
      { "t3 policy settings": { code: 127, stderr: "spawn t3 ENOENT" } },
      { "t3 policy settings": { code: 0, stdout: "something else entirely\n" } },
      // A mode on a line of its own only: not one named inside another setting's value.
      { "t3 policy settings": { code: 0, stdout: 'note = "defaultRuntimeMode = full-access"\n' } },
    ]) {
      const { deps } = setup({ exec });
      const checks = await runDoctor(deps);
      expect(checks.find((c) => c.name === "Agent access")).toMatchObject({
        status: "warn",
        detail: "couldn't read T3 Code's default permissions (`t3 policy settings`)",
      });
      expect(checks.filter((c) => c.status === "fail")).toEqual([]);
    }
  });

  it("doesn't ask about T3's settings when there's no T3 CLI", async () => {
    const { deps, calls } = setup();
    const checks = await runDoctor({ ...deps, config: { ...deps.config, t3Bin: path.join(deps.home!, "missing", "t3") } });
    expect(calls.some((c) => c.includes("policy"))).toBe(false);
    expect(checks.find((c) => c.name === "Agent access")).toBeUndefined();
  });
});
