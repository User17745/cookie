// The admin page's script: reads /api/state every few seconds and draws it. Text only ever goes in
// through textContent, never as HTML, since names and IDs come from workers and Slack.
//
// It's an ES module. The pure helpers at the top are exported so test/admin-page.test.ts can test
// them in Node; the page itself starts only where there's a document (see the end of the file), which
// test/admin-dom.test.ts uses to run it in happy-dom.
//
// Type-checked with JSDoc (tsconfig.admin.json, run by `pnpm typecheck`): the state and each
// action's answer have the server's own types, so a renamed field fails the check here.

/** @typedef {import("../admin.ts").AdminState} AdminState */
/** @typedef {import("../admin.ts").AdminAnswers} AdminAnswers */
/** @typedef {AdminState["people"][number]} Person */
/** @typedef {AdminState["held"][number]} Held */

/** The worker protocol revision that reports its requests (protocol.ts REVISION.runReports). */
const RUN_REPORTS_REVISION = 4;
/** A read of /api/state that takes longer than this counts as failed. */
const FETCH_TIMEOUT_MS = 8000;
/** How long an action's message stays up. */
const NOTICE_MS = 15000;
/** A backup older than this needs attention (the daily backup has missed a run). */
const BACKUP_STALE_MS = 26 * 3600_000;
/** Used until the first state says how often to refresh (state.limits.refreshHintMs). */
const DEFAULT_REFRESH_MS = 5000;
const ACTIVE = new Set(["queued", "running", "needs_input"]);
const MEMBER_ID = /^[UW][A-Z0-9]{6,}$/;
const SCOPE_ID = /^(?:[CGD][A-Z0-9]{6,}|all)$/;
/** A Slack ID as it appears in a Slack link's path. */
const ID_IN_LINK = /^[UWCGD][A-Z0-9]{6,}$/;

const STATUS = {
  queued: ["Queued", "warn"],
  running: ["Running", "ok"],
  needs_input: ["Needs input", "warn"],
  done: ["Done", ""],
  failed: ["Failed", "bad"],
};

/** What each request outcome (state.events, kind "request") means, and its pill color. */
const OUTCOMES = {
  delivered: ["Delivered", "ok"],
  queued: ["Waiting for a worker", "warn"],
  not_set_up: ["Not set up", ""],
  paused: ["Refused: paused", "warn"],
  expired: ["Dropped: no worker in time", "bad"],
  dropped_unacked: ["Dropped: worker didn't acknowledge", "bad"],
  dropped_by_admin: ["Dropped by the admin", "bad"],
  dropped_revoked: ["Dropped: person revoked", "bad"],
};

/** The audit log's actions, as the page says them. */
const AUDIT_ACTIONS = {
  allow: "Allowed",
  revoke: "Revoked",
  invite: "Invite sent",
  pause: "Paused",
  resume: "Resumed",
  drop: "Dropped a request",
  pair: "Paired a machine",
  unpair: "Unpaired",
  replaced: "Connection replaced",
  backup: "Backed up",
};

/** Shown on the Allow form while invites point at this machine only (state.invitesLocalOnly). */
export const LOCAL_INVITE_WARNING =
  "Invites point at this machine only (RELAY_PUBLIC_URL), so a teammate's install won't reach the relay. Set RELAY_PUBLIC_URL to the relay's public address first.";
/** Asked before sending an invite that only works on this machine. */
export const LOCAL_INVITE_CONFIRM = "Invites currently point at this machine only, so a teammate's install won't reach the relay. Send anyway?";

/**
 * What pausing does, as the confirm says it. It says what the sender's notice says (lines.ts,
 * relayLines.paused): not passed on, try again later; work already running and `stop` carry on.
 * @param {string} place "everywhere" or "in C0123ABCD"
 */
export function pauseQuestion(place) {
  return `Pause new requests ${place}? This stops new Slack requests only: the sender is told it wasn't passed on and to try again later. Work already running carries on, and so do stop, buttons and Jira/GitHub jobs.`;
}

// ---- Pure helpers (exported for the tests) ------------------------------------------------------

/** "just now", "4 min ago", "3 h ago", "2 days ago"; "" when there's no time. */
export function ago(ms, now) {
  if (!ms) return "";
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return "just now";
  if (s < 90 * 60) return `${Math.round(s / 60)} min ago`;
  if (s < 36 * 3600) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} days ago`;
}

/** A length of time: "45 s", "1 min 20 s" (under 10 minutes), "12 min", "2 h 5 min", "20 h", "3 days". */
export function span(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  if (s < 600) return s % 60 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${s / 60} min`;
  const m = Math.round(s / 60);
  if (m < 90) return `${m} min`;
  if (m >= 48 * 60) return `${Math.round(m / 1440)} days`;
  return m % 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m / 60} h`;
}

/** "1 request", "2 requests". */
export function plural(n, word) {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

/**
 * A Slack ID as typed or pasted: trimmed and upper-cased, from a mention (`<@U0123ABCD>`,
 * `<#C0123ABCD|general>`), a Slack link (…/archives/C0123ABCD/p…, …/team/U0123ABCD) or with a
 * leading # or @. "all" in any case is "all". A name (see looksLikeName) comes back as typed, so the
 * ID check refuses it rather than upper-casing it into something that looks like an ID.
 */
export function normalizeSlackId(raw) {
  const v = String(raw ?? "").trim();
  if (/^all$/i.test(v)) return "all";
  const mention = /^<[@#]([A-Za-z0-9]+)(?:\|[^>]*)?>$/.exec(v);
  if (mention) return mention[1].toUpperCase();
  if (/^https?:\/\//i.test(v)) {
    const id = v.split(/[/?#]/).find((part) => ID_IN_LINK.test(part));
    return id ?? v;
  }
  if (looksLikeName(v)) return v;
  return v.replace(/^[#@]/, "").toUpperCase();
}

/**
 * A channel or user name rather than an ID: letters (and . _ -) with no digit, either after # or @
 * (`#General`) or with some lower case (`general`). Real IDs are typed or pasted in capitals.
 */
export function looksLikeName(v) {
  if (!/^[#@]?[A-Za-z][A-Za-z._-]*$/.test(v)) return false;
  return /^[#@]/.test(v) || /[a-z]/.test(v);
}

/**
 * A member ID from the allow form, or why it isn't one.
 * @param {string} raw
 * @returns {{ id: string, problem?: undefined } | { id?: undefined, problem: string }}
 */
export function memberIdFrom(raw) {
  const id = normalizeSlackId(raw);
  if (MEMBER_ID.test(id)) return { id };
  return { problem: "A Slack member ID looks like U0123ABCD. In Slack: their profile → ⋮ → Copy member ID." };
}

/**
 * A pause scope from the pause form ("all" or a channel ID), or why it isn't one.
 * @param {string} raw
 * @returns {{ scope: string, problem?: undefined } | { scope?: undefined, problem: string }}
 */
export function scopeFrom(raw) {
  const scope = normalizeSlackId(raw);
  if (SCOPE_ID.test(scope)) return { scope };
  if (looksLikeName(scope)) return { problem: `Use the channel's ID (like C0123ABCD), not its name. In Slack: the channel's name → About → Channel ID.` };
  return { problem: `A channel ID looks like C0123ABCD, or use "all".` };
}

/**
 * Remembers each section's data as JSON in `cache`; true when it differs from what was drawn last
 * time, so only sections whose data changed are drawn again.
 */
export function changed(cache, name, data) {
  const key = JSON.stringify(data);
  if (cache.get(name) === key) return false;
  cache.set(name, key);
  return true;
}

/**
 * Where an unpaired person's invite stands: "sent" (with when it expires), "expired" (none is open,
 * and the audit log's latest invite for them is newer than any pairing or unpairing of theirs: it
 * expired unused), or "none" (no invite, or they paired or unpaired since it).
 */
export function inviteState(user, invites, audit) {
  const open = invites.find((i) => i.user === user);
  if (open) return { kind: "sent", expiresAt: open.expiresAt };
  const latest = (actions) => Math.max(-Infinity, ...audit.filter((a) => a.target === user && actions.includes(a.action)).map((a) => a.at));
  const invited = latest(["invite"]);
  if (invited > -Infinity && invited > latest(["pair", "unpair"])) return { kind: "expired" };
  return { kind: "none" };
}

/** The backup pill: text and color, or null when the relay doesn't report backups. */
export function backupState(backup, now) {
  if (!backup) return null;
  if (!backup.enabled) return { text: "Backups off", kind: "" };
  if (backup.lastError) return { text: "Backup failing", kind: "bad", problem: backup.lastError };
  if (!backup.lastOkAt) return { text: "No backup yet", kind: "" };
  if (now - backup.lastOkAt > BACKUP_STALE_MS) return { text: "Backup out of date", kind: "warn", stale: true };
  return { text: `${plural(backup.kept, "backup")} kept`, kind: "ok" };
}

/**
 * The backup line's next step for the state it's in, or "" when there's nothing to do.
 * `canBackUp`: the page has "Back up now" (state.canBackUp).
 * @param {AdminState["backup"]} backup
 * @param {number} now
 * @param {boolean} canBackUp
 */
export function backupNextStep(backup, now, canBackUp) {
  const b = backupState(backup, now);
  if (!b || !backup) return "";
  if (!backup.enabled)
    return canBackUp
      ? "The daily backup is off (RELAY_BACKUP=off); Back up now still works."
      : "The daily backup is off (RELAY_BACKUP=off); the relay's backup command still works.";
  if (b.problem || b.stale)
    return canBackUp ? "Press Back up now, or run the relay's backup command on its host." : "Run the relay's backup command on its host.";
  if (!backup.lastOkAt) return canBackUp ? "The first one runs within the hour, or press Back up now." : "The first one runs within the hour.";
  return "";
}

/** "N of M paired workers online" (amber when a paired worker is offline), and how many aren't paired. */
export function workerCounts(people) {
  const listed = people.filter((p) => !p.revokedButConnected);
  const paired = listed.filter((p) => p.paired);
  const online = paired.filter((p) => p.connected).length;
  return {
    text: `${online} of ${paired.length} paired worker${paired.length === 1 ? "" : "s"} online`,
    kind: !paired.length ? "" : online < paired.length ? "warn" : "ok",
    notPaired: listed.length - paired.length,
  };
}

/** True when a worker's protocol is too old to report its requests to this page. */
export function needsUpdate(protocol) {
  return typeof protocol === "number" && protocol < RUN_REPORTS_REVISION;
}

/** An audit action as the page says it. */
export function auditLabel(action) {
  return AUDIT_ACTIONS[action] ?? action;
}

/** A request outcome as [label, pill color]. */
export function outcomeLabel(detail) {
  return OUTCOMES[detail] ?? [detail ?? "", ""];
}

/** A person's name, or their ID when the relay doesn't know it. */
/** @type {(s: AdminState, id: string) => string} */
const nameIn = (s, id) => s.names[id] || id;

/**
 * What needs the admin's attention, most serious first, from one state. Each item: `kind` (bad or
 * warn), `key` (what it's about, unique among the items, so focus can follow its "Show" link across
 * redraws), `text`, where to look (`href`), and a time to show after the text: `until` (time left)
 * or `at` (how long ago). Empty when all is well.
 * @param {AdminState} s
 */
export function attentionItems(s) {
  const items = [];
  const r = s.relay;
  const add = (kind, key, text, href, time = {}) => items.push({ kind, key, text, href, ...time });
  // The relay's own problems: its log says why.
  if (!r.checks.slack) add("bad", "slack", "Slack is disconnected: no new requests come in.", "#log-section");
  if (!r.checks.db) add("bad", "db", "The relay's database isn't answering.", "#log-section");
  if (r.warning) add("bad", "connections", r.warning, "#log-section");
  else if (r.slackConnectionsStatus === "extra")
    add(
      "bad",
      "connections",
      `Slack reports ${r.slackConnections ?? "more"} connections for this app: another relay may be taking its messages.`,
      "#log-section",
    );
  if (r.slackConnectionsStatus === "unknown")
    add("warn", "connections-unknown", "Slack didn't say how many connections this app has, so a second relay would go unnoticed.", "#log-section");
  for (const p of s.people.filter((x) => x.revokedButConnected))
    add(
      "bad",
      `revoked:${p.user}`,
      `${nameIn(s, p.user)} isn't on the list, but their worker is still connected. The relay closes it at its next check.`,
      "#people",
    );
  const b = backupState(s.backup, s.now);
  // With "Back up now" on this relay, the item carries the button too (`backup`).
  const backUp = s.canBackUp ? { backup: true } : {};
  if (b?.problem) add("bad", "backup", `Backups are failing: ${b.problem}`, "#settings", backUp);
  else if (b?.stale) add("warn", "backup", "The newest backup is from", "#settings", { at: s.backup?.lastOkAt, ...backUp });
  for (const q of s.quota.paused) add("warn", `quota:${q.client}`, `Slack is throttling the relay's ${q.client}. They resume in`, "#quota", { until: q.until });
  for (const h of s.held)
    add("warn", `held:${h.owner}:${h.id}`, `${nameIn(s, h.owner)}'s request in ${h.channel} is waiting for a worker. It's dropped in`, "#waiting", {
      until: h.at + s.limits.queueTtlMs,
    });
  for (const x of s.runs.filter((run) => run.status === "needs_input"))
    add("warn", `input:${x.owner}:${x.id}`, `${nameIn(s, x.owner)}'s request in ${x.channel} needs input.`, "#requests");
  for (const p of s.people.filter((x) => x.paired && !x.connected && x.staleRuns > 0))
    add("warn", `offline:${p.user}`, `${nameIn(s, p.user)}'s worker is offline with ${plural(p.staleRuns, "request")} on hold.`, "#people");
  if (s.invitesLocalOnly)
    add(
      "warn",
      "invites",
      "RELAY_PUBLIC_URL is on this machine only, so invites work only for a worker here. Set it to the relay's public address.",
      "#settings",
    );
  return items;
}

// ---- The page -----------------------------------------------------------------------------------

/** The latest state read (drawn, or waiting while text is selected). @type {AdminState | null} */
let last = null;
/** The relay's clock minus this browser's, so times tick between reads. */
let skew = 0;
/** @type {ReturnType<typeof setTimeout> | undefined} */
let timer;
/** Each read gets a number; an answer older than the one drawn is ignored. */
let seq = 0;
let drawnSeq = 0;
/** When the last read worked (this browser's clock), and why the latest one didn't. */
let lastOkAt = 0;
let connectionProblem = "";
/** A state that arrived while text was selected in a table, drawn once the selection ends. @type {AdminState | null} */
let pending = null;
/** Each section's data as last drawn (see changed). */
const drawn = new Map();
/** Controls (by data-key) whose action is still in flight. */
const inFlight = new Set();
/** Forms (by id) whose action is still in flight. */
const busyForms = new Set();
/** The relay can't be reached and the page shows older data: its buttons are off until it's back. */
let dataStale = false;
/** What the health pills last said, to announce real changes. @type {string[] | null} */
let lastHealth = null;
/** @type {Record<string, ReturnType<typeof setTimeout>>} */
const noticeTimers = {};

/**
 * The page's element with this id. Throws when there's none, so an id renamed in admin.html but not
 * here fails as soon as the page draws, not silently.
 * @param {string} id
 * @returns {HTMLElement}
 */
function $(id) {
  const node = document.getElementById(id);
  if (!node) throw new Error(`admin.html has no #${id}`);
  return node;
}
/**
 * The first element in `root` matching `selector`, as an HTMLElement (or null).
 * @param {ParentNode} root
 * @param {string} selector
 * @returns {HTMLElement | null}
 */
const find = (root, selector) => root.querySelector(selector);
const relayNow = () => Date.now() + skew;
const nameOf = (id) => last?.names[id] || id;

/** An element with text and attributes; children may be elements or strings. */
function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "class") node.className = v;
    else if (k === "text") node.textContent = v;
    else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v === true ? "" : String(v));
  }
  for (const c of children.flat()) if (c !== null && c !== undefined) node.append(typeof c === "string" ? document.createTextNode(c) : c);
  return node;
}

const pill = (text, kind = "") => el("span", { class: `pill ${kind}`, text });

/**
 * A <time> that keeps itself up to date (see tick): "ago" (3 min ago), "for" (how long since: 45 s)
 * or "left" (time until: 1 min 20 s). Its title is the exact local time.
 */
function time(ms, fmt = "ago") {
  if (!ms) return "";
  const node = el("time", { datetime: new Date(ms).toISOString(), title: new Date(ms).toLocaleString(), "data-at": ms, "data-fmt": fmt });
  node.textContent = timeText(ms, fmt);
  return node;
}

function timeText(ms, fmt) {
  const now = relayNow();
  if (fmt === "for") return span(now - ms);
  if (fmt === "left") return ms > now ? span(ms - now) : "a moment";
  return ago(ms, now);
}

/** A person: their name, with their member ID under it when the name is known. */
function person(id, extra) {
  const name = nameOf(id);
  return el("span", { class: "who" }, el("span", { text: name }), extra ?? null, name !== id ? el("span", { class: "id muted", text: id }) : null);
}

/**
 * A row's button. `key` names it across redraws (focus and in-flight state follow the key).
 * @param {{ key: string, text: string, label: string, danger?: boolean, onclick: (e: MouseEvent) => void }} b
 */
function rowButton({ key, text, label, danger, onclick }) {
  const busy = inFlight.has(key);
  return el("button", {
    type: "button",
    class: danger ? "danger" : undefined,
    "data-key": key,
    "data-text": text,
    "aria-label": label,
    disabled: busy || dataStale,
    text: busy ? "Working…" : text,
    onclick,
  });
}

/**
 * "Back up now", on the backup line ("settings") or the failing-backups item ("attention").
 * @param {"settings" | "attention"} where
 */
const backupButton = (where) =>
  rowButton({ key: `backup:${where}`, text: "Back up now", label: "Back up now", onclick: (e) => backUp(/** @type {HTMLElement} */ (e.currentTarget)) });

/** Fills a table: a header row, then rows (arrays of cells), or one "empty" row. A header { hidden } is for screen readers only. */
function fill(table, headers, rows, empty) {
  const head = headers.map((h) =>
    typeof h === "string" ? el("th", { scope: "col", text: h }) : el("th", { scope: "col" }, el("span", { class: "vh", text: h.hidden })),
  );
  table.replaceChildren(el("thead", {}, el("tr", {}, head)));
  const body = el("tbody");
  if (!rows.length) body.append(el("tr", {}, el("td", { class: "empty", colspan: headers.length, text: empty })));
  for (const cells of rows)
    body.append(
      el(
        "tr",
        {},
        cells.map((c) => (c instanceof HTMLElement && c.tagName === "TD" ? c : el("td", {}, c))),
      ),
    );
  table.append(body);
}

const actionsCell = (...buttons) => el("td", { class: "actions" }, ...buttons);
const ACTIONS_HEADER = { hidden: "Actions" };

/**
 * Where keyboard focus goes after a redraw, by data-key: the same control when it's still there;
 * else (its row went, e.g. after Drop) the one now in its place among controls of the same kind
 * (the key's part before the first ":"), or the last of them; null when there are none.
 * `before` and `after`: the section's keys before and after the redraw, in page order.
 */
export function focusAfterRedraw(key, before, after) {
  if (after.includes(key)) return key;
  const kind = (k) => k.split(":")[0];
  const same = after.filter((k) => kind(k) === kind(key));
  if (!same.length) return null;
  const was = before.filter((k) => kind(k) === kind(key)).indexOf(key);
  return same[Math.min(Math.max(was, 0), same.length - 1)];
}

/**
 * Draws one section when its data changed, keeping keyboard focus in it when it's rebuilt under
 * it (see focusAfterRedraw). With nothing left to focus, the section's heading (tabindex="-1" in
 * admin.html, so it can take focus without being in the tab order) takes it.
 */
function section(name, data, draw) {
  if (!changed(drawn, name, data)) return;
  const root = $(name);
  const active = document.activeElement;
  const key = active instanceof HTMLElement && root.contains(active) ? active.dataset.key : undefined;
  const keys = () => [...root.querySelectorAll("[data-key]")].map((n) => n.getAttribute("data-key"));
  const before = key ? keys() : [];
  draw();
  if (!key) return;
  const next = focusAfterRedraw(key, before, keys());
  if (next) return find(root, `[data-key="${CSS.escape(next)}"]`)?.focus();
  root.querySelector("h2")?.focus();
}

/**
 * After a row's action and the refresh that follows. The pressed button was disabled while the
 * action ran, so focus fell to the page itself: it goes back to the control with the same key when
 * that's still there, else to the section's heading. Focus somewhere else is left alone.
 */
function restoreFocus(key, sectionId) {
  const active = document.activeElement;
  if (active && active !== document.body) return;
  const same = find(document, `[data-key="${CSS.escape(key)}"]`);
  (same ?? $(sectionId).querySelector("h2"))?.focus();
}

// ---- Sections -----------------------------------------------------------------------------------

/** @param {AdminState} s */
function drawHealth(s) {
  const r = s.relay;
  const workers = workerCounts(s.people);
  const live = s.runs.filter((x) => ACTIVE.has(x.status)).length;
  const backup = backupState(s.backup, s.now);
  const connections =
    r.slackConnectionsStatus === "extra"
      ? pill(`${r.slackConnections ?? "Extra"} Slack connections`, "bad")
      : r.slackConnectionsStatus === "unknown"
        ? pill("Slack connections unknown", "warn")
        : pill("1 Slack connection", "ok");
  const data = {
    r,
    workers,
    live,
    backup,
    held: s.held.length,
    pauses: s.pauses.length,
    slackPaused: s.quota.paused.map((p) => p.client),
  };
  section("health", data, () => {
    $("version").replaceChildren(`v${r.version}${r.commit ? ` (${r.commit})` : ""} · protocol ${r.protocol.speaks} · up `, time(r.startedAt, "for"));
    const pills = [
      pill(r.checks.slack ? "Slack connected" : "Slack disconnected", r.checks.slack ? "ok" : "bad"),
      connections,
      pill(r.checks.db ? "Database OK" : "Database error", r.checks.db ? "ok" : "bad"),
      pill(workers.text, workers.kind),
      workers.notPaired ? pill(`${workers.notPaired} not paired`) : null,
      pill(plural(live, "live request"), live ? "ok" : ""),
      r.delivering ? pill(`${r.delivering} being delivered`, "ok") : null,
      s.held.length ? pill(`${s.held.length} waiting for a worker`, "warn") : null,
      s.pauses.length ? pill(plural(s.pauses.length, "pause"), "warn") : null,
      ...s.quota.paused.map((p) => pill(`Slack ${p.client} paused`, "warn")),
      r.pairingWaiting ? pill(`${plural(r.pairingWaiting, "machine")} showing a pairing code`, "warn") : null,
      backup ? pill(backup.text, backup.kind) : null,
    ];
    $("health").replaceChildren(...pills.filter(Boolean));
  });
  // Health changes are announced once, through their own hidden status region (the pills themselves
  // are silent), so they never replace an action's result or move the page.
  const now = [r.checks.slack ? "Slack connected" : "Slack disconnected", r.checks.db ? "Database OK" : "Database error", workers.text];
  const was = lastHealth;
  if (was) {
    const news = now.filter((fact, i) => fact !== was[i]);
    if (news.length) $("health-news").textContent = `${news.join(". ")}.`;
  }
  lastHealth = now;
}

/** @param {AdminState} s */
function drawAttention(s) {
  const items = attentionItems(s);
  section("attention", { items, names: s.names }, () => {
    $("attention").hidden = !items.length;
    $("attention-list").replaceChildren(
      ...items.map((item) =>
        el(
          "li",
          { class: item.kind },
          el("span", { class: `dot ${item.kind}`, "aria-hidden": "true" }),
          el(
            "span",
            {},
            item.text,
            item.until ? [" ", time(item.until, "left"), "."] : null,
            item.at ? [" ", time(item.at), "."] : null,
            " ",
            el("a", { href: item.href, "data-key": `show:${item.key}`, text: "Show" }),
            item.backup ? [" ", backupButton("attention")] : null,
          ),
        ),
      ),
    );
  });
}

/**
 * An unpaired person's machine cell: their invite's state.
 * @param {AdminState} s
 * @param {Person} p
 */
function inviteCell(s, p) {
  const invite = inviteState(p.user, s.invites, s.audit);
  if (invite.kind === "sent") return el("span", {}, pill("Invite sent", "warn"), " expires in ", time(invite.expiresAt, "left"));
  if (invite.kind === "expired") return pill("Invite expired", "bad");
  return pill("Not paired");
}

/**
 * @param {AdminState} s
 * @param {Person} p
 */
function machineCell(s, p) {
  if (p.revokedButConnected) return pill("Revoked, still connected", "bad");
  if (!p.paired) return inviteCell(s, p);
  if (p.connected)
    return el("span", {}, pill("Online", "ok"), " since ", time(p.since), p.unacked ? el("div", {}, pill(`${p.unacked} unacknowledged`, "warn")) : null);
  if (p.lastSeen === null) return pill("Paired, never connected");
  return el("span", {}, pill("Offline", "bad"), " · last seen ", time(p.lastSeen), p.closeReason ? el("div", { class: "muted", text: p.closeReason }) : null);
}

/** @param {Person} p */
function liveCell(p) {
  if (p.connected) return String(p.live);
  if (p.staleRuns) return el("span", {}, pill(`${p.staleRuns} on hold`, "warn"), el("div", { class: "muted", text: "On hold (worker offline)" }));
  return "0";
}

/** @param {Person} p */
function dropsCell(p) {
  const latest = p.drops.recent[0];
  return el("span", {}, String(p.drops.count24h), latest ? el("div", { class: "muted" }, time(latest.at), `: ${latest.reason}`) : null);
}

/** @param {AdminState} s */
function drawPeople(s) {
  const invites = s.audit.filter((a) => a.action === "invite");
  const data = { people: s.people, invites: s.invites, auditInvites: invites, names: s.names, adminId: s.relay.adminId, localOnly: s.invitesLocalOnly };
  section("people", data, () => {
    const local = $("allow-local");
    local.hidden = !s.invitesLocalOnly;
    local.textContent = s.invitesLocalOnly ? LOCAL_INVITE_WARNING : "";
    fill(
      $("people-table"),
      ["Person", "Machine", "Version", "Live", "Waiting", "Drops (24 h)", ACTIONS_HEADER],
      s.people.map((p) => {
        const isAdmin = normalizeSlackId(p.user) === normalizeSlackId(s.relay.adminId);
        return [
          person(p.user, isAdmin ? pill("Relay admin") : null),
          machineCell(s, p),
          el("span", {}, p.version ? `v${p.version}` : "–", needsUpdate(p.protocol) ? el("div", {}, pill("Update needed", "warn")) : null),
          liveCell(p),
          String(p.held),
          dropsCell(p),
          isAdmin
            ? actionsCell()
            : actionsCell(
                rowButton({
                  key: `revoke:${p.user}`,
                  text: "Revoke",
                  label: `Revoke ${nameOf(p.user)}`,
                  danger: true,
                  onclick: (e) => revoke(p, /** @type {HTMLElement} */ (e.currentTarget)),
                }),
              ),
        ];
      }),
      "Nobody is allowed yet.",
    );
  });
}

/** @param {AdminState} s */
function drawRuns(s) {
  const liveOnly = /** @type {HTMLInputElement} */ ($("live-only")).checked;
  const runs = s.runs.filter((x) => !liveOnly || ACTIVE.has(x.status));
  section("requests", { runs, liveOnly, names: s.names }, () =>
    fill(
      $("runs-table"),
      ["Person", "State", "From", "Where", "Started", "Last change", "Turns", "Request ID"],
      runs.map((x) => {
        const [label, kind] = STATUS[x.status] || [x.status, ""];
        const state = el(
          "span",
          {},
          x.heldAt ? pill("On hold (worker offline)", "warn") : pill(label, kind),
          x.heldAt ? el("div", { class: "muted" }, "since ", time(x.heldAt)) : null,
        );
        const at =
          x.link && /^https:\/\//.test(x.link)
            ? el("a", { href: x.link, target: "_blank", rel: "noopener noreferrer", "data-key": `link:${x.id}`, text: x.channel })
            : x.channel;
        return [
          person(x.owner),
          state,
          x.source === "jira" ? "Jira" : "Slack",
          at,
          time(x.startedAt),
          time(x.updatedAt),
          String(x.turns),
          el("td", { class: "id", text: x.id }),
        ];
      }),
      liveOnly ? "Nothing running." : "No requests reported in the last day.",
    ),
  );
}

/** @param {AdminState} s */
function drawHeld(s) {
  section("waiting", { held: s.held, names: s.names, ttl: s.limits.queueTtlMs }, () => {
    $("waiting-hint").textContent =
      `Requests whose worker is offline. Each waits up to ${span(s.limits.queueTtlMs)} for the worker to connect, then the sender is told it wasn't delivered.`;
    fill(
      $("held-table"),
      ["Person", "Where", "Why", "Messages", "Waiting", "Dropped in", ACTIONS_HEADER],
      s.held.map((h) => [
        person(h.owner),
        h.channel,
        { dm: "DM", mention: "Mention", solo: "Own channel" }[h.trigger] || h.trigger,
        String(h.messages),
        time(h.at, "for"),
        time(h.at + s.limits.queueTtlMs, "left"),
        actionsCell(
          rowButton({
            key: `drop:${h.owner}:${h.id}`,
            text: "Drop",
            label: `Drop ${nameOf(h.owner)}'s request`,
            danger: true,
            onclick: (e) => drop(h, /** @type {HTMLElement} */ (e.currentTarget)),
          }),
        ),
      ]),
      "Nothing is waiting for a worker.",
    );
  });
}

/** @param {AdminState} s */
function drawPauses(s) {
  section("pauses", { pauses: s.pauses }, () =>
    fill(
      $("pauses-table"),
      ["Where", "Reason", "Since", ACTIONS_HEADER],
      s.pauses.map((p) => [
        p.scope === "*" ? el("strong", { text: "Everywhere" }) : el("span", { class: "id", text: p.scope }),
        p.reason || "–",
        time(p.at),
        actionsCell(
          rowButton({
            key: `resume:${p.scope}`,
            text: "Resume",
            label: `Resume ${p.scope === "*" ? "everywhere" : p.scope}`,
            onclick: (e) => resume(p.scope === "*" ? "all" : p.scope, /** @type {HTMLElement} */ (e.currentTarget)),
          }),
        ),
      ]),
      "No channels paused.",
    ),
  );
}

/** @param {AdminState} s */
function drawEvents(s) {
  const requests = s.events.filter((e) => e.kind === "request");
  const other = s.events.filter((e) => e.kind !== "request");
  section("events", { events: s.events, names: s.names }, () => {
    fill(
      $("outcomes-table"),
      ["When", "Outcome", "Person", "Where", "Request ID"],
      requests.map((e) => {
        const [label, kind] = outcomeLabel(e.detail);
        return [time(e.at), pill(label, kind), e.user ? person(e.user) : "–", e.channel ?? "–", el("td", { class: "id", text: e.requestId ?? "–" })];
      }),
      "No requests in the latest events.",
    );
    fill(
      $("security-table"),
      ["When", "Kind", "Person", "Detail"],
      other.map((e) => [
        time(e.at),
        e.kind === "security" ? pill("Security", "bad") : pill("Rate limit", "warn"),
        e.user ? person(e.user) : "–",
        el("td", { class: "id", text: e.detail ?? "" }),
      ]),
      "No security events or rate limits recorded.",
    );
  });
}

/** "3 (2 post, 1 read)": calls refused by the worker's own budget, by kind. */
function refusedText(o) {
  if (!o.refused) return "0";
  const parts = Object.entries(o.refusedBy ?? {}).map(([kind, n]) => `${n} ${kind}`);
  return parts.length ? `${o.refused} (${parts.join(", ")})` : String(o.refused);
}

/**
 * The "Slack quota" section: per-method bars (a <meter>, since the CSP allows no inline styles).
 * @param {AdminState} s
 */
function drawQuota(s) {
  const q = s.quota;
  section("quota", { q, names: s.names, window: s.limits.ownerWindowMs }, () => {
    const pause = $("quota-pause");
    pause.replaceChildren(
      ...(q.paused.length
        ? ["Slack is throttling the relay: ", ...q.paused.flatMap((p, i) => [i ? "; " : "", `${p.client} resume in `, time(p.until, "left")]), "."]
        : ["Slack isn't throttling the relay."]),
    );
    pause.className = q.paused.length ? "quota-paused" : "muted";
    $("owners-window").textContent = `(last ${span(s.limits.ownerWindowMs)})`;
    fill(
      $("quota-limits"),
      ["When", "Method", "Client", "Wait"],
      q.recentLimits.map((r) => [time(r.at), el("td", { class: "id", text: r.method }), r.client, `${r.retrySec} s`]),
      "No rate limits since the relay started.",
    );
    fill(
      $("quota-owners"),
      ["Person", "Calls", "Refused (last hour)"],
      q.topOwners.map((o) => [person(o.owner), String(o.calls), refusedText(o)]),
      "No worker calls lately.",
    );
    fill(
      $("quota-methods"),
      ["Method", "Client", "Tier", "Last minute", "Use"],
      q.methods.map((m) => [
        el("td", { class: "id", text: m.method }),
        m.client,
        m.tier ? String(m.tier) : "–",
        m.limit ? `${m.lastMinute} of about ${m.limit}` : String(m.lastMinute),
        m.limit
          ? el("meter", {
              min: 0,
              max: m.limit,
              low: m.limit * 0.6,
              high: m.limit * 0.85,
              optimum: 0,
              value: Math.min(m.lastMinute, m.limit),
              title: `${m.lastMinute} of about ${m.limit} a minute`,
            })
          : "–",
      ]),
      "No Slack calls in the last minute.",
    );
    const e = q.edits;
    $("quota-edits").textContent =
      `Status-line edits: ${e.saved} merged into a later one (Slack calls saved), ${e.delayed} sent after waiting, ${e.waiting} waiting now.`;
  });
}

/**
 * What the Settings section is drawn from: the settings, the backup, and the backup's state now,
 * which changes with the clock alone (a backup goes out of date after 26 h).
 * @param {AdminState} s
 */
export function settingsData(s) {
  return { settings: s.settings, backup: s.backup, backupState: backupState(s.backup, s.now), canBackUp: s.canBackUp, docs: s.restoreDocsUrl };
}

/** @param {AdminState} s */
function drawSettings(s) {
  section("settings", settingsData(s), () => {
    const b = backupState(s.backup, s.now);
    const backup = s.backup;
    const line = $("backup-line");
    line.hidden = !b;
    if (b && backup) {
      const step = backupNextStep(backup, s.now, s.canBackUp);
      line.replaceChildren(
        el(
          "p",
          {},
          "Backups: ",
          pill(b.text, b.kind),
          backup.lastOkAt ? [" newest ", time(backup.lastOkAt)] : null,
          backup.lastError ? [" · last error ", time(backup.lastErrorAt), `: ${backup.lastError}`] : null,
          s.canBackUp ? [" ", backupButton("settings")] : null,
        ),
        step ? el("p", { class: "hint", text: step }) : null,
        el(
          "p",
          { class: "hint" },
          "Backups are on the same disk as relay.db, so copy the folder (RELAY_BACKUP_DIR) somewhere else too. ",
          el("a", { href: s.restoreDocsUrl, target: "_blank", rel: "noopener noreferrer", text: "How to restore one" }),
        ),
      );
    }
    fill(
      $("settings-table"),
      ["Setting", "Value"],
      s.settings.map((x) => [el("td", { class: "id", text: x.key }), x.value]),
      "No settings reported.",
    );
  });
}

/** An audit target or actor: a person, "everywhere" for a pause on everything, or as recorded. */
function auditWho(v) {
  if (MEMBER_ID.test(v)) return person(v);
  if (v === "*") return "Everywhere";
  return v;
}

/** @param {AdminState} s */
function drawActivity(s) {
  section("activity", { audit: s.audit, names: s.names }, () =>
    fill(
      $("audit-table"),
      ["When", "Change", "Who or where", "By", "Note"],
      s.audit.map((a) => [time(a.at), auditLabel(a.action), auditWho(a.target), auditWho(a.actor), a.detail || "–"]),
      "No admin changes recorded yet.",
    ),
  );
}

/** @param {AdminState} s */
function drawLog(s) {
  section("log-section", { log: s.log }, () => {
    const log = $("log");
    const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 20;
    log.textContent = s.log.join("\n") || "Nothing logged yet.";
    if (atBottom) log.scrollTop = log.scrollHeight;
  });
}

/** @param {AdminState} s */
function draw(s) {
  drawHealth(s);
  drawAttention(s);
  drawPeople(s);
  drawHeld(s);
  drawRuns(s);
  drawPauses(s);
  drawEvents(s);
  drawQuota(s);
  drawSettings(s);
  drawActivity(s);
  drawLog(s);
  $("updated").textContent = `Updated ${new Date(lastOkAt).toLocaleTimeString()}`;
}

/** True while the admin has text selected in a table or the log: redrawing would lose it. */
function selecting() {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || !sel.anchorNode) return false;
  const node = sel.anchorNode instanceof Element ? sel.anchorNode : sel.anchorNode.parentElement;
  return Boolean(node?.closest("table, pre"));
}

/** @param {AdminState} s */
function show(s) {
  last = s;
  if (selecting()) {
    pending = s;
    $("updated").textContent = "Updates paused while text is selected";
    return;
  }
  pending = null;
  draw(s);
}

// ---- Reading the state --------------------------------------------------------------------------

/** Signed out (the 12-hour session ended, or the relay restarted): back to the sign-in page, saying why. */
function signedOut(duringChange) {
  window.location.replace(duringChange ? "/?expired=change" : "/?expired=1");
}

async function refresh() {
  const mine = ++seq;
  const abort = new AbortController();
  const timeout = setTimeout(() => abort.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch("/api/state", { signal: abort.signal, cache: "no-store" });
    if (res.status === 401) return signedOut(false);
    // Anything but JSON (a 421 from a wrong host, a proxy's error page) is a failed read.
    if (!res.ok || !(res.headers.get("content-type") ?? "").includes("application/json")) throw new Error(`it answered ${res.status}`);
    const s = await res.json();
    if (mine < drawnSeq) return;
    drawnSeq = mine;
    skew = s.now - Date.now();
    lastOkAt = Date.now();
    connectionProblem = "";
    show(s);
  } catch (caught) {
    if (mine < drawnSeq) return;
    const err = /** @type {Error | undefined} */ (caught);
    connectionProblem = err?.name === "AbortError" ? `it didn't answer in ${FETCH_TIMEOUT_MS / 1000} s` : err?.message || "network error";
  } finally {
    clearTimeout(timeout);
    showConnection();
  }
}

/** The connection alert's text for a problem reaching the relay ("" when there's none). It never changes with the clock. */
export function connectionAlert(problem) {
  return problem ? `Can't reach the relay: ${problem}. Is it running?` : "";
}

/**
 * The connection banners. The alert (#error) is written only when the problem changes, so a screen
 * reader hears it once; how old the data is (#stale, not a live region) is kept up to date by tick.
 */
function showConnection() {
  const stale = Boolean(connectionProblem);
  document.body.classList.toggle("stale", stale && Boolean(lastOkAt));
  if (dataStale !== (stale && Boolean(lastOkAt))) {
    dataStale = stale && Boolean(lastOkAt);
    syncDisabled();
  }
  const alert = connectionAlert(connectionProblem);
  if ($("error").textContent !== alert) $("error").textContent = alert;
  const age = $("stale");
  age.hidden = !(stale && lastOkAt);
  if (!age.hidden) age.textContent = `Showing data from ${new Date(lastOkAt).toLocaleTimeString()} (${span(Date.now() - lastOkAt)} ago).`;
}

/** Once a second: relative times and the stale banner catch up with the clock. */
function tick() {
  for (const t of document.querySelectorAll("time[data-at]")) {
    const text = timeText(Number(t.getAttribute("data-at")), t.getAttribute("data-fmt") ?? "ago");
    if (t.textContent !== text) t.textContent = text;
  }
  if (connectionProblem) showConnection();
}

function schedule() {
  clearTimeout(timer);
  if (document.hidden) return;
  timer = setTimeout(async () => {
    await refresh();
    schedule();
  }, last?.limits.refreshHintMs ?? DEFAULT_REFRESH_MS);
}

// ---- Changes ------------------------------------------------------------------------------------

/**
 * A message about an action, in its own place: "error" goes to the alert under the header,
 * anything else ("ok", "info", "warn") to the polite status region. Each clears after NOTICE_MS,
 * and a successful action clears the last error.
 */
function notice(text, kind = "ok") {
  const target = kind === "error" ? $("action-error") : $("status");
  if (kind !== "error" && kind !== "info") clearNotice("action-error");
  target.textContent = text;
  target.className = `banner notice ${kind === "error" ? "bad" : kind}`;
  clearTimeout(noticeTimers[target.id]);
  noticeTimers[target.id] = setTimeout(() => clearNotice(target.id), NOTICE_MS);
}

/** Empties a message area. It stays in the page (empty, so it takes no room) for screen readers to keep listening to. */
function clearNotice(id) {
  $(id).textContent = "";
}

/** Marks controls busy while an action is in flight; a row's button keeps the state across redraws. */
function setBusy(key, busy) {
  if (busy) inFlight.add(key);
  else inFlight.delete(key);
  const button = /** @type {HTMLButtonElement | null} */ (document.querySelector(`button[data-key="${CSS.escape(key)}"]`));
  if (!button) return;
  button.disabled = busy || dataStale;
  button.textContent = busy ? "Working…" : (button.dataset.text ?? "");
}

/** A form's controls off (and its button saying "Working…") while its action is in flight. Its button stays off while the data is stale. */
function setFormBusy(form, busy) {
  if (busy) busyForms.add(form.id);
  else busyForms.delete(form.id);
  for (const c of form.elements) c.disabled = busy;
  const button = form.querySelector("button[type=submit]");
  button.disabled = busy || dataStale;
  button.textContent = busy ? "Working…" : button.dataset.text;
}

/**
 * Turns the page's buttons (rows' and forms') off while the data is stale, and back on after,
 * except those whose action is still in flight. The one place that decides it with setBusy,
 * setFormBusy and rowButton, so a change finishing while stale doesn't turn its button back on.
 */
function syncDisabled() {
  for (const b of /** @type {NodeListOf<HTMLButtonElement>} */ (document.querySelectorAll("main button[data-key]")))
    b.disabled = inFlight.has(b.dataset.key) || dataStale;
  for (const form of /** @type {NodeListOf<HTMLFormElement>} */ (document.querySelectorAll("main form"))) {
    const submit = /** @type {HTMLButtonElement | null} */ (form.querySelector("button[type=submit]"));
    if (submit && !busyForms.has(form.id)) submit.disabled = dataStale;
  }
}

/**
 * Sends one change. Returns { ok, status, data }, with status 0 when the relay couldn't be reached.
 * A 401 goes back to the sign-in page and returns null: the page is leaving, so callers stop there.
 * `data` is the action's answer (AdminAnswers) when it worked, or { error } when it was refused.
 * @template {keyof AdminAnswers} K
 * @param {K} action
 * @param {Record<string, unknown>} body
 * @returns {Promise<{ ok: boolean, status: number, data: Partial<AdminAnswers[K]> & { error?: string } } | null>}
 */
async function send(action, body) {
  try {
    const res = await fetch(`/api/${action}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-relay-admin": "1" },
      body: JSON.stringify(body),
    });
    if (res.status === 401) {
      signedOut(true);
      return null;
    }
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, data };
  } catch {
    return { ok: false, status: 0, data: {} };
  }
}

/** The error for a change that didn't go through: the server's reason, or that it may have applied. */
function failed(what, answer) {
  if (answer.status === 0) notice(`Couldn't reach the relay to ${what}. The change may or may not have applied; check the table.`, "error");
  else notice(`Couldn't ${what}: ${answer.data.error || `the relay answered ${answer.status}`}.`, "error");
}

async function allow(form) {
  if (dataStale) return;
  const input = form.elements.user;
  const parsed = memberIdFrom(input.value);
  if (parsed.problem !== undefined) {
    notice(parsed.problem, "error");
    return input.focus();
  }
  const { id } = parsed;
  const known = last?.people.find((p) => p.user === id && !p.revokedButConnected);
  if (known?.paired && !window.confirm(`${nameOf(id)} is already paired; a new invite replaces their machine if they use it. Send anyway?`)) return;
  if (last?.invitesLocalOnly && !window.confirm(LOCAL_INVITE_CONFIRM)) return;
  setFormBusy(form, true);
  const answer = await send("allow", { user: id });
  setFormBusy(form, false);
  input.focus();
  if (!answer) return;
  if (!answer.ok) return failed(`allow ${id}`, answer);
  input.value = "";
  const d = answer.data;
  if (d.sent) {
    hideInvite();
    notice(`Invite sent to ${nameOf(id)}.`);
  } else showInvite(id, d);
  await refresh();
}

/**
 * The invite DM didn't go: says why and, when the relay gave it, the invite text to send by hand.
 * @param {string} id
 * @param {Partial<AdminAnswers["allow"]>} d
 */
function showInvite(id, d) {
  const box = $("invite-box");
  const why = d.error ? ` (Slack said: ${d.error})` : "";
  const parts = [el("p", { text: `${nameOf(id)} is allowed, but the invite DM didn't go through${why}.` })];
  if (d.text) {
    parts.push(
      el("p", { text: "Send them this message yourself. It's shown only here, once, and it works like a password until it's used." }),
      el("label", { for: "invite-text", text: "Invite message" }),
      el("textarea", { id: "invite-text", readonly: true, rows: 6, text: d.text }),
    );
  }
  const buttons = el("div", { class: "row" });
  if (d.text) buttons.append(el("button", { type: "button", text: "Copy", onclick: copyInvite }));
  buttons.append(el("button", { type: "button", text: "Done", onclick: hideInvite }));
  box.replaceChildren(...parts, buttons);
  box.hidden = false;
  notice(`${nameOf(id)} is allowed, but the invite wasn't sent.`, "warn");
  (box.querySelector("textarea") ?? box.querySelector("button"))?.focus();
}

function hideInvite() {
  $("invite-box").replaceChildren();
  $("invite-box").hidden = true;
}

async function copyInvite() {
  const text = /** @type {HTMLTextAreaElement} */ ($("invite-text"));
  try {
    await navigator.clipboard.writeText(text.value);
    notice("Copied the invite message.");
  } catch {
    // No clipboard access (plain http from another machine): select it for the admin to copy.
    text.focus();
    text.select();
    notice("Selected the invite message: copy it with Ctrl+C (⌘C on a Mac).", "info");
  }
}

/**
 * @param {Person} p
 * @param {HTMLElement} button
 */
async function revoke(p, button) {
  const name = nameOf(p.user);
  const live = p.connected ? p.live : p.staleRuns;
  const stops = live || p.held ? ` ${plural(live, "live request")} and ${plural(p.held, "waiting request")} stop.` : "";
  if (!window.confirm(`Revoke ${name} (${p.user})? Their pairing is removed and their worker disconnected now.${stops} They'd need a new invite to come back.`))
    return;
  const key = button.dataset.key;
  setBusy(key, true);
  const answer = await send("revoke", { user: p.user });
  setBusy(key, false);
  if (!answer) return;
  if (answer.ok) notice(`Revoked ${name}.`);
  else failed(`revoke ${name}`, answer);
  await refresh();
  restoreFocus(key, "people");
}

async function pause(form) {
  if (dataStale) return;
  const f = form.elements;
  const parsed = scopeFrom(f.scope.value);
  if (parsed.problem !== undefined) {
    notice(parsed.problem, "error");
    return f.scope.focus();
  }
  const { scope } = parsed;
  const place = scope === "all" ? "everywhere" : `in ${scope}`;
  if (!window.confirm(pauseQuestion(place))) return;
  setFormBusy(form, true);
  const answer = await send("pause", { scope, reason: f.reason.value.trim() });
  setFormBusy(form, false);
  f.scope.focus();
  if (!answer) return;
  if (!answer.ok) return failed(`pause ${place}`, answer);
  f.scope.value = "";
  f.reason.value = "";
  notice(answer.data.replaced ? `Updated the pause ${place}.` : `Paused ${place}.`);
  await refresh();
}

/**
 * @param {string} scope
 * @param {HTMLElement} button
 */
async function resume(scope, button) {
  const place = scope === "all" ? "everywhere" : `in ${scope}`;
  const key = button.dataset.key;
  setBusy(key, true);
  const answer = await send("resume", { scope });
  setBusy(key, false);
  if (!answer) return;
  if (answer.status === 404) notice(`It wasn't paused ${place}.`, "info");
  else if (!answer.ok) failed(`resume ${place}`, answer);
  else if (answer.data.stillPausedEverywhere) notice(`Resumed ${place}, but the pause on everywhere still refuses new requests there.`, "warn");
  else notice(`Resumed ${place}.`);
  await refresh();
  restoreFocus(key, "pauses");
}

/**
 * @param {Held} h
 * @param {HTMLElement} button
 */
async function drop(h, button) {
  const name = nameOf(h.owner);
  if (!window.confirm(`Drop this request from ${name}? They're told it wasn't delivered.`)) return;
  const key = button.dataset.key;
  setBusy(key, true);
  const answer = await send("drop", { owner: h.owner, id: h.id });
  setBusy(key, false);
  if (!answer) return;
  if (!answer.ok) failed(`drop ${name}'s request`, answer);
  else if (answer.data.told === false) notice("Dropped, but the sender couldn't be told.", "warn");
  else notice("Dropped.");
  await refresh();
  restoreFocus(key, "waiting");
}

/**
 * "Back up now", from the backup line or the attention item.
 * @param {HTMLElement} button
 */
async function backUp(button) {
  const key = button.dataset.key ?? "backup:settings";
  setBusy(key, true);
  const answer = await send("backup", {});
  setBusy(key, false);
  if (!answer) return;
  if (!answer.ok) failed("back up", answer);
  else notice(`Backed up to ${answer.data.file}. ${plural(answer.data.kept ?? 0, "backup")} kept.`);
  await refresh();
  // The attention item goes once the backup is fresh: focus then goes to the backup line's button.
  restoreFocus(find(document, `[data-key="${CSS.escape(key)}"]`) ? key : "backup:settings", "settings");
}

async function logout() {
  const button = /** @type {HTMLButtonElement} */ ($("logout"));
  button.disabled = true;
  try {
    const res = await fetch("/logout", { method: "POST", headers: { "Content-Type": "application/json", "x-relay-admin": "1" }, body: "{}" });
    if (res.ok) return window.location.replace("/");
    notice(`Couldn't sign out: the relay answered ${res.status}.`, "error");
  } catch {
    notice("Couldn't sign out: the relay didn't answer.", "error");
  }
  button.disabled = false;
}

/**
 * Boxes that scroll (data-region="<name>") become named regions a keyboard can focus and scroll.
 * Set here rather than in the HTML, whose linter refuses tabindex on a div or pre.
 */
function makeScrollable() {
  for (const box of /** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll("[data-region]"))) {
    box.setAttribute("role", "region");
    box.setAttribute("aria-label", box.dataset.region ?? "");
    box.tabIndex = 0;
  }
}

function start() {
  makeScrollable();
  for (const table of document.querySelectorAll("main table"))
    table.replaceChildren(el("tbody", {}, el("tr", {}, el("td", { class: "empty", text: "Loading…" }))));
  for (const button of /** @type {NodeListOf<HTMLButtonElement>} */ (document.querySelectorAll("form button[type=submit]")))
    button.dataset.text = button.textContent ?? "";
  $("allow-form").addEventListener("submit", (e) => {
    e.preventDefault();
    allow(e.currentTarget);
  });
  $("pause-form").addEventListener("submit", (e) => {
    e.preventDefault();
    pause(e.currentTarget);
  });
  $("logout").addEventListener("click", logout);
  $("live-only").addEventListener("change", () => last && drawRuns(last));
  // A state that arrived during a selection is drawn once the selection ends.
  document.addEventListener("selectionchange", () => pending && !selecting() && show(pending));
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) refresh();
    schedule();
  });
  setInterval(tick, 1000);
  refresh().then(schedule);
}

if (typeof document !== "undefined") {
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();
}
