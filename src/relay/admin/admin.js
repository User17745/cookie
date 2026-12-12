// The admin page's script: reads /api/state every few seconds and draws it. Text only ever goes in
// through textContent, never as HTML, since names and IDs come from workers and Slack.
//
// It's an ES module. The pure helpers at the top are exported so test/admin-page.test.ts can test
// them in Node; the page itself starts only where there's a document (see the end of the file), which
// test/admin-dom.test.ts uses to run it in happy-dom.
//
// Type-checked with JSDoc (tsconfig.admin.json, run by `pnpm typecheck`): the state and each
// action's answer have the server's own types, so a renamed field fails the check here.
//
// The page is one scroll in the order the admin asks (admin.html): Now (a verdict, "6 things need
// you", over a queue of faults, each with its fix or evidence), a rail beside it (what's in effect,
// the relay's state), People (a lane per person, holding their requests), History and Relay
// (backups, then quota, settings and log, folded). What's counted is needsYou; smaller things
// (smallerNotes) are marked on the person or the relay they're about. Section ids are a contract
// with the nav links, the queue's links and the tests.

/** @typedef {import("../admin.ts").AdminState} AdminState */
/** @typedef {import("../admin.ts").AdminAnswers} AdminAnswers */
/** @typedef {AdminState["people"][number]} Person */
/** @typedef {AdminState["held"][number]} Held */
/** A request sent to its connected worker and not acknowledged yet. @typedef {{ owner: string, id: string, sentAt: number }} Sent */
/** One request on a lane. @typedef {{ kind: "held", held: Held } | { kind: "sent", sent: Sent } | { kind: "run", run: Run } | { kind: "stopped", event: RelayEvent }} LaneRequest */
/** @typedef {AdminState["runs"][number]} Run */
/** @typedef {AdminState["events"][number]} RelayEvent */
/** @typedef {AdminState["audit"][number]} AuditRow */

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
/** How often the page reads the state while its tab is hidden (for the count in the tab's title). */
export const HIDDEN_REFRESH_MS = 60_000;
/** A re-pair onto a new machine this recent shows on the person's row. */
const MACHINE_CHANGED_MS = 7 * 24 * 3600_000;
/** The tab's title; a count of what needs attention goes in front of it. */
const TITLE = "Relay admin";
const ACTIVE = new Set(["queued", "running", "needs_input"]);
const MEMBER_ID = /^[UW][A-Z0-9]{6,}$/;
const SCOPE_ID = /^(?:[CGD][A-Z0-9]{6,}|all)$/;
/** A Slack ID as it appears in a Slack link's path. */
const ID_IN_LINK = /^[UWCGD][A-Z0-9]{6,}$/;
/** A plain release version, the only kind versionBehind compares. */
const PLAIN_VERSION = /^(\d+)\.(\d+)\.(\d+)$/;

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
  dropped_shutdown: ["Dropped: relay restarted", "bad"],
};

/** The audit log's actions, as the page says them. */
const AUDIT_ACTIONS = {
  allow: "Allowed",
  revoke: "Revoked",
  // Written when the invite is made, before the DM is tried: the DM's fate is in the action's answer.
  invite: "Invite created",
  invite_cancelled: "Invites cancelled",
  pause: "Paused",
  resume: "Resumed",
  drop: "Dropped a request",
  pair: "Paired a machine",
  unpair: "Unpaired",
  replaced: "Connection replaced",
  backup: "Backed up",
  logout_others: "Signed out other sessions",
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
 * @param {string} [length] how long, e.g. "for 1 h"; until resumed when left out
 */
export function pauseQuestion(place, length) {
  return `Pause new requests ${place}${length ? ` ${length}` : ""}? This stops new Slack requests only: the sender is told it wasn't passed on and to try again later. Work already running carries on, and so do stop, buttons and Jira/GitHub jobs.`;
}

/**
 * What unpairing does, as its confirm says it: with the machine go its live requests and the ones
 * waiting for it, whose senders aren't told (relay.ts unpair drops them as revoke does).
 * @param {string} name
 * @param {{ connected: boolean, live: number, staleRuns: number, held: number }} p
 */
export function unpairQuestion(name, p) {
  const live = p.connected ? p.live : p.staleRuns;
  const drops =
    live || p.held ? ` This also stops ${plural(live, "live request")} and drops ${plural(p.held, "waiting request")} (their senders aren't told).` : "";
  return `Unpair ${name}'s machine? Their worker is disconnected now and its key removed.${drops} They stay on the list: a new invite pairs a machine again.`;
}

/**
 * Drop's confirm. A request waiting here never reached the worker; one sent and not acknowledged
 * may have (relay.ts dropHeld), so its sender is told it may not have been delivered.
 * @param {string} name whose worker it's for
 * @param {boolean} sent
 */
export function dropQuestion(name, sent) {
  if (!sent) return `Drop this request from ${name}? They're told it wasn't delivered.`;
  return `Drop this request to ${name}'s worker? It was sent and not acknowledged, so it may already have reached the worker. Its sender is told it may not have been delivered.`;
}

// ---- Pure helpers (exported for the tests) ------------------------------------------------------

/**
 * The stop a brief track labels (see track): the first that's wrong or waiting (bad, warn, open),
 * else the furthest one reached (not "todo"), else the first.
 * @param {Array<{ kind: string }>} stops
 */
export function briefStop(stops) {
  const trouble = stops.findIndex((x) => x.kind === "bad" || x.kind === "warn" || x.kind === "open");
  if (trouble >= 0) return trouble;
  const reached = stops.map((x) => x.kind !== "todo").lastIndexOf(true);
  return Math.max(reached, 0);
}

/** The page's themes, in the order the theme button goes through them. "system" follows the OS. */
export const THEMES = /** @type {const} */ (["system", "light", "dark"]);
/** Where this browser keeps the chosen theme (login.js reads the same key). */
export const THEME_KEY = "relay-admin-theme";
/** @type {Record<(typeof THEMES)[number], string>} */
const THEME_NAMES = { system: "System", light: "Light", dark: "Dark" };

/**
 * The theme after `theme` (System, then Light, then Dark, then System again); anything unknown counts as System.
 * @param {string | null | undefined} theme
 * @returns {(typeof THEMES)[number]}
 */
export function nextTheme(theme) {
  const i = THEMES.indexOf(/** @type {any} */ (theme));
  return THEMES[(Math.max(i, 0) + 1) % THEMES.length];
}

/**
 * The link when it's a Slack permalink (https on slack.com or a subdomain), else null: only these
 * become "Open in Slack" links. The relay checks the same when it stores them (protocol.ts isSlackLink).
 * @param {string | null | undefined} link
 */
export function slackLink(link) {
  if (!link || link.length > 500 || !/^https:\/\/[^\s"<>]+$/.test(link)) return null;
  try {
    const u = new URL(link);
    const ok = u.protocol === "https:" && !u.username && !u.password && !u.port && (u.hostname === "slack.com" || u.hostname.endsWith(".slack.com"));
    return ok ? link : null;
  } catch {
    return null;
  }
}

/** "just now", "4 min ago", "3 h ago", "2 days ago"; "" when there's no time. */
export function ago(ms, now) {
  if (!ms) return "";
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return "just now";
  if (s < 90 * 60) return `${Math.round(s / 60)} min ago`;
  if (s < 36 * 3600) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} days ago`;
}

/** A length of time: "45 s", "1 min 20 s" (under 10 minutes), "12 min", "2 h 5 min", "20 h", "1 day" (exactly), "3 days". */
export function span(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  if (s < 600) return s % 60 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${s / 60} min`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min`;
  if (m === 1440) return "1 day";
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
 * Where an unpaired person's invite stands: "open" (with when it expires), "expired" (none is open,
 * and the audit log's latest invite for them is newer than any pairing or unpairing of theirs: it
 * expired unused), or "none" (no invite, or they paired or unpaired since it).
 */
export function inviteState(user, invites, audit) {
  const open = invites.find((i) => i.user === user);
  if (open) return { kind: "open", expiresAt: open.expiresAt };
  const latest = (actions) => Math.max(-Infinity, ...audit.filter((a) => a.target === user && actions.includes(a.action)).map((a) => a.at));
  const invited = latest(["invite"]);
  if (invited > -Infinity && invited > latest(["pair", "unpair", "invite_cancelled"])) return { kind: "expired" };
  return { kind: "none" };
}

/**
 * When this person last paired a new machine in place of the one paired before (a 'pair' audit row
 * that says so), within the last week; null when they didn't. Only re-pairs count: a 'replaced' row
 * is the same machine on a new connection, which ordinary network changes cause. It never reads or
 * returns the note itself, which holds the machine's address.
 * @param {string} user
 * @param {AuditRow[]} audit
 * @param {number} now
 * @returns {number | null}
 */
export function machineChangedAt(user, audit, now) {
  const row = audit.find((a) => a.target === user && a.action === "pair" && /replaced the machine paired before/.test(a.detail ?? ""));
  return row && now - row.at <= MACHINE_CHANGED_MS ? row.at : null;
}

/**
 * "behind" when the worker's version is older than the relay's, "newer" when it's newer, null when
 * they're the same or either isn't a plain x.y.z (a dev copy, "unknown").
 * @param {string | null | undefined} worker
 * @param {string | null | undefined} relay
 * @returns {"behind" | "newer" | null}
 */
export function versionBehind(worker, relay) {
  const a = PLAIN_VERSION.exec(worker ?? "");
  const b = PLAIN_VERSION.exec(relay ?? "");
  if (!a || !b) return null;
  for (let i = 1; i <= 3; i++) {
    const d = Number(a[i]) - Number(b[i]);
    if (d) return d < 0 ? "behind" : "newer";
  }
  return null;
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

/** The run a worker said a request started or joined ("accepted run=<id>"), or null. */
export function acceptedRun(detail) {
  return /^accepted run=(\S+)/.exec(detail ?? "")?.[1] ?? null;
}

/**
 * An event as the History list says it: [label, pill color, note]. The note is the part worth
 * reading next to the label ("" when there's none).
 * @param {Pick<RelayEvent, "kind" | "detail">} e
 * @returns {[string, string, string]}
 */
export function eventLabel(e) {
  const detail = e.detail ?? "";
  if (e.kind === "request") {
    const run = acceptedRun(detail);
    if (run) return ["Accepted by the worker", "ok", `run ${run}`];
    const [label, kind] = outcomeLabel(e.detail);
    return [label, kind, ""];
  }
  if (e.kind === "security") return ["Security", "bad", detail];
  if (e.kind === "rate_limit") return ["Slack 429", "warn", detail];
  if (e.kind === "relay") {
    const started = /^started version=(\S+)(?: commit=(\S+))?/.exec(detail);
    if (started) return ["Relay started", "", `v${started[1]}${started[2] ? ` (${started[2]})` : ""}`];
    if (detail === "slack_disconnected") return ["Slack socket dropped", "warn", ""];
    if (detail === "slack_reconnected") return ["Slack socket back", "ok", ""];
    return ["Relay", "", detail];
  }
  return [e.kind, "", detail];
}

/**
 * One History list from the events and the audit log, newest first. `group`: "requests" (request
 * outcomes), "admin" (audited changes) or "security" (security lines, Slack 429s, the relay's own
 * starts and socket drops). Each entry has its event or its audit row.
 * @param {Pick<AdminState, "events" | "audit">} s
 * @returns {Array<{ group: "requests" | "admin" | "security", at: number, event?: RelayEvent, audit?: AuditRow }>}
 */
export function historyEntries(s) {
  /** @type {Array<{ group: "requests" | "admin" | "security", at: number, event?: RelayEvent, audit?: AuditRow }>} */
  const all = [];
  for (const e of s.events) all.push({ group: e.kind === "request" ? "requests" : "security", at: e.at, event: e });
  for (const a of s.audit) all.push({ group: "admin", at: a.at, audit: a });
  return all.sort((a, b) => b.at - a.at);
}

/**
 * How far back each History group goes: the oldest entry's time, or null when it has none. The
 * events and the audit log are read with different limits, so each group reaches back its own way.
 */
export function historySince(entries) {
  /** @type {Record<string, number | null>} */
  const since = { requests: null, admin: null, security: null };
  for (const e of entries) if (since[e.group] === null || e.at < /** @type {number} */ (since[e.group])) since[e.group] = e.at;
  return since;
}

/**
 * A request's trail: the relay's steps for one request ID (oldest first) and the runs a worker said
 * it started or joined for it. Delivery and run are kept apart: a run is named only by an
 * "accepted run=" step, never guessed from times or channels.
 * @param {Pick<AdminState, "events">} s
 * @param {string} requestId
 */
export function requestTrail(s, requestId) {
  const steps = s.events.filter((e) => e.kind === "request" && e.requestId === requestId).sort((a, b) => a.at - b.at);
  const runIds = [...new Set(steps.map((e) => acceptedRun(e.detail)).filter((x) => x !== null))];
  return { steps, runIds };
}

/**
 * The request IDs whose delivery a worker said went into this run (its "accepted run=" steps), so
 * a run can open into what the relay did with the messages that reached it.
 * @param {Pick<AdminState, "events">} s
 * @param {Pick<Run, "owner" | "id">} run
 */
export function runRequests(s, run) {
  const ids = s.events.filter((e) => e.kind === "request" && e.user === run.owner && acceptedRun(e.detail) === run.id).map((e) => e.requestId);
  return [...new Set(ids.filter((x) => typeof x === "string"))];
}

/**
 * A channel as the page shows it: "DM with <name>" for a DM channel whose owner the relay knows
 * (state.dmUsers), "#name" for a channel a worker named with its requests (state.channelNames),
 * else its ID. The relay never looks channel names up itself.
 * @param {Pick<AdminState, "dmUsers" | "names"> & { channelNames?: AdminState["channelNames"] }} s
 * @param {string | null | undefined} channel
 */
export function channelText(s, channel) {
  if (!channel) return "–";
  const who = s.dmUsers?.[channel];
  if (who) return `DM with ${s.names[who] || who}`;
  const name = s.channelNames?.[channel];
  return name ? `#${name}` : channel;
}

/**
 * A Slack message link that opens its thread, not just the channel: Slack's app (on a phone
 * especially) shows a bare message link in the channel, scrolled to it. A link that already says
 * which thread, or isn't a message link, is returned as it is.
 * @param {string} link a Slack permalink (see slackLink)
 */
export function threadLink(link) {
  const m = /^(https:\/\/[^/?#]+\/archives\/([CGD][A-Z0-9]{6,})\/p(\d{10})(\d{6}))$/.exec(link);
  return m ? `${m[1]}?thread_ts=${m[3]}.${m[4]}&cid=${m[2]}` : link;
}

/** A row's id on the page: kind and parts, with anything but letters, digits, _ and - made _. */
export function rowId(kind, ...parts) {
  return `${kind}-${parts.join("-")}`.replace(/[^\w-]/g, "_");
}

/** A person's name, or their ID when the relay doesn't know it. */
/** @type {(s: AdminState, id: string) => string} */
const nameIn = (s, id) => s.names[id] || id;

/**
 * Text with times in it, as the page draws it: strings, and { at, fmt } for a time that keeps
 * itself up to date (see time(): "ago", "for" or "left"). Rules return these instead of elements,
 * so they stay plain data a test can read and the section cache can compare.
 * @typedef {Array<string | { at: number, fmt?: "ago" | "for" | "left" }>} Parts
 */

/**
 * Parts as plain text, against the clock `now` (for tests and the tab's title).
 * @param {Parts} parts
 * @param {number} now
 */
export function partsText(parts, now) {
  return parts
    .map((p) => {
      if (typeof p === "string") return p;
      if (p.fmt === "for") return span(now - p.at);
      if (p.fmt === "left") return p.at > now ? span(p.at - now) : "a moment";
      return ago(p.at, now);
    })
    .join("");
}

/** Request outcomes that mean the relay gave up on it: the request never reached a run. */
const STOPPED = new Set(["expired", "dropped_unacked", "dropped_by_admin", "dropped_revoked", "dropped_shutdown"]);

/**
 * When Slack's socket dropped, if the latest socket event the relay kept says it's down; else null.
 * @param {Pick<AdminState, "events">} s
 */
export function slackDownSince(s) {
  const socket = s.events
    .filter((e) => e.kind === "relay" && (e.detail === "slack_disconnected" || e.detail === "slack_reconnected"))
    .sort((a, b) => b.at - a.at)[0];
  return socket?.detail === "slack_disconnected" ? socket.at : null;
}

/**
 * The setting names (RELAY_PUBLIC_URL, …) a warning mentions, so its item can show just those rows.
 * @param {Pick<AdminState, "settings">} s
 * @param {string} text
 */
function settingsNamed(s, text) {
  return s.settings.map((x) => x.key).filter((key) => /^[A-Z][A-Z0-9_]+$/.test(key) && text.includes(key));
}

/**
 * What needs the admin: faults only they can fix or decide, most serious first. This is what the
 * heading counts and the tab's title shows. Faults with one cause are one item: an offline worker
 * carries the requests waiting for it and those on hold on its machine.
 *
 * Each item: `kind` (bad: urgent, warn: a warning), `key` (unique; focus follows it across
 * redraws), `title`, `text` (Parts), and any of:
 * - `next`: what to do, when the title and text don't say it;
 * - `clock`: a figure beside the title, { at, fmt, words } ("15 min down") or { figure, words };
 * - `show`: a link, { href, text, external? }: a row on the page, or a request's Slack thread;
 * - `evidence`: what it opens in place: "log" (the log's tail) or { settings: [names] };
 * - `act`: its button: "backup" (Back up now) or "close" (closes a revoked worker now: `user`);
 * - `docs`: true for the restore-docs link beside Back up now.
 *
 * What isn't counted (Slack throttling, a quota close to its limit, an unacknowledged request, a
 * new machine, a failed run, machines showing a pairing code) is in smallerNotes.
 * @param {AdminState} s
 */
export function needsYou(s) {
  /** @type {Array<{ kind: "bad" | "warn", key: string, title: string, text: Parts, next?: string, clock?: { at?: number, fmt?: "for" | "left", figure?: string, words: string }, show?: { href: string, text: string, external?: boolean }, evidence?: "log" | { settings: string[] }, act?: "backup" | "close", user?: string, docs?: boolean }>} */
  const items = [];
  const r = s.relay;
  const extra = r.slackConnectionsStatus === "extra";
  const another = `Slack reports ${r.slackConnections ?? "more"} connections for this app: another relay may be taking its messages. Stop the other relay.`;
  if (!r.checks.slack) {
    const since = slackDownSince(s);
    items.push({
      kind: "bad",
      key: "slack",
      title: "Slack is disconnected",
      text: [extra && !r.warning ? `No new requests come in. ${another}` : "No new requests come in. The relay's log says why."],
      clock: since ? { at: since, fmt: "for", words: "down" } : undefined,
      evidence: "log",
    });
  }
  if (!r.checks.db) items.push({ kind: "bad", key: "db", title: "The relay's database isn't answering", text: ["Its log says why."], evidence: "log" });
  if (r.warning) items.push({ kind: "bad", key: "connections", title: "The relay reports a problem", text: [r.warning], evidence: "log" });
  else if (extra && r.checks.slack) items.push({ kind: "bad", key: "connections", title: "Another relay may be running", text: [another], evidence: "log" });
  if (r.slackConnectionsStatus === "unknown")
    items.push({
      kind: "warn",
      key: "connections-unknown",
      title: "Slack didn't say how many connections this app has",
      text: ["So a second relay would go unnoticed."],
      evidence: "log",
    });
  for (const [i, w] of (s.settingsWarnings ?? []).entries())
    items.push({
      kind: "bad",
      key: `setting:${i}`,
      title: "A setting needs fixing",
      text: [w],
      next: "Change it in the relay's .env, then restart the relay.",
      evidence: { settings: settingsNamed(s, w) },
    });
  for (const p of s.people.filter((x) => x.revokedButConnected))
    items.push({
      kind: "bad",
      key: `revoked:${p.user}`,
      title: `${nameIn(s, p.user)}'s worker is still connected`,
      text: ["They aren't on the list. The relay closes the worker at its next check."],
      clock: { figure: span(s.limits.pingMs), words: "at most" },
      act: "close",
      user: p.user,
    });
  const b = backupState(s.backup, s.now);
  if (s.backup && (b?.problem || b?.stale)) {
    const since = s.backup.lastOkAt ? { at: s.backup.lastOkAt, fmt: /** @type {const} */ ("for"), words: "since the last one" } : undefined;
    items.push({
      kind: b.problem ? "bad" : "warn",
      key: "backup",
      title: b.problem ? "Backups are failing" : "The newest backup is out of date",
      text: b.problem ? (s.backup.lastErrorAt ? ["Last error ", { at: s.backup.lastErrorAt }, `: ${b.problem}.`] : [`Last error: ${b.problem}.`]) : [],
      next: backupNextStep(s.backup, s.now, s.canBackUp),
      clock: since,
      act: s.canBackUp ? "backup" : undefined,
      docs: true,
    });
  }
  // One item per worker that's offline with work behind it: requests waiting, or on hold on its
  // machine. A request waits only while its worker isn't connected; one that just connected gets it.
  const connected = new Set(s.people.filter((p) => p.connected && !p.revokedButConnected).map((p) => p.user));
  const offline = [
    ...new Set([
      ...s.held.map((h) => h.owner).filter((o) => !connected.has(o)),
      ...s.people.filter((p) => p.paired && !p.connected && p.staleRuns > 0).map((p) => p.user),
    ]),
  ];
  for (const owner of offline) {
    const p = s.people.find((x) => x.user === owner && !x.revokedButConnected);
    const held = s.held.filter((h) => h.owner === owner);
    const onHold = p?.staleRuns ?? 0;
    const name = nameIn(s, owner);
    const waiting = held.length ? `${plural(held.length, "request")} waiting for it` : "";
    const hold = onHold ? `${waiting ? `${onHold} more` : plural(onHold, "request")} on hold on its machine` : "";
    const firstDrop = held.length ? Math.min(...held.map((h) => h.at)) + s.limits.queueTtlMs : null;
    items.push({
      kind: "warn",
      key: `offline:${owner}`,
      title: `${name}'s worker is offline`,
      text: [
        `${[waiting, hold].filter(Boolean).join(", and ")}.`.replace(/^./, (c) => c.toUpperCase()),
        ...(p?.lastSeen ? [" Last seen ", { at: p.lastSeen }, p.closeReason ? `: ${p.closeReason}.` : "."] : []),
      ],
      clock: firstDrop
        ? { at: firstDrop, fmt: "left", words: "to the first drop" }
        : p?.lastSeen
          ? { at: p.lastSeen, fmt: "for", words: "offline" }
          : undefined,
      show: { href: `#${rowId("person", owner)}`, text: `Go to ${name}` },
    });
  }
  // A request can wait while its worker is connected (sending to it failed): it's dropped all the same.
  for (const owner of [...new Set(s.held.map((h) => h.owner).filter((o) => connected.has(o)))]) {
    const held = s.held.filter((h) => h.owner === owner);
    const name = nameIn(s, owner);
    items.push({
      kind: "warn",
      key: `waiting:${owner}`,
      title: `${plural(held.length, "request")} waiting for ${name}'s worker`,
      text: [
        `Their worker is connected but hasn't taken ${held.length === 1 ? "it" : "them"}. Each is dropped, and its sender told, if it's still waiting after ${span(s.limits.queueTtlMs)}.`,
      ],
      clock: { at: Math.min(...held.map((h) => h.at)) + s.limits.queueTtlMs, fmt: "left", words: "to the first drop" },
      show: { href: `#${rowId("person", owner)}`, text: `Go to ${name}` },
    });
  }
  // Only the admin's own: a teammate's request waiting for their reply is theirs to answer, and
  // with many people those would bury everything else (others' are a smaller thing on their lane).
  const mine = (/** @type {{ owner: string }} */ run) => normalizeSlackId(run.owner) === normalizeSlackId(r.adminId);
  for (const x of s.runs.filter((run) => run.status === "needs_input" && mine(run))) {
    // The next step is in the Slack thread: the link goes there when the worker gave it.
    const thread = slackLink(x.link);
    items.push({
      kind: "warn",
      key: `input:${x.owner}:${x.id}`,
      title: `${nameIn(s, x.owner)}'s request in ${channelText(s, x.channel)} needs input`,
      text: ["Waiting for a reply in its Slack thread."],
      // Since it started waiting: updatedAt moves on with a worker's bookkeeping (its PR checks).
      clock: { at: x.statusAt ?? x.updatedAt, fmt: "for", words: "waiting" },
      show: thread ? { href: threadLink(thread), text: "Open in Slack", external: true } : { href: `#${rowId("run", x.owner, x.id)}`, text: "Show" },
    });
  }
  if (s.invitesLocalOnly)
    items.push({
      kind: "warn",
      key: "invites",
      title: "Invites only work on this machine",
      text: ["RELAY_PUBLIC_URL is on this machine only, so a teammate's install won't reach the relay. Set it to the relay's public address."],
      evidence: { settings: ["RELAY_PUBLIC_URL"] },
    });
  // Urgent first, keeping the order above within each kind.
  return [...items.filter((i) => i.kind === "bad"), ...items.filter((i) => i.kind !== "bad")];
}

/**
 * A connected worker has had a request for stuckUnackedMs without acknowledging it. Then the lane
 * marks it and lists every request it hasn't acknowledged, each with Drop.
 * @param {Pick<AdminState, "now" | "limits">} s
 * @param {Person} p
 */
function stuckUnacked(s, p) {
  return Boolean(p.connected && p.oldestUnackedAt && s.now - p.oldestUnackedAt >= s.limits.stuckUnackedMs);
}

/**
 * Worth knowing, with nothing for the admin to decide: not counted in the heading or the tab's
 * title, each shown where it belongs, on its person's lane or in the rail's facts about the relay.
 * Each: `owner` (a member ID, or "relay"), `key` and `text` (Parts).
 * @param {AdminState} s
 */
export function smallerNotes(s) {
  /** @type {Array<{ owner: string, key: string, text: Parts }>} */
  const notes = [];
  for (const q of s.quota.paused)
    notes.push({
      owner: "relay",
      key: `quota:${q.client}`,
      text: [`Slack is throttling the relay's ${q.client}. They resume in `, { at: q.until, fmt: "left" }, "."],
    });
  for (const m of s.quota.methods.filter((x) => x.limit && x.lastMinute >= x.limit * s.limits.quotaWarnShare))
    notes.push({
      owner: "relay",
      key: `quota-near:${m.method}`,
      text: [`${m.method} made ${m.lastMinute} of about ${m.limit} calls Slack allows a minute: close to being throttled.`],
    });
  for (const p of s.people) {
    if (stuckUnacked(s, p) && p.oldestUnackedAt)
      notes.push({
        owner: p.user,
        key: `unacked:${p.user}`,
        text: [`${plural(p.unacked, "request")} not acknowledged, the oldest sent `, { at: p.oldestUnackedAt }],
      });
    const changedAt = p.revokedButConnected ? null : machineChangedAt(p.user, s.audit, s.now);
    if (changedAt) notes.push({ owner: p.user, key: `changed:${p.user}`, text: ["Machine changed ", { at: changedAt }] });
  }
  for (const x of s.runs)
    if (x.status === "failed" && s.now - x.updatedAt <= s.limits.failedRecentMs)
      notes.push({ owner: x.owner, key: `failed:${x.owner}:${x.id}`, text: [`${x.id} failed `, { at: x.updatedAt }] });
  // Someone else's request waiting for their reply (the admin's own are in needsYou).
  for (const x of s.runs)
    if (x.status === "needs_input" && normalizeSlackId(x.owner) !== normalizeSlackId(s.relay.adminId))
      notes.push({ owner: x.owner, key: `input:${x.owner}:${x.id}`, text: [`${x.id} waiting for a reply since `, { at: x.statusAt ?? x.updatedAt }] });
  return notes;
}

/**
 * The heading over the queue: what needs the admin, said in the past while the data is stale
 * (`staleAt`: when it was last read), so "Nothing needs you" never stands for a relay that isn't answering.
 * @param {number} n how many things need the admin
 * @param {string} [staleAt] the time of the last good read, e.g. "09:59:20", while stale
 */
export function verdictText(n, staleAt) {
  const things = n === 1 ? "1 thing" : `${n} things`;
  if (staleAt) return n ? `${things} needed you at ${staleAt}` : `Nothing needed you at ${staleAt}`;
  return n ? `${things} ${n === 1 ? "needs" : "need"} you` : "Nothing needs you";
}

/**
 * The line under the heading. With items: how many are urgent, and where the smaller things are
 * marked. Without: what "Nothing needs you" rests on.
 * @param {AdminState} s
 * @param {ReturnType<typeof needsYou>} items
 * @param {ReturnType<typeof smallerNotes>} notes
 */
export function verdictLine(s, items, notes) {
  const where = [...new Set(notes.map((x) => (x.owner === "relay" ? "the relay" : nameIn(s, x.owner))))];
  // Past three places a count, so the line stays short with many people.
  const list = where.length > 3 ? `${where.length} lanes` : where.length > 1 ? `${where.slice(0, -1).join(", ")} and ${where.at(-1)}` : where[0];
  const smaller = notes.length ? ` ${plural(notes.length, "smaller thing")} ${notes.length === 1 ? "isn't" : "aren't"} counted: marked on ${list}.` : "";
  if (items.length) {
    const urgent = items.filter((i) => i.kind === "bad").length;
    const warnings = items.length - urgent;
    const counts = [urgent ? `${urgent} urgent` : "", warnings ? plural(warnings, "warning") : ""].filter(Boolean).join(", ");
    return `${counts}.${smaller}`;
  }
  const w = workerCounts(s.people);
  const listed = s.people.filter((p) => !p.revokedButConnected && p.paired);
  const online = listed.filter((p) => p.connected).length;
  const workers = !listed.length
    ? "no worker is paired yet"
    : online === listed.length
      ? listed.length === 1
        ? "the paired worker is online"
        : `all ${listed.length} paired workers are online`
      : w.text;
  const live = s.runs.filter((x) => ACTIVE.has(x.status)).length;
  const b = s.backup;
  const backup = !b ? "" : !b.enabled ? " The daily backup is off." : b.lastOkAt ? ` The newest backup is ${span(s.now - b.lastOkAt)} old.` : " No backup yet.";
  return `Slack is connected, the database is answering and ${workers}. ${plural(live, "request")} ${live === 1 ? "is" : "are"} live.${backup}${smaller}`;
}

/**
 * The rail's facts about the relay, one per part of it, each linking to where it's shown in full:
 * `label`, `href`, `value` and its `kind` (ok, warn, bad or "" for neutral), and `more` (Parts).
 * @param {AdminState} s
 * @param {ReturnType<typeof smallerNotes>} notes
 */
export function relayFacts(s, notes) {
  const r = s.relay;
  const w = workerCounts(s.people);
  const listed = s.people.filter((p) => !p.revokedButConnected);
  const paired = listed.filter((p) => p.paired);
  const b = backupState(s.backup, s.now);
  const relayNotes = notes.filter((x) => x.owner === "relay");
  const share = (/** @type {{ lastMinute: number, limit?: number | null }} */ m) => (m.limit ? m.lastMinute / m.limit : 0);
  const busiest = [...s.quota.methods].filter((m) => m.limit).sort((x, y) => share(y) - share(x))[0];
  const ignored = s.settings.filter((x) => x.problem).length;
  /** @type {Array<{ label: string, href: string, value: string, kind: string, more: Parts[] }>} */
  return [
    {
      label: "Slack",
      href: "#log-section",
      value: r.checks.slack ? "Connected" : "Disconnected",
      kind: r.checks.slack ? "ok" : "bad",
      more:
        r.slackConnectionsStatus === "extra"
          ? [[`${r.slackConnections ?? "Extra"} connections reported`]]
          : r.slackConnectionsStatus === "unknown"
            ? [["Connection count unknown"]]
            : [],
    },
    { label: "Database", href: "#log-section", value: r.checks.db ? "Answering" : "Not answering", kind: r.checks.db ? "ok" : "bad", more: [] },
    {
      label: "Workers",
      href: "#people",
      value: paired.length ? `${paired.filter((p) => p.connected).length} of ${paired.length} online` : "None paired",
      kind: w.kind,
      more: [
        w.notPaired ? [`${w.notPaired} not paired yet`] : null,
        r.delivering ? [`${r.delivering} being delivered`] : null,
        r.pairingWaiting ? [`${plural(r.pairingWaiting, "machine")} showing a pairing code`] : null,
      ].filter((x) => x !== null),
    },
    {
      label: "Slack quota",
      href: "#quota",
      value: s.quota.paused.length ? "Throttled" : relayNotes.length ? "Close to its limit" : "Not throttled",
      kind: relayNotes.length ? "warn" : "ok",
      more: relayNotes.length
        ? relayNotes.map((x) => x.text)
        : busiest
          ? [[`Busiest: ${busiest.method}, ${busiest.lastMinute} of about ${busiest.limit}`]]
          : [["No calls in the last minute"]],
    },
    {
      label: "Settings",
      href: "#settings",
      value: s.settingsWarnings.length ? `${s.settingsWarnings.length} ${s.settingsWarnings.length === 1 ? "needs" : "need"} fixing` : "Read-only",
      kind: s.settingsWarnings.length ? "bad" : "",
      more: ignored ? [[`${plural(ignored, "value")} ignored`]] : [],
    },
    { label: "Relay log", href: "#log-section", value: plural(s.log.length, "line"), kind: "", more: [] },
    {
      label: "Backups",
      href: "#backup",
      value: !b ? "Not reported" : b.problem ? "Failing" : b.text,
      kind: b?.kind ?? "",
      more: s.backup?.lastOkAt ? [["Newest ", { at: s.backup.lastOkAt }]] : [],
    },
  ];
}

/**
 * A person's stages as stops on a line: allowed, invited, paired, online. `long` (their lane is
 * open) adds when each was reached. A revoked worker that's still connected draws its own line.
 * @param {AdminState} s
 * @param {Person} p
 * @param {boolean} long
 * @returns {Array<{ label: string, note?: Parts, kind: string }>}
 */
export function personStages(s, p, long) {
  if (p.revokedButConnected)
    return [
      { label: "Revoked", kind: "bad" },
      { label: "Invited", kind: "todo" },
      { label: "Paired", kind: "todo" },
      { label: "Still connected", kind: "bad" },
    ];
  const invite = inviteState(p.user, s.invites, s.audit);
  /** @type {(at: number | null | undefined) => Parts | undefined} */
  const when = (at) => (long && at ? [{ at }] : undefined);
  const invited = p.paired
    ? { label: "Invited", kind: "done" }
    : invite.kind === "open"
      ? { label: "Invited", kind: "open", note: long ? ["open, ", { at: invite.expiresAt, fmt: /** @type {const} */ ("left") }, " left"] : undefined }
      : invite.kind === "expired"
        ? { label: "Invite expired", kind: "bad" }
        : { label: "Invited", kind: "todo" };
  const online = p.connected
    ? { label: "Online", kind: "ok", note: long && p.since ? ["for ", { at: p.since, fmt: /** @type {const} */ ("for") }] : undefined }
    : p.paired && p.lastSeen !== null
      ? { label: "Offline", kind: "bad", note: long ? ["for ", { at: p.lastSeen, fmt: /** @type {const} */ ("for") }] : undefined }
      : { label: "Online", kind: "todo" };
  return [
    { label: "Allowed", kind: "done", note: when(p.addedAt) },
    invited,
    { label: "Paired", kind: p.paired ? "done" : "todo", note: when(p.pairedAt) },
    online,
  ];
}

/**
 * One sentence about a person's machine under their stages (Parts). `p` is null for someone off
 * the list whose requests are still reported.
 * @param {AdminState} s
 * @param {Person | null} p
 * @returns {Parts}
 */
export function personSentence(s, p) {
  if (!p) return ["Not on the list any more. Their requests show here until their worker stops reporting them."];
  if (p.revokedButConnected) return ["Not on the list. The relay closes this worker at its next check."];
  const drops = p.drops.count24h ? ` ${plural(p.drops.count24h, "drop")} in the last 24 h.` : "";
  if (p.connected) return ["Online since ", { at: /** @type {number} */ (p.since) }, `.${p.version ? ` Worker v${p.version}.` : ""}${drops}`];
  if (p.paired && p.lastSeen === null) return ["Paired, never connected."];
  if (p.paired) return ["Last seen ", { at: p.lastSeen ?? 0 }, p.closeReason ? `: ${p.closeReason}.` : ".", drops];
  const invite = inviteState(p.user, s.invites, s.audit);
  if (invite.kind === "open") return ["Their invite isn't used yet. It expires in ", { at: /** @type {number} */ (invite.expiresAt), fmt: "left" }, "."];
  if (invite.kind === "expired") return ["Their invite expired unused."];
  const cancelled = s.audit.find((a) => a.action === "invite_cancelled" && a.target === p.user);
  return cancelled ? ["Invites cancelled ", { at: cancelled.at }, ". None open now."] : ["No machine paired, and no invite open."];
}

/**
 * Whose lanes People draws: everyone the relay lists, then anyone with requests waiting or
 * reported who isn't listed (revoked since), so no request is left without a place.
 * @param {Pick<AdminState, "people" | "held" | "runs">} s
 */
export function laneOwners(s) {
  const listed = s.people.map((p) => p.user);
  const others = [...s.held.map((h) => h.owner), ...s.runs.map((x) => x.owner)].filter((o) => !listed.includes(o));
  return [...listed, ...new Set(others)];
}

/**
 * The requests on one person's lane, in order: those waiting for their worker, those sent to it
 * and not acknowledged (once the oldest is stuck, see stuckUnacked), then the runs it reported, then
 * (`all`) requests the relay gave up on. Shut (`all` false), a lane keeps to what's live or failed
 * lately; open, it shows everything the state has for them.
 * @param {AdminState} s
 * @param {string} owner
 * @param {boolean} all
 * @returns {LaneRequest[]}
 */
export function laneRequests(s, owner, all) {
  const recentFail = (/** @type {Run} */ x) => x.status === "failed" && s.now - x.updatedAt <= s.limits.failedRecentMs;
  const p = s.people.find((x) => x.user === owner);
  return [
    ...s.held.filter((h) => h.owner === owner).map((h) => ({ kind: /** @type {const} */ ("held"), held: h })),
    ...(p && stuckUnacked(s, p) ? p.unackedRequests.map((u) => ({ kind: /** @type {const} */ ("sent"), sent: { owner, ...u } })) : []),
    ...s.runs.filter((x) => x.owner === owner && (all || ACTIVE.has(x.status) || recentFail(x))).map((x) => ({ kind: /** @type {const} */ ("run"), run: x })),
    ...(all
      ? s.events
          .filter((e) => e.kind === "request" && e.user === owner && STOPPED.has(e.detail ?? ""))
          .map((e) => ({ kind: /** @type {const} */ ("stopped"), event: e }))
      : []),
  ];
}

/**
 * A request's route, as stops on a line: the Slack message, the relay, the worker, the run. Only
 * what the state vouches for is drawn: a run its worker named no delivery for draws just the
 * worker and the run, since the relay's part can't be joined to it (never guessed from times).
 * Each stop: `label`, `value`, `note` (Parts) and `kind`: done, ok, warn, bad or todo (not reached).
 * @param {AdminState} s
 * @param {LaneRequest} r
 */
export function requestRoute(s, r) {
  /** @type {Array<{ label: string, value: string, note?: Parts, kind: string }>} */
  const stops = [];
  const owner = r.kind === "held" ? r.held.owner : r.kind === "sent" ? r.sent.owner : r.kind === "run" ? r.run.owner : (r.event.user ?? "");
  const p = s.people.find((x) => x.user === owner && !x.revokedButConnected);
  const worker = p?.connected
    ? { label: "Worker", value: "Online", note: [`${nameIn(s, owner)}'s`], kind: "done" }
    : { label: "Worker", value: "Offline", note: p?.lastSeen ? ["last seen ", { at: p.lastSeen }] : [], kind: "bad" };
  if (r.kind === "held") {
    const h = r.held;
    const trigger = { dm: "DM", mention: "Mention", solo: "Own channel" }[h.trigger] || h.trigger;
    stops.push(
      { label: "Message", value: channelText(s, h.channel), note: [`${trigger}, ${plural(h.messages, "message")}`], kind: "done" },
      { label: "Relay", value: "Holding it", note: ["dropped in ", { at: h.at + s.limits.queueTtlMs, fmt: "left" }], kind: "warn" },
      worker,
      { label: "Run", value: "Not started", kind: "todo" },
    );
    return stops;
  }
  // Sent and not acknowledged: the state has no channel for it, and nothing about whether it got there.
  if (r.kind === "sent")
    return [
      { label: "Relay", value: "Sent, not acknowledged", note: ["sent ", { at: r.sent.sentAt }], kind: "warn" },
      // Only a connected worker has unacknowledged requests (a revoked one too, until it's closed).
      { label: "Worker", value: "Online", note: [`${nameIn(s, owner)}'s`], kind: "done" },
      { label: "Run", value: "Not known", kind: "todo" },
    ];
  if (r.kind === "stopped") {
    const e = r.event;
    stops.push(
      { label: "Message", value: channelText(s, e.channel), kind: "done" },
      { label: "Relay", value: outcomeLabel(e.detail)[0], note: [{ at: e.at }], kind: "bad" },
      { label: "Worker", value: "Never reached", kind: "todo" },
      { label: "Run", value: "Not started", kind: "todo" },
    );
    return stops;
  }
  const x = r.run;
  const [label, status] = STATUS[x.status] || [x.status, ""];
  const run = {
    label: "Run",
    value: x.heldAt ? "On hold" : label,
    note: [x.heldAt ? "worker offline since " : "changed ", { at: x.heldAt ?? x.updatedAt }, `, ${plural(x.turns, "turn")}`],
    kind: x.heldAt ? "warn" : status === "ok" ? "ok" : status || "done",
  };
  const ids = runRequests(s, x);
  if (!ids.length) return [worker, run];
  const steps = ids.flatMap((id) => requestTrail(s, id).steps);
  const delivered = steps.find((e) => e.detail === "delivered");
  const accepted = steps.find((e) => acceptedRun(e.detail) === x.id);
  stops.push(
    { label: "Message", value: channelText(s, x.channel), note: [x.source === "jira" ? "Jira" : "Slack"], kind: "done" },
    { label: "Relay", value: "Delivered", note: delivered ? [{ at: delivered.at }, `, as ${ids.join(", ")}`] : [`as ${ids.join(", ")}`], kind: "done" },
    { label: "Worker", value: "Accepted", note: accepted ? [{ at: accepted.at }] : [], kind: "done" },
    run,
  );
  return stops;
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
/** Which History groups show (the chips' state). */
const historyShown = { requests: true, admin: true, security: true };
/** Whose lane is open in the lane sheet (admin.html #lane-sheet), a member ID; null while it's shut. */
let sheetOwner = /** @type {string | null} */ (null);
/** The lane sheet's content as last drawn (see drawLaneSheet). */
let sheetDrawn = "";
/** Whether the lane sheet's "More" (their machine, what was recorded, their buttons) is open on a phone. */
let sheetMoreOpen = false;
/** What a row in the lane sheet is called: its page id with this in front, so no id is on the page twice. */
const SHEET = "sheet-";
/** Queue items whose evidence (the log's tail, the settings they name) is open, by item key. */
const openEvidence = new Set();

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
 * The page's icons: 24×24 line drawings from Lucide (https://lucide.dev, ISC licence, © Lucide
 * contributors), as [tag, attributes] lists so they're built with createElementNS, never parsed
 * from markup. An icon always sits beside its word or, icon-only, in a button that has an
 * aria-label and a title; it's hidden from screen readers.
 * @type {Record<string, Array<[string, Record<string, string>]>>}
 */
const ICONS = {
  external: [
    ["path", { d: "M15 3h6v6" }],
    ["path", { d: "M10 14 21 3" }],
    ["path", { d: "M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" }],
  ],
  arrow: [
    ["path", { d: "M5 12h14" }],
    ["path", { d: "m12 5 7 7-7 7" }],
  ],
  logout: [
    ["path", { d: "M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" }],
    ["path", { d: "m16 17 5-5-5-5" }],
    ["path", { d: "M21 12H9" }],
  ],
  // Other sessions signed out: a screen with a cross ("monitor-x").
  sessions: [
    ["path", { d: "m14.5 12.5-5-5" }],
    ["path", { d: "m9.5 12.5 5-5" }],
    ["rect", { x: "2", y: "3", width: "20", height: "14", rx: "2" }],
    ["path", { d: "M12 17v4" }],
    ["path", { d: "M8 21h8" }],
  ],
  pause: [
    ["rect", { x: "14", y: "4", width: "4", height: "16", rx: "1" }],
    ["rect", { x: "6", y: "4", width: "4", height: "16", rx: "1" }],
  ],
  play: [["path", { d: "M6 3v18l14-9z" }]],
  x: [
    ["path", { d: "M18 6 6 18" }],
    ["path", { d: "m6 6 12 12" }],
  ],
  trash: [
    ["path", { d: "M3 6h18" }],
    ["path", { d: "M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6" }],
    ["path", { d: "M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2" }],
  ],
  invite: [
    ["path", { d: "M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" }],
    ["circle", { cx: "9", cy: "7", r: "4" }],
    ["path", { d: "M19 8v6" }],
    ["path", { d: "M22 11h-6" }],
  ],
  revoke: [
    ["path", { d: "M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" }],
    ["circle", { cx: "9", cy: "7", r: "4" }],
    ["path", { d: "m17 8 5 5" }],
    ["path", { d: "m22 8-5 5" }],
  ],
  send: [
    ["path", { d: "M14.54 21.69a.5.5 0 0 0 .94-.03l6.5-19a.5.5 0 0 0-.64-.64l-19 6.5a.5.5 0 0 0-.02.94l7.93 3.18a2 2 0 0 1 1.11 1.11z" }],
    ["path", { d: "m21.85 2.15-10.94 10.94" }],
  ],
  unlink: [
    ["path", { d: "m18.84 12.25 1.72-1.71a5 5 0 0 0-.12-7.07 5 5 0 0 0-6.95 0l-1.72 1.71" }],
    ["path", { d: "m5.17 11.75-1.71 1.71a5 5 0 0 0 .12 7.07 5 5 0 0 0 6.95 0l1.71-1.71" }],
    ["path", { d: "M8 2v3" }],
    ["path", { d: "M2 8h3" }],
    ["path", { d: "M16 19v3" }],
    ["path", { d: "M19 16h3" }],
  ],
  backup: [
    ["path", { d: "M12 2v8" }],
    ["path", { d: "m16 6-4 4-4-4" }],
    ["rect", { x: "2", y: "14", width: "20", height: "8", rx: "2" }],
    ["path", { d: "M6 18h.01" }],
    ["path", { d: "M10 18h.01" }],
  ],
  log: [
    ["path", { d: "M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" }],
    ["path", { d: "M14 2v4a2 2 0 0 0 2 2h4" }],
    ["path", { d: "M16 13H8" }],
    ["path", { d: "M16 17H8" }],
    ["path", { d: "M10 9H8" }],
  ],
  settings: [
    ["path", { d: "M21 4h-7" }],
    ["path", { d: "M10 4H3" }],
    ["path", { d: "M21 12h-9" }],
    ["path", { d: "M8 12H3" }],
    ["path", { d: "M21 20h-5" }],
    ["path", { d: "M12 20H3" }],
    ["path", { d: "M14 2v4" }],
    ["path", { d: "M8 10v4" }],
    ["path", { d: "M16 18v4" }],
  ],
  power: [
    ["path", { d: "M18.36 6.64A9 9 0 0 1 20.77 15" }],
    ["path", { d: "M6.16 6.16a9 9 0 1 0 12.68 12.68" }],
    ["path", { d: "M12 2v4" }],
    ["path", { d: "m2 2 20 20" }],
  ],
  copy: [
    ["rect", { x: "8", y: "8", width: "14", height: "14", rx: "2" }],
    ["path", { d: "M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" }],
  ],
  // The theme button: the OS's setting (sun-moon), light, dark.
  system: [
    ["path", { d: "M12 8a2.83 2.83 0 0 0 4 4 4 4 0 1 1-4-4" }],
    ["path", { d: "M12 2v2" }],
    ["path", { d: "M12 20v2" }],
    ["path", { d: "m4.9 4.9 1.4 1.4" }],
    ["path", { d: "m17.7 17.7 1.4 1.4" }],
    ["path", { d: "M2 12h2" }],
    ["path", { d: "M20 12h2" }],
    ["path", { d: "m6.3 17.7-1.4 1.4" }],
    ["path", { d: "m19.1 4.9-1.4 1.4" }],
  ],
  light: [
    ["circle", { cx: "12", cy: "12", r: "4" }],
    ["path", { d: "M12 2v2" }],
    ["path", { d: "M12 20v2" }],
    ["path", { d: "m4.93 4.93 1.41 1.41" }],
    ["path", { d: "m17.66 17.66 1.41 1.41" }],
    ["path", { d: "M2 12h2" }],
    ["path", { d: "M20 12h2" }],
    ["path", { d: "m6.34 17.66-1.41 1.41" }],
    ["path", { d: "m19.07 4.93-1.41 1.41" }],
  ],
  dark: [["path", { d: "M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z" }]],
  // History's filter: three lines, shorter each ("list-filter").
  filter: [
    ["path", { d: "M3 6h18" }],
    ["path", { d: "M7 12h10" }],
    ["path", { d: "M10 18h4" }],
  ],
  urgent: [
    ["path", { d: "M12 16h.01" }],
    ["path", { d: "M12 8v4" }],
    [
      "path",
      {
        d: "M15.31 2a2 2 0 0 1 1.42.59l4.68 4.68A2 2 0 0 1 22 8.69v6.62a2 2 0 0 1-.59 1.42l-4.68 4.68a2 2 0 0 1-1.42.59H8.69a2 2 0 0 1-1.42-.59l-4.68-4.68A2 2 0 0 1 2 15.31V8.69a2 2 0 0 1 .59-1.42l4.68-4.68A2 2 0 0 1 8.69 2z",
      },
    ],
  ],
  warning: [
    ["path", { d: "m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3" }],
    ["path", { d: "M12 9v4" }],
    ["path", { d: "M12 17h.01" }],
  ],
};

const SVG = "http://www.w3.org/2000/svg";

/**
 * An icon by name (see ICONS), hidden from screen readers. Its size and colour come from the CSS
 * (.icon: 1em, currentColor), so it matches the text beside it.
 * @param {keyof typeof ICONS} name
 */
function icon(name) {
  const svg = document.createElementNS(SVG, "svg");
  for (const [k, v] of Object.entries({ class: "icon", viewBox: "0 0 24 24", "aria-hidden": "true", focusable: "false" })) svg.setAttribute(k, v);
  for (const [tag, attrs] of ICONS[name] ?? []) {
    const part = document.createElementNS(SVG, tag);
    for (const [k, v] of Object.entries(attrs)) part.setAttribute(k, v);
    svg.append(part);
  }
  return svg;
}

/**
 * A control's contents: its icon, then its word in a .label (which a narrow screen may hide, the
 * control keeping its aria-label). Without an icon, just the word.
 * @param {keyof typeof ICONS | undefined} name
 * @param {string} text
 */
const iconAndLabel = (name, text) => (name ? [icon(name), el("span", { class: "label", text })] : [text]);

/**
 * Sets a control's word, keeping its icon: the .label's text when it has one, else its own.
 * @param {HTMLElement} control
 * @param {string} text
 */
function setLabel(control, text) {
  const label = control.querySelector(".label");
  if (label) label.textContent = text;
  else control.textContent = text;
}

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

/** A channel cell: "DM with <name>" or "#name" when known (its ID under it), else the ID. */
function channel(id) {
  if (!last || !id) return id ?? "–";
  const text = channelText(last, id);
  return text === id ? el("span", { class: "id", text: id }) : el("span", { class: "who" }, el("span", { text }), el("span", { class: "id muted", text: id }));
}

/**
 * A row's button. `key` names it across redraws (focus and in-flight state follow the key). `icon`
 * goes before its word (see ICONS). `iconOnly`: just the icon, its word shown on hover and focus
 * (data-tip, see setupTips) and said by its aria-label.
 * @param {{ key: string, text: string, label: string, icon?: keyof typeof ICONS, iconOnly?: boolean, danger?: boolean, onclick: (e: MouseEvent) => void }} b
 */
function rowButton({ key, text, label, icon: name, iconOnly, danger, onclick }) {
  const busy = inFlight.has(key);
  return el(
    "button",
    {
      type: "button",
      class: [danger ? "danger" : "", iconOnly ? "icon-only" : ""].join(" ").trim() || undefined,
      "data-key": key,
      "data-text": text,
      // Its word as a tooltip whenever only its icon shows (always, or on a phone: see setupTips).
      "data-tip": text,
      "aria-label": label,
      "aria-busy": busy ? "true" : undefined,
      disabled: busy || dataStale,
      onclick,
    },
    iconAndLabel(name, busy ? "Working…" : text),
  );
}

/**
 * "Back up now", on the backup line ("line") or the failing-backups item ("attention").
 * @param {"line" | "attention"} where
 */
const backupButton = (where) =>
  rowButton({
    key: `backup:${where}`,
    text: "Back up now",
    label: "Back up now",
    icon: "backup",
    iconOnly: true,
    onclick: (e) => backUp(/** @type {HTMLElement} */ (e.currentTarget)),
  });

/**
 * A link that reads as an icon button: its word on hover and focus (data-tip) and as its name.
 * @param {{ href: string, icon: keyof typeof ICONS, text: string, key: string, external?: boolean }} l
 */
function iconLink({ href, icon: name, text, key, external }) {
  const out = external ? { target: "_blank", rel: "noopener noreferrer" } : {};
  return el("a", { class: "button-link icon-only", href, "data-key": key, "aria-label": text, "data-tip": text, ...out }, iconAndLabel(name, text));
}

/**
 * Fills a table: a header row, then rows, or just one short "empty" line. A row is an array of
 * cells, or { id, cells } to give it an id a "Show" link can land on. A header { hidden } is for
 * screen readers only. Each cell carries its column's name (data-label), which a table with class
 * "cards" shows on a phone, where its rows become cards; such a table also gets explicit roles,
 * since a table restyled as blocks loses them in some browsers.
 */
function fill(table, headers, rows, empty) {
  if (!rows.length) {
    table.replaceChildren(el("tbody", {}, el("tr", {}, el("td", { class: "empty", text: empty }))));
    return;
  }
  const cards = table.classList.contains("cards");
  const role = (r) => (cards ? r : undefined);
  const labels = headers.map((h) => (typeof h === "string" ? h : h.hidden));
  const head = headers.map((h) =>
    typeof h === "string"
      ? el("th", { scope: "col", role: role("columnheader"), text: h })
      : el("th", { scope: "col", role: role("columnheader") }, el("span", { class: "vh", text: h.hidden })),
  );
  if (cards) table.setAttribute("role", "table");
  table.replaceChildren(el("thead", { role: role("rowgroup") }, el("tr", { role: role("row") }, head)));
  const body = el("tbody", { role: role("rowgroup") });
  for (const row of rows) {
    const { id, cells } = Array.isArray(row) ? { id: undefined, cells: row } : row;
    body.append(
      el(
        "tr",
        { id, role: role("row") },
        cells.map((c, i) => {
          const td = c instanceof HTMLElement && c.tagName === "TD" ? c : el("td", {}, c);
          td.setAttribute("data-label", labels[i] ?? "");
          if (cards) td.setAttribute("role", "cell");
          return td;
        }),
      ),
    );
  }
  table.append(body);
}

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
 * Where focus goes after a row's action (Drop, Revoke, Unpair, Cancel invite, Resume) by data-key:
 * the same control when it's still there; else another action in the same row (the key's part
 * after the first ":", e.g. Send new invite once Unpair has gone from that person's lane, never
 * the lane's own open/shut toggle, whose key starts "toggle-"); else, the row having gone, as
 * focusAfterRedraw picks (the next Drop). Null when there's none.
 * @param {string} key
 * @param {string[]} before the section's keys before the action
 * @param {string[]} after the section's keys now
 */
export function focusAfterAction(key, before, after) {
  if (after.includes(key)) return key;
  const row = (k) => k.slice(k.indexOf(":") + 1);
  return after.find((k) => !k.startsWith("toggle-") && row(k) === row(key)) ?? focusAfterRedraw(key, before, after);
}

/** A section's heading (h2 for the page's parts and the rail, h3 for the Relay part's own sections). */
const heading = (root) => find(root, "h2, h3");

/**
 * Opens what a link to `#id` points into: the folded <details> around it, the one a folded
 * section (Slack quota, Settings, Relay log) starts with, or the person's lane a request is in,
 * so a link never lands on something closed.
 * @param {string} id
 */
function reveal(id) {
  let target = id ? document.getElementById(id) : null;
  if (!target && openLaneFor(id)) {
    target = document.getElementById(SHEET + id);
    target?.scrollIntoView?.({ block: "nearest" });
    return;
  }
  if (!target) return;
  const around = target.closest("details");
  if (around) /** @type {HTMLDetailsElement} */ (around).open = true;
  const fold = target.querySelector(":scope > details.fold");
  if (fold) /** @type {HTMLDetailsElement} */ (fold).open = true;
  markNav(target);
}

/**
 * A link to a run's row (History's "Worker run") that the page's lane leaves out (it shows only
 * live and just-failed requests): opens that person's lane sheet, where every request is. False
 * when `id` isn't a run the last state has.
 * @param {string} id
 */
function openLaneFor(id) {
  if (!last || !id.startsWith("run-")) return false;
  const run = last.runs.find((x) => rowId("run", x.owner, x.id) === id);
  if (!run) return false;
  openLaneSheet(run.owner);
  return true;
}

/**
 * Marks the nav link of the part (Now, People, History, Relay) that `target` is in with
 * aria-current, so the bar says where a link went.
 * @param {Element} target
 */
function markNav(target) {
  const part = target.closest("#now, #people, #history, #relay");
  if (!part) return;
  for (const a of document.querySelectorAll("nav.tabs a")) {
    if (a.getAttribute("href") === `#${part.id}`) a.setAttribute("aria-current", "location");
    else a.removeAttribute("aria-current");
  }
  // The rail marks its fact for the section in view too (Workers for People, Backups, …).
  const sub = target.closest(RAIL_SECTIONS.map((id) => `#${id}`).join(", "));
  // And the tick marks: the Relay part's own section when it's one, else the part.
  // The Relay heading itself has no tick of its own: its first section's (Slack quota) stands for it.
  const tick = `#${sub && sub.id !== "people" ? sub.id : part.id === "relay" ? "quota" : part.id}`;
  for (const a of document.querySelectorAll("#ticks a")) {
    if (a.getAttribute("href") === tick) a.setAttribute("aria-current", "location");
    else a.removeAttribute("aria-current");
  }
  for (const a of document.querySelectorAll(".facts a[data-nav]")) {
    if (sub && a.getAttribute("href") === `#${sub.id}`) a.setAttribute("aria-current", "location");
    else a.removeAttribute("aria-current");
  }
}

/** The sections a rail fact stands for (its link has data-nav), in page order. */
const RAIL_SECTIONS = ["people", "quota", "settings", "log-section", "backup"];
/** Which fact is a section's own, when several link there (Slack and Database link to the log too). */
const RAIL_NAV = { "#people": "Workers", "#backup": "Backups", "#quota": "Slack quota", "#settings": "Settings", "#log-section": "Relay log" };

/**
 * Keeps the nav's aria-current on the part of the page in view while you scroll: the last part
 * whose top has passed under the sticky bar, or the last part once the page can't scroll further
 * (Relay, folded, may never reach the top). After a link to a part (a nav click, a hash on load)
 * the mark stays on that part, whatever the jump leaves in view, until you scroll yourself.
 */
function markNavOnScroll() {
  const parts = ["now", "people", "history", "relay", "quota", "settings", "log-section", "backup"].map((id) => $(id));
  let followLink = Boolean(location.hash);
  let queued = false;
  const update = () => {
    queued = false;
    if (followLink) return;
    const page = document.documentElement;
    const atBottom = window.innerHeight + window.scrollY >= page.scrollHeight - 2;
    // Under the sticky bar (its height is --bar-h, see trackBarHeight), with a little room.
    const bar = Number.parseInt(getComputedStyle(page).getPropertyValue("--bar-h"), 10) || 100;
    const passed = parts.filter((p) => p.getBoundingClientRect().top <= bar + 24);
    markNav(atBottom ? parts[parts.length - 1] : (passed[passed.length - 1] ?? parts[0]));
  };
  const follow = () => {
    followLink = true;
  };
  // A click on a link to where the address already points scrolls without a hashchange.
  document.addEventListener("click", (e) => {
    if (/** @type {HTMLElement} */ (e.target).closest?.("a[href^='#']")) follow();
  });
  window.addEventListener("hashchange", follow);
  for (const input of ["wheel", "touchmove", "keydown", "pointerdown"]) {
    window.addEventListener(
      input,
      () => {
        followLink = false;
      },
      { passive: true },
    );
  }
  window.addEventListener(
    "scroll",
    () => {
      if (queued) return;
      queued = true;
      requestAnimationFrame(update);
    },
    { passive: true },
  );
}

/**
 * Draws one section when its data changed, keeping keyboard focus in it when it's rebuilt under
 * it (see focusAfterAction). With nothing left to focus, the section's heading (tabindex="-1" in
 * admin.html, so it can take focus without being in the tab order) takes it (see fallbackHeading).
 */
function section(name, data, draw) {
  if (!changed(drawn, name, data)) return;
  const root = $(name);
  const active = document.activeElement;
  const key = active instanceof HTMLElement && root.contains(active) ? active.dataset.key : undefined;
  const before = key ? keysIn(root) : [];
  draw();
  if (!key) return;
  const next = focusAfterAction(key, before, keysIn(root));
  if (next) return find(root, `[data-key="${CSS.escape(next)}"]`)?.focus();
  fallbackHeading(root)?.focus();
}

/**
 * After a row's action and the refresh that follows. The pressed button was disabled while the
 * action ran, so focus fell to the page itself (or stayed on a control that's gone or off). It goes
 * to the control focusAfterAction picks from the section's keys before the action (`before`) and
 * now, else to the section's heading (see fallbackHeading). Focus somewhere else is left alone.
 * @param {string} key
 * @param {string} sectionId
 * @param {string[]} [before]
 */
function restoreFocus(key, sectionId, before = []) {
  const active = document.activeElement;
  const lost = !active || active === document.body || !active.isConnected || (active instanceof HTMLButtonElement && active.disabled);
  if (!lost) return;
  const root = $(sectionId);
  const same = find(document, `[data-key="${CSS.escape(key)}"]`);
  const next = same ? null : focusAfterAction(key, before, keysIn(root));
  (same ?? (next ? find(root, `[data-key="${CSS.escape(next)}"]`) : null) ?? fallbackHeading(root))?.focus();
}

/** The data-keys of a section's controls, in page order. */
function keysIn(root) {
  return [...root.querySelectorAll("[data-key]")].map((n) => n.getAttribute("data-key") ?? "");
}

/**
 * The heading focus falls back to: the section's own, or, when the section is hidden, the heading
 * of the part it's in, which can take focus.
 * @param {HTMLElement} root
 */
function fallbackHeading(root) {
  const hidden = root.closest("[hidden]");
  if (!hidden) return heading(root);
  const part = hidden.parentElement?.closest("section");
  return part ? heading(part) : null;
}

/**
 * The drawn section a control is in (the queue's "now", a lane's "people", "in-effect", "backup"):
 * where its action puts focus back after the refresh.
 * @param {HTMLElement} control
 */
const sectionOf = (control) => control.closest("section[id]")?.id ?? "people";

/**
 * A button that only opens or shuts something on the page (a lane, a request's route, a queue
 * item's evidence). Its data-key starts "toggle-" (see focusAfterAction) and it carries
 * data-show, so it stays usable while the data is stale (see syncDisabled).
 * @param {{ key: string, text: string, open: boolean, label?: string, cls?: string, icon?: keyof typeof ICONS, iconOnly?: boolean, onclick: () => void }} t
 */
function toggleButton({ key, text, open, label, cls, icon: name, iconOnly, onclick }) {
  return el(
    "button",
    {
      type: "button",
      class: `${cls ?? "show"}${iconOnly ? " icon-only" : ""}`,
      "data-key": `toggle-${key}`,
      "data-show": "",
      "data-tip": iconOnly ? text : undefined,
      "aria-expanded": String(open),
      "aria-label": label ?? (iconOnly ? text : undefined),
      onclick,
    },
    iconAndLabel(name, text),
  );
}

/**
 * Opens `key` in `set` when it's shut, shuts it when it's open, and draws the page again (only
 * the section whose open state changed is rebuilt: the open sets are part of its data).
 * @param {Set<string>} set
 * @param {string} key
 */
function flip(set, key) {
  if (set.has(key)) set.delete(key);
  else set.add(key);
  if (last) draw(last);
}

// ---- Sections -----------------------------------------------------------------------------------

/**
 * Text with times (Parts) as nodes: strings stay text, times become <time>s that keep up to date.
 * @param {Parts} list
 */
const parts = (list) => list.map((p) => (typeof p === "string" ? p : time(p.at, p.fmt)));

/**
 * A state in words with a shape before it: round (fine or neutral), a square (urgent), a diamond
 * (a warning). The shape is hidden from screen readers; the word says it.
 * @param {string} text
 * @param {string} [kind] ok, warn, bad, or "" for neutral
 */
const stateWord = (text, kind = "") => el("span", { class: `state ${kind}`.trim() }, el("span", { class: "shape", "aria-hidden": "true" }), text);

/**
 * Stops on a line, the one drawing a person's stages (allowed, invited, paired, online) and a
 * request's route (message, relay, worker, run) share. An ordered list, so a screen reader reads
 * the stops in order; "not yet" is said for a stop not reached.
 *
 * `brief` (a shut lane, one under another): only the stop that matters is labelled on screen (one
 * that's wrong or waiting, else the furthest reached), so each lane doesn't repeat "Allowed,
 * Invited, Paired, Online". The others keep their label for screen readers and as a tooltip.
 * @param {Array<{ label: string, value?: string, note?: Parts, kind: string }>} stops
 * @param {string} name what the line is, for screen readers
 * @param {{ brief?: boolean }} [opts]
 */
function track(stops, name, { brief = false } = {}) {
  const key = briefStop(stops);
  return el(
    "ol",
    { class: "track", "aria-label": name },
    stops.map((stop, i) =>
      el(
        "li",
        { class: `stop ${stop.kind}`, title: brief && i !== key ? stop.label : undefined },
        el("span", { class: "dot", "aria-hidden": "true" }),
        el("span", { class: brief && i !== key ? "stop-label vh" : "stop-label", text: stop.label }),
        stop.value ? el("strong", { class: "stop-value", text: stop.value }) : null,
        stop.note?.length ? el("span", { class: "stop-note" }, parts(stop.note)) : null,
        stop.kind === "todo" && !stop.value ? el("span", { class: "vh", text: " (not yet)" }) : null,
      ),
    ),
  );
}

/**
 * The bar: version and uptime. Changes to Slack, the database and the workers are announced once,
 * through their own hidden status region, so they never replace an action's result or move the page.
 * @param {AdminState} s
 */
function drawHeader(s) {
  const r = s.relay;
  section("top", { version: [r.version, r.commit, r.protocol.speaks, r.startedAt] }, () => {
    $("version").replaceChildren(`v${r.version}${r.commit ? ` (${r.commit})` : ""} · protocol ${r.protocol.speaks} · up `, time(r.startedAt, "for"));
  });
  const now = [r.checks.slack ? "Slack connected" : "Slack disconnected", r.checks.db ? "Database OK" : "Database error", workerCounts(s.people).text];
  const was = lastHealth;
  if (was) {
    const news = now.filter((fact, i) => fact !== was[i]);
    if (news.length) $("health-news").textContent = `${news.join(". ")}.`;
  }
  lastHealth = now;
}

/**
 * "N sessions signed in" with "Sign out other sessions", when there's more than this one.
 * @param {AdminState} s
 */
function drawSessions(s) {
  const others = s.sessions > 1;
  const label = $("sessions");
  label.hidden = !others;
  const text = others ? `${s.sessions} sessions signed in` : "";
  if (label.textContent !== text) label.textContent = text;
  $("logout-others").hidden = !others;
}

/**
 * The heading over the queue and the line under it. Outside the section cache: it's cheap, and it
 * turns to the past tense while the relay doesn't answer (showConnection draws it then too).
 * @param {AdminState} s
 */
function drawVerdict(s) {
  const items = needsYou(s);
  const notes = smallerNotes(s);
  const verdict = $("verdict");
  const staleAt = dataStale ? new Date(lastOkAt).toLocaleTimeString() : undefined;
  verdict.replaceChildren(verdictText(items.length, staleAt));
  // A pause is the admin's own doing, so it isn't counted, but "Nothing needs you" never hides it.
  if (!items.length && s.pauses.length)
    verdict.append(el("span", { class: "aside", text: `${plural(s.pauses.length, "pause")} ${s.pauses.length === 1 ? "is" : "are"} on` }));
  verdict.classList.toggle("calm", !items.length);
  const line = verdictLine(s, items, notes);
  if ($("verdict-sub").textContent !== line) $("verdict-sub").textContent = line;
  document.title = items.length && !dataStale ? `(${items.length}) ${TITLE}` : TITLE;
}

/**
 * The queue: one row per thing that needs the admin, with its button, its link, or the evidence
 * it opens in place (the log's tail, the settings it names).
 * @param {AdminState} s
 * @param {ReturnType<typeof needsYou>} items
 */
function drawQueue(s, items) {
  const open = items.filter((i) => i.evidence && openEvidence.has(i.key)).map((i) => i.key);
  const wantsLog = items.some((i) => i.evidence === "log" && open.includes(i.key));
  const data = {
    items,
    open,
    log: wantsLog ? [s.log.slice(-6), s.log.length] : null,
    settings: open.length ? [s.settings, s.restartCommand] : null,
    canBackUp: s.canBackUp,
    docs: s.restoreDocsUrl,
  };
  section("now", data, () => {
    $("queue").hidden = !items.length;
    $("queue").replaceChildren(...items.map((item) => queueItem(s, item, open.includes(item.key))));
  });
}

/**
 * @param {AdminState} s
 * @param {ReturnType<typeof needsYou>[number]} item
 * @param {boolean} isOpen its evidence is open
 */
function queueItem(s, item, isOpen) {
  const evidenceId = rowId("evidence", item.key);
  const c = item.clock;
  return el(
    "li",
    { class: `item ${item.kind}`, id: rowId("item", item.key) },
    // The level as an icon beside the title; its word is for screen readers (the line over the queue counts them).
    el(
      "div",
      { class: `level ${item.kind}` },
      icon(item.kind === "bad" ? "urgent" : "warning"),
      el("span", { class: "vh", text: item.kind === "bad" ? "Urgent: " : "Warning: " }),
    ),
    el(
      "div",
      { class: "what" },
      el("h3", { text: item.title }),
      item.text.length ? el("p", {}, parts(item.text)) : null,
      item.next ? el("p", { class: "next", text: item.next }) : null,
    ),
    // Its own column, so the clocks line up from item to item.
    c ? el("p", { class: "clock" }, el("strong", {}, c.figure ?? time(/** @type {number} */ (c.at), c.fmt)), ` ${c.words}`) : null,
    el("div", { class: "action" }, itemActions(s, item, isOpen, evidenceId)),
    isOpen && item.evidence ? el("div", { class: "evidence", id: evidenceId }, evidenceFor(s, item.evidence)) : null,
    // On a phone the restore-docs link goes under the clock, out of the narrow controls column.
    item.docs
      ? el(
          "p",
          { class: "aside-row" },
          el("a", { class: "aside-link", href: s.restoreDocsUrl, target: "_blank", rel: "noopener noreferrer", text: "How to restore one" }),
        )
      : null,
  );
}

/**
 * A queue item's controls: its button (Back up now, Close it now), what it opens, where it links.
 * @param {AdminState} s
 * @param {ReturnType<typeof needsYou>[number]} item
 * @param {boolean} isOpen
 * @param {string} evidenceId
 */
function itemActions(s, item, isOpen, evidenceId) {
  const out = [];
  if (item.act === "backup") out.push(backupButton("attention"));
  const p = item.act === "close" ? s.people.find((x) => x.user === item.user) : undefined;
  if (p)
    out.push(
      rowButton({
        key: `close:${p.user}`,
        text: "Close it now",
        icon: "power",
        label: `Close ${nameOf(p.user)}'s worker now`,
        danger: true,
        onclick: (e) => revoke(p, /** @type {HTMLElement} */ (e.currentTarget)),
      }),
    );
  const ev = item.evidence;
  if (ev) {
    const text = ev === "log" ? "Show the log" : ev.settings.length === 1 ? "Show the setting" : "Show the settings";
    const button = toggleButton({
      key: `evidence:${item.key}`,
      text,
      open: isOpen,
      icon: ev === "log" ? "log" : "settings",
      iconOnly: true,
      onclick: () => flip(openEvidence, item.key),
    });
    if (isOpen) button.setAttribute("aria-controls", evidenceId);
    out.push(button);
  }
  const show = item.show;
  if (show)
    out.push(iconLink({ href: show.href, icon: show.external ? "external" : "arrow", text: show.text, key: `show:${item.key}`, external: show.external }));
  if (item.docs) out.push(el("a", { class: "aside-link", href: s.restoreDocsUrl, target: "_blank", rel: "noopener noreferrer", text: "How to restore one" }));
  return out;
}

/**
 * What a queue item opens in place: the log's latest lines, or the settings a warning names with
 * the restart command.
 * @param {AdminState} s
 * @param {"log" | { settings: string[] }} ev
 */
function evidenceFor(s, ev) {
  if (ev === "log")
    return [
      el("pre", { class: "log", text: s.log.slice(-6).join("\n") || "Nothing logged yet." }),
      el("p", { class: "hint" }, "Times are UTC. ", el("a", { href: "#log-section", text: `All ${plural(s.log.length, "line")}` })),
    ];
  const table = el("table", { class: "cards" });
  fill(table, ["Setting", "Value", "From"], s.settings.filter((x) => ev.settings.includes(x.key)).map(settingRow), "None of the settings it names is listed.");
  return [
    el("div", { class: "scroll" }, table),
    el(
      "p",
      { class: "hint" },
      "Settings are read-only here. Change them in the relay's .env, then restart",
      s.restartCommand ? [": ", el("code", { text: s.restartCommand })] : " the relay",
      ".",
    ),
  ];
}

/**
 * The rail's "In effect": what the admin switched on that's still on (pauses, open invites), each
 * with its undo.
 * @param {AdminState} s
 */
function drawInEffect(s) {
  const everywhere = s.pauses.some((p) => p.scope === "*");
  const pauses = [...s.pauses].sort((a, b) => Number(b.scope === "*") - Number(a.scope === "*"));
  section("in-effect", { pauses, invites: s.invites, names: s.names, dms: s.dmUsers }, () => {
    const rows = pauses.map((p) => {
      const all = p.scope === "*";
      return el(
        "li",
        { id: rowId("pause", all ? "all" : p.scope) },
        el(
          "div",
          {},
          el("strong", { text: all ? "Paused everywhere" : `Paused in ${channelText(s, p.scope)}` }),
          el(
            "p",
            { class: "muted" },
            p.reason ? `${p.reason}. ` : "",
            "On for ",
            time(p.at, "for"),
            p.until ? [", ends in ", time(p.until, "left"), "."] : ", until resumed.",
            !all && everywhere ? " The pause everywhere covers it too." : "",
          ),
        ),
        rowButton({
          key: `resume:${p.scope}`,
          text: "Resume",
          icon: "play",
          label: `Resume ${all ? "everywhere" : p.scope}`,
          onclick: (e) => resume(all ? "all" : p.scope, /** @type {HTMLElement} */ (e.currentTarget)),
        }),
      );
    });
    for (const i of s.invites) {
      const p = s.people.find((x) => x.user === i.user);
      rows.push(
        el(
          "li",
          {},
          el(
            "div",
            {},
            el("strong", { text: `${nameOf(i.user)}'s invite is open` }),
            el("p", { class: "muted" }, "Expires in ", time(i.expiresAt, "left"), "."),
          ),
          p
            ? rowButton({
                key: `cancel-open:${i.user}`,
                text: "Cancel invite",
                icon: "x",
                label: `Cancel ${nameOf(i.user)}'s open invites`,
                danger: true,
                onclick: (e) => cancelInvites(p, /** @type {HTMLElement} */ (e.currentTarget)),
              })
            : null,
        ),
      );
    }
    $("in-effect-list").replaceChildren(...(rows.length ? rows : [el("li", { class: "muted", text: "Nothing is paused and no invite is open." })]));
  });
}

/**
 * The rail's facts about the relay: Slack, the database, workers, backups, quota, settings, log.
 * @param {AdminState} s
 * @param {ReturnType<typeof smallerNotes>} notes
 */
function drawRelayFacts(s, notes) {
  const facts = relayFacts(s, notes);
  tickFacts = facts;
  section("relay-state", { facts }, () =>
    $("relay-list").replaceChildren(
      ...facts.map((f) =>
        el(
          "li",
          {},
          el("a", { href: f.href, text: f.label, "data-nav": RAIL_NAV[/** @type {keyof typeof RAIL_NAV} */ (f.href)] === f.label ? "" : undefined }),
          el(
            "div",
            {},
            stateWord(f.value, f.kind),
            f.more.map((m) => el("p", { class: "muted" }, parts(m))),
          ),
        ),
      ),
    ),
  );
}

/**
 * People: one lane per person, with their stages, their requests, and what's marked on them.
 * @param {AdminState} s
 * @param {ReturnType<typeof smallerNotes>} notes
 */
function drawPeople(s, notes) {
  const mine = notes.filter((x) => x.owner !== "relay");
  const data = {
    people: s.people,
    held: s.held,
    runs: s.runs,
    invites: s.invites,
    audit: s.audit,
    events: s.events.filter((e) => e.kind === "request"),
    names: s.names,
    dms: s.dmUsers,
    adminId: s.relay.adminId,
    relayVersion: s.relay.version,
    localOnly: s.invitesLocalOnly,
    pairing: s.relay.pairingWaiting,
    callers: s.quota.topOwners,
    limits: [s.limits.queueTtlMs, s.limits.ownerWindowMs],
    notes: mine,
  };
  section("people", data, () => {
    const w = workerCounts(s.people);
    const listed = s.people.filter((p) => !p.revokedButConnected).length;
    $("people-sub").textContent = listed ? `${listed} allowed. ${w.text}${w.notPaired ? `, ${w.notPaired} not paired yet` : ""}.` : "";
    const local = $("allow-local");
    local.hidden = !s.invitesLocalOnly;
    local.textContent = s.invitesLocalOnly ? LOCAL_INVITE_WARNING : "";
    const owners = laneOwners(s);
    $("lanes").replaceChildren(...(owners.length ? owners.map((o) => lane(s, o, mine)) : [el("p", { class: "empty", text: "Nobody is allowed yet." })]));
    const pairing = $("pairing-line");
    pairing.hidden = !s.relay.pairingWaiting;
    pairing.textContent = s.relay.pairingWaiting
      ? `${plural(s.relay.pairingWaiting, "machine")} ${s.relay.pairingWaiting === 1 ? "is" : "are"} showing a pairing code and isn't anyone's yet.`
      : "";
  });
}

/**
 * One person's lane. On the page it shows their stages, a sentence about their machine, what's
 * marked on them and their live or just-failed requests, with a button at its foot that opens the
 * lane sheet. In the sheet (`inSheet`) it's everything: every request the state has for them,
 * their machine, what was recorded about them, and the buttons that take them off or bring them
 * on. The sheet's head carries their name, so the sheet's lane has none of its own.
 * @param {AdminState} s
 * @param {string} owner
 * @param {ReturnType<typeof smallerNotes>} notes
 * @param {boolean} [inSheet]
 */
function lane(s, owner, notes, inSheet = false) {
  const p = s.people.find((x) => x.user === owner) ?? null;
  const name = nameOf(owner);
  const isAdmin = normalizeSlackId(owner) === normalizeSlackId(s.relay.adminId);
  const marks = notes.filter((x) => x.owner === owner);
  const flags = [...marks.filter((x) => !x.key.startsWith("failed:")).map((x) => x.text), ...(p ? versionFlags(s, p) : [])];
  const held = s.held.filter((h) => h.owner === owner).length;
  const urgent = Boolean(p?.revokedButConnected);
  const offline = Boolean(p?.paired && !p.connected && p.lastSeen !== null);
  const count = marks.length + held + (p?.staleRuns ?? 0) + (urgent ? 1 : 0) + (p ? versionFlags(s, p).length : 0);
  const level = urgent ? "bad" : count || offline ? "warn" : "";
  const reqs = laneRequests(s, owner, inSheet);
  const shutButtons = !inSheet && p ? shutLaneButtons(s, p) : [];
  const who = el(
    "div",
    { class: "lane-who" },
    inSheet ? null : laneHeading(owner, name, isAdmin, count),
    p ? track(personStages(s, p, inSheet), `${name}'s stages`, { brief: !inSheet }) : null,
    el("p", { class: "sentence" }, parts(personSentence(s, p))),
    flags.map((f) => el("p", { class: "flag" }, el("span", { class: "vh", text: "Warning: " }), parts(f))),
  );
  const requests = el(
    "div",
    { class: "lane-reqs" },
    reqs.length
      ? el(
          "ol",
          { class: "reqs" },
          reqs.map((r) => requestRow(s, r, inSheet ? SHEET : "")),
        )
      : el("p", {
          class: "muted",
          text:
            !p || p.paired || p.revokedButConnected ? (inSheet ? "No requests in the last day." : "Nothing running.") : "No machine yet, so nothing to run.",
        }),
    shutButtons.length ? el("div", { class: "row" }, shutButtons) : null,
  );
  // In the sheet: who they are, their machine, what was recorded and their buttons on the left;
  // their requests on the right. Each side scrolls on its own (one column on a phone).
  if (inSheet)
    return el(
      "div",
      { class: `lane lane-sheet-lane ${level}`.trim() },
      el("div", { class: "sheet-side" }, who, p ? sheetMore(s, p, isAdmin) : null),
      el("div", { class: "sheet-list" }, requests),
    );
  return el(
    "article",
    { class: `lane ${level}`.trim(), id: rowId("person", owner), "aria-labelledby": rowId("name", owner) },
    who,
    requests,
    el("div", { class: "lane-foot" }, laneOpener(s, owner, reqs.length)),
  );
}

/**
 * The lane sheet's details (their machine, what was recorded, their buttons) under a "More" that
 * opens them. On a computer they're always open (there's room beside the requests, so "More" is
 * hidden); on a phone they start shut, so the requests start near the top, and stay as they were
 * left across redraws until the sheet closes.
 * @param {AdminState} s
 * @param {Person} p
 * @param {boolean} isAdmin
 */
function sheetMore(s, p, isAdmin) {
  return el(
    "details",
    {
      class: "sheet-more",
      open: sheetMoreOpen || !onPhone(),
      ontoggle: (/** @type {Event} */ e) => {
        if (onPhone()) sheetMoreOpen = /** @type {HTMLDetailsElement} */ (e.currentTarget).open;
      },
    },
    el("summary", { text: "More" }),
    laneDetail(s, p, isAdmin),
  );
}

/**
 * A lane's heading: the person's name, their member ID when the name isn't it, "Relay admin", and
 * how many things are marked on them.
 * @param {string} owner
 * @param {string} name
 * @param {boolean} isAdmin
 * @param {number} count
 * @param {string} [id] the heading's id (the page's lane is labelled by it)
 */
function laneHeading(owner, name, isAdmin, count, id = rowId("name", owner)) {
  return el(
    "h3",
    { id },
    el("span", { class: "lane-name", text: name }),
    name !== owner ? el("code", { class: "id", text: owner }) : null,
    isAdmin ? el("span", { class: "tag", text: "Relay admin" }) : null,
    count ? el("span", { class: "count" }, String(count), el("span", { class: "vh", text: count === 1 ? " thing marked" : " things marked" })) : null,
  );
}

/**
 * The button at a lane's foot that opens its sheet, saying what the sheet adds: the requests the
 * page's lane leaves out, and the person's details and buttons.
 * @param {AdminState} s
 * @param {string} owner
 * @param {number} shown requests the page's lane shows
 */
function laneOpener(s, owner, shown) {
  const more = laneRequests(s, owner, true).length - shown;
  const text = more > 0 ? `Show ${more} more and details` : "Show details";
  return el("button", {
    type: "button",
    class: "lane-more",
    "data-key": `lane:${owner}`,
    "data-show": "",
    "aria-haspopup": "dialog",
    "aria-label": `${text}: ${nameOf(owner)}`,
    text,
    onclick: () => openLaneSheet(owner),
  });
}

/**
 * A worker's version marks: "Update needed" when its protocol can't report its requests to this
 * page, and "Behind" when it's older than the relay's release.
 * @param {AdminState} s
 * @param {Person} p
 * @returns {Parts[]}
 */
function versionFlags(s, p) {
  const out = [];
  if (needsUpdate(p.protocol)) out.push(["Update needed: this worker is too old to report its requests here."]);
  if (versionBehind(p.version, s.relay.version) === "behind")
    out.push([`Behind (relay v${s.relay.version}): re-run the install command on their machine to update it.`]);
  return out;
}

/**
 * The buttons a shut lane shows: inviting for someone not paired, Revoke for a worker that's still
 * connected though they're off the list. Unpair and Revoke for a paired person are in the open lane.
 * @param {AdminState} s
 * @param {Person} p
 */
function shutLaneButtons(s, p) {
  if (p.revokedButConnected) return [revokeButton(p)];
  if (p.paired) return [];
  return [inviteButton(p), s.invites.some((i) => i.user === p.user) ? cancelButton(p) : null].filter((b) => b !== null);
}

/** @param {Person} p */
const inviteButton = (p) =>
  rowButton({
    key: `invite:${p.user}`,
    text: "Send new invite",
    icon: "send",
    label: `Send ${nameOf(p.user)} a new invite`,
    onclick: (e) => inviteAgain(p, /** @type {HTMLElement} */ (e.currentTarget)),
  });
/** @param {Person} p */
const cancelButton = (p) =>
  rowButton({
    key: `cancel:${p.user}`,
    text: "Cancel invite",
    icon: "x",
    label: `Cancel ${nameOf(p.user)}'s open invites`,
    danger: true,
    onclick: (e) => cancelInvites(p, /** @type {HTMLElement} */ (e.currentTarget)),
  });
/** @param {Person} p */
const unpairButton = (p) =>
  rowButton({
    key: `unpair:${p.user}`,
    text: "Unpair",
    icon: "unlink",
    iconOnly: true,
    label: `Unpair ${nameOf(p.user)}'s machine`,
    danger: true,
    onclick: (e) => unpair(p, /** @type {HTMLElement} */ (e.currentTarget)),
  });
/** @param {Person} p */
const revokeButton = (p) =>
  rowButton({
    key: `revoke:${p.user}`,
    text: "Revoke",
    icon: "revoke",
    iconOnly: true,
    label: `Revoke ${nameOf(p.user)}`,
    danger: true,
    onclick: (e) => revoke(p, /** @type {HTMLElement} */ (e.currentTarget)),
  });

/**
 * One request on a lane: its state, where it came from, its ID (which opens its route), when, and
 * Drop for one waiting for its worker or sent to it and not acknowledged.
 * @param {AdminState} s
 * @param {ReturnType<typeof laneRequests>[number]} r
 * @param {string} [prefix] put in front of the row's id and key (the lane sheet's rows: SHEET)
 */
function requestRow(s, r, prefix = "") {
  const row = requestFacts(s, r);
  const key = `route:${prefix}${row.rowKey}`;
  return el(
    "li",
    {
      class: `req ${row.level}`.trim(),
      id: prefix + row.rowKey,
      // In the lane sheet the whole row opens its route, as its ID does (the ID stays the keyboard's way in);
      // a click on another control in it (Drop, a channel link) is that control's, and one that
      // ends a text selection in it (copying a channel name, say) only selects.
      onclick: (/** @type {MouseEvent} */ e) => {
        if (prefix !== SHEET) return;
        const t = /** @type {HTMLElement} */ (e.target);
        if (t.closest("button, a")) return;
        const sel = window.getSelection();
        if (sel && !sel.isCollapsed && sel.anchorNode && /** @type {HTMLElement} */ (e.currentTarget).contains(sel.anchorNode)) return;
        /** @type {HTMLButtonElement | null} */ (/** @type {HTMLElement} */ (e.currentTarget).querySelector(".idlink"))?.click();
      },
    },
    el(
      "div",
      { class: "req-row" },
      row.state,
      el("span", { class: "where" }, row.where),
      el("button", {
        type: "button",
        class: "idlink",
        "data-key": key,
        "data-show": "",
        "aria-haspopup": "dialog",
        "aria-label": `Details of ${row.id}`,
        text: row.id,
        onclick: () => openPanel({ key, title: `Request ${row.id}`, body: (st) => routeBody(st, reqOwner(r), row.rowKey) }),
      }),
      el("span", { class: "when" }, row.when),
      row.action,
    ),
  );
}

/** Whose request a lane row is: a held or sent one's owner, a stopped one's sender, a run's owner. */
const reqOwner = (/** @type {ReturnType<typeof laneRequests>[number]} */ r) =>
  r.kind === "held" ? r.held.owner : r.kind === "sent" ? r.sent.owner : r.kind === "stopped" ? (r.event.user ?? "") : r.run.owner;

/**
 * The panel for a lane request (its ID opens it): where it is, its route and its steps, drawn
 * again from each state, so it keeps up while open; "no longer reported" once it's gone.
 * @param {AdminState} s
 * @param {string} owner
 * @param {string} rowKey
 */
function routeBody(s, owner, rowKey) {
  const r = laneRequests(s, owner, true).find((x) => requestFacts(s, x).rowKey === rowKey);
  if (!r) return [el("p", { class: "muted", text: "This request is no longer reported." })];
  const row = requestFacts(s, r);
  return [
    el("p", { class: "route-facts" }, row.state, " ", el("span", {}, row.where), " ", el("span", { class: "muted" }, row.when)),
    track(requestRoute(s, r), `Route of ${row.id}`),
    el("div", { class: "hint" }, row.hint),
    row.action ? el("div", { class: "row" }, row.action) : null,
  ];
}

/**
 * What a lane row says about a request: its state, where, when, its action and the explanation its
 * panel shows.
 * @param {AdminState} s
 * @param {ReturnType<typeof laneRequests>[number]} r
 */
function requestFacts(s, r) {
  /** @type {{ id: string, rowKey: string, state: HTMLElement, where: HTMLElement | string, when: Array<HTMLElement | string>, level: string, action: HTMLElement | null, hint: Array<HTMLElement | string> }} */
  let row;
  if (r.kind === "held") {
    const h = r.held;
    row = {
      id: h.id,
      rowKey: rowId("held", h.owner, h.id),
      state: stateWord("Waiting for worker", "warn"),
      where: channelText(s, h.channel),
      when: ["dropped in ", time(h.at + s.limits.queueTtlMs, "left")],
      level: "warn",
      action: rowButton({
        key: `drop:${h.owner}:${h.id}`,
        text: "Drop",
        icon: "trash",
        label: `Drop ${nameOf(h.owner)}'s request`,
        danger: true,
        onclick: (e) => drop(h, /** @type {HTMLElement} */ (e.currentTarget)),
      }),
      hint: [
        "Waiting ",
        time(h.at, "for"),
        ` of ${span(s.limits.queueTtlMs)}. If ${nameOf(h.owner)}'s worker connects first, it gets the request. Otherwise, or when you drop it, the sender is told it wasn't delivered.`,
      ],
    };
  } else if (r.kind === "sent") {
    const x = r.sent;
    row = {
      id: x.id,
      rowKey: rowId("sent", x.owner, x.id),
      state: stateWord("Not acknowledged", "warn"),
      where: "",
      when: ["sent ", time(x.sentAt)],
      level: "warn",
      action: rowButton({
        key: `drop:${x.owner}:${x.id}`,
        text: "Drop",
        icon: "trash",
        label: `Drop ${nameOf(x.owner)}'s unacknowledged request`,
        danger: true,
        onclick: (e) => drop({ ...x, sent: true }, /** @type {HTMLElement} */ (e.currentTarget)),
      }),
      hint: [
        "Sent to ",
        `${nameOf(x.owner)}'s worker `,
        time(x.sentAt),
        ", which hasn't acknowledged it. It may already have reached the worker: when you drop it, the sender is told it may not have been delivered.",
      ],
    };
  } else if (r.kind === "stopped") {
    const e = r.event;
    const [label] = outcomeLabel(e.detail);
    row = {
      id: e.requestId ?? "–",
      rowKey: rowId("stopped", e.user ?? "", e.requestId ?? "", String(e.at)),
      state: stateWord(label, "bad"),
      where: channelText(s, e.channel),
      when: [time(e.at)],
      level: "bad",
      action: null,
      hint: ["The relay gave up on this request before any worker had it, and told its sender."],
    };
  } else {
    const x = r.run;
    const [label, kind] = STATUS[x.status] || [x.status, ""];
    const link = slackLink(x.link);
    const ids = runRequests(s, x);
    row = {
      id: x.id,
      rowKey: rowId("run", x.owner, x.id),
      state: x.heldAt ? stateWord(`On hold, was ${label.toLowerCase()}`, "warn") : stateWord(label, kind),
      where: link
        ? el("a", { href: threadLink(link), target: "_blank", rel: "noopener noreferrer", "data-key": `link:${x.id}`, text: channelText(s, x.channel) })
        : channelText(s, x.channel),
      when: x.heldAt
        ? ["since ", time(x.heldAt)]
        : x.status === "running"
          ? ["for ", time(x.startedAt ?? x.updatedAt, "for")]
          : x.status === "needs_input"
            ? ["for ", time(x.statusAt ?? x.updatedAt, "for")]
            : [time(x.updatedAt)],
      level: x.heldAt || x.status === "needs_input" ? "warn" : x.status === "failed" ? "bad" : "",
      action: null,
      hint: [
        ids.length ? stepList(ids.flatMap((id) => requestTrail(s, id).steps).sort((a, b) => a.at - b.at)) : "",
        ids.length
          ? "The relay's steps come from its events, the run from the worker's report."
          : "The worker named no delivery for this run, so the relay's part of the route isn't known and isn't drawn. What's here is the worker's own report.",
        x.status === "needs_input" ? " The next step is in its Slack thread, with whoever asked." : "",
        ` From ${x.source === "jira" ? "Jira" : "Slack"}.`,
      ],
    };
  }
  return row;
}

/**
 * The open part of a lane: the machine, what was recorded about them, and the buttons that take
 * them off (Unpair, Revoke) or bring them on (Send new invite, Cancel invite), each saying what it does.
 * @param {AdminState} s
 * @param {Person} p
 * @param {boolean} isAdmin
 */
function laneDetail(s, p, isAdmin) {
  const name = nameOf(p.user);
  const facts = [];
  const fact = (/** @type {string} */ k, /** @type {Array<HTMLElement | string>} */ v) => facts.push(el("dt", { text: k }), el("dd", {}, v));
  const caller = s.quota.topOwners.find((o) => o.owner === p.user);
  if (p.paired || p.revokedButConnected) {
    fact(
      "Connection",
      p.connected
        ? ["Online since ", time(p.since)]
        : p.lastSeen === null
          ? ["Paired, never connected"]
          : ["Offline, last seen ", time(p.lastSeen), p.closeReason ? `: ${p.closeReason}` : ""],
    );
    if (p.version) fact("Worker", [`v${p.version}${p.protocol ? `, protocol ${p.protocol}` : ""}`]);
    if (p.connected && p.unacked) fact("Unacknowledged", [plural(p.unacked, "request")]);
    const latest = p.drops.recent[0];
    fact("Drops", [
      `${p.drops.count24h} in the last 24 h`,
      ...(latest ? [el("span", { class: "muted" }, " (latest ", time(latest.at), `: ${latest.reason})`)] : []),
    ]);
  } else fact("Machine", ["None paired"]);
  if (caller) {
    fact("Slack calls", [`${caller.calls} in the last ${span(s.limits.ownerWindowMs)}${caller.refused ? `, ${refusedText(caller)} refused` : ""}`]);
    fact("Budget left", [budgetText(caller.lowest)]);
  }
  const recorded = s.audit.filter((a) => a.target === p.user).slice(0, 5);
  const live = p.connected ? p.live : p.staleRuns;
  const stops = live || p.held ? ` Stops ${plural(live, "live request")} and drops ${plural(p.held, "waiting request")}; their senders aren't told.` : "";
  const acts = [];
  const act = (/** @type {HTMLElement} */ button, /** @type {string} */ text) =>
    acts.push(el("div", { class: "act-row" }, button, el("p", { class: "muted", text })));
  if (p.revokedButConnected) act(revokeButton(p), "Closes this worker now, rather than at the relay's next check.");
  else {
    if (!p.paired) act(inviteButton(p), `DMs ${name} the one-line install. An earlier unused invite keeps working.`);
    if (s.invites.some((i) => i.user === p.user)) act(cancelButton(p), `${name} stays on the list; an install line they already have stops working.`);
    if (p.paired) act(unpairButton(p), `Removes ${name}'s machine and its key. ${name} stays on the list: a new invite pairs a machine again.${stops}`);
    if (isAdmin)
      acts.push(
        el("p", { class: "muted", text: `${name} is the relay's admin (RELAY_ADMIN_SLACK_ID), so can't be revoked here: change that setting instead.` }),
      );
    else act(revokeButton(p), `Takes ${name} off the list and disconnects the worker at once. They'd need a new invite to come back.${stops}`);
  }
  return el(
    "div",
    { class: "lane-detail" },
    el("div", {}, el("h4", { text: "Machine" }), el("dl", {}, facts)),
    el(
      "div",
      {},
      el("h4", { text: "Recorded about them" }),
      recorded.length
        ? el(
            "ul",
            { class: "plain" },
            recorded.map((a) => el("li", {}, time(a.at), ` ${auditLabel(a.action)}`, a.detail ? el("span", { class: "muted", text: `: ${a.detail}` }) : null)),
          )
        : el("p", { class: "muted", text: "Nothing in the latest admin changes." }),
    ),
    el(
      "div",
      { class: "lane-acts" },
      el("h4", { text: p.paired || p.revokedButConnected ? `Take ${name} off` : `Bring ${name} on` }),
      acts,
      el("p", { class: "hint", text: "Each asks first, and says afterwards whether they were told in a DM." }),
    ),
  );
}

/** @param {RelayEvent[]} steps */
function stepList(steps) {
  return el(
    "ol",
    { class: "steps" },
    steps.map((e) => {
      const [label, kind, note] = eventLabel(e);
      return el(
        "li",
        {},
        time(e.at),
        " ",
        pill(label, kind),
        note ? ` ${note}` : "",
        e.requestId ? el("span", { class: "muted", text: ` (${e.requestId})` }) : null,
      );
    }),
  );
}

/** A setting as a table row: its name, value (with its problem) and where it comes from. */
const settingRow = (/** @type {AdminState["settings"][number]} */ x) => [
  el("td", { class: "id", text: x.key }),
  el("span", {}, x.value, x.problem ? el("div", {}, pill(x.problem, "warn")) : null),
  x.source === "env" ? ".env" : x.source === "default" ? "Default" : "–",
];

/** An audit target or actor: a person, "everywhere" for a pause on everything, a channel, or as recorded. */
function auditWho(v) {
  if (MEMBER_ID.test(v)) return person(v);
  if (v === "*") return "Everywhere";
  if (/^[CGD][A-Z0-9]{6,}$/.test(v)) return channel(v);
  return v;
}

/**
 * A History request row's Request ID: it opens into every step the relay took for that request,
 * and the worker's run when the worker named one.
 * @param {RelayEvent} e
 */
function requestCell(e) {
  const id = e.requestId;
  if (!id) return "–";
  const key = `trail:${id}:${e.at}:${e.detail ?? ""}`;
  return el(
    "td",
    { class: "id" },
    el("button", {
      type: "button",
      class: "idlink",
      "data-key": key,
      "data-show": "",
      "aria-haspopup": "dialog",
      "aria-label": `Steps of ${id}`,
      text: id,
      onclick: () => openPanel({ key, title: `Request ${id}`, body: (st) => trailBody(st, id, e.user) }),
    }),
  );
}

/**
 * The panel for a History request: each step the relay took, and the worker's run when it named one.
 * @param {AdminState} s
 * @param {string} id
 * @param {string | null | undefined} user
 */
function trailBody(s, id, user) {
  const { steps, runIds } = requestTrail(s, id);
  const runs = runIds.map((runId) => {
    const run = s.runs.find((x) => x.owner === user && x.id === runId);
    if (!run) return el("p", { class: "muted", text: `Worker run ${runId} (no longer reported)` });
    const [label, kind] = STATUS[run.status] || [run.status, ""];
    return el("p", {}, "Worker run ", el("a", { href: `#${rowId("run", run.owner, run.id)}`, text: run.id }), " ", pill(label, kind));
  });
  return [steps.length ? stepList(steps) : el("p", { class: "muted", text: "No steps recorded." }), ...runs];
}

/** @param {AdminState} s */
function drawHistory(s) {
  const entries = historyEntries(s);
  const shown = entries.filter((x) => historyShown[x.group]);
  const data = {
    events: s.events,
    audit: s.audit,
    names: s.names,
    dms: s.dmUsers,
    shown: { ...historyShown },
    runs: s.runs.map((r) => [r.owner, r.id, r.status]),
  };
  section("history", data, () => {
    const since = historySince(entries);
    const parts = [
      ["requests", "Requests"],
      ["admin", "admin changes"],
      ["security", "security and limits"],
    ]
      .filter(([g]) => historyShown[g])
      .map(([g, label]) => (since[g] ? [label, " since ", time(/** @type {number} */ (since[g]))] : [label, ": none"]));
    $("history-since").replaceChildren(...parts.flatMap((p, i) => (i ? [" · ", ...p] : p)));
    drawFilterButton();
    fill(
      $("history-table"),
      ["When", "What", "Who", "Where", "Detail"],
      shown.map((x) => {
        if (x.audit) {
          const a = x.audit;
          return [time(a.at), auditLabel(a.action), auditWho(a.target), "–", el("span", {}, "by ", auditWho(a.actor), a.detail ? ` · ${a.detail}` : "")];
        }
        const e = /** @type {RelayEvent} */ (x.event);
        const [label, kind, note] = eventLabel(e);
        return [
          time(e.at),
          pill(label, kind),
          e.user ? person(e.user) : "–",
          channel(e.channel),
          e.kind === "request" ? requestCell(e) : el("td", { class: "id", text: note || "–" }),
        ];
      }),
      entries.length ? "Nothing in the groups shown." : "Nothing recorded yet.",
    );
  });
}

/** "3 (2 post, 1 read)": calls refused by the worker's own budget, by kind. */
function refusedText(o) {
  if (!o.refused) return "0";
  const parts = Object.entries(o.refusedBy ?? {}).map(([kind, n]) => `${n} ${kind}`);
  return parts.length ? `${o.refused} (${parts.join(", ")})` : String(o.refused);
}

/** Their emptiest budget now ("3 of 40 read"), or "Full" when every one is. */
export function budgetText(lowest) {
  return lowest ? `${Math.floor(lowest.tokens)} of ${lowest.capacity} ${lowest.family}` : "Full";
}

/**
 * The "Slack quota" section: per-method bars (a <meter>, since the CSP allows no inline styles).
 * @param {AdminState} s
 */
function drawQuota(s) {
  const q = s.quota;
  // The 429s themselves are in History (the rate_limit events), so quota.recentLimits isn't drawn.
  const shown = { methods: q.methods, paused: q.paused, topOwners: q.topOwners, edits: q.edits };
  section("quota", { shown, names: s.names, window: s.limits.ownerWindowMs, refusals: s.limits.refusalWindowMs }, () => {
    const pause = $("quota-pause");
    pause.replaceChildren(
      ...(q.paused.length
        ? ["Slack is throttling the relay: ", ...q.paused.flatMap((p, i) => [i ? "; " : "", `${p.client} resume in `, time(p.until, "left")]), "."]
        : ["Slack isn't throttling the relay."]),
    );
    pause.className = q.paused.length ? "quota-paused" : "muted";
    fill(
      $("quota-owners"),
      ["Person", `Calls (last ${span(s.limits.ownerWindowMs)})`, `Refused (last ${span(s.limits.refusalWindowMs)})`, "Budget left"],
      q.topOwners.map((o) => [person(o.owner), String(o.calls), refusedText(o), budgetText(o.lowest)]),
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
              high: m.limit * s.limits.quotaWarnShare,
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
 * What the Backups section is drawn from: the backup, and its state now, which changes with the
 * clock alone (a backup goes out of date after 26 h).
 * @param {Pick<AdminState, "backup" | "now" | "canBackUp" | "restoreDocsUrl">} s
 */
export function backupData(s) {
  return { backup: s.backup, backupState: backupState(s.backup, s.now), canBackUp: s.canBackUp, docs: s.restoreDocsUrl };
}

/** @param {AdminState} s */
function drawBackup(s) {
  section("backup", backupData(s), () => {
    const b = backupState(s.backup, s.now);
    const backup = s.backup;
    const line = $("backup-line");
    if (!b || !backup) return line.replaceChildren(el("p", { class: "muted", text: "This relay doesn't report backups." }));
    const step = backupNextStep(backup, s.now, s.canBackUp);
    line.replaceChildren(
      el(
        "div",
        { class: "backup-row" },
        el(
          "p",
          {},
          pill(b.text, b.kind),
          backup.lastOkAt ? [" newest ", time(backup.lastOkAt)] : null,
          backup.lastError ? [" · last error ", time(backup.lastErrorAt), `: ${backup.lastError}`] : null,
        ),
        s.canBackUp ? backupButton("line") : null,
      ),
      // replaceChildren, unlike el(), would write a null child as the text "null".
      ...(step ? [el("p", { class: "hint", text: step })] : []),
      el(
        "p",
        { class: "hint" },
        "Backups are on the same disk as relay.db, so copy the folder (RELAY_BACKUP_DIR) somewhere else too. ",
        el("a", { href: s.restoreDocsUrl, target: "_blank", rel: "noopener noreferrer", text: "How to restore one" }),
      ),
    );
  });
}

/** @param {AdminState} s */
function drawSettings(s) {
  section("settings", { settings: s.settings, warnings: s.settingsWarnings, restart: s.restartCommand }, () => {
    $("settings-warnings").replaceChildren(...s.settingsWarnings.map((w) => el("p", { class: "hint warning", text: w })));
    const restart = $("restart-line");
    restart.hidden = !s.restartCommand;
    // The command is a guess from how the relay was started (RELAY_ENV_FILE set: the installer's
    // service); a relay run by hand under a service of its own name is restarted through that.
    restart.replaceChildren(
      ...(s.restartCommand
        ? [
            "After changing .env, restart the relay: ",
            el("code", { text: s.restartCommand }),
            ". If you run it under a service of your own, restart that instead.",
          ]
        : []),
    );
    fill($("settings-table"), ["Setting", "Value", "From"], s.settings.map(settingRow), "No settings reported.");
  });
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
  const items = needsYou(s);
  const notes = smallerNotes(s);
  drawHeader(s);
  drawSessions(s);
  drawVerdict(s);
  drawQueue(s, items);
  drawInEffect(s);
  drawRelayFacts(s, notes);
  drawPeople(s, notes);
  drawHistory(s);
  drawBackup(s);
  drawQuota(s);
  drawSettings(s);
  drawLog(s);
  drawLaneSheet();
  drawPanel();
  drawTickCard();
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

/** The phone tab bar's short chip while the relay can't be reached: "Offline" and for how long. */
export function connectionChip(problem, lastOk, now) {
  if (!problem) return "";
  return lastOk ? `Offline ${span(now - lastOk)}` : "Offline";
}

/**
 * The connection banners. The alert (#error) is written only when the problem changes, so a screen
 * reader hears it once; how old the data is (#stale, not a live region) is kept up to date by tick,
 * as is the phone's chip, which stays in view where the header doesn't.
 */
function showConnection() {
  const stale = Boolean(connectionProblem);
  document.body.classList.toggle("stale", stale && Boolean(lastOkAt));
  if (dataStale !== (stale && Boolean(lastOkAt))) {
    dataStale = stale && Boolean(lastOkAt);
    syncDisabled();
    // The verdict turns to the past tense ("6 things needed you at 09:59:20"), and back.
    if (last) drawVerdict(last);
  }
  // Never answered yet: there's nothing older to show, only why.
  if (stale && !last && $("verdict").textContent !== "Can't reach the relay yet") $("verdict").textContent = "Can't reach the relay yet";
  // The Now tick's card says the verdict too.
  drawTickCard();
  const alert = connectionAlert(connectionProblem);
  if ($("error").textContent !== alert) $("error").textContent = alert;
  const age = $("stale");
  age.hidden = !(stale && lastOkAt);
  if (!age.hidden) age.textContent = `Showing data from ${new Date(lastOkAt).toLocaleTimeString()} (${span(Date.now() - lastOkAt)} ago).`;
  const chip = $("conn-chip");
  const chipText = connectionChip(connectionProblem, lastOkAt, Date.now());
  chip.hidden = !chipText;
  if (chip.textContent !== chipText) chip.textContent = chipText;
}

/** Once a second: relative times and the stale banner catch up with the clock. */
function tick() {
  for (const t of document.querySelectorAll("time[data-at]")) {
    const text = timeText(Number(t.getAttribute("data-at")), t.getAttribute("data-fmt") ?? "ago");
    if (t.textContent !== text) t.textContent = text;
  }
  if (connectionProblem) showConnection();
}

/** The next read: every few seconds while the tab shows, every minute while it's hidden (for the title's count). */
function schedule() {
  clearTimeout(timer);
  const wait = document.hidden ? HIDDEN_REFRESH_MS : (last?.limits.refreshHintMs ?? DEFAULT_REFRESH_MS);
  timer = setTimeout(async () => {
    await refresh();
    schedule();
  }, wait);
}

// ---- Changes ------------------------------------------------------------------------------------

/**
 * A message about an action, in its own place: "error" goes to the alert under the header,
 * anything else ("ok", "info", "warn") to the polite status region. Each clears after NOTICE_MS or
 * when it's clicked, and a successful action clears the last error.
 */
function notice(text, kind = "ok") {
  // An action taken in the lane sheet, or in the panel opened over it, is answered in the sheet:
  // the page's own spot is behind it, and stays behind it once the panel closes.
  const inSheet = /** @type {HTMLDialogElement} */ ($("lane-sheet")).open;
  const errorId = inSheet ? "lane-sheet-error" : "action-error";
  const target = kind === "error" ? $(errorId) : $(inSheet ? "lane-sheet-status" : "status");
  if (kind !== "error" && kind !== "info") clearNotice(errorId);
  target.textContent = text;
  target.className = `banner notice ${kind === "error" ? "bad" : kind}`;
  clearTimeout(noticeTimers[target.id]);
  noticeTimers[target.id] = setTimeout(() => clearNotice(target.id), NOTICE_MS);
}

/** Empties a message area. It stays in the page (empty, so it takes no room) for screen readers to keep listening to. */
function clearNotice(id) {
  $(id).textContent = "";
}

/**
 * A form field's own error, under the form, as the sign-in page does it: the field is marked
 * invalid and described by the error (its aria-describedby lists it), until the next edit.
 * @param {HTMLInputElement} input
 * @param {HTMLElement} message
 * @param {string} text "" clears it
 */
function fieldError(input, message, text) {
  message.textContent = text;
  if (text) input.setAttribute("aria-invalid", "true");
  else input.removeAttribute("aria-invalid");
}

/** Marks controls busy while an action is in flight; a row's button keeps the state across redraws. */
function setBusy(key, busy) {
  if (busy) inFlight.add(key);
  else inFlight.delete(key);
  // Every copy: a request's Drop is on its lane and in its panel.
  for (const button of /** @type {NodeListOf<HTMLButtonElement>} */ (document.querySelectorAll(`button[data-key="${CSS.escape(key)}"]`))) {
    button.disabled = busy || dataStale;
    setLabel(button, busy ? "Working…" : (button.dataset.text ?? ""));
    // An icon-only button shows it with a spinner instead (admin.css).
    if (busy) button.setAttribute("aria-busy", "true");
    else button.removeAttribute("aria-busy");
  }
}

/** A form's controls off (and its button saying "Working…") while its action is in flight. Its button stays off while the data is stale. */
function setFormBusy(form, busy) {
  if (busy) busyForms.add(form.id);
  else busyForms.delete(form.id);
  for (const c of form.elements) c.disabled = busy;
  const button = form.querySelector("button[type=submit]");
  button.disabled = busy || dataStale;
  setLabel(button, busy ? "Working…" : (button.dataset.text ?? ""));
  // An icon-only button shows it with a spinner instead (admin.css).
  if (busy) button.setAttribute("aria-busy", "true");
  else button.removeAttribute("aria-busy");
}

/**
 * Turns the page's buttons (rows', forms' and the lane sheet's) off while the data is stale, and back on after,
 * except those whose action is still in flight. The one place that decides it with setBusy,
 * setFormBusy and rowButton, so a change finishing while stale doesn't turn its button back on.
 * Buttons that only open or shut something (data-show) stay usable.
 */
function syncDisabled() {
  for (const b of /** @type {NodeListOf<HTMLButtonElement>} */ (
    document.querySelectorAll("main button[data-key]:not([data-show]), #lane-sheet button[data-key]:not([data-show])")
  ))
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

/**
 * Whether the person was told, after a revoke or unpair: `told` is true (DMed), false (Slack
 * refused the DM), null (no DM: they never paired a machine) or missing (an older relay).
 * @param {string} done e.g. "Revoked Priya"
 * @param {boolean | null | undefined} told
 * @returns {[string, "ok" | "warn"]}
 */
export function toldText(done, told) {
  if (told === true) return [`${done}; they were told in a DM.`, "ok"];
  if (told === false) return [`${done}, but they couldn't be told: Slack refused the DM.`, "warn"];
  if (told === null) return [`${done}. They had no machine paired, so no DM was sent.`, "ok"];
  return [`${done}.`, "ok"];
}

/**
 * Sends someone an invite (the Allow form and a row's "Send new invite"): asks first when it would
 * replace a paired machine or only works on this machine, then says whether the DM went or shows
 * the invite to send by hand. Returns the answer, or null when it wasn't sent.
 * @param {string} id
 * @param {(busy: boolean) => void} busy
 */
async function sendInvite(id, busy) {
  const known = last?.people.find((p) => p.user === id && !p.revokedButConnected);
  if (known?.paired && !window.confirm(`${nameOf(id)} is already paired; a new invite replaces their machine if they use it. Send anyway?`)) return null;
  if (last?.invitesLocalOnly && !window.confirm(LOCAL_INVITE_CONFIRM)) return null;
  busy(true);
  const answer = await send("allow", { user: id });
  busy(false);
  if (!answer) return null;
  if (!answer.ok) {
    failed(`invite ${nameOf(id)}`, answer);
    return answer;
  }
  const d = answer.data;
  if (d.sent) {
    hideInvite();
    notice(`Invite sent to ${nameOf(id)}.`);
  } else showInvite(id, d);
  return answer;
}

async function allow(form) {
  if (dataStale) return;
  const input = form.elements.user;
  const parsed = memberIdFrom(input.value);
  if (parsed.problem !== undefined) {
    fieldError(input, $("allow-error"), parsed.problem);
    return input.focus();
  }
  fieldError(input, $("allow-error"), "");
  const answer = await sendInvite(parsed.id, (busy) => setFormBusy(form, busy));
  if (!answer) return;
  if (!document.activeElement || document.activeElement === document.body) input.focus();
  if (!answer.ok) return;
  input.value = "";
  await refresh();
}

/**
 * A row's "Send new invite": the same invite the Allow form sends. An earlier unused one still works.
 * @param {Person} p
 * @param {HTMLElement} button
 */
async function inviteAgain(p, button) {
  const key = button.dataset.key ?? `invite:${p.user}`;
  const where = sectionOf(button);
  const answer = await sendInvite(p.user, (busy) => setBusy(key, busy));
  if (!answer) return;
  await refresh();
  restoreFocus(key, where);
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
  if (d.text) buttons.append(el("button", { type: "button", onclick: copyInvite }, iconAndLabel("copy", "Copy")));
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
  const key = button.dataset.key ?? `revoke:${p.user}`;
  const where = sectionOf(button);
  const before = keysIn($(where));
  setBusy(key, true);
  const answer = await send("revoke", { user: p.user });
  setBusy(key, false);
  if (!answer) return;
  if (answer.ok) notice(...toldText(`Revoked ${name}`, answer.data.told));
  else failed(`revoke ${name}`, answer);
  await refresh();
  restoreFocus(key, where, before);
}

/**
 * @param {Person} p
 * @param {HTMLElement} button
 */
async function unpair(p, button) {
  const name = nameOf(p.user);
  if (!window.confirm(unpairQuestion(name, p))) return;
  const key = button.dataset.key ?? `unpair:${p.user}`;
  const where = sectionOf(button);
  const before = keysIn($(where));
  setBusy(key, true);
  const answer = await send("unpair", { user: p.user });
  setBusy(key, false);
  if (!answer) return;
  if (answer.ok) notice(...toldText(`Unpaired ${name}'s machine`, answer.data.told));
  else failed(`unpair ${name}`, answer);
  await refresh();
  restoreFocus(key, where, before);
}

/**
 * @param {Person} p
 * @param {HTMLElement} button
 */
async function cancelInvites(p, button) {
  const name = nameOf(p.user);
  if (!window.confirm(`Cancel ${name}'s open invites? A link they already have stops working. They stay on the list.`)) return;
  const key = button.dataset.key ?? `cancel:${p.user}`;
  const where = sectionOf(button);
  const before = keysIn($(where));
  setBusy(key, true);
  const answer = await send("cancel_invites", { user: p.user });
  setBusy(key, false);
  if (!answer) return;
  if (answer.ok) notice(`Cancelled ${plural(answer.data.cancelled ?? 0, "open invite")} for ${name}.`);
  else failed(`cancel ${name}'s invites`, answer);
  await refresh();
  restoreFocus(key, where, before);
}

async function pause(form) {
  if (dataStale) return;
  const f = form.elements;
  const parsed = scopeFrom(f.scope.value);
  if (parsed.problem !== undefined) {
    fieldError(f.scope, $("pause-error"), parsed.problem);
    return f.scope.focus();
  }
  fieldError(f.scope, $("pause-error"), "");
  const { scope } = parsed;
  const place = scope === "all" ? "everywhere" : `in ${scope}`;
  // The server takes a whole number of minutes; "" (until resumed) sends none.
  const minutes = f.minutes.value ? Number(f.minutes.value) : undefined;
  const length = minutes ? `for ${span(minutes * 60_000)}` : undefined;
  if (!window.confirm(pauseQuestion(place, length))) return;
  setFormBusy(form, true);
  const answer = await send("pause", { scope, reason: f.reason.value.trim(), ...(minutes ? { minutes } : {}) });
  setFormBusy(form, false);
  f.scope.focus();
  if (!answer) return;
  if (!answer.ok) return failed(`pause ${place}`, answer);
  f.scope.value = "";
  f.reason.value = "";
  f.minutes.value = "";
  /** @type {HTMLDialogElement} */ ($("pause-dialog")).close();
  const what = answer.data.replaced ? `Updated the pause ${place}` : `Paused ${place}`;
  notice(length ? `${what} ${length}.` : `${what}.`);
  await refresh();
}

/**
 * @param {string} scope
 * @param {HTMLElement} button
 */
async function resume(scope, button) {
  const place = scope === "all" ? "everywhere" : `in ${scope}`;
  const key = button.dataset.key ?? `resume:${scope}`;
  const where = sectionOf(button);
  const before = keysIn($(where));
  setBusy(key, true);
  const answer = await send("resume", { scope });
  setBusy(key, false);
  if (!answer) return;
  if (answer.status === 404) notice(`It wasn't paused ${place}.`, "info");
  else if (!answer.ok) failed(`resume ${place}`, answer);
  else if (answer.data.stillPausedEverywhere) notice(`Resumed ${place}, but the pause on everywhere still refuses new requests there.`, "warn");
  else notice(`Resumed ${place}.`);
  await refresh();
  restoreFocus(key, where, before);
}

/**
 * Drops a request waiting for its worker, or (`sent`) one sent to it and not acknowledged. A 404
 * means it's neither any more (taken, or acknowledged meanwhile): the refresh then removes its row.
 * @param {{ owner: string, id: string, sent?: boolean }} h
 * @param {HTMLElement} button
 */
async function drop(h, button) {
  const name = nameOf(h.owner);
  if (!window.confirm(dropQuestion(name, Boolean(h.sent)))) return;
  const key = button.dataset.key ?? `drop:${h.owner}:${h.id}`;
  const where = sectionOf(button);
  const before = keysIn($(where));
  setBusy(key, true);
  const answer = await send("drop", { owner: h.owner, id: h.id });
  setBusy(key, false);
  if (!answer) return;
  if (!answer.ok) failed(`drop ${name}'s request`, answer);
  else if (answer.data.told === false) notice("Dropped, but the sender couldn't be told.", "warn");
  else notice("Dropped.");
  await refresh();
  restoreFocus(key, where, before);
}

/**
 * "Back up now", from the backup line or the attention item.
 * @param {HTMLElement} button
 */
async function backUp(button) {
  const key = button.dataset.key ?? "backup:line";
  setBusy(key, true);
  const answer = await send("backup", {});
  setBusy(key, false);
  if (!answer) return;
  if (!answer.ok) failed("back up", answer);
  else notice(`Backed up to ${answer.data.file}. ${plural(answer.data.kept ?? 0, "backup")} kept.`);
  await refresh();
  // The attention item goes once the backup is fresh: focus then goes to the backup line's button.
  restoreFocus(find(document, `[data-key="${CSS.escape(key)}"]`) ? key : "backup:line", "backup");
}

/** "Sign out other sessions": ends every admin page session but this one. */
async function logoutOthers() {
  const button = /** @type {HTMLButtonElement} */ ($("logout-others"));
  if (!window.confirm("Sign out every other admin page session (another browser or a phone left signed in)? This one stays signed in.")) return;
  button.disabled = true;
  const answer = await send("logout_others", {});
  button.disabled = false;
  if (!answer) return;
  if (answer.ok) notice(`Signed out ${plural(answer.data.signedOut ?? 0, "other session")}.`);
  else failed("sign out the other sessions", answer);
  await refresh();
  // The refresh hides the button once no other session is left; focus then goes to Sign out, next to it.
  const active = document.activeElement;
  if (!active || active === document.body || active === button) (button.hidden ? $("logout") : button).focus();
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

// ---- The tick marks: a preview card, and ticks that grow under the pointer ----------------------------

/** The relay's facts as last drawn (relayFacts), for the tick marks' preview cards. @type {ReturnType<typeof relayFacts>} */
let tickFacts = [];
/** The tick whose card is showing. @type {HTMLAnchorElement | null} */
let tickShown = null;

/**
 * What a tick's card says about its section, now: a line or a few, plain text (times as "3 h ago").
 * The relay's own facts (Slack, the database, workers, quota, settings, log, backups) live here on a
 * wide screen, where The relay's list isn't shown.
 * @param {string} href the tick's link, e.g. "#quota"
 */
function tickLines(href) {
  const now = relayNow();
  const fact = (label) => tickFacts.find((f) => f.label === label);
  const said = (/** @type {ReturnType<typeof relayFacts>[number] | undefined} */ f) => (f ? [f.value, ...f.more.map((m) => partsText(m, now))] : []);
  switch (href) {
    case "#now": {
      const slack = fact("Slack");
      const db = fact("Database");
      return [
        $("verdict").textContent ?? "",
        ...(slack ? [`Slack: ${slack.value.toLowerCase()}${slack.more.length ? ` (${partsText(slack.more[0], now)})` : ""}`] : []),
        ...(db ? [`Database: ${db.value.toLowerCase()}`] : []),
      ];
    }
    case "#people":
      return [$("people-sub").textContent ?? "", ...said(fact("Workers")).slice(1)];
    case "#history":
      return [$("history-since").textContent ?? ""];
    case "#quota":
      return said(fact("Slack quota"));
    case "#settings":
      return said(fact("Settings"));
    case "#log-section":
      return said(fact("Relay log"));
    case "#backup":
      return said(fact("Backups"));
    default:
      return [];
  }
}

/** Shows `a`'s card beside it, or redraws the one showing (a new state arrived); hides it with null. */
function showTickCard(/** @type {HTMLAnchorElement | null} */ a) {
  const card = $("tick-card");
  tickShown = a;
  if (!a) {
    card.hidden = true;
    return;
  }
  $("tick-card-title").textContent = a.textContent ?? "";
  $("tick-card-lines").replaceChildren(
    ...tickLines(a.getAttribute("href") ?? "")
      .filter(Boolean)
      .map((t) => el("li", { text: t })),
  );
  card.hidden = false;
  // To the tick's left, level with it, kept inside the window.
  const r = a.getBoundingClientRect();
  const h = card.offsetHeight;
  card.style.setProperty("left", `${Math.round(Math.max(8, r.left - card.offsetWidth - 12))}px`);
  card.style.setProperty("top", `${Math.round(Math.min(Math.max(8, r.top + r.height / 2 - h / 2), window.innerHeight - h - 8))}px`);
}

/**
 * Keeps an open card up to date as the state changes, and each tick's description (what its card
 * says, for screen readers: the card itself is only drawn on hover and focus).
 */
function drawTickCard() {
  for (const a of /** @type {NodeListOf<HTMLAnchorElement>} */ (document.querySelectorAll("#ticks a"))) {
    const desc = document.getElementById(a.getAttribute("aria-describedby") ?? "");
    const text = tickLines(a.getAttribute("href") ?? "")
      .filter(Boolean)
      .join(". ");
    if (desc && desc.textContent !== text) desc.textContent = text;
  }
  if (tickShown) showTickCard(tickShown);
}

/**
 * The tick marks: a card on hover or keyboard focus; and, like a dock, ticks near the pointer grow
 * (--near, 0 to 1, by distance), so the strip reads as one control. Esc or scrolling hides the card.
 */
function setupTicks() {
  const strip = $("ticks");
  const ticks = /** @type {HTMLAnchorElement[]} */ ([...strip.querySelectorAll("a")]);
  strip.addEventListener("pointermove", (e) => {
    for (const a of ticks) {
      const r = a.getBoundingClientRect();
      const d = Math.abs(e.clientY - (r.top + r.height / 2));
      a.style.setProperty("--near", String(Math.max(0, 1 - d / 56).toFixed(2)));
    }
  });
  strip.addEventListener("pointerleave", () => {
    for (const a of ticks) a.style.removeProperty("--near");
    showTickCard(null);
  });
  for (const a of ticks) {
    a.addEventListener("pointerenter", () => showTickCard(a));
    a.addEventListener("focus", () => showTickCard(a));
    a.addEventListener("blur", () => tickShown === a && showTickCard(null));
    a.addEventListener("click", () => showTickCard(null));
  }
  document.addEventListener("keydown", (e) => e.key === "Escape" && showTickCard(null));
  window.addEventListener("scroll", () => tickShown && showTickCard(null), { passive: true });
}

// ---- The panel, tooltips, History's filter -------------------------------------------------------

/** History's groups, as the filter lists them. */
const HISTORY_GROUPS = /** @type {const} */ ([
  ["requests", "Requests"],
  ["admin", "Admin changes"],
  ["security", "Security and limits"],
]);

/**
 * The filter button's state: a count of the groups shown when not all are (so a filter left on is
 * never hidden), and a name that says what's shown.
 */
function drawFilterButton() {
  const on = HISTORY_GROUPS.filter(([g]) => historyShown[g]);
  const all = on.length === HISTORY_GROUPS.length;
  const button = $("history-filter");
  const count = $("history-filter-count");
  count.hidden = all;
  count.textContent = all ? "" : String(on.length);
  button.classList.toggle("active", !all);
  const says = all ? "Filter Activity: showing everything" : `Filter Activity: showing ${on.map(([, l]) => l).join(", ") || "nothing"}`;
  button.setAttribute("aria-label", says);
  button.dataset.tip = all ? "Filter" : `Showing ${on.map(([, l]) => l.toLowerCase()).join(", ") || "nothing"}`;
}

/** The filter's body: one checkbox per group. */
function filterBody() {
  return [
    el(
      "fieldset",
      { class: "checks" },
      el("legend", { class: "vh", text: "Show in Activity" }),
      HISTORY_GROUPS.map(([g, label]) =>
        el(
          "label",
          { class: "check" },
          el("input", {
            type: "checkbox",
            "data-key": `filter:${g}`,
            checked: historyShown[g],
            onchange: (/** @type {Event} */ e) => {
              historyShown[g] = /** @type {HTMLInputElement} */ (e.currentTarget).checked;
              if (last) drawHistory(last);
            },
          }),
          label,
        ),
      ),
    ),
  ];
}

/**
 * What the panel shows: the data-key of the control that opened it (focus goes back there), its
 * title and its body, drawn from the state each time it changes, so the panel keeps up while
 * open. `anchor`: a menu under that control (a computer), not a modal; on a phone it's always a
 * sheet from the bottom.
 * @type {{ key: string, title: string, body: (s: AdminState) => Array<Node | string | null>, anchor?: boolean } | null}
 */
let panel = null;
/** The panel's content as last drawn (see drawPanel). */
let panelDrawn = "";

const onPhone = () => Boolean(window.matchMedia?.("(max-width: 640px)").matches);

/**
 * Opens the panel (admin.html #panel) with `spec`, beside `opener` when it's a menu.
 * @param {NonNullable<typeof panel>} spec
 * @param {HTMLElement} [opener]
 */
function openPanel(spec, opener) {
  const d = /** @type {HTMLDialogElement} */ ($("panel"));
  if (d.open) d.close();
  panel = spec;
  panelDrawn = "";
  drawPanel();
  const menu = Boolean(spec.anchor && opener) && !onPhone();
  d.classList.toggle("menu", menu);
  menuOpener = menu && opener ? opener : null;
  menuSeen = false;
  if (menu && opener) {
    d.show();
    placeMenu();
    find(d, "#panel-body input, #panel-body button")?.focus();
  } else {
    d.style.removeProperty("top");
    d.style.removeProperty("left");
    d.showModal();
  }
}

/** The control a menu hangs under, while one is open. @type {HTMLElement | null} */
let menuOpener = null;
/** Whether that control has been on the screen since the menu opened (a scroll may be bringing it in). */
let menuSeen = false;

/**
 * Puts the menu under its control's right edge. False once the control has been on the screen and
 * left it (scrolled away); while a scroll is still bringing it in, the menu waits for it.
 */
function placeMenu() {
  const d = /** @type {HTMLDialogElement} */ ($("panel"));
  if (!menuOpener) return false;
  const r = menuOpener.getBoundingClientRect();
  const onScreen = r.bottom > 0 && r.top < window.innerHeight;
  if (!onScreen) return !menuSeen;
  menuSeen = true;
  d.style.setProperty("top", `${Math.round(r.bottom + 6)}px`);
  d.style.setProperty("left", `${Math.round(Math.max(8, r.right - d.offsetWidth))}px`);
  return true;
}

/** Draws the panel's body again when what it shows changed, keeping focus on the same control. */
function drawPanel() {
  if (!panel || !last) return;
  const nodes = panel.body(last);
  const holder = el("div", {}, nodes);
  // What it says, times aside: the times in it keep themselves up to date (tick).
  const copy = /** @type {HTMLElement} */ (holder.cloneNode(true));
  for (const t of copy.querySelectorAll("time")) t.textContent = "";
  const says = copy.textContent ?? "";
  $("panel-title").textContent = panel.title;
  if (says === panelDrawn) return;
  panelDrawn = says;
  const body = $("panel-body");
  const active = document.activeElement;
  const key = active instanceof HTMLElement && body.contains(active) ? active.dataset.key : undefined;
  body.replaceChildren(...holder.childNodes);
  if (key) find(body, `[data-key="${CSS.escape(key)}"]`)?.focus();
}

/**
 * Opens the lane sheet (admin.html #lane-sheet) on `owner`: a modal on a computer, a sheet from the
 * bottom on a phone. Its head (name, ID, close) stays put and the lane under it scrolls, so a short
 * lane and a long one both fit. A request's ID inside it opens the panel on top of it.
 * @param {string} owner
 */
function openLaneSheet(owner) {
  const d = /** @type {HTMLDialogElement} */ ($("lane-sheet"));
  sheetOwner = owner;
  sheetDrawn = "";
  sheetMoreOpen = false;
  $("lane-sheet-body").replaceChildren();
  drawLaneSheet();
  $("lane-sheet-body").scrollTop = 0;
  if (!d.open) d.showModal();
}

/**
 * Draws the lane sheet from the last state, when it's open: again on every state, so it keeps up,
 * but only when what it says changed (times aside: they keep themselves up to date), so a poll
 * never moves its scroll or takes focus off a button. Someone who's gone from the list keeps their
 * sheet until it's closed, saying so.
 */
function drawLaneSheet() {
  if (!sheetOwner || !last) return;
  const s = last;
  const owner = sheetOwner;
  const listed = laneOwners(s).includes(owner);
  const isAdmin = normalizeSlackId(owner) === normalizeSlackId(s.relay.adminId);
  const name = nameOf(owner);
  const head = el(
    "div",
    {},
    el("h2", { id: "lane-sheet-title", tabindex: "-1" }, el("span", { class: "lane-name", text: name })),
    el(
      "p",
      { class: "lane-sheet-sub" },
      name !== owner ? el("code", { class: "id", text: owner }) : null,
      isAdmin ? el("span", { class: "tag", text: "Relay admin" }) : null,
    ),
  );
  const body = listed ? [lane(s, owner, smallerNotes(s), true)] : [el("p", { class: "muted", text: `${name} is no longer on the list.` })];
  const holder = el("div", {}, head, el("div", {}, body));
  const copy = /** @type {HTMLElement} */ (holder.cloneNode(true));
  for (const t of copy.querySelectorAll("time")) t.textContent = "";
  const says = copy.textContent ?? "";
  if (says === sheetDrawn) return;
  sheetDrawn = says;
  const box = $("lane-sheet-body");
  const active = document.activeElement;
  const key = active instanceof HTMLElement && box.contains(active) ? active.dataset.key : undefined;
  // Each side scrolls on its own and is drawn again here: where each was scrolled to is kept.
  const scrolled = [".sheet-side", ".sheet-list"].map((sel) => find(box, sel)?.scrollTop ?? 0);
  $("lane-sheet-who").replaceChildren(...head.childNodes);
  box.replaceChildren(...body);
  [".sheet-side", ".sheet-list"].forEach((sel, i) => {
    const side = find(box, sel);
    if (side) side.scrollTop = scrolled[i] ?? 0;
  });
  if (key) find(box, `[data-key="${CSS.escape(key)}"]`)?.focus();
}

/** Wires up the lane sheet: closes on its close button, a click beside it, Esc, a link inside it. */
function setupLaneSheet() {
  const d = /** @type {HTMLDialogElement} */ ($("lane-sheet"));
  // "More" is hidden on a computer, so a shut one would hide the details there: turning a phone
  // sideways (or widening the window) past the phone width opens it, and narrowing it again puts
  // back what was chosen on the phone.
  window.matchMedia?.("(max-width: 640px)").addEventListener?.("change", () => {
    const more = /** @type {HTMLDetailsElement | null} */ (find($("lane-sheet-body"), ".sheet-more"));
    if (more) more.open = sheetMoreOpen || !onPhone();
  });
  /** @type {HTMLElement | null} */
  let linkTarget = null;
  d.addEventListener("close", () => {
    const owner = sheetOwner;
    sheetOwner = null;
    sheetDrawn = "";
    $("lane-sheet-body").replaceChildren();
    if (linkTarget) {
      const target = linkTarget;
      linkTarget = null;
      if (!target.hasAttribute("tabindex")) target.setAttribute("tabindex", "-1");
      return target.focus({ preventScroll: true });
    }
    if (owner) find(document, `[data-key="${CSS.escape(`lane:${owner}`)}"]`)?.focus({ preventScroll: true });
  });
  d.addEventListener("click", (e) => {
    const t = /** @type {HTMLElement} */ (e.target);
    const link = t.closest("a[href^='#']");
    if (link) linkTarget = document.getElementById((link.getAttribute("href") ?? "").slice(1));
    if (t === d || t.closest("[data-close]") || link) d.close();
  });
}

/** Wires up the panel: closes on its close button, a click beside it, Esc, a link inside it. */
function setupPanel() {
  const d = /** @type {HTMLDialogElement} */ ($("panel"));
  d.addEventListener("close", () => {
    const key = panel?.key;
    panel = null;
    panelDrawn = "";
    menuOpener = null;
    $("history-filter").setAttribute("aria-expanded", "false");
    // Closed by a link inside it: focus goes where the link went, not back to the opener.
    if (linkTarget) {
      const target = linkTarget;
      linkTarget = null;
      if (!target.hasAttribute("tabindex")) target.setAttribute("tabindex", "-1");
      return target.focus({ preventScroll: true });
    }
    if (key) find(document, `[data-key="${CSS.escape(key)}"]`)?.focus({ preventScroll: true });
  });
  /** @type {HTMLElement | null} */
  let linkTarget = null;
  // A click on the backdrop lands on the dialog itself (its contents fill it, edge to edge).
  d.addEventListener("click", (e) => {
    const t = /** @type {HTMLElement} */ (e.target);
    const link = t.closest("a[href^='#']");
    if (link) linkTarget = document.getElementById((link.getAttribute("href") ?? "").slice(1));
    if (t === d || t.closest("[data-close]") || link) d.close();
  });
  // A menu belongs to its button: it follows it while the page scrolls (a smooth scroll may still
  // be settling as it opens), and closes once the button is off the screen or focus leaves it.
  window.addEventListener(
    "scroll",
    () => {
      if (d.open && d.classList.contains("menu") && !placeMenu()) d.close();
    },
    { passive: true },
  );
  d.addEventListener("focusout", (e) => {
    const to = /** @type {Node | null} */ (e.relatedTarget);
    if (d.classList.contains("menu") && !(to && d.contains(to))) d.close();
  });
  // A press outside a menu shuts it, except on the control that opened it, whose own click does.
  document.addEventListener("pointerdown", (e) => {
    const t = /** @type {Element} */ (e.target);
    if (!d.open || !d.classList.contains("menu") || d.contains(t)) return;
    if (panel && t.closest?.(`[data-key="${CSS.escape(panel.key)}"]`)) return;
    d.close();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && d.open && d.classList.contains("menu")) d.close();
  });
}

/**
 * The page's tooltip: one element at the end of <body> (nothing clips it), beside whatever has
 * data-tip (or data-tip-from: the id of an element whose text it shows). It shows on hover and on
 * keyboard focus; Esc or scrolling hides it. A "?" button (button.help) pins its explanation open
 * on a press, since touch screens have no hover; on a touch screen, any other button with a tip
 * shows it for a moment when pressed.
 */
function setupTips() {
  const tip = el("div", { id: "tip", role: "tooltip", hidden: true });
  document.body.append(tip);
  /** @type {Element | null} */
  let owner = null;
  let pinned = false;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  const textOf = (/** @type {HTMLElement} */ t) => t.dataset.tip ?? (t.dataset.tipFrom ? (document.getElementById(t.dataset.tipFrom)?.textContent ?? "") : "");
  const show = (/** @type {HTMLElement} */ t, pin = false) => {
    const text = textOf(t);
    if (!text) return;
    // A control whose word is on show needs no tooltip saying it again.
    const label = t.querySelector(".label");
    if (label && /** @type {HTMLElement} */ (label).offsetWidth > 1) return;
    owner = t;
    pinned = pin;
    // An open modal sits in the top layer, above anything in <body>: the tip goes inside it.
    const layer = t.closest("dialog[open]") ?? document.body;
    if (tip.parentElement !== layer) layer.append(tip);
    tip.textContent = text;
    tip.classList.toggle("long", text.length > 60);
    tip.hidden = false;
    const r = t.getBoundingClientRect();
    const w = tip.offsetWidth;
    const h = tip.offsetHeight;
    const above = r.top - h - 8 >= 8;
    tip.style.setProperty("left", `${Math.round(Math.min(Math.max(8, r.left + r.width / 2 - w / 2), window.innerWidth - w - 8))}px`);
    tip.style.setProperty("top", `${Math.round(above ? r.top - h - 8 : r.bottom + 8)}px`);
  };
  const hide = () => {
    tip.hidden = true;
    owner = null;
    pinned = false;
  };
  const target = (/** @type {Event} */ e) =>
    e.target instanceof Element ? /** @type {HTMLElement | null} */ (e.target.closest("[data-tip], [data-tip-from]")) : null;
  document.addEventListener("pointerover", (e) => {
    const t = target(e);
    if (e.pointerType !== "touch" && !pinned && t && t !== owner) show(t);
  });
  document.addEventListener("pointerout", (e) => {
    const t = target(e);
    if (!pinned && t && t === owner && !t.contains(/** @type {Node | null} */ (e.relatedTarget))) hide();
  });
  document.addEventListener("focusin", (e) => {
    const t = target(e);
    if (t?.matches(":focus-visible")) show(t);
  });
  document.addEventListener("focusout", (e) => {
    if (target(e) === owner) hide();
  });
  document.addEventListener(
    "keydown",
    (e) => {
      if (e.key !== "Escape" || tip.hidden) return;
      // The first Esc hides the tooltip; a dialog under it stays open for the next.
      e.preventDefault();
      e.stopPropagation();
      hide();
    },
    true,
  );
  window.addEventListener("scroll", () => tip.hidden || hide(), { passive: true });
  document.addEventListener("click", (e) => {
    const help = e.target instanceof Element ? /** @type {HTMLElement | null} */ (e.target.closest("button.help")) : null;
    if (help) {
      if (pinned && owner === help) hide();
      else show(help, true);
    } else if (pinned) hide();
  });
  document.addEventListener("pointerdown", (e) => {
    const t = target(e);
    if (e.pointerType !== "touch" || !t || t.matches("button.help")) return;
    show(t);
    clearTimeout(timer);
    timer = setTimeout(() => owner === t && !pinned && hide(), 1500);
  });
}

/**
 * The height of what stays at the top (the bar and its banners), as --bar-h, so a link to a
 * section scrolls its heading to just under it (scroll-margin-top in admin.css), whatever the
 * bar's height on this screen.
 */
function trackBarHeight() {
  const bar = /** @type {HTMLElement} */ (document.querySelector(".sticky"));
  const set = () => document.documentElement.style.setProperty("--bar-h", `${Math.ceil(bar.getBoundingClientRect().height)}px`);
  set();
  if (typeof ResizeObserver !== "undefined") new ResizeObserver(set).observe(bar);
}

/** The theme this browser chose, or "system" (also when storage can't be read). */
function savedTheme() {
  try {
    const t = localStorage.getItem(THEME_KEY);
    return THEMES.includes(/** @type {any} */ (t)) ? /** @type {(typeof THEMES)[number]} */ (t) : "system";
  } catch {
    return "system";
  }
}

/**
 * Shows `theme` (data-theme on <html>; none for System, which the CSS takes from the OS) and draws
 * the theme button: the current theme's icon and name, and what a press switches to.
 * @param {(typeof THEMES)[number]} theme
 */
function showTheme(theme) {
  if (theme === "system") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = theme;
  const button = $("theme");
  const says = `Theme: ${THEME_NAMES[theme]}. Switch to ${THEME_NAMES[nextTheme(theme)]}`;
  button.replaceChildren(...iconAndLabel(theme, THEME_NAMES[theme]));
  button.setAttribute("aria-label", says);
  button.dataset.tip = says;
}

function start() {
  setupTips();
  setupTicks();
  setupPanel();
  setupLaneSheet();
  trackBarHeight();
  showTheme(savedTheme());
  // A theme picked in another tab of this page shows here too.
  window.addEventListener("storage", (e) => {
    if (e.key === THEME_KEY || e.key === null) showTheme(savedTheme());
  });
  $("theme").addEventListener("click", () => {
    const theme = nextTheme(document.documentElement.dataset.theme);
    try {
      if (theme === "system") localStorage.removeItem(THEME_KEY);
      else localStorage.setItem(THEME_KEY, theme);
    } catch {
      // No storage (a private window): the choice lasts until the page is closed.
    }
    showTheme(theme);
  });
  makeScrollable();
  for (const table of document.querySelectorAll("main table"))
    table.replaceChildren(el("tbody", {}, el("tr", {}, el("td", { class: "empty", text: "Loading…" }))));
  // Controls written in admin.html name their icon (data-icon): it goes in before their word.
  for (const control of /** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll("[data-icon]")))
    control.prepend(icon(/** @type {keyof typeof ICONS} */ (control.dataset.icon)));
  for (const button of /** @type {NodeListOf<HTMLButtonElement>} */ (document.querySelectorAll("form button[type=submit]")))
    button.dataset.text = (button.querySelector(".label") ?? button).textContent ?? "";
  $("allow-form").addEventListener("submit", (e) => {
    e.preventDefault();
    allow(e.currentTarget);
  });
  $("pause-form").addEventListener("submit", (e) => {
    e.preventDefault();
    pause(e.currentTarget);
  });
  // A field's error goes as soon as it's edited.
  $("allow-user").addEventListener("input", (e) => fieldError(/** @type {HTMLInputElement} */ (e.currentTarget), $("allow-error"), ""));
  $("pause-scope").addEventListener("input", (e) => fieldError(/** @type {HTMLInputElement} */ (e.currentTarget), $("pause-error"), ""));
  // A tap on an action's message dismisses it (on a phone it covers the bottom of the screen), but
  // not when it ends a text selection, so its text can still be copied.
  for (const id of ["action-error", "status", "lane-sheet-error", "lane-sheet-status"])
    $(id).addEventListener("click", () => {
      const sel = window.getSelection();
      if (sel && !sel.isCollapsed && sel.anchorNode && $(id).contains(sel.anchorNode)) return;
      clearTimeout(noticeTimers[id]);
      clearNotice(id);
    });
  $("logout").addEventListener("click", logout);
  $("logout-others").addEventListener("click", logoutOthers);
  // Pause… opens the pause form in its dialog; it closes after a pause, or with Esc or Close.
  const pauseDialog = /** @type {HTMLDialogElement} */ ($("pause-dialog"));
  $("pause-toggle").addEventListener("click", () => {
    pauseDialog.showModal();
    $("pause-scope").focus();
  });
  pauseDialog.addEventListener("click", (e) => {
    const t = /** @type {HTMLElement} */ (e.target);
    if (t === pauseDialog || t.closest("[data-close]")) pauseDialog.close();
  });
  pauseDialog.addEventListener("close", () => $("pause-toggle").focus());
  $("history-filter").addEventListener("click", (e) => {
    const d = /** @type {HTMLDialogElement} */ ($("panel"));
    if (d.open && panel?.key === "history-filter") return d.close();
    openPanel({ key: "history-filter", title: "Show in Activity", anchor: true, body: filterBody }, /** @type {HTMLElement} */ (e.currentTarget));
    $("history-filter").setAttribute("aria-expanded", "true");
  });
  // A link into a folded section (a "Show" link, a nav link) opens the fold first.
  document.addEventListener("click", (e) => {
    const a = /** @type {HTMLElement} */ (e.target).closest?.("a[href^='#']");
    if (a) reveal((a.getAttribute("href") ?? "").slice(1));
  });
  window.addEventListener("hashchange", () => reveal(window.location.hash.slice(1)));
  markNavOnScroll();
  // A state that arrived during a selection is drawn once the selection ends.
  document.addEventListener("selectionchange", () => pending && !selecting() && show(pending));
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) refresh();
    schedule();
  });
  setInterval(tick, 1000);
  refresh().then(() => {
    reveal(window.location.hash.slice(1));
    schedule();
  });
}

if (typeof document !== "undefined") {
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();
}
