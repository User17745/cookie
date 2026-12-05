// The admin page's own scripts (src/relay/admin/*.js): their pure helpers, run in Node, a check
// that every field admin.js reads from /api/state is in a real state() answer, and the contract
// between admin.html's ids and what admin.js and its nav links point at. The page itself, drawn in
// happy-dom, is in admin-dom.test.ts; the server side in admin-server.test.ts and relay.test.ts
// ("admin page").
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isIP } from "node:net";
import { homePath, masked, normalizeSlackId as serverNormalizeSlackId, state, type AdminState } from "../src/relay/admin.ts";
import { ADDRESS_MASK, maskAddresses, RelayDb } from "../src/relay/db.ts";
import { adminFixture } from "./fixtures/admin-state.ts";
import { relayLines } from "../src/copy/lines.ts";
import { Relay, type RelaySlack } from "../src/relay/relay.ts";

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "relay", "admin");
const source = (file: string) => readFileSync(path.join(dir, file), "utf8");
/** The page's scripts as modules (a variable path, so TypeScript doesn't look for their types). */
const load = (file: string): Promise<any> => import(pathToFileURL(path.join(dir, file)).href);

const ADMIN = "U0ADMIN01";
const PERSON = "U0123ABCD";
const CHANNEL = "C0123ABCD";
const MIN = 60_000;
const HOUR = 60 * MIN;

let page: any;
let login: any;
beforeAll(async () => {
  page = await load("admin.js");
  login = await load("login.js");
});

describe("the page's scripts", () => {
  it.each(["admin.js", "login.js"])("%s never writes HTML or inline styles (the CSP allows neither)", (file) => {
    expect(source(file)).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|style\s*=|\.style\./);
  });

  it("loads them as modules from the page's own origin, with both color schemes", () => {
    const admin = source("admin.html");
    const signIn = source("login.html");
    expect(admin).toContain('<script src="/admin.js" type="module">');
    expect(signIn).toContain('<script src="/login.js" type="module">');
    for (const html of [admin, signIn]) {
      expect(html).toContain('<meta name="color-scheme" content="light dark">');
      expect(html).not.toMatch(/<script>|style=|\son[a-z]+="/);
    }
    expect(source("admin.css")).toContain("color-scheme: light dark");
  });

  it("gives every input a visible label, and the health pills no live region", () => {
    const html = source("admin.html");
    for (const id of html.matchAll(/<input id="([^"]+)"/g)) expect(html).toContain(`<label for="${id[1]}"`);
    expect(html).toMatch(/<div id="health" class="pills"><\/div>/);
    expect(html).toMatch(/id="error"[^>]*role="alert"/);
    expect(html).toMatch(/id="status"[^>]*role="status"/);
    // Health news has its own hidden region, so it never replaces an action's result.
    expect(html).toMatch(/id="health-news" class="vh" role="status"/);
    // How old the data is ticks every second: never in a live region.
    expect(html).toMatch(/<p id="stale" class="banner bad" hidden><\/p>/);
    // Phones mustn't capitalise a typed name into something that looks like an ID.
    expect(html).not.toContain('autocapitalize="characters"');
  });

  it("lets focus land on each section's heading after an action, without putting headings in the tab order", () => {
    const html = source("admin.html");
    const headings = [...html.matchAll(/<h2 [^>]*>/g)].map((m) => m[0]);
    expect(headings.length).toBeGreaterThan(5);
    for (const h of headings) expect(h).toContain('tabindex="-1"');
    const js = source("admin.js");
    // Revoke, Resume and Drop put focus back once the refresh is drawn.
    for (const [action, sectionId] of [
      ["revoke", "people"],
      ["resume", "pauses"],
      ["drop", "waiting"],
    ])
      expect(js).toMatch(new RegExp(`async function ${action}\\([^]*?await refresh\\(\\);\\n  restoreFocus\\(key, "${sectionId}"\\);`));
    // Links the redraw rebuilds carry a key, so focus stays on them.
    expect(js).toMatch(/"data-key": `link:\$\{x\.id\}`/);
    expect(js).toMatch(/"data-key": `show:\$\{item\.key\}`/);
  });

  it("keeps the connection alert's text the same while the clock runs, so it's announced once", () => {
    expect(page.connectionAlert("")).toBe("");
    expect(page.connectionAlert("network error")).toBe("Can't reach the relay: network error. Is it running?");
    expect(page.connectionAlert("network error")).not.toMatch(/ago|\d+ s/);
  });
});

describe("the ids admin.html and admin.js share", () => {
  // Section ids are a contract: a change that renames one updates its nav link, attention links,
  // admin.js and these tests together.
  const html = () => source("admin.html");
  const ids = () => new Set([...html().matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]!));

  it("every nav link goes to a section on the page", () => {
    const nav = /<nav [^>]*>([\s\S]*?)<\/nav>/.exec(html())![1]!;
    const targets = [...nav.matchAll(/href="([^"]*)"/g)].map((m) => m[1]!);
    expect(targets.length).toBeGreaterThan(3);
    for (const t of targets) expect(html(), t).toMatch(new RegExp(`<section id="${t.slice(1)}"`));
  });

  it("every section admin.js draws, and every one it puts focus back in, is on the page", () => {
    const js = source("admin.js");
    const names = [...js.matchAll(/\bsection\("([^"]+)"/g), ...js.matchAll(/restoreFocus\(key, "([^"]+)"\)/g)].map((m) => m[1]!);
    expect(names.length).toBeGreaterThan(8);
    for (const n of names) expect([...ids()], n).toContain(n);
  });

  it("every element admin.js looks up by id is on the page ($ throws on a missing one)", () => {
    const looked = [...source("admin.js").matchAll(/\$\("([^"]+)"\)/g)].map((m) => m[1]!);
    expect(looked.length).toBeGreaterThan(20);
    // invite-text is made by admin.js itself, inside the invite box.
    for (const id of looked.filter((x) => x !== "invite-text")) expect([...ids()], id).toContain(id);
  });
});

describe("time helpers", () => {
  it("ago: just now, minutes, hours, days; nothing for no time", () => {
    const now = 1_000 * HOUR;
    expect(page.ago(0, now)).toBe("");
    expect(page.ago(now - 30_000, now)).toBe("just now");
    expect(page.ago(now + 5_000, now)).toBe("just now");
    expect(page.ago(now - 4 * MIN, now)).toBe("4 min ago");
    expect(page.ago(now - 3 * HOUR, now)).toBe("3 h ago");
    expect(page.ago(now - 48 * HOUR, now)).toBe("2 days ago");
  });

  it("span: seconds, minutes and seconds under 10 minutes, then minutes, hours and days", () => {
    expect(page.span(-5)).toBe("0 s");
    expect(page.span(45_000)).toBe("45 s");
    expect(page.span(80_000)).toBe("1 min 20 s");
    expect(page.span(2 * MIN)).toBe("2 min");
    expect(page.span(12 * MIN)).toBe("12 min");
    expect(page.span(125 * MIN)).toBe("2 h 5 min");
    expect(page.span(20 * HOUR)).toBe("20 h");
    expect(page.span(72 * HOUR)).toBe("3 days");
  });

  it("plural", () => {
    expect(page.plural(1, "request")).toBe("1 request");
    expect(page.plural(0, "request")).toBe("0 requests");
  });
});

describe("Slack IDs as typed or pasted", () => {
  it.each([
    ["u0123abcd", PERSON],
    ["  U0123ABCD ", PERSON],
    ["<@U0123ABCD>", PERSON],
    ["<@U0123ABCD|priya>", PERSON],
    ["@U0123ABCD", PERSON],
    ["<#C0123ABCD|general>", CHANNEL],
    ["#C0123ABCD", CHANNEL],
    ["https://example.slack.com/archives/C0123ABCD/p1700000000000100", CHANNEL],
    ["https://example.slack.com/team/U0123ABCD", PERSON],
    ["ALL", "all"],
    ["All", "all"],
  ])("%s → %s", (raw, id) => {
    expect(page.normalizeSlackId(raw)).toBe(id);
  });

  it("leaves a channel name alone, so it's refused rather than taken for an ID", () => {
    expect(page.normalizeSlackId("#general")).toBe("#general");
    expect(page.normalizeSlackId("general")).toBe("general");
    expect(page.scopeFrom("#general").problem).toMatch(/channel's ID/);
    expect(page.scopeFrom("general").problem).toMatch(/not its name/);
    // Capitalised names, as a phone keyboard might type them, are names too.
    for (const name of ["General", "#General", "#GENERAL", "Designers"]) expect(page.scopeFrom(name).problem).toMatch(/not its name/);
    for (const name of ["Walters", "@WALTERS"]) expect(page.memberIdFrom(name).problem).toMatch(/U0123ABCD/);
  });

  it("checks a member ID and a pause scope", () => {
    expect(page.memberIdFrom("<@u0123abcd>")).toEqual({ id: PERSON });
    expect(page.memberIdFrom("C0123ABCD").problem).toMatch(/U0123ABCD/);
    expect(page.memberIdFrom("").problem).toBeTruthy();
    expect(page.memberIdFrom("https://example.slack.com/archives/").problem).toBeTruthy();
    expect(page.scopeFrom("all")).toEqual({ scope: "all" });
    expect(page.scopeFrom("<#c0123abcd>")).toEqual({ scope: CHANNEL });
    expect(page.scopeFrom(PERSON).problem).toMatch(/C0123ABCD/);
    expect(page.scopeFrom("").problem).toBeTruthy();
  });
});

describe("keyboard focus after a redraw", () => {
  const before = ["drop:U1:a", "drop:U1:b", "drop:U2:c"];
  it("stays on the same control when it's still there", () => {
    expect(page.focusAfterRedraw("drop:U1:b", before, before)).toBe("drop:U1:b");
  });
  it("moves to the control now in its place when its row went, or the last one", () => {
    expect(page.focusAfterRedraw("drop:U1:b", before, ["drop:U1:a", "drop:U2:c"])).toBe("drop:U2:c");
    expect(page.focusAfterRedraw("drop:U2:c", before, ["drop:U1:a", "drop:U1:b"])).toBe("drop:U1:b");
    expect(page.focusAfterRedraw("revoke:U1", ["revoke:U1", "revoke:U2"], ["revoke:U2", "other:x"])).toBe("revoke:U2");
  });
  it("gives up (the heading takes it) when no control of that kind is left", () => {
    expect(page.focusAfterRedraw("drop:U1:a", ["drop:U1:a"], ["resume:all"])).toBeNull();
  });
});

describe("drawing only what changed", () => {
  it("reports a section changed only when its data differs from the last draw", () => {
    const cache = new Map();
    expect(page.changed(cache, "people", { a: 1 })).toBe(true);
    expect(page.changed(cache, "people", { a: 1 })).toBe(false);
    expect(page.changed(cache, "pauses", { a: 1 })).toBe(true);
    expect(page.changed(cache, "people", { a: 2 })).toBe(true);
    expect(page.changed(cache, "people", { a: 2 })).toBe(false);
  });
});

describe("what the page derives from the state", () => {
  const now = 1_000 * HOUR;

  it("an unpaired person's invite: sent with its expiry, expired (audit shows one, none open), or none", () => {
    const invites = [{ user: PERSON, expiresAt: now + 20 * HOUR, actor: "admin page" }];
    const audit = [{ at: now - HOUR, action: "invite", target: "U0OTHER01", actor: "admin page", detail: null }];
    expect(page.inviteState(PERSON, invites, audit)).toEqual({ kind: "sent", expiresAt: now + 20 * HOUR });
    expect(page.inviteState("U0OTHER01", invites, audit)).toEqual({ kind: "expired" });
    expect(page.inviteState("U0NOBODY1", invites, audit)).toEqual({ kind: "none" });
  });

  it("an invite counts as expired only when it's newer than the person's last pairing or unpairing", () => {
    const row = (at: number, action: string) => ({ at, action, target: PERSON, actor: "admin page", detail: null });
    // Newest first, as the relay sends the audit log.
    expect(page.inviteState(PERSON, [], [row(now - HOUR, "invite"), row(now - 2 * HOUR, "pair")])).toEqual({ kind: "expired" });
    // Paired with that invite (or after it), then unpaired: not an expired invite, just not paired.
    expect(page.inviteState(PERSON, [], [row(now - HOUR, "pair"), row(now - 2 * HOUR, "invite")])).toEqual({ kind: "none" });
    expect(page.inviteState(PERSON, [], [row(now - HOUR, "unpair"), row(now - 3 * HOUR, "pair"), row(now - 4 * HOUR, "invite")])).toEqual({ kind: "none" });
    // A newer invite after all that is expired again.
    expect(page.inviteState(PERSON, [], [row(now, "invite"), row(now - HOUR, "unpair"), row(now - 4 * HOUR, "invite")])).toEqual({ kind: "expired" });
  });

  it("the backup pill: off, failing, none yet, out of date after 26 h, fine", () => {
    const b = { enabled: true, lastOkAt: now - HOUR, lastError: null, lastErrorAt: null, kept: 3 };
    expect(page.backupState(null, now)).toBeNull();
    expect(page.backupState({ ...b, enabled: false }, now)).toMatchObject({ text: "Backups off" });
    expect(page.backupState({ ...b, lastError: "disk full", lastErrorAt: now }, now)).toMatchObject({ kind: "bad", problem: "disk full" });
    expect(page.backupState({ ...b, lastOkAt: null }, now)).toMatchObject({ text: "No backup yet" });
    expect(page.backupState({ ...b, lastOkAt: now - 27 * HOUR }, now)).toMatchObject({ kind: "warn", stale: true });
    expect(page.backupState({ ...b, lastOkAt: now - 25 * HOUR }, now)).toMatchObject({ kind: "ok", text: "3 backups kept" });
  });

  it("redraws Settings when the backup goes out of date, though the backup itself didn't change", () => {
    const backup = { enabled: true, kept: 3, lastOkAt: 1_000, lastError: null };
    const fresh = page.settingsData({ settings: [], backup, now: 1_000 + HOUR });
    const later = page.settingsData({ settings: [], backup, now: 1_000 + 27 * HOUR });
    expect(later.backupState).toMatchObject({ kind: "warn", stale: true });
    const cache = new Map();
    expect(page.changed(cache, "settings", fresh)).toBe(true);
    expect(page.changed(cache, "settings", later)).toBe(true);
  });

  it("counts paired workers online (amber when one is offline) and those not paired, leaving out revoked ones", () => {
    const p = (paired: boolean, connected: boolean, revokedButConnected = false) => ({ paired, connected, revokedButConnected });
    expect(page.workerCounts([p(true, true), p(true, false), p(false, false), p(false, true, true)])).toEqual({
      text: "1 of 2 paired workers online",
      kind: "warn",
      notPaired: 1,
    });
    expect(page.workerCounts([p(true, true)])).toEqual({ text: "1 of 1 paired worker online", kind: "ok", notPaired: 0 });
    expect(page.workerCounts([p(false, false)])).toEqual({ text: "0 of 0 paired workers online", kind: "", notPaired: 1 });
  });

  it("asks for an update below the protocol that reports runs, not for unknown versions", () => {
    expect(page.needsUpdate(3)).toBe(true);
    expect(page.needsUpdate(4)).toBe(false);
    expect(page.needsUpdate(null)).toBe(false);
  });

  it("labels audit actions and request outcomes for people", () => {
    expect(page.auditLabel("allow")).toBe("Allowed");
    expect(page.auditLabel("replaced")).toBe("Connection replaced");
    expect(page.auditLabel("something_new")).toBe("something_new");
    expect(page.outcomeLabel("queued")).toEqual(["Waiting for a worker", "warn"]);
    expect(page.outcomeLabel("dropped_by_admin")[0]).toBe("Dropped by the admin");
    expect(page.outcomeLabel("new_outcome")).toEqual(["new_outcome", ""]);
  });

  /** A quiet state: nothing needs attention. */
  const calm = () => ({
    now,
    relay: { checks: { slack: true, db: true }, slackConnectionsStatus: "ok", adminId: ADMIN },
    names: { [PERSON]: "Priya" },
    people: [] as any[],
    runs: [] as any[],
    held: [] as any[],
    quota: { paused: [] as any[] },
    backup: null as any,
    invitesLocalOnly: false,
    limits: { queueTtlMs: 2 * MIN },
  });

  it("needs attention: nothing when all is well", () => {
    expect(page.attentionItems(calm())).toEqual([]);
  });

  it("needs attention: every kind of trouble, with where to look and a time where there is one", () => {
    const s = calm();
    s.relay = { ...s.relay, checks: { slack: false, db: false }, slackConnectionsStatus: "unknown" };
    s.people = [
      { user: PERSON, paired: true, connected: false, staleRuns: 2, revokedButConnected: false },
      { user: "U0GONE001", paired: false, connected: true, staleRuns: 0, revokedButConnected: true },
    ];
    s.held = [{ owner: PERSON, id: "h1", at: now - MIN, channel: CHANNEL, trigger: "dm", messages: 1 }];
    s.runs = [{ owner: PERSON, status: "needs_input", channel: CHANNEL }];
    s.quota.paused = [{ client: "posts", until: now + 30_000 }];
    s.backup = { enabled: true, lastOkAt: now - 30 * HOUR, lastError: null, lastErrorAt: null, kept: 1 };
    s.invitesLocalOnly = true;
    const items = page.attentionItems(s);
    const texts = items.map((i: any) => i.text).join("\n");
    expect(texts).toMatch(/Slack is disconnected/);
    expect(texts).toMatch(/database/);
    expect(texts).toMatch(/second relay would go unnoticed/);
    expect(texts).toMatch(/U0GONE001 isn't on the list, but their worker is still connected/);
    expect(texts).toMatch(/Priya's worker is offline with 2 requests on hold/);
    expect(texts).toMatch(/Priya's request in C0123ABCD needs input/);
    expect(texts).toMatch(/RELAY_PUBLIC_URL/);
    expect(items.find((i: any) => /waiting for a worker/.test(i.text))).toMatchObject({ href: "#waiting", until: now + MIN });
    expect(items.find((i: any) => /throttling/.test(i.text))).toMatchObject({ until: now + 30_000 });
    expect(items.find((i: any) => /newest backup/.test(i.text))).toMatchObject({ at: now - 30 * HOUR });
    // The relay's own problems point at its log, not the header: every "Show" goes to a section.
    expect(items.find((i: any) => /Slack is disconnected/.test(i.text))).toMatchObject({ href: "#log-section" });
    const html = source("admin.html");
    for (const i of items) expect(html, i.href).toMatch(new RegExp(`<section id="${i.href.slice(1)}"`));
    // Most serious first.
    expect(items[0].kind).toBe("bad");
    expect(items.at(-1).kind).toBe("warn");
  });

  it("needs attention: two items with the same text still get different keys, so focus follows the right Show link", () => {
    const s = calm();
    s.held = [
      { owner: PERSON, id: "h1", at: now - MIN, channel: CHANNEL, trigger: "dm", messages: 1 },
      { owner: PERSON, id: "h2", at: now - MIN, channel: CHANNEL, trigger: "dm", messages: 1 },
    ];
    s.runs = [
      { owner: PERSON, id: "r1", status: "needs_input", channel: CHANNEL },
      { owner: PERSON, id: "r2", status: "needs_input", channel: CHANNEL },
    ];
    const items = page.attentionItems(s);
    expect(items).toHaveLength(4);
    // Same owner, channel and time: the texts are twins…
    expect(new Set(items.map((i: any) => i.text)).size).toBe(2);
    // …but each key names its own request.
    expect(items.map((i: any) => i.key)).toEqual([`held:${PERSON}:h1`, `held:${PERSON}:h2`, `input:${PERSON}:r1`, `input:${PERSON}:r2`]);
  });

  it("needs attention: a warning from the relay, or extra Slack connections when there's none", () => {
    const s = calm();
    s.relay = { ...s.relay, slackConnectionsStatus: "extra", slackConnections: 2 } as any;
    expect(page.attentionItems(s).map((i: any) => i.text)).toEqual([expect.stringMatching(/Slack reports 2 connections/)]);
    (s.relay as any).warning = "Another relay is connected";
    expect(page.attentionItems(s).map((i: any) => i.text)).toEqual(["Another relay is connected"]);
    const failing = calm();
    failing.backup = { enabled: true, lastOkAt: now, lastError: "disk full", lastErrorAt: now, kept: 1 };
    expect(page.attentionItems(failing)).toEqual([expect.objectContaining({ kind: "bad", text: "Backups are failing: disk full" })]);
  });
});

describe("sign-in messages", () => {
  it("duration: minutes and seconds", () => {
    expect(login.duration(45_000)).toBe("45 s");
    expect(login.duration(59_001)).toBe("1 min");
    expect(login.duration(65_000)).toBe("1 min 5 s");
    expect(login.duration(15 * MIN)).toBe("15 min");
  });

  it("a wrong password: this address's tries left and the real length of its next lock", () => {
    expect(login.signInMessage(401, { error: "wrong password", triesLeft: 2, nextLockMs: 2 * MIN })).toEqual({
      text: "Wrong password. 2 tries left before sign-in is locked here for 2 min.",
    });
    expect(login.signInMessage(401, { triesLeft: 1, nextLockMs: MIN }).text).toBe("Wrong password. 1 try left before sign-in is locked here for 1 min.");
    expect(login.signInMessage(401, {}).text).toBe("Wrong password.");
  });

  it("a lock: for whom, how long, and that the command line still works", () => {
    const you = login.signInMessage(429, { error: "locked", retryInMs: 65_000, scope: "you" });
    expect(you).toEqual({ text: expect.stringContaining("locked here for 1 min 5 s"), lockMs: 65_000 });
    expect(you.text).toContain("command line still works");
    const all = login.signInMessage(429, { error: "locked", retryInMs: 30_000, scope: "everyone" });
    expect(all.text).toContain("locked for everyone for 30 s");
    expect(login.signInMessage(429, {}).lockMs).toBe(60_000);
  });

  it("anything else: the server's reason, or the status", () => {
    expect(login.signInMessage(403, { error: "sign in from the admin page" }).text).toBe("Sign-in failed: sign in from the admin page.");
    expect(login.signInMessage(500, {}).text).toBe("Sign-in failed (500).");
    expect(login.signInMessage(421).text).toBe("Sign-in failed (421).");
  });

  it("says why it came back to sign-in", () => {
    expect(login.expiredMessage(null)).toBe("");
    expect(login.expiredMessage("1")).toBe("Your session ended (12 h limit or relay restart). Sign in again.");
    expect(login.expiredMessage("change")).toBe("Your session ended (12 h limit or relay restart). Sign in again; your last change wasn't made.");
  });
});

describe("admin.js reads only what /api/state has", () => {
  let db: RelayDb;
  let relay: Relay;
  let s: AdminState;

  beforeAll(async () => {
    const now = Date.UTC(2026, 11, 1, 10);
    db = new RelayDb(":memory:", () => now);
    // A relay that's never attached to a server: no timers, no sockets. Slack is a stub.
    const slack: RelaySlack = {
      call: async () => ({ ok: true, user: { profile: { real_name: "Priya" } } }),
      upload: async () => {},
      fetchFile: async () => new Response(""),
    };
    relay = new Relay({ db, slack, botUserId: "U0BOT0001", adminId: ADMIN, quietMs: 20, guideUrl: "https://guide.example", now: () => now, log: () => {} });
    db.allow(PERSON, ADMIN);
    db.pause(CHANNEL, "maintenance", ADMIN);
    db.createInvite(PERSON, ADMIN);
    db.replaceRuns(PERSON, [{ id: "r1", status: "needs_input", source: "slack", channel: CHANNEL, startedAt: now, updatedAt: now, turns: 1 }]);
    db.recordEvent({ kind: "request", user: PERSON, channel: CHANNEL, requestId: "r1", detail: "delivered" });
    s = await state({
      relay,
      db,
      password: "correct horse battery",
      settings: [{ key: "RELAY_PUBLIC_URL", value: "https://relay.example" }],
      startedAt: now,
      recentLog: () => [],
      backup: () => ({ enabled: true, lastOkAt: now, lastError: null, lastErrorAt: null, kept: 1 }),
      now: () => now,
    });
  });
  afterAll(async () => {
    await relay.stop();
    db.close();
  });

  it("every top-level field the script reads exists", () => {
    const fields = new Set([...source("admin.js").matchAll(/\bs\.([a-zA-Z]+)/g)].map((m) => m[1]!));
    expect(fields.size).toBeGreaterThan(10);
    for (const f of fields) expect(Object.keys(s), `state().${f}`).toContain(f);
  });

  it("the nested fields it depends on exist too", () => {
    expect(s.relay).toHaveProperty("adminId", ADMIN);
    expect(["ok", "extra", "unknown"]).toContain(s.relay.slackConnectionsStatus);
    for (const k of ["checks", "version", "protocol", "startedAt", "delivering", "pairingWaiting"]) expect(s.relay).toHaveProperty(k);
    expect(Object.keys(s.limits).sort()).toEqual([
      "failedRecentMs",
      "lockMs",
      "maxLockMs",
      "maxPauseMs",
      "ownerWindowMs",
      "pingMs",
      "queueTtlMs",
      "quotaWarnShare",
      "refreshHintMs",
      "refusalWindowMs",
      "stuckUnackedMs",
    ]);
    const person = s.people.find((p) => p.user === PERSON)!;
    for (const k of [
      "paired",
      "connected",
      "since",
      "lastSeen",
      "version",
      "protocol",
      "closeReason",
      "unacked",
      "oldestUnackedAt",
      "addedAt",
      "pairedAt",
      "live",
      "staleRuns",
      "held",
      "revokedButConnected",
    ])
      expect(person).toHaveProperty(k);
    expect(person.drops).toEqual({ count24h: 0, recent: [] });
    expect(s.pauses[0]).toMatchObject({ scope: CHANNEL, reason: "maintenance" });
    for (const k of ["methods", "recentLimits", "paused", "topOwners", "edits"]) expect(s.quota).toHaveProperty(k);
    expect(s.backup).toMatchObject({ enabled: true, kept: 1 });
    // One row of each list the page draws, with the fields it reads.
    for (const k of ["at", "kind", "user", "channel", "requestId", "detail"]) expect(s.events[0]).toHaveProperty(k);
    expect(Object.keys(s.invites[0]!).sort()).toEqual(["actor", "expiresAt", "user"]);
    for (const k of ["at", "action", "target", "actor", "detail"]) expect(s.audit[0]).toHaveProperty(k);
    for (const k of ["owner", "id", "status", "source", "channel", "startedAt", "updatedAt", "turns", "heldAt"]) expect(s.runs[0]).toHaveProperty(k);
    expect(typeof s.invitesLocalOnly).toBe("boolean");
  });
});

describe("the page and the relay's commands read Slack IDs the same way", () => {
  // One table for both copies of normalizeSlackId: admin.js (the page) and admin.ts (`pnpm relay`).
  it.each([
    ["u0123abcd", PERSON],
    ["  U0123ABCD ", PERSON],
    ["<@U0123ABCD>", PERSON],
    ["<@U0123ABCD|priya>", PERSON],
    ["@U0123ABCD", PERSON],
    ["<#C0123ABCD|general>", CHANNEL],
    ["#C0123ABCD", CHANNEL],
    ["#c0123abcd", CHANNEL],
    ["https://example.slack.com/archives/C0123ABCD/p1700000000000100", CHANNEL],
    ["https://example.slack.com/archives/C0123ABCD/p1712345678901234?thread_ts=1712345678.901234&cid=C0123ABCD", CHANNEL],
    ["https://example.slack.com/archives/C0123ABCD?x=1", CHANNEL],
    ["https://app.slack.com/client/T0123ABCD/C0123ABCD/thread/C0123ABCD-1712345678.901234", CHANNEL],
    ["https://example.slack.com/team/U0123ABCD", PERSON],
    ["https://example.slack.com/archives/", "https://example.slack.com/archives/"],
    ["ALL", "all"],
    ["all", "all"],
    ["general", "general"],
    ["#general", "#general"],
    ["General", "General"],
    ["#GENERAL", "#GENERAL"],
    ["@WALTERS", "@WALTERS"],
    ["not an id", "NOT AN ID"],
    ["", ""],
  ])("%j → %j on both", (raw, id) => {
    expect(page.normalizeSlackId(raw)).toBe(id);
    expect(serverNormalizeSlackId(raw)).toBe(id);
  });
});

describe("paths on the page", () => {
  it.each([
    ["/home/someone/.relay/relay.db", "/home/someone", "~/.relay/relay.db"],
    ["/home/someone", "/home/someone/", "~"],
    ["/home/someone-else/relay.db", "/home/someone", "/home/someone-else/relay.db"],
    ["/srv/relay/relay.db", "/home/someone", "/srv/relay/relay.db"],
    ["C:\\Users\\someone\\relay\\relay.db", "C:\\Users\\someone", "~\\relay\\relay.db"],
    ["/home/someone/x", "", "/home/someone/x"],
  ])("%s with home %s is shown as %s", (p, home, shown) => {
    expect(homePath(p, home)).toBe(shown);
  });
});

describe("what the page is sent has no network addresses", () => {
  /** Every IPv4 or IPv6 address in a text. */
  const addresses = (text: string) =>
    [...text.matchAll(/[0-9A-Fa-f:.]*[0-9A-Fa-f][:.][0-9A-Fa-f:.]*/g)].map((m) => m[0].replace(/^[:.]+|[:.]+$/g, "")).filter((m) => isIP(m));

  it("masks addresses only, leaving times, versions, Slack timestamps and request IDs alone", () => {
    const keep = "2026-12-05 09:30:00  v0.47.0 request 3f2a1b4c-0d9e-4f8a-9b7c-1a2b3c4d5e6f in 1712345678.901234 (code 1006)";
    expect(maskAddresses(keep)).toBe(keep);
    expect(masked(keep)).toBe(keep);
    expect(maskAddresses("from 203.0.113.7:8446, [2001:db8::1]:443, ::ffff:203.0.113.7 and ::1.")).toBe(
      `from ${ADDRESS_MASK}:8446, [${ADDRESS_MASK}]:443, ${ADDRESS_MASK} and ${ADDRESS_MASK}.`,
    );
    expect(masked('security admin_login from="203.0.113.9" host=admin.example ip=198.51.100.2 previous_ip=2001:db8::5')).toBe(
      "security admin_login host=admin.example",
    );
    expect(masked("ask ops@example.com")).toBe("ask [email]");
  });

  it("the log, audit notes and events in /api/state are masked; the log itself isn't changed", async () => {
    const f = adminFixture("healthy");
    const log = [
      "2026-12-01 09:00:00  security admin_login_refused from=203.0.113.9 host=admin.example tries=1",
      "2026-12-01 09:01:00  worker connected for U0123ABCD from 2001:db8::7 (v0.47.0)",
      "2026-12-01 09:02:00  invite DM failed for ops@example.com",
    ];
    const before = [...log];
    f.db.audit("replaced", PERSON, "same key", "a connection from 198.51.100.4 replaced one from ::ffff:198.51.100.5");
    f.db.audit("pair", PERSON, PERSON, "ip=203.0.113.20");
    f.db.recordEvent({ kind: "security", user: PERSON, detail: "worker_refused ip=203.0.113.21 note=2001:db8::9" });
    const s = await state({ ...f.options, password: "unused", recentLog: () => log });
    const sent = JSON.stringify(s);
    expect(addresses(sent)).toEqual([]);
    expect(sent).not.toContain("ops@example.com");
    expect(s.audit.find((a) => a.action === "replaced")!.detail).toBe(`a connection from ${ADDRESS_MASK} replaced one from ${ADDRESS_MASK}`);
    expect(s.log[1]).toBe(`2026-12-01 09:01:00  worker connected for U0123ABCD from ${ADDRESS_MASK} (v0.47.0)`);
    expect(log).toEqual(before);
    expect(addresses(before.join("\n"))).toHaveLength(2);
  });
});

describe("the backup line's next step", () => {
  const now = Date.UTC(2026, 12 - 1, 1, 10);
  const view = (o: object) => ({ enabled: true, lastOkAt: now - HOUR, lastError: null, lastErrorAt: null, kept: 3, ...o });
  it.each([
    ["current", view({}), true, ""],
    ["failing", view({ lastError: "disk full", lastErrorAt: now }), true, "Press Back up now, or run the relay's backup command on its host."],
    ["failing, no button", view({ lastError: "disk full", lastErrorAt: now }), false, "Run the relay's backup command on its host."],
    ["out of date", view({ lastOkAt: now - 30 * HOUR }), true, "Press Back up now, or run the relay's backup command on its host."],
    ["none yet", view({ lastOkAt: null, kept: 0 }), true, "The first one runs within the hour, or press Back up now."],
    ["none yet, no button", view({ lastOkAt: null, kept: 0 }), false, "The first one runs within the hour."],
    ["daily off", view({ enabled: false }), true, "The daily backup is off (RELAY_BACKUP=off); Back up now still works."],
  ])("%s", (_name, backup, canBackUp, step) => {
    expect(page.backupNextStep(backup, now, canBackUp)).toBe(step);
  });

  it("says nothing when the relay doesn't report backups, and the audit log calls a backup by name", () => {
    expect(page.backupNextStep(null, now, true)).toBe("");
    expect(page.auditLabel("backup")).toBe("Backed up");
  });
});

describe("what pausing tells the sender", () => {
  // The page's hint and confirm, and the sender's notice (relayLines.paused), say the same thing.
  const hint = /<p id="pause-hint" class="hint">([\s\S]*?)<\/p>/.exec(source("admin.html"))![1]!.replace(/<\/?code>/g, "");
  /** Read in the test: the page's module loads in beforeAll. */
  const texts: Record<string, () => string> = {
    hint: () => hint,
    confirm: () => page.pauseQuestion("everywhere"),
    notice: () => relayLines.paused("release freeze"),
  };

  it.each(Object.keys(texts))("the %s says it wasn't passed on, to try again later, and that running work and stop carry on", (k) => {
    const t = texts[k]!();
    expect(t).toMatch(/passed (?:this )?on/);
    expect(t).toMatch(/try again later/i);
    expect(t).toMatch(/work already running carries on/i);
    expect(t).toMatch(/\bstop\b/);
    expect(t).not.toMatch(/resend|after Resume/i);
  });

  it("the notice stays in the first person and never names the bot", () => {
    const was = process.env.BOT_NAME;
    process.env.BOT_NAME = "Zebra";
    try {
      expect(relayLines.paused()).toMatch(/\bI haven't\b/);
      expect(relayLines.paused()).not.toMatch(/Zebra|Cookie/i);
    } finally {
      if (was === undefined) delete process.env.BOT_NAME;
      else process.env.BOT_NAME = was;
    }
  });
});
