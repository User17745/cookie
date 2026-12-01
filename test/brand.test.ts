import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { OLD_SLUG, SLUG, brand } from "../src/brand.ts";
import { loadConfig } from "../src/config.ts";
import { buildBtwPrompt, buildFollowUpPrompt, buildInitialPrompt, type PromptContext } from "../src/agent/prompt.ts";
import { failureMessage } from "../src/copy/failures.ts";
import { lines, relayLines } from "../src/copy/lines.ts";
// @ts-expect-error TS7016: implicit any for a .mjs module is fine in this test.
import { OLD_SERVICE_LABEL, install, migrateOldInstall } from "../scripts/install.mjs";

// Restored key by key: replacing process.env with a plain object cuts it off from the real environment.
const KEYS = ["BOT_NAME", "BOT_HANDLE", "HOME", "USERPROFILE"] as const;
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
const temps: string[] = [];
afterEach(() => {
  for (const k of KEYS) saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k]);
  for (const d of temps.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
function temp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), `${SLUG}-brand-test-`));
  temps.push(d);
  return d;
}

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

  // The agent gets the transcript and the request, as if pasted by its owner: no bot name, persona
  // or identity. That keeps its context clean and looks like what it is, a copy-paste relay.
  it.each([
    ["initial", () => buildInitialPrompt(ctx)],
    ["follow-up", () => buildFollowUpPrompt(ctx)],
    ["btw", () => buildBtwPrompt({ history: [{ role: "user", text: "hi" }], messages: ["how's it going?"] })],
  ])("the %s prompt never names the bot or gives the agent an identity", (_kind, build) => {
    process.env.BOT_NAME = "Zebra";
    const p = build();
    expect(p).not.toMatch(/Zebra|Cookie|Slacko/i);
    expect(p).not.toMatch(/\byou are\b|\byour name\b|\bpersonality\b|\bpersona\b/i);
  });
});

describe("config after the rename", () => {
  it("reads the old SLACKO_* settings when the new ones aren't set", () => {
    const c = loadConfig({ RELAY_URL: "https://r", SLACKO_WORKSPACE: "/w", SLACKO_KEY: "/k", SLACKO_EMOJI: ":slacko:", SLACKO_DM_SESSION_MIN: "5" });
    expect(c.workspace).toBe(path.resolve("/w"));
    expect(c.keyFile).toBe(path.resolve("/k"));
    expect(c.signatureEmoji).toBe("slacko");
    expect(c.dmSessionMs).toBe(5 * 60_000);
    expect(c.dbPath).toBe(path.join(path.resolve("/w"), `${SLUG}.db`));
  });

  it("prefers the new names, and keeps an old database or key where it is until it's moved", () => {
    const ws = temp();
    fs.writeFileSync(path.join(ws, `${OLD_SLUG}.db`), "");
    const c = loadConfig({ RELAY_URL: "https://r", WORKER_WORKSPACE: ws, SLACKO_WORKSPACE: "/old", BOT_EMOJI: "cookie-wink" });
    expect(c.workspace).toBe(ws);
    expect(c.signatureEmoji).toBe("cookie-wink");
    expect(c.dbPath).toBe(path.join(ws, `${OLD_SLUG}.db`));
    fs.writeFileSync(path.join(ws, `${SLUG}.db`), "");
    expect(loadConfig({ RELAY_URL: "https://r", WORKER_WORKSPACE: ws }).dbPath).toBe(path.join(ws, `${SLUG}.db`));
  });

  it("finds the key in the old home on an install that hasn't been moved, so it stays paired", () => {
    const home = temp();
    process.env.HOME = home;
    process.env.USERPROFILE = home; // os.homedir() on Windows
    fs.mkdirSync(path.join(home, `.${OLD_SLUG}`));
    fs.writeFileSync(path.join(home, `.${OLD_SLUG}`, "key"), "k");
    expect(loadConfig({ RELAY_URL: "https://r" }).keyFile).toBe(path.join(home, `.${OLD_SLUG}`, "key"));
  });
});

describe("migrateOldInstall", () => {
  function oldInstall(home: string) {
    const old = path.join(home, `.${OLD_SLUG}`);
    fs.mkdirSync(path.join(old, "app", "src"), { recursive: true });
    fs.mkdirSync(path.join(old, "workspace"));
    fs.writeFileSync(path.join(old, "key"), "secret-key");
    fs.writeFileSync(path.join(old, "workspace", `${OLD_SLUG}.db`), "db");
    fs.writeFileSync(path.join(old, "workspace", `${OLD_SLUG}.db-wal`), "wal");
    fs.writeFileSync(path.join(old, ".env"), `RELAY_URL=https://r\nSLACKO_WORKSPACE=${path.join(old, "workspace")}\nSLACKO_EMOJI=slacko\nT3_BIN=/t3\n`);
    const plist = path.join(home, "Library", "LaunchAgents", `${OLD_SERVICE_LABEL}.plist`);
    fs.mkdirSync(path.dirname(plist), { recursive: true });
    fs.writeFileSync(plist, "<plist/>");
    return { old, plist };
  }
  function runner() {
    const calls: string[] = [];
    const exec = async (cmd: string, args: string[]) => (calls.push([cmd, ...args].join(" ")), { code: 0, stdout: "", stderr: "" });
    return { calls, exec, act: exec };
  }

  it("moves the old home, renames settings and the database, stops the old service, and keeps the key", async () => {
    const home = temp();
    const { old, plist } = oldInstall(home);
    const r = runner();
    const out = await migrateOldInstall({
      home,
      platform: "darwin",
      appDir: path.join(old, "app"),
      dry: false,
      log: () => {},
      act: r.act,
      exec: r.exec,
      uid: 501,
    });
    const neu = path.join(home, `.${SLUG}`);
    expect(out).toEqual({ appDir: path.join(neu, "app") });
    expect(fs.existsSync(old)).toBe(false);
    expect(fs.readFileSync(path.join(neu, "key"), "utf8")).toBe("secret-key");
    expect(fs.readFileSync(path.join(neu, ".env"), "utf8")).toBe(
      `RELAY_URL=https://r\nWORKER_WORKSPACE=${path.join(neu, "workspace")}\nBOT_EMOJI=slacko\nT3_BIN=/t3\n`,
    );
    expect(fs.readdirSync(path.join(neu, "workspace")).sort()).toEqual([`${SLUG}.db`, `${SLUG}.db-wal`]);
    expect(r.calls).toContain(`launchctl bootout gui/501/${OLD_SERVICE_LABEL}`);
    expect(fs.existsSync(plist)).toBe(false);
  });

  it("does nothing when there's no old install, or the new home already exists", async () => {
    const home = temp();
    const r = runner();
    expect(await migrateOldInstall({ home, platform: "darwin", appDir: "/app", dry: false, log: () => {}, act: r.act, exec: r.exec })).toEqual({
      appDir: "/app",
    });
    const { old } = oldInstall(home);
    fs.mkdirSync(path.join(home, `.${SLUG}`));
    expect(await migrateOldInstall({ home, platform: "darwin", appDir: "/app", dry: false, log: () => {}, act: r.act, exec: r.exec })).toEqual({
      appDir: "/app",
    });
    expect(fs.existsSync(old)).toBe(true);
    expect(r.calls).toEqual([]);
  });

  it("keeps the old install's workspace, even in a dry run that hasn't moved it yet", async () => {
    const home = temp();
    const { old } = oldInstall(home);
    const logs: string[] = [];
    const ok = { code: 0, stdout: "", stderr: "" };
    await install({
      home,
      platform: "darwin",
      argv: ["--yes", "--dry-run", "--no-skills"],
      run: async () => ok,
      log: (l: string) => void logs.push(l),
      nodePath: "/n",
      nodeVersion: "v24.1.0",
      appDir: path.join(old, "app"),
      uid: 501,
    });
    expect(logs).toContain(`  workspace: ${path.join(old, "workspace")}`);
  });

  it("changes nothing on a dry run", async () => {
    const home = temp();
    const { old, plist } = oldInstall(home);
    const r = runner();
    const out = await migrateOldInstall({
      home,
      platform: "darwin",
      appDir: path.join(old, "app"),
      dry: true,
      log: () => {},
      act: async () => ({ code: 0, stdout: "", stderr: "" }),
      exec: r.exec,
    });
    expect(out?.appDir).toBe(path.join(home, `.${SLUG}`, "app"));
    expect(fs.existsSync(old)).toBe(true);
    expect(fs.existsSync(plist)).toBe(true);
  });
});
