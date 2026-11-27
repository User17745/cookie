import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { formatDoctor, requiredSkills, runDoctor, type DoctorDeps, type DoctorExec } from "../src/worker/doctor.ts";
import type { Config } from "../src/config.ts";

function setup(over: { relay?: Record<string, { status: number; body: unknown }>; exec?: Record<string, { code: number; stdout?: string; stderr?: string }>; skills?: string[]; jira?: boolean; keyMode?: number } = {}) {
  const home = mkdtempSync(path.join(os.tmpdir(), "doctor-"));
  const workspace = path.join(home, "ws");
  mkdirSync(path.join(workspace, "inbox"), { recursive: true });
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
    jira: over.jira ? { bin: "jira", profile: "work" } : undefined,
  } as unknown as Config;
  const calls: string[] = [];
  const exec: DoctorExec = async (bin, args) => {
    const k = `${bin} ${args.join(" ")}`;
    calls.push(k);
    const hit = Object.entries(over.exec ?? {}).find(([p]) => k.startsWith(p))?.[1];
    return { code: hit?.code ?? 0, stdout: hit?.stdout ?? (bin === "launchctl" ? "state = running" : ""), stderr: hit?.stderr ?? "" };
  };
  const relay = { "/ready": { status: 200, body: { ready: true, checks: { slack: true, db: true } } }, "/me": { status: 200, body: { paired: true, online: true } }, ...over.relay };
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
    expect(out).toContain("⚠️  Key:");
    expect(out).toContain("chmod 600");
    expect(out).toContain("❌ Relay: https://relay.example is up but not ready (Slack is disconnected)");
    expect(out).toContain("❌ Pairing: this machine's key isn't paired");
    expect(out).toContain("→ Run `node src/index.ts --pair`");
    expect(out).toContain("⚠️  Service: com.cookiebot.worker isn't loaded");
    expect(out).toContain("❌ T3 Code: connect ECONNREFUSED 127.0.0.1:3773");
    expect(out).toContain("→ Open T3 Code");
    expect(out).toContain("❌ Skills: missing: github-issue-support, github-pr-support");
    expect(out).toContain("⚠️  GitHub login:");
    expect(out.split("\n").at(-1)).toBe("4 problems to fix, 3 warnings.");
  });

  it("tells 'paired but not running' apart from 'not paired', and falls back to /health on an older relay", async () => {
    const a = setup({ relay: { "/me": { status: 200, body: { paired: true, online: false } } } });
    expect((await runDoctor(a.deps)).find((c) => c.name === "Pairing")).toMatchObject({ status: "fail", detail: "paired, but no worker is connected with this key right now" });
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

  it("checks systemd on Linux and the scheduled task on Windows", async () => {
    const lin = setup({ exec: { "systemctl": { code: 3, stdout: "inactive\n" } } });
    expect((await runDoctor({ ...lin.deps, platform: "linux" })).find((c) => c.name === "Service")).toMatchObject({ status: "warn", detail: "cookiebot.service is inactive" });
    const win = setup();
    expect((await runDoctor({ ...win.deps, platform: "win32" })).find((c) => c.name === "Service")).toMatchObject({ status: "ok" });
  });
});
