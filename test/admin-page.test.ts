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
    expect(source(file)).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|style\s*=|setAttribute\("style"|cssText/);
    // A position set from script (the tooltip, the menu, --bar-h) goes through the CSSOM, which the
    // CSP allows (it governs style attributes and sheets, not style.setProperty), and only that way.
    expect(source(file).match(/\.style\.\w+/g) ?? []).toSatisfy((uses: string[]) => uses.every((u) => /\.style\.(setProperty|removeProperty)$/.test(u)));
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

  it("gives every input a visible label, and the verdict no live region", () => {
    const html = source("admin.html");
    for (const id of html.matchAll(/<input id="([^"]+)"/g)) expect(html).toContain(`<label for="${id[1]}"`);
    // The verdict and queue change on every read: changes are announced through health-news instead.
    expect(html).toMatch(/<h2 id="verdict" tabindex="-1">/);
    expect(html).not.toMatch(/id="(verdict|queue)"[^>]*aria-live/);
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
    // h2 for the page's parts and the rail, h3 for the Relay part's own sections.
    const headings = [...html.matchAll(/<h[23] [^>]*>/g)].map((m) => m[0]);
    expect(headings.length).toBeGreaterThan(8);
    // A folded card's heading sits in its <summary>, which must stay one plain toggle: no tabindex.
    for (const h of headings) expect(h).toContain(/^<h3 id="(quota|settings|log)-title">$/.test(h) ? ">" : 'tabindex="-1"');
    expect(html).not.toMatch(/<summary><h3[^>]*tabindex/);
    const js = source("admin.js");
    // Row actions put focus back in the section their button was in, once the refresh is drawn.
    for (const action of ["revoke", "unpair", "cancelInvites", "resume", "drop"])
      expect(js).toMatch(
        new RegExp(`async function ${action}\\([^]*?const where = sectionOf\\(button\\);[^]*?await refresh\\(\\);\\n  restoreFocus\\(key, where, before\\);`),
      );
    // Links the redraw rebuilds carry a key, so focus stays on them.
    expect(js).toMatch(/"data-key": `link:\$\{x\.id\}`/);
    expect(js).toMatch(/key: `show:\$\{item\.key\}`/);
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
    expect(targets).toEqual(["#now", "#people", "#history", "#relay"]);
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

  /** A quiet state: nothing needs the admin. */
  const calm = () => ({
    now,
    relay: { checks: { slack: true, db: true }, slackConnectionsStatus: "ok", adminId: ADMIN, pairingWaiting: 0, delivering: 0 } as any,
    names: { [PERSON]: "Priya" } as Record<string, string>,
    dmUsers: {} as Record<string, string>,
    people: [] as any[],
    runs: [] as any[],
    held: [] as any[],
    events: [] as any[],
    audit: [] as any[],
    invites: [] as any[],
    pauses: [] as any[],
    settings: [] as any[],
    log: [] as string[],
    quota: { paused: [] as any[], methods: [] as any[] },
    backup: null as any,
    canBackUp: true,
    invitesLocalOnly: false,
    settingsWarnings: [] as string[],
    limits: { queueTtlMs: 2 * MIN, stuckUnackedMs: 5 * MIN, failedRecentMs: HOUR, quotaWarnShare: 0.8, pingMs: 30_000 },
  });
  const text = (parts: any[]) => page.partsText(parts, now);

  it("needs you: nothing when all is well", () => {
    expect(page.needsYou(calm())).toEqual([]);
    expect(page.smallerNotes(calm())).toEqual([]);
    expect(page.verdictText(0)).toBe("Nothing needs you");
  });

  it("needs you: every kind of fault, most serious first, each with its fix, evidence or link", () => {
    const s = calm();
    s.relay.adminId = PERSON; // their own request needing input is the admin's to answer
    s.relay = { ...s.relay, checks: { slack: false, db: false }, slackConnectionsStatus: "unknown" };
    s.events = [{ at: now - 15 * MIN, kind: "relay", detail: "slack_disconnected" }];
    s.people = [
      { user: PERSON, paired: true, connected: false, staleRuns: 2, lastSeen: now - 40 * MIN, closeReason: "connection lost", revokedButConnected: false },
      { user: "U0GONE001", paired: false, connected: true, staleRuns: 0, revokedButConnected: true },
    ];
    s.held = [{ owner: PERSON, id: "h1", at: now - MIN, channel: CHANNEL, trigger: "dm", messages: 1 }];
    s.runs = [{ owner: PERSON, id: "r1", status: "needs_input", channel: CHANNEL, updatedAt: now - 10 * MIN }];
    s.backup = { enabled: true, lastOkAt: now - 30 * HOUR, lastError: null, lastErrorAt: null, kept: 1 };
    s.invitesLocalOnly = true;
    const items = page.needsYou(s);
    expect(items.map((i: any) => i.key)).toEqual([
      "slack",
      "db",
      "revoked:U0GONE001",
      "connections-unknown",
      "backup",
      `offline:${PERSON}`,
      `input:${PERSON}:r1`,
      "invites",
    ]);
    const by = (key: string) => items.find((i: any) => i.key === key);
    expect(by("slack")).toMatchObject({ kind: "bad", evidence: "log", clock: { at: now - 15 * MIN, fmt: "for", words: "down" } });
    expect(by("revoked:U0GONE001")).toMatchObject({ act: "close", user: "U0GONE001", clock: { figure: "30 s", words: "at most" } });
    // An out-of-date backup is a warning, with Back up now and how long since the last one.
    expect(by("backup")).toMatchObject({ kind: "warn", act: "backup", docs: true, clock: { at: now - 30 * HOUR, fmt: "for" } });
    // One item for the offline worker: its waiting request and the two on hold, and the first drop's clock.
    const offline = by(`offline:${PERSON}`);
    expect(text(offline.text)).toBe("1 request waiting for it, and 2 more on hold on its machine. Last seen 40 min ago: connection lost.");
    expect(offline).toMatchObject({ show: { href: `#person-${PERSON}`, text: "Go to Priya" }, clock: { at: now + MIN, fmt: "left" } });
    expect(by(`input:${PERSON}:r1`)).toMatchObject({ title: "Priya's request in C0123ABCD needs input", show: { href: `#run-${PERSON}-r1` } });
    expect(by("invites")).toMatchObject({ evidence: { settings: ["RELAY_PUBLIC_URL"] } });
    expect(page.verdictText(items.length)).toBe("8 things need you");
    expect(page.verdictText(1)).toBe("1 thing needs you");
  });

  it("needs you: an offline worker with only requests on hold says so, with how long it's been offline", () => {
    const s = calm();
    s.people = [{ user: PERSON, paired: true, connected: false, staleRuns: 1, lastSeen: now - 5 * MIN, closeReason: null, revokedButConnected: false }];
    const [item] = page.needsYou(s);
    expect(text(item.text)).toBe("1 request on hold on its machine. Last seen 5 min ago.");
    expect(item.clock).toMatchObject({ at: now - 5 * MIN, fmt: "for", words: "offline" });
  });

  it("needs you: requests waiting though their worker is connected are counted, apart from an offline worker", () => {
    const s = calm();
    s.people = [{ user: PERSON, paired: true, connected: true, staleRuns: 0, revokedButConnected: false }];
    s.held = [
      { owner: PERSON, id: "h1", at: now - MIN, channel: CHANNEL, trigger: "dm", messages: 1 },
      { owner: PERSON, id: "h2", at: now - 30_000, channel: CHANNEL, trigger: "dm", messages: 1 },
    ];
    const items = page.needsYou(s);
    expect(items.map((i: any) => i.key)).toEqual([`waiting:${PERSON}`]);
    expect(items[0]).toMatchObject({
      kind: "warn",
      title: "2 requests waiting for Priya's worker",
      clock: { at: now + MIN, fmt: "left", words: "to the first drop" },
      show: { href: `#person-${PERSON}` },
    });
    expect(text(items[0].text)).toBe(
      "Their worker is connected but hasn't taken them. Each is dropped, and its sender told, if it's still waiting after 2 min.",
    );
  });

  it("needs you: two requests with the same text still get different keys, so focus follows the right link", () => {
    const s = calm();
    s.relay.adminId = PERSON; // their own request needing input is the admin's to answer
    s.runs = [
      { owner: PERSON, id: "r1", status: "needs_input", channel: CHANNEL, updatedAt: now },
      { owner: PERSON, id: "r2", status: "needs_input", channel: CHANNEL, updatedAt: now },
    ];
    const items = page.needsYou(s);
    expect(new Set(items.map((i: any) => i.title)).size).toBe(1);
    expect(items.map((i: any) => i.key)).toEqual([`input:${PERSON}:r1`, `input:${PERSON}:r2`]);
  });

  it("needs you: a warning from the relay, or extra Slack connections when there's none; a failing backup is urgent", () => {
    const s = calm();
    s.relay = { ...s.relay, slackConnectionsStatus: "extra", slackConnections: 2 };
    expect(page.needsYou(s).map((i: any) => text(i.text))).toEqual([expect.stringMatching(/Slack reports 2 connections for this app.*Stop the other relay/)]);
    s.relay.warning = "Another relay is connected";
    expect(page.needsYou(s).map((i: any) => text(i.text))).toEqual(["Another relay is connected"]);
    const failing = calm();
    failing.backup = { enabled: true, lastOkAt: now - HOUR, lastError: "disk full", lastErrorAt: now - 6 * HOUR, kept: 1 };
    const [backup] = page.needsYou(failing);
    expect(backup).toMatchObject({ kind: "bad", title: "Backups are failing", next: "Press Back up now, or run the relay's backup command on its host." });
    expect(text(backup.text)).toBe("Last error 6 h ago: disk full.");
    // Without Back up now on this relay, the item names the command and has no button.
    expect(page.needsYou({ ...failing, canBackUp: false })[0]).toMatchObject({ act: undefined, next: "Run the relay's backup command on its host." });
  });

  it("Slack counts as down only while its latest socket event says so", () => {
    const s = calm();
    s.events = [
      { at: now - 2 * MIN, kind: "relay", detail: "slack_reconnected" },
      { at: now - 5 * MIN, kind: "relay", detail: "slack_disconnected" },
    ];
    expect(page.slackDownSince(s)).toBeNull();
    s.events.unshift({ at: now - MIN, kind: "relay", detail: "slack_disconnected" });
    expect(page.slackDownSince(s)).toBe(now - MIN);
  });

  it("smaller things aren't counted: each is marked on its person or the relay, and the line under the heading says where", () => {
    const s = calm();
    s.quota.paused = [{ client: "posts", until: now + 30_000 }];
    s.quota.methods = [{ method: "conversations.history", client: "reads", lastMinute: 45, tier: 3, limit: 50 }];
    s.people = [{ user: PERSON, paired: true, connected: true, unacked: 2, oldestUnackedAt: now - 7 * MIN, revokedButConnected: false }];
    s.runs = [{ owner: PERSON, id: "f1", status: "failed", channel: CHANNEL, updatedAt: now - 50 * MIN }];
    expect(page.needsYou(s)).toEqual([]);
    const notes = page.smallerNotes(s);
    expect(notes.map((n: any) => [n.owner, n.key])).toEqual([
      ["relay", "quota:posts"],
      ["relay", "quota-near:conversations.history"],
      [PERSON, `unacked:${PERSON}`],
      [PERSON, `failed:${PERSON}:f1`],
    ]);
    expect(text(notes[2].text)).toBe("2 requests not acknowledged, the oldest sent 7 min ago");
    const one = [{ kind: "bad", key: "slack" }];
    expect(page.verdictLine(s, one, notes)).toBe("1 urgent. 4 smaller things aren't counted: marked on the relay and Priya.");
    expect(page.verdictLine(s, one, [])).toBe("1 urgent.");
    // With many people the line counts the places instead of naming them all.
    const many = ["U0A", "U0B", "U0C", "U0D"].map((owner) => ({ owner, key: `input:${owner}:r1`, text: ["x"] }));
    expect(page.verdictLine(s, one, many)).toBe("1 urgent. 4 smaller things aren't counted: marked on 4 lanes.");
    expect(page.verdictLine(s, one, many.slice(0, 3))).toBe("1 urgent. 3 smaller things aren't counted: marked on U0A, U0B and U0C.");
  });

  it("Nothing needs you says what it rests on, and turns to the past tense while the relay doesn't answer", () => {
    const s = calm();
    s.people = [
      { user: PERSON, paired: true, connected: true, revokedButConnected: false },
      { user: "U0SAM0001", paired: true, connected: true, revokedButConnected: false },
    ];
    s.runs = [{ owner: PERSON, id: "r1", status: "running", channel: CHANNEL, updatedAt: now }];
    s.backup = { enabled: true, lastOkAt: now - 6 * HOUR, lastError: null, lastErrorAt: null, kept: 7 };
    expect(page.verdictLine(s, [], [])).toBe(
      "Slack is connected, the database is answering and all 2 paired workers are online. 1 request is live. The newest backup is 6 h old.",
    );
    // Smaller things are still named under a calm heading: they aren't counted, not hidden.
    const notes = [
      { owner: "relay", key: "quota:posts", text: [] },
      { owner: PERSON, key: `failed:${PERSON}:f1`, text: [] },
    ];
    expect(page.verdictLine(s, [], notes)).toMatch(/The newest backup is 6 h old\. 2 smaller things aren't counted: marked on the relay and Priya\.$/);
    expect(page.verdictText(0, "09:59:20")).toBe("Nothing needed you at 09:59:20");
    expect(page.verdictText(6, "09:59:20")).toBe("6 things needed you at 09:59:20");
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
    db.replaceRuns(PERSON, [
      { id: "r1", status: "needs_input", source: "slack", channel: CHANNEL, channelName: "launch-plan", startedAt: now, updatedAt: now, turns: 1 },
    ]);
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
    // A channel's name, as its worker reported it, stored by the relay and named on the page.
    expect(s.channelNames).toEqual({ [CHANNEL]: "launch-plan" });
    expect(s.runs[0]).toHaveProperty("channelName", "launch-plan");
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
      "unackedRequests",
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

  it.each([
    ["launch-plan", true],
    ["rtr_auth-p0-fix", true],
    ["開発", true],
    ["हिंदी-team", true],
    ["ไทย", true],
    ["Launch", false],
    ["has space", false],
    ["<b>x</b>", false],
    ["", false],
    ["a".repeat(81), false],
  ])("a run report's channel name %j is kept: %s", (channelName, ok) => {
    const run = { id: "r1", status: "needs_input", source: "slack", channel: "C0123ABCD", updatedAt: 1, turns: 0, channelName };
    const [r] = cleanRunReports([run]);
    if (ok) expect(r!.channelName).toBe(channelName);
    else expect(r).not.toHaveProperty("channelName");
  });

  it.each([
    [
      "https://x.slack.com/archives/C0123ABCD/p1700000000000100",
      "https://x.slack.com/archives/C0123ABCD/p1700000000000100?thread_ts=1700000000.000100&cid=C0123ABCD",
    ],
    [
      "https://x.slack.com/archives/D0PRIYA01/p1700000000000100",
      "https://x.slack.com/archives/D0PRIYA01/p1700000000000100?thread_ts=1700000000.000100&cid=D0PRIYA01",
    ],
    // Already a thread's link, or not a message link: left as it is.
    [
      "https://x.slack.com/archives/C0123ABCD/p1700000000000200?thread_ts=1700000000.000100&cid=C0123ABCD",
      "https://x.slack.com/archives/C0123ABCD/p1700000000000200?thread_ts=1700000000.000100&cid=C0123ABCD",
    ],
    ["https://x.slack.com/archives/C0123ABCD/p1", "https://x.slack.com/archives/C0123ABCD/p1"],
    ["https://x.slack.com/team/U0123ABCD", "https://x.slack.com/team/U0123ABCD"],
  ])("threadLink(%s) opens the thread", (link, want) => {
    expect(page.threadLink(link)).toBe(want);
  });
});

describe("the sign-in page's avatar", () => {
  it("looks toward the point, never past the edge of its eye", () => {
    expect(login.pupilOffset(44, 54, 44, 54)).toEqual({ dx: 0, dy: 0 });
    // Far right: the full reach, straight along.
    expect(login.pupilOffset(44, 54, 1000, 54)).toEqual({ dx: 5, dy: 0 });
    // Far up-left: along the diagonal, within the reach.
    const o = login.pupilOffset(44, 54, -1000, -1000);
    expect(Math.hypot(o.dx, o.dy)).toBeLessThanOrEqual(5.05);
    expect(o.dx).toBeLessThan(0);
    expect(o.dy).toBeLessThan(0);
    // Right next to the eye it moves less.
    const near = login.pupilOffset(44, 54, 52, 54);
    expect(Math.hypot(near.dx, near.dy)).toBeLessThan(5);
  });

  it("is drawn in the page, with the pupils login.js moves, hidden from screen readers", () => {
    const html = source("login.html");
    expect(html).toContain('<svg id="avatar" class="avatar"');
    expect(html).toMatch(/id="avatar"[^>]*aria-hidden="true"/);
    for (const id of ["pupil-l", "pupil-r"]) expect(html).toContain(`id="${id}"`);
    // The big picture (512 px), outside the card, so it can peek in from the edge.
    expect(html).toContain('<image href="/avatar.png"');
    expect(html.indexOf('id="avatar"')).toBeLessThan(html.indexOf('id="login-form"'));
  });

  it("fits the page to the visible area, so nothing scrolls and the card rides the keyboard", () => {
    const js = source("login.js");
    expect(js).toContain('root.style.setProperty("--vvh"');
    const css = source("admin.css");
    expect(css).toMatch(/\.login-page \{[^}]*height: var\(--vvh/);
    expect(css).toMatch(/\.login-page \{[^}]*overflow: hidden/);
  });
});

describe("a brief track (a shut lane)", () => {
  it("labels the stop that's wrong or waiting, else the furthest reached", () => {
    expect(page.briefStop([{ kind: "done" }, { kind: "done" }, { kind: "done" }, { kind: "ok" }])).toBe(3);
    expect(page.briefStop([{ kind: "done" }, { kind: "open" }, { kind: "todo" }, { kind: "todo" }])).toBe(1);
    expect(page.briefStop([{ kind: "done" }, { kind: "done" }, { kind: "done" }, { kind: "bad" }])).toBe(3);
    expect(page.briefStop([{ kind: "bad" }, { kind: "todo" }, { kind: "todo" }, { kind: "bad" }])).toBe(0);
    expect(page.briefStop([{ kind: "done" }, { kind: "todo" }, { kind: "todo" }, { kind: "todo" }])).toBe(0);
    expect(page.briefStop([{ kind: "todo" }, { kind: "todo" }])).toBe(0);
  });
});

describe("the theme", () => {
  it("goes System, Light, Dark, then System again; anything unknown counts as System", () => {
    expect(page.nextTheme("system")).toBe("light");
    expect(page.nextTheme("light")).toBe("dark");
    expect(page.nextTheme("dark")).toBe("system");
    expect(page.nextTheme(undefined)).toBe("light");
    expect(page.nextTheme("sepia")).toBe("light");
  });

  it("is applied before either page is drawn, from the key the admin page writes", () => {
    expect(source("theme.js")).toContain(`localStorage.getItem("${page.THEME_KEY}")`);
    for (const html of ["admin.html", "login.html"]) {
      const head = /<head>([\s\S]*)<\/head>/.exec(source(html))![1]!;
      // A plain script: a module or a deferred one would run after the first paint.
      expect(head, html).toContain('<script src="/theme.js"></script>');
    }
  });

  it("the dark colours are the same for the OS's dark setting and for a chosen Dark", () => {
    const css = source("admin.css");
    const tokens = (block: string) => [...block.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map((m) => `${m[1]}=${m[2]}`).sort();
    const os = /:root:not\(\[data-theme="light"\]\)\s*\{([^}]*)\}/.exec(css)![1]!;
    const chosen = /:root\[data-theme="dark"\]\s*\{([^}]*)\}/.exec(css)![1]!;
    expect(tokens(os).length).toBeGreaterThan(10);
    expect(tokens(chosen)).toEqual(tokens(os));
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
      channelNames: {} as Record<string, string>,
      people: [] as any[],
      runs: [] as any[],
      held: [] as any[],
      events: [] as any[],
      audit: [] as any[],
      invites: [] as any[],
      settings: [] as any[],
      log: [] as string[],
      quota: { paused: [] as any[], methods: [] as any[] },
      backup: null,
      canBackUp: true,
      invitesLocalOnly: false,
      settingsWarnings: [] as string[],
      limits: { queueTtlMs: 2 * MIN, stuckUnackedMs: 5 * MIN, failedRecentMs: HOUR, quotaWarnShare: 0.8, pingMs: 30_000 },
    }) as any;

  it("span says whole hours from an hour up (the quota's column headers)", () => {
    expect(page.span(59 * MIN)).toBe("59 min");
    expect(page.span(60 * MIN)).toBe("1 h");
    expect(page.span(75 * MIN)).toBe("1 h 15 min");
  });

  it("a settings warning from the relay is urgent, and opens just the settings it names", () => {
    const s = base();
    s.settings = [{ key: "RELAY_ADMIN_HOSTS" }, { key: "RELAY_PUBLIC_URL" }, { key: "RELAY_PORT" }];
    s.settingsWarnings = ["RELAY_ADMIN_HOSTS lists RELAY_PUBLIC_URL's own host"];
    expect(page.needsYou(s)).toEqual([
      expect.objectContaining({ kind: "bad", key: "setting:0", evidence: { settings: ["RELAY_ADMIN_HOSTS", "RELAY_PUBLIC_URL"] } }),
    ]);
  });

  it("a request needing input links to its Slack thread when the worker gave an https link, else to its row", () => {
    const s = base();
    s.relay.adminId = PERSON; // their own request needing input is the admin's to answer
    s.runs = [
      { owner: PERSON, id: "r1", status: "needs_input", channel: CHANNEL, updatedAt: now, link: "https://example.slack.com/archives/C0123ABCD/p1" },
      { owner: PERSON, id: "r2", status: "needs_input", channel: CHANNEL, updatedAt: now, link: "javascript:alert(1)" },
    ];
    const [a, b] = page.needsYou(s);
    expect(a.show).toEqual({ href: "https://example.slack.com/archives/C0123ABCD/p1", text: "Open in Slack", external: true });
    expect(b.show).toEqual({ href: `#run-${PERSON}-r2`, text: "Show" });
  });

  it("someone else's request needing input isn't counted: it's a smaller thing on their lane", () => {
    const s = base();
    s.runs = [{ owner: PERSON, id: "r1", status: "needs_input", channel: CHANNEL, updatedAt: now, statusAt: now - 3 * 86_400_000 }];
    expect(page.needsYou(s)).toEqual([]);
    const notes = page.smallerNotes(s);
    expect(notes).toEqual([expect.objectContaining({ owner: PERSON, key: `input:${PERSON}:r1` })]);
    expect(page.partsText(notes[0].text, now)).toMatch(/^r1 waiting for a reply since /);
    // The admin's own is counted, and isn't also a smaller thing.
    s.relay.adminId = PERSON;
    expect(page.needsYou(s).map((i: any) => i.key)).toEqual([`input:${PERSON}:r1`]);
    expect(page.smallerNotes(s)).toEqual([]);
  });

  it("names a DM channel by whose DM it is, and leaves other channels as IDs", () => {
    const s = base();
    s.relay.adminId = PERSON; // their own request needing input is the admin's to answer
    s.dmUsers = { D0PRIYA01: PERSON, D0STRANG1: "U0STRANGE" };
    expect(page.channelText(s, "D0PRIYA01")).toBe("DM with Priya");
    expect(page.channelText(s, "D0STRANG1")).toBe("DM with U0STRANGE");
    expect(page.channelText(s, CHANNEL)).toBe(CHANNEL);
    expect(page.channelText(s, null)).toBe("–");
    s.runs = [{ owner: PERSON, id: "r1", status: "needs_input", channel: "D0PRIYA01", updatedAt: now }];
    expect(page.needsYou(s)[0].title).toBe("Priya's request in DM with Priya needs input");
  });

  it("names a channel #name when a worker reported it, a DM still by whose it is", () => {
    const s = base();
    s.relay.adminId = PERSON; // their own request needing input is the admin's to answer
    s.dmUsers = { D0PRIYA01: PERSON };
    s.channelNames = { [CHANNEL]: "launch-plan", D0PRIYA01: "ignored" };
    expect(page.channelText(s, CHANNEL)).toBe("#launch-plan");
    expect(page.channelText(s, "D0PRIYA01")).toBe("DM with Priya");
    expect(page.channelText(s, "C0OTHER01")).toBe("C0OTHER01");
    s.runs = [{ owner: PERSON, id: "r1", status: "needs_input", channel: CHANNEL, updatedAt: now }];
    expect(page.needsYou(s)[0].title).toBe("Priya's request in #launch-plan needs input");
  });

  it("a request needing input has waited since its status changed, not since the worker last touched it", () => {
    const s = base();
    s.relay.adminId = PERSON; // their own request needing input is the admin's to answer
    s.runs = [{ owner: PERSON, id: "r1", status: "needs_input", channel: CHANNEL, updatedAt: now - 60_000, statusAt: now - 3 * 86_400_000 }];
    expect(page.needsYou(s)[0].clock).toEqual({ at: now - 3 * 86_400_000, fmt: "for", words: "waiting" });
    // From an older worker, without statusAt: updatedAt.
    s.runs = [{ owner: PERSON, id: "r1", status: "needs_input", channel: CHANNEL, updatedAt: now - 60_000 }];
    expect(page.needsYou(s)[0].clock).toEqual({ at: now - 60_000, fmt: "for", words: "waiting" });
  });

  it("a person's stages: allowed, invited, paired, online, with times only when their lane is open", () => {
    const s = base();
    const priya = {
      user: PERSON,
      paired: true,
      connected: true,
      since: now - 3 * HOUR,
      addedAt: now - 29 * 24 * HOUR,
      pairedAt: now - 29 * 24 * HOUR,
      lastSeen: now,
      revokedButConnected: false,
    };
    expect(page.personStages(s, priya, false).map((x: any) => [x.label, x.kind, x.note])).toEqual([
      ["Allowed", "done", undefined],
      ["Invited", "done", undefined],
      ["Paired", "done", undefined],
      ["Online", "ok", undefined],
    ]);
    expect(page.personStages(s, priya, true).map((x: any) => (x.note ? page.partsText(x.note, now) : null))).toEqual([
      "29 days ago",
      null,
      "29 days ago",
      "for 3 h",
    ]);
    // Offline, an open invite, an expired one, a revoked worker still connected.
    expect(page.personStages(s, { ...priya, connected: false, lastSeen: now - 40 * MIN }, false)[3]).toMatchObject({ label: "Offline", kind: "bad" });
    s.invites = [{ user: "U0ALEX001", expiresAt: now + 22 * HOUR }];
    const alex = { user: "U0ALEX001", paired: false, connected: false, lastSeen: null, addedAt: now - 2 * HOUR, pairedAt: null, revokedButConnected: false };
    expect(page.personStages(s, alex, false).map((x: any) => x.kind)).toEqual(["done", "open", "todo", "todo"]);
    s.invites = [];
    s.audit = [{ at: now - HOUR, action: "invite", target: "U0ALEX001", actor: ADMIN, detail: null }];
    expect(page.personStages(s, alex, false)[1]).toMatchObject({ label: "Invite expired", kind: "bad" });
    expect(page.personStages(s, { user: "U0GONE001", revokedButConnected: true }, false).map((x: any) => x.label)).toEqual([
      "Revoked",
      "Invited",
      "Paired",
      "Still connected",
    ]);
  });

  it("a person's sentence says how their machine stands", () => {
    const s = base();
    const say = (p: any) => page.partsText(page.personSentence(s, p), now);
    const priya = { user: PERSON, paired: true, connected: true, since: now - 3 * HOUR, version: "0.47.0", drops: { count24h: 0 }, revokedButConnected: false };
    expect(say(priya)).toBe("Online since 3 h ago. Worker v0.47.0.");
    expect(say({ ...priya, connected: false, lastSeen: now - 40 * MIN, closeReason: "connection lost (code 1006)", drops: { count24h: 4 } })).toBe(
      "Last seen 40 min ago: connection lost (code 1006). 4 drops in the last 24 h.",
    );
    expect(say({ ...priya, connected: false, lastSeen: null })).toBe("Paired, never connected.");
    s.audit = [{ at: now - 15 * MIN, action: "invite_cancelled", target: "U0ALEX001", actor: ADMIN, detail: null }];
    expect(say({ user: "U0ALEX001", paired: false, connected: false, drops: { count24h: 0 }, revokedButConnected: false })).toBe(
      "Invites cancelled 15 min ago. None open now.",
    );
    expect(say(null)).toMatch(/^Not on the list any more/);
  });

  it("a lane holds its person's requests: waiting ones, then runs (live or just failed when shut), then dropped ones when open", () => {
    const s = base();
    s.held = [{ owner: PERSON, id: "q-1", at: now, channel: CHANNEL, trigger: "dm", messages: 1 }];
    s.runs = [
      { owner: PERSON, id: "live", status: "running", channel: CHANNEL, updatedAt: now },
      { owner: PERSON, id: "done", status: "done", channel: CHANNEL, updatedAt: now - HOUR },
      { owner: PERSON, id: "fail", status: "failed", channel: CHANNEL, updatedAt: now - 10 * MIN },
      { owner: "U0SAM0001", id: "other", status: "running", channel: CHANNEL, updatedAt: now },
    ];
    s.events = [{ at: now - 5 * MIN, kind: "request", user: PERSON, channel: CHANNEL, requestId: "q-0", detail: "expired" }];
    const ids = (all: boolean) => page.laneRequests(s, PERSON, all).map((r: any) => (r.held ?? r.run ?? r.event).id ?? r.event.requestId);
    expect(ids(false)).toEqual(["q-1", "live", "fail"]);
    expect(ids(true)).toEqual(["q-1", "live", "done", "fail", "q-0"]);
    // Someone off the list whose requests are still reported gets a lane too, after everyone listed.
    s.people = [{ user: PERSON }];
    expect(page.laneOwners(s)).toEqual([PERSON, "U0SAM0001"]);
  });

  it("a lane lists the requests its worker hasn't acknowledged, after the waiting ones, once the oldest is stuck as long as its mark says", () => {
    const s = base();
    s.held = [{ owner: PERSON, id: "q-1", at: now, channel: CHANNEL, trigger: "dm", messages: 1 }];
    const unackedRequests = [
      { id: "s-1", sentAt: now - 4 * MIN },
      { id: "s-2", sentAt: now - MIN },
    ];
    s.people = [{ user: PERSON, paired: true, connected: true, unacked: 2, oldestUnackedAt: now - 4 * MIN, unackedRequests, revokedButConnected: false }];
    const kinds = () => page.laneRequests(s, PERSON, false).map((r: any) => [r.kind, (r.held ?? r.sent).id]);
    // Under stuckUnackedMs (5 min): not marked, so not listed either.
    expect(kinds()).toEqual([["held", "q-1"]]);
    expect(page.smallerNotes(s)).toEqual([]);
    // Stuck: every one is listed (the newer too), with the mark on the lane.
    s.now = now + 2 * MIN;
    expect(kinds()).toEqual([
      ["held", "q-1"],
      ["sent", "s-1"],
      ["sent", "s-2"],
    ]);
    expect(page.smallerNotes(s).map((n: any) => n.key)).toEqual([`unacked:${PERSON}`]);
    expect(page.laneRequests(s, PERSON, false)[1]).toEqual({ kind: "sent", sent: { owner: PERSON, id: "s-1", sentAt: now - 4 * MIN } });
    // A worker that's gone has nothing unacknowledged on this relay.
    s.people = [{ ...s.people[0], connected: false }];
    expect(kinds()).toEqual([["held", "q-1"]]);
  });

  it("a request's route: message, relay, worker, run, drawing only what the state vouches for", () => {
    const s = base();
    s.people = [{ user: PERSON, connected: true, revokedButConnected: false }];
    const run = { owner: PERSON, id: "r-input-1", status: "needs_input", source: "slack", channel: CHANNEL, updatedAt: now - 10 * MIN, turns: 1, heldAt: null };
    // No delivery named for the run: only the worker's part.
    expect(page.requestRoute(s, { kind: "run", run }).map((x: any) => x.label)).toEqual(["Worker", "Run"]);
    s.events = [
      { at: now - 15 * MIN, kind: "request", user: PERSON, channel: CHANNEL, requestId: "q-acc", detail: "accepted run=r-input-1" },
      { at: now - 15 * MIN, kind: "request", user: PERSON, channel: CHANNEL, requestId: "q-acc", detail: "delivered" },
    ];
    expect(page.requestRoute(s, { kind: "run", run }).map((x: any) => [x.label, x.value, x.kind])).toEqual([
      ["Message", CHANNEL, "done"],
      ["Relay", "Delivered", "done"],
      ["Worker", "Accepted", "done"],
      ["Run", "Needs input", "warn"],
    ]);
    // Waiting for a worker that's offline: the relay holds it, the run hasn't started.
    s.people = [{ user: PERSON, connected: false, lastSeen: now - 40 * MIN, revokedButConnected: false }];
    const held = { owner: PERSON, id: "q-1", at: now - 110_000, channel: CHANNEL, trigger: "mention", messages: 1 };
    expect(page.requestRoute(s, { kind: "held", held }).map((x: any) => [x.value, x.kind])).toEqual([
      [CHANNEL, "done"],
      ["Holding it", "warn"],
      ["Offline", "bad"],
      ["Not started", "todo"],
    ]);
    // Sent and not acknowledged: no channel in the state, and whether it got there isn't known.
    s.people = [{ user: PERSON, connected: true, revokedButConnected: false }];
    const sent = { owner: PERSON, id: "s-1", sentAt: now - 7 * MIN };
    expect(page.requestRoute(s, { kind: "sent", sent }).map((x: any) => [x.label, x.value, x.kind])).toEqual([
      ["Relay", "Sent, not acknowledged", "warn"],
      ["Worker", "Online", "done"],
      ["Run", "Not known", "todo"],
    ]);
  });

  it("the rail's facts about the relay, each linking to where it's shown in full", () => {
    const s = base();
    s.people = [{ user: PERSON, paired: true, connected: true, revokedButConnected: false }];
    s.log = ["a", "b"];
    s.quota.methods = [{ method: "chat.postMessage", client: "posts", lastMinute: 12, tier: 4, limit: 100 }];
    const facts = page.relayFacts(s, []);
    expect(facts.map((f: any) => [f.label, f.value, f.kind, f.href])).toEqual([
      ["Slack", "Connected", "ok", "#log-section"],
      ["Database", "Answering", "ok", "#log-section"],
      ["Workers", "1 of 1 online", "ok", "#people"],
      ["Slack quota", "Not throttled", "ok", "#quota"],
      ["Settings", "Read-only", "", "#settings"],
      ["Relay log", "2 lines", "", "#log-section"],
      ["Backups", "Not reported", "", "#backup"],
    ]);
    expect(page.partsText(facts[3].more[0], now)).toBe("Busiest: chat.postMessage, 12 of about 100");
    // A settings warning is urgent in the queue, and the rail says it needs fixing (not "1 warning" in red).
    const warned = page.relayFacts({ ...s, settingsWarnings: ["RELAY_ADMIN_HOSTS lists the public address"] }, []);
    expect(warned.find((f: any) => f.label === "Settings")).toMatchObject({ value: "1 needs fixing", kind: "bad" });
  });

  it("focus after an action skips a lane's own open/shut toggle", () => {
    const before = [`toggle-lane:${PERSON}`, `unpair:${PERSON}`, `revoke:${PERSON}`];
    expect(page.focusAfterAction(`unpair:${PERSON}`, before, [`toggle-lane:${PERSON}`, `invite:${PERSON}`, `revoke:${PERSON}`])).toBe(`invite:${PERSON}`);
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

  it("Drop's confirm says a request sent and not acknowledged may already have reached the worker", () => {
    expect(page.dropQuestion("Priya", false)).toBe("Drop this request from Priya? They're told it wasn't delivered.");
    expect(page.dropQuestion("Priya", true)).toBe(
      "Drop this request to Priya's worker? It was sent and not acknowledged, so it may already have reached the worker. Its sender is told it may not have been delivered.",
    );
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
