import { generateKeyPairSync, verify } from "node:crypto";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { GithubApp } from "../src/github/app.ts";
import { GhCli } from "../src/github/gh.ts";
import { loadConfig } from "../src/config.ts";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs1", format: "pem" }).toString();

/** A fake api.github.com: records calls, answers from a table. */
function fakeGithub(answers: Record<string, { status: number; body?: unknown }>) {
  const calls: Array<{ method: string; url: string; auth: string }> = [];
  const fetchFn = async (url: string, init: { method: string; headers: Record<string, string> }) => {
    calls.push({ method: init.method, url, auth: init.headers.Authorization! });
    const a = answers[`${init.method} ${url.replace("https://api.github.com", "")}`] ?? { status: 500 };
    return { status: a.status, json: async () => a.body };
  };
  return { calls, fetchFn };
}

describe("GithubApp", () => {
  it("signs a valid RS256 JWT for the App and trades it for an installation token", async () => {
    let now = Date.parse("2026-11-26T10:00:00Z");
    const gh = fakeGithub({
      "GET /repos/Org/Repo/installation": { status: 200, body: { id: 42 } },
      "POST /app/installations/42/access_tokens": { status: 201, body: { token: "ghs_one", expires_at: "2026-11-26T11:00:00Z" } },
    });
    const app = new GithubApp("123", PEM, gh.fetchFn, () => now);
    expect(await app.token("Org/Repo")).toBe("ghs_one");
    const jwt = gh.calls[0]!.auth.replace("Bearer ", "");
    const [head, claims, sig] = jwt.split(".");
    expect(JSON.parse(Buffer.from(head!, "base64url").toString())).toEqual({ alg: "RS256", typ: "JWT" });
    const c = JSON.parse(Buffer.from(claims!, "base64url").toString());
    expect(c).toEqual({ iss: "123", iat: now / 1000 - 60, exp: now / 1000 + 540 });
    expect(verify("sha256", Buffer.from(`${head}.${claims}`), publicKey, Buffer.from(sig!, "base64url"))).toBe(true);

    // Cached: same installation, same token, until 5 minutes before it expires.
    expect(await app.token("org/repo")).toBe("ghs_one");
    expect(gh.calls).toHaveLength(2);
    now = Date.parse("2026-11-26T10:56:00Z");
    expect(await app.token("Org/Repo")).toBe("ghs_one");
    expect(gh.calls).toHaveLength(3); // a new token asked for
  });

  it("returns null where it isn't installed, and asks again after 10 minutes", async () => {
    let now = 0;
    const gh = fakeGithub({ "GET /repos/a/b/installation": { status: 404 } });
    const app = new GithubApp("1", PEM, gh.fetchFn, () => now);
    expect(await app.token("a/b")).toBeNull();
    expect(await app.token("a/b")).toBeNull();
    expect(gh.calls).toHaveLength(1);
    now = 11 * 60_000;
    await app.token("a/b");
    expect(gh.calls).toHaveLength(2);
  });

  it("throws on GitHub errors, and on a key that isn't a private key", async () => {
    const gh = fakeGithub({ "GET /repos/a/b/installation": { status: 200, body: { id: 7 } }, "POST /app/installations/7/access_tokens": { status: 403 } });
    await expect(new GithubApp("1", PEM, gh.fetchFn).token("a/b")).rejects.toThrow(/HTTP 403/);
    expect(() => new GithubApp("1", "not a key")).toThrow();
  });
});

describe("GhCli posting as the App", () => {
  const recorder = (fail: (token: string | undefined) => boolean = () => false) => {
    const calls: Array<{ path: string; token: string | undefined }> = [];
    const run = async (_b: string, args: string[], _s?: string, env?: NodeJS.ProcessEnv) => {
      const token = env?.GH_TOKEN;
      calls.push({ path: args[3] ?? args[1]!, token });
      return fail(token) ? { stdout: "", stderr: "HTTP 403", code: 1 } : { stdout: "", stderr: "", code: 0 };
    };
    return { calls, run };
  };

  it("posts comments, replies and 👀 with the App's token where it's installed, and as the owner elsewhere", async () => {
    const r = recorder();
    const app = { token: async (repo: string) => (repo === "org/app" ? "ghs_app" : null) };
    const gh = new GhCli("gh", r.run, undefined, app);
    await gh.comment("org/app", 1, "hi");
    await gh.replyToReview("org/app", 1, 9, "hi");
    await gh.react("org/app", { id: 5, kind: "issue" }, "eyes");
    await gh.comment("other/repo", 1, "hi");
    expect(r.calls.map((c) => c.token)).toEqual(["ghs_app", "ghs_app", "ghs_app", undefined]);
  });

  it("falls back to the owner when the App can't give a token or its post fails, and says so", async () => {
    const logs: string[] = [];
    const r = recorder((t) => t === "ghs_app");
    const broken = { token: async () => Promise.reject(new Error("down")) };
    await new GhCli("gh", r.run, undefined, broken, (m) => logs.push(m)).comment("org/app", 1, "hi");
    await new GhCli("gh", r.run, undefined, { token: async () => "ghs_app" }, (m) => logs.push(m)).comment("org/app", 1, "hi");
    // One post each in the end: the App's failed attempt, then the owner's.
    expect(r.calls.map((c) => c.token)).toEqual([undefined, "ghs_app", undefined]);
    expect(logs).toEqual([expect.stringContaining("no token for org/app"), expect.stringContaining("posting in org/app failed")]);
  });

  it("reads with the owner's login even when the App is set", async () => {
    const r = recorder();
    await new GhCli("gh", r.run, undefined, { token: async () => "ghs_app" }).issue("org/app", 1).catch(() => {});
    expect(r.calls[0]!.token).toBeUndefined();
  });
});

describe("GitHub App settings", () => {
  const base = { RELAY_URL: "wss://x", WORKER_WORKSPACE: "/tmp/ws" };
  it("needs both the id and the key file, or neither", () => {
    expect(loadConfig(base as NodeJS.ProcessEnv).github.app).toBeUndefined();
    expect(loadConfig({ ...base, GITHUB_APP_ID: " 123 ", GITHUB_APP_KEY_FILE: "/k/app.pem" } as NodeJS.ProcessEnv).github.app).toEqual({
      id: "123",
      keyFile: path.resolve("/k/app.pem"),
    });
    expect(() => loadConfig({ ...base, GITHUB_APP_ID: "123" } as NodeJS.ProcessEnv)).toThrow(/GITHUB_APP_KEY_FILE/);
    expect(() => loadConfig({ ...base, GITHUB_APP_ID: "cookie", GITHUB_APP_KEY_FILE: "/k" } as NodeJS.ProcessEnv)).toThrow(/GITHUB_APP_ID/);
  });
});
