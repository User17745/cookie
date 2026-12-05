// The admin page's own scripts (src/relay/admin/*.js): their pure helpers, run in Node, a check
// that every field admin.js reads from /api/state is in a real state() answer, and the contract
// between admin.html's ids and what admin.js and its nav links point at. The page itself, drawn in
// happy-dom, is in admin-dom.test.ts; the server side in admin-server.test.ts and relay.test.ts
// ("admin page").
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isIP } from "node:net";
import { homeInText, homePath, masked, normalizeSlackId as serverNormalizeSlackId, state, type AdminState } from "../src/relay/admin.ts";
import { ADDRESS_MASK, maskAddresses, RelayDb } from "../src/relay/db.ts";
import { adminFixture } from "./fixtures/admin-state.ts";
import { relayLines } from "../src/copy/lines.ts";
import { cleanRunReports, isSlackLink } from "../src/shared/protocol.ts";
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
    // h2 for the four parts and People and History, h3 for the cards inside Now and System.
    const headings = [...html.matchAll(/<h[23] [^>]*>/g)].map((m) => m[0]);
    expect(headings.length).toBeGreaterThan(10);
    // A folded card's heading sits in its <summary>, which must stay one plain toggle: no tabindex.
    for (const h of headings) expect(h).toContain(/^<h3 id="(quota|settings|log)-title">$/.test(h) ? ">" : 'tabindex="-1"');
    expect(html).not.toMatch(/<summary><h3[^>]*tabindex/);
    const js = source("admin.js");
    // Revoke, Resume and Drop put focus back once the refresh is drawn.
    for (const [action, sectionId] of [
      ["revoke", "people"],
      ["resume", "pauses"],
      ["drop", "waiting"],
    ])
      expect(js).toMatch(new RegExp(`async function ${action}\\([^]*?await refresh\\(\\);\\n  restoreFocus\\(key, "${sectionId}", before\\);`));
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

  it("every nav link goes to a section on the page: the four parts, in page order", () => {
    const nav = /<nav [^>]*>([\s\S]*?)<\/nav>/.exec(html())![1]!;
    const targets = [...nav.matchAll(/href="([^"]*)"/g)].map((m) => m[1]!);
    expect(targets).toEqual(["#now", "#people", "#history", "#system"]);
    const order = targets.map((t) => html().indexOf(`<section id="${t.slice(1)}"`));
    expect(order).toEqual([...order].sort((a, b) => a - b));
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
    // Exactly a day (the pause form's "1 day") says so; 25 h stays in hours.
    expect(page.span(24 * HOUR)).toBe("1 day");
    expect(page.span(25 * HOUR)).toBe("25 h");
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
  it("after an action, prefers another control in the same row before one in the next row", () => {
    const people = ["unpair:U1", "revoke:U1", "unpair:U2", "revoke:U2"];
    expect(page.focusAfterAction("unpair:U1", people, ["invite:U1", "revoke:U1", "unpair:U2", "revoke:U2"])).toBe("invite:U1");
    expect(page.focusAfterAction("revoke:U1", people, ["unpair:U2", "revoke:U2"])).toBe("revoke:U2");
    expect(page.focusAfterAction("drop:U1:b", before, ["drop:U1:a", "drop:U2:c"])).toBe("drop:U2:c");
    expect(page.focusAfterAction("resume:C1", ["resume:C1"], [])).toBeNull();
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
    expect(page.inviteState(PERSON, invites, audit)).toEqual({ kind: "open", expiresAt: now + 20 * HOUR });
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
    // Cancelled invites aren't expired ones.
    expect(page.inviteState(PERSON, [], [row(now, "invite_cancelled"), row(now - HOUR, "invite")])).toEqual({ kind: "none" });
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

  it("redraws Backups when the backup goes out of date, though the backup itself didn't change", () => {
    const backup = { enabled: true, kept: 3, lastOkAt: 1_000, lastError: null };
    const fresh = page.backupData({ backup, now: 1_000 + HOUR });
    const later = page.backupData({ backup, now: 1_000 + 27 * HOUR });
    expect(later.backupState).toMatchObject({ kind: "warn", stale: true });
    const cache = new Map();
    expect(page.changed(cache, "backup", fresh)).toBe(true);
    expect(page.changed(cache, "backup", later)).toBe(true);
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
    // Written before the DM is tried, so it says the invite was made, not sent.
    expect(page.auditLabel("invite")).toBe("Invite created");
    expect(page.auditLabel("invite_cancelled")).toBe("Invites cancelled");
    expect(page.auditLabel("logout_others")).toBe("Signed out other sessions");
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
    dmUsers: {} as Record<string, string>,
    people: [] as any[],
    runs: [] as any[],
    held: [] as any[],
    quota: { paused: [] as any[], methods: [] as any[] },
    backup: null as any,
    invitesLocalOnly: false,
    settingsWarnings: [] as string[],
    limits: { queueTtlMs: 2 * MIN, stuckUnackedMs: 5 * MIN, failedRecentMs: HOUR, quotaWarnShare: 0.8 },
  });
  /** Where a "Show" link may go: a section of admin.html, a row the page draws, or a Slack thread. */
  const pointsSomewhere = (href: string) =>
    /^https:\/\//.test(href) || /^#(person|held|run)-/.test(href) || new RegExp(`<section id="${href.slice(1)}"`).test(source("admin.html"));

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
    s.runs = [{ owner: PERSON, id: "r1", status: "needs_input", channel: CHANNEL }];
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
    // Show lands on the row itself.
    expect(items.find((i: any) => /waiting for a worker/.test(i.text))).toMatchObject({ href: `#held-${PERSON}-h1`, until: now + MIN });
    expect(items.find((i: any) => /needs input/.test(i.text))).toMatchObject({ href: `#run-${PERSON}-r1` });
    expect(items.find((i: any) => /throttling/.test(i.text))).toMatchObject({ until: now + 30_000 });
    expect(items.find((i: any) => /newest backup/.test(i.text))).toMatchObject({ at: now - 30 * HOUR });
    // The relay's own problems point at its log, not the header: every "Show" goes to a section.
    expect(items.find((i: any) => /Slack is disconnected/.test(i.text))).toMatchObject({ href: "#log-section" });
    for (const i of items) expect(pointsSomewhere(i.href), i.href).toBe(true);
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

describe("Slack links", () => {
  it.each([
    ["https://example.slack.com/archives/C0123ABCD/p1712345678901234", true],
    ["https://org.enterprise.slack.com/archives/C0123ABCD/p1", true],
    ["https://slack.com/archives/C0123ABCD", true],
    ["https://evil.example/login", false],
    ["https://x.slack.com@evil.example/", false],
    ["https://slack.com.evil.example/x", false],
    ["https://evilslack.com/x", false],
    ["https://x.slack.com:8443/x", false],
    ["http://x.slack.com/x", false],
    ["javascript:alert(1)", false],
    [`https://x.slack.com/${"a".repeat(500)}`, false],
    ["", false],
  ])("%s is a Slack link: %s, on both sides", (link, ok) => {
    expect(isSlackLink(link)).toBe(ok);
    expect(page.slackLink(link)).toBe(ok ? link : null);
  });

  it("a worker's run report keeps only a Slack link", () => {
    const run = (link: string) => ({ id: "r1", status: "needs_input", source: "slack", channel: "C0123ABCD", updatedAt: 1, turns: 0, link });
    expect(cleanRunReports([run("https://x.slack.com/archives/C0123ABCD/p1")])[0]!.link).toBe("https://x.slack.com/archives/C0123ABCD/p1");
    expect(cleanRunReports([run("https://evil.example/login")])[0]).not.toHaveProperty("link");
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

  it("paths under the home folder show with ~ in any text, whole folder names only", () => {
    const home = "/home/someone";
    expect(homeInText(`backed up the database to ${home}/.relay-example/backups/relay-1.db`, home)).toBe(
      "backed up the database to ~/.relay-example/backups/relay-1.db",
    );
    expect(homeInText(`EACCES: permission denied, open '${home}/.relay-example/x'`, home)).toBe("EACCES: permission denied, open '~/.relay-example/x'");
    expect(homeInText(`cd ${home}`, home)).toBe("cd ~");
    expect(homeInText("/home/someone/x", "/home/some")).toBe("/home/someone/x");
    expect(homeInText("/srv/home/someone/x", home)).toBe("/srv/home/someone/x");
    expect(homeInText("C:\\Users\\someone\\relay.db", "C:\\Users\\someone")).toBe("~\\relay.db");
    expect(homeInText("/any/path", "")).toBe("/any/path");
    expect(masked(`couldn't back up the database to ${home}/b`, home)).toBe("couldn't back up the database to ~/b");
  });

  it("the log and a backup error in /api/state show home-folder paths with ~", async () => {
    const f = adminFixture("healthy");
    const folder = path.join(os.homedir(), ".relay-example", "backups");
    const backup = { enabled: true, lastOkAt: null, lastError: `EACCES: permission denied, mkdir '${folder}'`, lastErrorAt: 1, kept: 0 };
    const s = await state({
      ...f.options,
      password: "unused",
      recentLog: () => [`backed up the database to ${path.join(folder, "relay-1.db")} from the admin page`],
      backup: () => backup,
    });
    expect(JSON.stringify(s)).not.toContain(os.homedir());
    expect(s.log.at(-1)).toBe(`backed up the database to ${["~", ".relay-example", "backups", "relay-1.db"].join(path.sep)} from the admin page`);
    expect(s.backup!.lastError).toBe(`EACCES: permission denied, mkdir '${["~", ".relay-example", "backups"].join(path.sep)}'`);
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

describe("the revamp's helpers", () => {
  const now = 1_000 * HOUR;
  /** A state with only what these helpers read. */
  const base = () =>
    ({
      now,
      relay: { checks: { slack: true, db: true }, slackConnectionsStatus: "ok", adminId: ADMIN },
      names: { [PERSON]: "Priya" } as Record<string, string>,
      dmUsers: {} as Record<string, string>,
      people: [] as any[],
      runs: [] as any[],
      held: [] as any[],
      events: [] as any[],
      audit: [] as any[],
      quota: { paused: [] as any[], methods: [] as any[] },
      backup: null,
      invitesLocalOnly: false,
      settingsWarnings: [] as string[],
      limits: { queueTtlMs: 2 * MIN, stuckUnackedMs: 5 * MIN, failedRecentMs: HOUR, quotaWarnShare: 0.8 },
    }) as any;

  it("span says whole hours from an hour up (the quota's column headers)", () => {
    expect(page.span(59 * MIN)).toBe("59 min");
    expect(page.span(60 * MIN)).toBe("1 h");
    expect(page.span(75 * MIN)).toBe("1 h 15 min");
  });

  it("stuck requests: an unacknowledged one past the limit, and failed runs in the last hour only", () => {
    const s = base();
    s.people = [
      { user: PERSON, connected: true, oldestUnackedAt: now - 6 * MIN },
      { user: "U0SAM0001", connected: true, oldestUnackedAt: now - 4 * MIN },
      { user: "U0OFF0001", connected: false, oldestUnackedAt: now - HOUR },
    ];
    s.runs = [
      { owner: PERSON, id: "f1", status: "failed", channel: CHANNEL, updatedAt: now - 50 * MIN },
      { owner: PERSON, id: "f2", status: "failed", channel: CHANNEL, updatedAt: now - 2 * HOUR },
      { owner: PERSON, id: "d1", status: "done", channel: CHANNEL, updatedAt: now },
    ];
    expect(page.stuckItems(s)).toEqual([
      { kind: "warn", key: `unacked:${PERSON}`, text: "Priya's worker hasn't acknowledged a request sent", href: `#person-${PERSON}`, at: now - 6 * MIN },
      { kind: "warn", key: `failed:${PERSON}:f1`, text: "Priya's request in C0123ABCD failed", href: `#run-${PERSON}-f1`, at: now - 50 * MIN },
    ]);
    // They're in Needs attention too.
    expect(page.attentionItems(s).map((i: any) => i.key)).toEqual([`unacked:${PERSON}`, `failed:${PERSON}:f1`]);
  });

  it("warns when a Slack method's last minute reaches the share of its tier, not before, and never for an untiered one", () => {
    const s = base();
    s.quota.methods = [
      { method: "conversations.history", client: "reads", lastMinute: 40, tier: 3, limit: 50 },
      { method: "users.info", client: "reads", lastMinute: 39, tier: 3, limit: 50 },
      { method: "chat.postMessage", client: "posts", lastMinute: 500, tier: null, limit: null },
    ];
    expect(page.quotaItems(s)).toEqual([expect.objectContaining({ key: "quota-near:conversations.history", kind: "warn", href: "#quota" })]);
    expect(page.quotaItems(s)[0].text).toContain("40 of about 50");
  });

  it("a settings warning from the relay is urgent and points at Settings", () => {
    const s = base();
    s.settingsWarnings = ["RELAY_ADMIN_HOSTS lists the public address"];
    expect(page.attentionItems(s)).toEqual([{ kind: "bad", key: "setting:0", text: "RELAY_ADMIN_HOSTS lists the public address", href: "#settings" }]);
  });

  it("a request needing input goes to its Slack thread when the worker gave an https link, else to its row", () => {
    const s = base();
    s.runs = [
      { owner: PERSON, id: "r1", status: "needs_input", channel: CHANNEL, link: "https://example.slack.com/archives/C0123ABCD/p1" },
      { owner: PERSON, id: "r2", status: "needs_input", channel: CHANNEL, link: "javascript:alert(1)" },
    ];
    const [a, b] = page.attentionItems(s);
    expect(a).toMatchObject({ href: "https://example.slack.com/archives/C0123ABCD/p1", external: true });
    expect(b).toMatchObject({ href: `#run-${PERSON}-r2`, external: false });
  });

  it("names a DM channel by whose DM it is, and leaves other channels as IDs", () => {
    const s = base();
    s.dmUsers = { D0PRIYA01: PERSON, D0STRANG1: "U0STRANGE" };
    expect(page.channelText(s, "D0PRIYA01")).toBe("DM with Priya");
    expect(page.channelText(s, "D0STRANG1")).toBe("DM with U0STRANGE");
    expect(page.channelText(s, CHANNEL)).toBe(CHANNEL);
    expect(page.channelText(s, null)).toBe("–");
    s.held = [{ owner: PERSON, id: "h1", at: now, channel: "D0PRIYA01", trigger: "dm", messages: 1 }];
    expect(page.attentionItems(s)[0].text).toContain("Priya's request in DM with Priya");
  });

  it("row ids keep only letters, digits, _ and -", () => {
    expect(page.rowId("run", PERSON, "r-1")).toBe(`run-${PERSON}-r-1`);
    expect(page.rowId("held", PERSON, "a b/c#d")).toBe(`held-${PERSON}-a_b_c_d`);
  });

  it("a re-pair onto a new machine in the last week shows; a replaced connection or an old re-pair doesn't", () => {
    const row = (at: number, action: string, detail: string | null) => ({ at, action, target: PERSON, actor: PERSON, detail });
    const repair = "by invite; from [address]; replaced the machine paired before";
    expect(page.machineChangedAt(PERSON, [row(now - HOUR, "pair", repair)], now)).toBe(now - HOUR);
    expect(page.machineChangedAt(PERSON, [row(now - HOUR, "pair", "by invite; from [address]")], now)).toBeNull();
    expect(page.machineChangedAt(PERSON, [row(now - HOUR, "replaced", "a connection replaced one")], now)).toBeNull();
    expect(page.machineChangedAt(PERSON, [row(now - 8 * 24 * HOUR, "pair", repair)], now)).toBeNull();
    // The newest re-pair counts, even with an ordinary pairing after it (the audit log is newest first).
    expect(
      page.machineChangedAt(PERSON, [row(now - HOUR, "pair", "by code"), row(now - 2 * HOUR, "pair", repair), row(now - 3 * HOUR, "pair", repair)], now),
    ).toBe(now - 2 * HOUR);
  });

  it.each([
    ["0.46.0", "0.47.0", "behind"],
    ["0.47.0", "0.47.0", null],
    ["0.48.1", "0.47.0", "newer"],
    ["0.9.0", "0.10.0", "behind"],
    ["1.0.0", "0.99.99", "newer"],
    ["unknown", "0.47.0", null],
    ["0.47.0-dev", "0.47.0", null],
    [null, "0.47.0", null],
    ["0.46.0", "unknown", null],
  ])("a worker on %s with the relay on %s: %s", (worker, relay, want) => {
    expect(page.versionBehind(worker, relay)).toBe(want);
  });

  it("labels each kind of event for History", () => {
    expect(page.eventLabel({ kind: "request", detail: "delivered" })).toEqual(["Delivered", "ok", ""]);
    expect(page.eventLabel({ kind: "request", detail: "accepted run=r-9" })).toEqual(["Accepted by the worker", "ok", "run r-9"]);
    expect(page.eventLabel({ kind: "security", detail: "revoked_key_used user=U0GONE001" })).toEqual(["Security", "bad", "revoked_key_used user=U0GONE001"]);
    expect(page.eventLabel({ kind: "rate_limit", detail: "client=posts method=chat.update retry_sec=30" })[0]).toBe("Slack 429");
    expect(page.eventLabel({ kind: "relay", detail: "started version=0.47.0 commit=abc1234" })).toEqual(["Relay started", "", "v0.47.0 (abc1234)"]);
    expect(page.eventLabel({ kind: "relay", detail: "started version=0.47.0" })).toEqual(["Relay started", "", "v0.47.0"]);
    expect(page.eventLabel({ kind: "relay", detail: "slack_disconnected" })).toEqual(["Slack socket dropped", "warn", ""]);
    expect(page.eventLabel({ kind: "relay", detail: "slack_reconnected" })).toEqual(["Slack socket back", "ok", ""]);
    expect(page.eventLabel({ kind: "relay", detail: "something_new" })).toEqual(["Relay", "", "something_new"]);
  });

  it("History: events and admin changes in one list, newest first, and how far back each group goes", () => {
    const s = {
      events: [
        { at: now - MIN, kind: "request", user: PERSON, channel: CHANNEL, requestId: "q1", detail: "delivered" },
        { at: now - 3 * HOUR, kind: "rate_limit", user: null, channel: null, requestId: null, detail: "client=posts" },
        { at: now - 2 * HOUR, kind: "relay", user: null, channel: null, requestId: null, detail: "started version=0.47.0" },
      ],
      audit: [{ at: now - 30 * MIN, action: "allow", target: PERSON, actor: "admin page", detail: null }],
    };
    const entries = page.historyEntries(s);
    expect(entries.map((e: any) => [e.group, e.at])).toEqual([
      ["requests", now - MIN],
      ["admin", now - 30 * MIN],
      ["security", now - 2 * HOUR],
      ["security", now - 3 * HOUR],
    ]);
    expect(page.historySince(entries)).toEqual({ requests: now - MIN, admin: now - 30 * MIN, security: now - 3 * HOUR });
    expect(page.historySince([])).toEqual({ requests: null, admin: null, security: null });
  });

  it("a request's trail: its steps by request ID, and the run only when the worker named it", () => {
    const ev = (at: number, requestId: string, detail: string, user = PERSON) => ({ at, kind: "request", user, channel: CHANNEL, requestId, detail });
    const s = {
      events: [
        ev(now - MIN, "q1", "accepted run=r1"),
        ev(now - 2 * MIN, "q1", "delivered"),
        ev(now - 3 * MIN, "q1", "queued"),
        ev(now - MIN, "q2", "delivered"),
        ev(now, "q3", "accepted run=r1", "U0SAM0001"),
        { at: now, kind: "security", user: PERSON, channel: null, requestId: "q1", detail: "x" },
      ],
    };
    const t = page.requestTrail(s, "q1");
    expect(t.steps.map((e: any) => e.detail)).toEqual(["queued", "delivered", "accepted run=r1"]);
    expect(t.runIds).toEqual(["r1"]);
    // A delivery with no accepted step names no run: no guessing from time or channel.
    expect(page.requestTrail(s, "q2").runIds).toEqual([]);
    // From the run's side: only its own owner's deliveries.
    expect(page.runRequests(s, { owner: PERSON, id: "r1" })).toEqual(["q1"]);
    expect(page.runRequests(s, { owner: PERSON, id: "r2" })).toEqual([]);
  });

  it("the unpair confirm says the requests waiting for that worker are dropped, untold", () => {
    expect(page.unpairQuestion("Priya", { connected: true, live: 0, staleRuns: 0, held: 0 })).toBe(
      "Unpair Priya's machine? Their worker is disconnected now and its key removed. They stay on the list: a new invite pairs a machine again.",
    );
    expect(page.unpairQuestion("Priya", { connected: false, live: 0, staleRuns: 1, held: 2 })).toContain(
      " This also stops 1 live request and drops 2 waiting requests (their senders aren't told).",
    );
  });

  it("says whether a revoked or unpaired person was told", () => {
    expect(page.toldText("Revoked Priya", true)).toEqual(["Revoked Priya; they were told in a DM.", "ok"]);
    expect(page.toldText("Revoked Priya", false)).toEqual(["Revoked Priya, but they couldn't be told: Slack refused the DM.", "warn"]);
    expect(page.toldText("Revoked Priya", null)).toEqual(["Revoked Priya. They had no machine paired, so no DM was sent.", "ok"]);
    expect(page.toldText("Revoked Priya", undefined)).toEqual(["Revoked Priya.", "ok"]);
  });

  it("a top caller's budget left, or Full when every budget is", () => {
    expect(page.budgetText({ family: "read", tokens: 2.7, capacity: 40 })).toBe("2 of 40 read");
    expect(page.budgetText(undefined)).toBe("Full");
  });

  it("the phone's connection chip: nothing while connected, how long it's been offline otherwise", () => {
    expect(page.connectionChip("", now - MIN, now)).toBe("");
    expect(page.connectionChip("network error", now - 80_000, now)).toBe("Offline 1 min 20 s");
    expect(page.connectionChip("network error", 0, now)).toBe("Offline");
  });

  it("the pause confirm says how long, and still says what the notice says", () => {
    const q = page.pauseQuestion("in C0123ABCD", "for 1 h");
    expect(q).toMatch(/^Pause new requests in C0123ABCD for 1 h\?/);
    expect(q).toMatch(/try again later/);
  });
});
