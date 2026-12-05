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
// The page is one scroll in four parts (admin.html): Now (what needs attention, waiting and live
// requests, pauses), People, History and System (backups, quota, settings, log; the last three
// folded). Section ids are a contract with the nav links, the "Show" links and the tests.

/** @typedef {import("../admin.ts").AdminState} AdminState */
/** @typedef {import("../admin.ts").AdminAnswers} AdminAnswers */
/** @typedef {AdminState["people"][number]} Person */
/** @typedef {AdminState["held"][number]} Held */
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

// ---- Pure helpers (exported for the tests) ------------------------------------------------------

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
 * (state.dmUsers), else its ID. Other channels' names are never looked up.
 * @param {Pick<AdminState, "dmUsers" | "names">} s
 * @param {string | null | undefined} channel
 */
export function channelText(s, channel) {
  if (!channel) return "–";
  const who = s.dmUsers?.[channel];
  return who ? `DM with ${s.names[who] || who}` : channel;
}

/** A row's id on the page: kind and parts, with anything but letters, digits, _ and - made _. */
export function rowId(kind, ...parts) {
  return `${kind}-${parts.join("-")}`.replace(/[^\w-]/g, "_");
}

/** A person's name, or their ID when the relay doesn't know it. */
/** @type {(s: AdminState, id: string) => string} */
const nameIn = (s, id) => s.names[id] || id;

/**
 * Requests that look stuck, as attention items: (a) a connected worker that hasn't acknowledged a
 * request sent at least limits.stuckUnackedMs ago (it acks once it has saved one, which can wait
 * behind the one before), and (b) runs that failed within limits.failedRecentMs.
 * @param {AdminState} s
 */
export function stuckItems(s) {
  const items = [];
  for (const p of s.people)
    if (p.connected && p.oldestUnackedAt && s.now - p.oldestUnackedAt >= s.limits.stuckUnackedMs)
      items.push({
        kind: "warn",
        key: `unacked:${p.user}`,
        text: `${nameIn(s, p.user)}'s worker hasn't acknowledged a request sent`,
        href: `#${rowId("person", p.user)}`,
        at: p.oldestUnackedAt,
      });
  for (const x of s.runs)
    if (x.status === "failed" && s.now - x.updatedAt <= s.limits.failedRecentMs)
      items.push({
        kind: "warn",
        key: `failed:${x.owner}:${x.id}`,
        text: `${nameIn(s, x.owner)}'s request in ${channelText(s, x.channel)} failed`,
        href: `#${rowId("run", x.owner, x.id)}`,
        at: x.updatedAt,
      });
  return items;
}

/**
 * Slack methods whose last minute is at least limits.quotaWarnShare of their tier's limit, as
 * attention items: a warning before Slack starts answering 429.
 * @param {AdminState} s
 */
export function quotaItems(s) {
  return s.quota.methods
    .filter((m) => m.limit && m.lastMinute >= m.limit * s.limits.quotaWarnShare)
    .map((m) => ({
      kind: "warn",
      key: `quota-near:${m.method}`,
      text: `${m.method} made ${m.lastMinute} of about ${m.limit} calls Slack allows a minute: close to being throttled.`,
      href: "#quota",
    }));
}

/**
 * What needs the admin's attention, most serious first, from one state. Each item: `kind` (bad or
 * warn), `key` (what it's about, unique among the items, so focus can follow its "Show" link across
 * redraws), `text`, where to look (`href`: a section or row on the page, or the request's Slack
 * thread for one needing input), and a time to show after the text: `until` (time left) or `at`
 * (how long ago). Empty when all is well.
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
  for (const [i, w] of (s.settingsWarnings ?? []).entries()) add("bad", `setting:${i}`, w, "#settings");
  for (const p of s.people.filter((x) => x.revokedButConnected))
    add(
      "bad",
      `revoked:${p.user}`,
      `${nameIn(s, p.user)} isn't on the list, but their worker is still connected. The relay closes it at its next check.`,
      `#${rowId("person", p.user)}`,
    );
  const b = backupState(s.backup, s.now);
  // With "Back up now" on this relay, the item carries the button too (`backup`).
  const backUp = s.canBackUp ? { backup: true } : {};
  if (b?.problem) add("bad", "backup", `Backups are failing: ${b.problem}`, "#backup", backUp);
  else if (b?.stale) add("warn", "backup", "The newest backup is from", "#backup", { at: s.backup?.lastOkAt, ...backUp });
  for (const q of s.quota.paused) add("warn", `quota:${q.client}`, `Slack is throttling the relay's ${q.client}. They resume in`, "#quota", { until: q.until });
  items.push(...quotaItems(s));
  for (const h of s.held)
    add(
      "warn",
      `held:${h.owner}:${h.id}`,
      `${nameIn(s, h.owner)}'s request in ${channelText(s, h.channel)} is waiting for a worker. It's dropped in`,
      `#${rowId("held", h.owner, h.id)}`,
      { until: h.at + s.limits.queueTtlMs },
    );
  for (const x of s.runs.filter((run) => run.status === "needs_input")) {
    // The next step is in the Slack thread: Show goes there when the worker gave its link.
    const thread = slackLink(x.link);
    add(
      "warn",
      `input:${x.owner}:${x.id}`,
      `${nameIn(s, x.owner)}'s request in ${channelText(s, x.channel)} needs input.`,
      thread ?? `#${rowId("run", x.owner, x.id)}`,
      {
        external: Boolean(thread),
      },
    );
  }
  items.push(...stuckItems(s));
  for (const p of s.people.filter((x) => x.paired && !x.connected && x.staleRuns > 0))
    add("warn", `offline:${p.user}`, `${nameIn(s, p.user)}'s worker is offline with ${plural(p.staleRuns, "request")} on hold.`, `#${rowId("person", p.user)}`);
  if (s.invitesLocalOnly)
    add(
      "warn",
      "invites",
      "RELAY_PUBLIC_URL is on this machine only, so invites work only for a worker here. Set it to the relay's public address.",
      "#settings",
    );
  // Most serious first, keeping the order above within each kind.
  return [...items.filter((i) => i.kind === "bad"), ...items.filter((i) => i.kind !== "bad")];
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
/** Request trails the admin opened (by their summary's data-key), kept open across redraws. */
const openTrails = new Set();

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

/** A channel cell: "DM with <name>" for a known DM channel (its ID under it), else the ID. */
function channel(id) {
  if (!last || !id) return id ?? "–";
  const text = channelText(last, id);
  return text === id ? el("span", { class: "id", text: id }) : el("span", { class: "who" }, el("span", { text }), el("span", { class: "id muted", text: id }));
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
 * "Back up now", on the backup line ("line") or the failing-backups item ("attention").
 * @param {"line" | "attention"} where
 */
const backupButton = (where) =>
  rowButton({ key: `backup:${where}`, text: "Back up now", label: "Back up now", onclick: (e) => backUp(/** @type {HTMLElement} */ (e.currentTarget)) });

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
 * Where focus goes after a row's action (Drop, Revoke, Unpair, Cancel invite, Resume) by data-key:
 * the same control when it's still there; else another control in the same row (the key's part
 * after the first ":", e.g. Revoke once Unpair has gone from that person's row); else, the row
 * having gone, as focusAfterRedraw picks (the next Drop). Null when there's none.
 * @param {string} key
 * @param {string[]} before the section's keys before the action
 * @param {string[]} after the section's keys now
 */
export function focusAfterAction(key, before, after) {
  if (after.includes(key)) return key;
  const row = (k) => k.slice(k.indexOf(":") + 1);
  return after.find((k) => row(k) === row(key)) ?? focusAfterRedraw(key, before, after);
}

/** A section's heading (h2 for People and History, h3 for the cards inside Now and System). */
const heading = (root) => find(root, "h2, h3");

/**
 * Opens what a link to `#id` points into: the folded <details> around it, or the one a folded
 * section (Slack quota, Settings, Relay log) starts with, so "Show" never lands on a closed fold.
 * @param {string} id
 */
function reveal(id) {
  let target = id ? document.getElementById(id) : null;
  if (!target && showAllRuns(id)) {
    target = document.getElementById(id);
    target?.scrollIntoView?.();
  }
  if (!target) return;
  const around = target.closest("details");
  if (around) /** @type {HTMLDetailsElement} */ (around).open = true;
  const fold = target.querySelector(":scope > details.fold");
  if (fold) /** @type {HTMLDetailsElement} */ (fold).open = true;
  markNav(target);
}

/**
 * A link to a run's row (a failed run's Show, History's "Worker run") while "Live only" hides it:
 * unticks the box and redraws the runs so the row is there. False when `id` isn't a run the last
 * state has, or the box is already off.
 * @param {string} id
 */
function showAllRuns(id) {
  const liveOnly = /** @type {HTMLInputElement} */ ($("live-only"));
  if (!id.startsWith("run-") || !liveOnly.checked || !last) return false;
  if (!last.runs.some((x) => rowId("run", x.owner, x.id) === id)) return false;
  liveOnly.checked = false;
  drawRuns(last);
  return true;
}

/**
 * Marks the nav link of the part (Now, People, History, System) that `target` is in with
 * aria-current, so the bar says where a link went.
 * @param {Element} target
 */
function markNav(target) {
  const part = target.closest("#now, #people, #history, #system");
  if (!part) return;
  for (const a of document.querySelectorAll("nav.tabs a")) {
    if (a.getAttribute("href") === `#${part.id}`) a.setAttribute("aria-current", "location");
    else a.removeAttribute("aria-current");
  }
}

/**
 * Draws one section when its data changed, keeping keyboard focus in it when it's rebuilt under
 * it (see focusAfterAction). With nothing left to focus, the section's heading (tabindex="-1" in
 * admin.html, so it can take focus without being in the tab order) takes it, or the Now heading
 * when the section went hidden (see fallbackHeading).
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
 * The heading focus falls back to: the section's own, or, when the section is hidden (Needs
 * attention once its last item goes), the heading of the part it's in (Now), which can take focus.
 * @param {HTMLElement} root
 */
function fallbackHeading(root) {
  const hidden = root.closest("[hidden]");
  if (!hidden) return heading(root);
  const part = hidden.parentElement?.closest("section");
  return part ? heading(part) : null;
}

// ---- Sections -----------------------------------------------------------------------------------

/**
 * The header: version, the pills for what isn't fine (fine ones are left out), and the summary,
 * "All clear" with when it was checked when nothing needs attention and no pill is amber or red.
 * @param {AdminState} s
 * @param {number} attention how many attention items there are
 */
function drawHealth(s, attention) {
  const r = s.relay;
  const workers = workerCounts(s.people);
  const live = s.runs.filter((x) => ACTIVE.has(x.status)).length;
  const backup = backupState(s.backup, s.now);
  /** @type {Array<[string, string] | null>} each pill as [text, kind] ("" for neutral) */
  const pills = [
    r.checks.slack ? null : ["Slack disconnected", "bad"],
    r.slackConnectionsStatus === "extra"
      ? [`${r.slackConnections ?? "Extra"} Slack connections`, "bad"]
      : r.slackConnectionsStatus === "unknown"
        ? ["Slack connections unknown", "warn"]
        : null,
    r.checks.db ? null : ["Database error", "bad"],
    workers.kind === "ok" ? null : [workers.text, workers.kind],
    workers.notPaired ? [`${workers.notPaired} not paired`, ""] : null,
    live ? [plural(live, "live request"), ""] : null,
    r.delivering ? [`${r.delivering} being delivered`, ""] : null,
    s.held.length ? [`${s.held.length} waiting for a worker`, "warn"] : null,
    s.pauses.length ? [plural(s.pauses.length, "pause"), "warn"] : null,
    ...s.quota.paused.map((p) => /** @type {[string, string]} */ ([`Slack ${p.client} paused`, "warn"])),
    r.pairingWaiting ? [`${plural(r.pairingWaiting, "machine")} showing a pairing code`, "warn"] : null,
    backup && backup.kind !== "ok" ? [backup.text, backup.kind] : null,
  ];
  const shown = /** @type {Array<[string, string]>} */ (pills.filter((p) => p !== null));
  section("health", { version: [r.version, r.commit, r.protocol.speaks, r.startedAt], shown }, () => {
    $("version").replaceChildren(`v${r.version}${r.commit ? ` (${r.commit})` : ""} · protocol ${r.protocol.speaks} · up `, time(r.startedAt, "for"));
    $("health").replaceChildren(...shown.map(([text, kind]) => pill(text, kind)));
  });
  // Outside the section cache: the time changes on every read. "All clear" only when nothing needs
  // attention and no pill is amber or red (a pause or a pairing code waiting isn't an attention item).
  const summary = $("summary");
  const clear = attention === 0 && !shown.some(([, kind]) => kind === "warn" || kind === "bad");
  summary.hidden = !clear;
  const text = clear ? `All clear · checked ${new Date(lastOkAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` : "";
  if (summary.textContent !== text) summary.textContent = text;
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

/** @param {ReturnType<typeof attentionItems>} items */
function drawAttention(items) {
  section("attention", { items }, () => {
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
            // The dot's color is the only other sign of how serious it is, and it's hidden from screen readers.
            el("span", { class: "vh", text: item.kind === "bad" ? "Urgent: " : "Warning: " }),
            item.text,
            item.until ? [" ", time(item.until, "left"), "."] : null,
            item.at ? [" ", time(item.at), "."] : null,
            " ",
            item.external
              ? el("a", { href: item.href, target: "_blank", rel: "noopener noreferrer", "data-key": `show:${item.key}`, text: "Open in Slack" })
              : el("a", { href: item.href, "data-key": `show:${item.key}`, text: "Show" }),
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
  if (invite.kind === "open") return el("span", {}, pill("Invite open", "warn"), " expires in ", time(invite.expiresAt, "left"));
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
  const changedAt = machineChangedAt(p.user, s.audit, s.now);
  const changedNote = changedAt ? el("div", {}, pill("Machine changed", "warn"), " ", time(changedAt)) : null;
  if (p.connected)
    return el(
      "span",
      {},
      pill("Online", "ok"),
      " since ",
      time(p.since),
      p.unacked ? el("div", {}, pill(`${p.unacked} unacknowledged`, "warn")) : null,
      changedNote,
    );
  if (p.lastSeen === null) return el("span", {}, pill("Paired, never connected"), changedNote);
  return el(
    "span",
    {},
    pill("Offline", "bad"),
    " · last seen ",
    time(p.lastSeen),
    p.closeReason ? el("div", { class: "muted", text: p.closeReason }) : null,
    changedNote,
  );
}

/**
 * The version cell: the worker's version, "Update needed" when its protocol can't report requests,
 * and "Behind" when it's older than the relay's release.
 * @param {AdminState} s
 * @param {Person} p
 */
function versionCell(s, p) {
  const behind = versionBehind(p.version, s.relay.version) === "behind";
  return el(
    "span",
    {},
    p.version ? `v${p.version}` : "–",
    needsUpdate(p.protocol) ? el("div", {}, pill("Update needed", "warn")) : null,
    behind ? el("div", { title: "Re-run the install command on their machine to update it." }, pill(`Behind (relay v${s.relay.version})`, "warn")) : null,
  );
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

/**
 * A person's row buttons: Send new invite (not paired), Cancel invite (one open), Unpair (a
 * machine paired) and Revoke (not for the relay's own admin).
 * @param {AdminState} s
 * @param {Person} p
 * @param {boolean} isAdmin
 */
function personButtons(s, p, isAdmin) {
  const name = nameOf(p.user);
  const revokeButton = isAdmin
    ? null
    : rowButton({
        key: `revoke:${p.user}`,
        text: "Revoke",
        label: `Revoke ${name}`,
        danger: true,
        onclick: (e) => revoke(p, /** @type {HTMLElement} */ (e.currentTarget)),
      });
  // Revoked but still connected: Revoke again closes that worker now.
  if (p.revokedButConnected) return actionsCell(revokeButton);
  const open = s.invites.some((i) => i.user === p.user);
  return actionsCell(
    p.paired
      ? null
      : rowButton({
          key: `invite:${p.user}`,
          text: "Send new invite",
          label: `Send ${name} a new invite`,
          onclick: (e) => inviteAgain(p, /** @type {HTMLElement} */ (e.currentTarget)),
        }),
    open
      ? rowButton({
          key: `cancel:${p.user}`,
          text: "Cancel invite",
          label: `Cancel ${name}'s open invites`,
          danger: true,
          onclick: (e) => cancelInvites(p, /** @type {HTMLElement} */ (e.currentTarget)),
        })
      : null,
    p.paired
      ? rowButton({
          key: `unpair:${p.user}`,
          text: "Unpair",
          label: `Unpair ${name}'s machine`,
          danger: true,
          onclick: (e) => unpair(p, /** @type {HTMLElement} */ (e.currentTarget)),
        })
      : null,
    revokeButton,
  );
}

/** @param {AdminState} s */
function drawPeople(s) {
  const invites = s.audit.filter((a) => ["invite", "pair", "unpair", "invite_cancelled"].includes(a.action));
  const data = {
    people: s.people,
    invites: s.invites,
    audit: invites,
    names: s.names,
    adminId: s.relay.adminId,
    relayVersion: s.relay.version,
    localOnly: s.invitesLocalOnly,
    // "Machine changed" shows for a week: the time it goes is part of what's drawn.
    changed: s.people.map((p) => machineChangedAt(p.user, s.audit, s.now)),
  };
  section("people", data, () => {
    const local = $("allow-local");
    local.hidden = !s.invitesLocalOnly;
    local.textContent = s.invitesLocalOnly ? LOCAL_INVITE_WARNING : "";
    fill(
      $("people-table"),
      ["Person", "Machine", "Version", "Live", "Waiting", "Drops (24 h)", ACTIONS_HEADER],
      s.people.map((p) => {
        const isAdmin = normalizeSlackId(p.user) === normalizeSlackId(s.relay.adminId);
        const stage =
          p.addedAt || p.pairedAt
            ? el(
                "span",
                { class: "stage muted" },
                p.addedAt ? ["Added ", time(p.addedAt)] : null,
                p.addedAt && p.pairedAt ? " · " : null,
                p.pairedAt ? ["paired ", time(p.pairedAt)] : null,
              )
            : null;
        return {
          id: rowId("person", p.user),
          cells: [
            el("span", {}, person(p.user, isAdmin ? pill("Relay admin") : null), stage),
            machineCell(s, p),
            versionCell(s, p),
            liveCell(p),
            String(p.held),
            dropsCell(p),
            personButtons(s, p, isAdmin),
          ],
        };
      }),
      "Nobody is allowed yet.",
    );
  });
}

/**
 * A run's Request ID cell: the ID, opening into the relay's steps for the requests the worker said
 * went into it, when it said so.
 * @param {AdminState} s
 * @param {Run} x
 */
function runIdCell(s, x) {
  const ids = runRequests(s, x);
  if (!ids.length) return el("td", { class: "id", text: x.id });
  const steps = ids.flatMap((id) => requestTrail(s, id).steps).sort((a, b) => a.at - b.at);
  return el("td", { class: "id" }, trail(`trail:run:${x.owner}:${x.id}`, x.id, [stepList(steps)]));
}

/**
 * A folded trail: a <details> whose open state is kept across redraws (openTrails).
 * @param {string} key
 * @param {string} label
 * @param {Array<HTMLElement | string | null>} body
 */
function trail(key, label, body) {
  return el(
    "details",
    {
      class: "trail",
      open: openTrails.has(key),
      ontoggle: (/** @type {Event} */ e) => {
        if (/** @type {HTMLDetailsElement} */ (e.currentTarget).open) openTrails.add(key);
        else openTrails.delete(key);
      },
    },
    el("summary", { "data-key": key, text: label }),
    ...body,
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

/** @param {AdminState} s */
function drawRuns(s) {
  const liveOnly = /** @type {HTMLInputElement} */ ($("live-only")).checked;
  const runs = s.runs.filter((x) => !liveOnly || ACTIVE.has(x.status));
  const steps = s.events.filter((e) => e.kind === "request");
  section("requests", { runs, liveOnly, names: s.names, dms: s.dmUsers, steps }, () =>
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
        const link = slackLink(x.link);
        const at = link
          ? el("a", { href: link, target: "_blank", rel: "noopener noreferrer", "data-key": `link:${x.id}`, text: channelText(s, x.channel) })
          : channel(x.channel);
        return {
          id: rowId("run", x.owner, x.id),
          cells: [person(x.owner), state, x.source === "jira" ? "Jira" : "Slack", at, time(x.startedAt), time(x.updatedAt), String(x.turns), runIdCell(s, x)],
        };
      }),
      liveOnly ? "Nothing running." : "No requests reported in the last day.",
    ),
  );
}

/** @param {AdminState} s */
function drawHeld(s) {
  section("waiting", { held: s.held, names: s.names, dms: s.dmUsers, ttl: s.limits.queueTtlMs }, () => {
    $("waiting-hint").textContent =
      `Requests whose worker is offline. Each waits up to ${span(s.limits.queueTtlMs)} for the worker to connect, then the sender is told it wasn't delivered.`;
    fill(
      $("held-table"),
      ["Person", "Where", "Why", "Messages", "Waiting", "Dropped in", ACTIONS_HEADER],
      s.held.map((h) => ({
        id: rowId("held", h.owner, h.id),
        cells: [
          person(h.owner),
          channel(h.channel),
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
        ],
      })),
      "Nothing is waiting for a worker.",
    );
  });
}

/** @param {AdminState} s */
function drawPauses(s) {
  const everywhere = s.pauses.some((p) => p.scope === "*");
  section("pauses", { pauses: s.pauses, names: s.names, dms: s.dmUsers }, () =>
    fill(
      $("pauses-table"),
      ["Where", "Reason", "Since", "Ends", ACTIONS_HEADER],
      s.pauses.map((p) => [
        p.scope === "*"
          ? el("span", {}, el("strong", { text: "Everywhere" }), el("div", { class: "muted", text: "All Slack channels" }))
          : el("span", {}, channel(p.scope), everywhere ? el("div", { class: "muted", text: "Also covered by the pause everywhere" }) : null),
        p.reason || "–",
        time(p.at),
        p.until ? el("span", {}, "in ", time(p.until, "left")) : "When resumed",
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
 * @param {AdminState} s
 * @param {RelayEvent} e
 */
function requestCell(s, e) {
  if (!e.requestId) return "–";
  const { steps, runIds } = requestTrail(s, e.requestId);
  const runs = runIds.map((id) => {
    const run = s.runs.find((x) => x.owner === e.user && x.id === id);
    if (!run) return el("p", { class: "muted", text: `Worker run ${id} (no longer reported)` });
    const [label, kind] = STATUS[run.status] || [run.status, ""];
    return el("p", {}, "Worker run ", el("a", { href: `#${rowId("run", run.owner, run.id)}`, text: run.id }), " ", pill(label, kind));
  });
  return el("td", { class: "id" }, trail(`trail:${e.requestId}:${e.at}:${e.detail ?? ""}`, e.requestId, [stepList(steps), ...runs]));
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
    for (const chip of document.querySelectorAll("#history-chips [data-chip]"))
      chip.setAttribute("aria-pressed", String(historyShown[chip.getAttribute("data-chip") ?? ""] ?? false));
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
          e.kind === "request" ? requestCell(s, e) : el("td", { class: "id", text: note || "–" }),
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
        "p",
        {},
        pill(b.text, b.kind),
        backup.lastOkAt ? [" newest ", time(backup.lastOkAt)] : null,
        backup.lastError ? [" · last error ", time(backup.lastErrorAt), `: ${backup.lastError}`] : null,
        s.canBackUp ? [" ", backupButton("line")] : null,
      ),
      step ? el("p", { class: "hint", text: step }) : null,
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
    fill(
      $("settings-table"),
      ["Setting", "Value", "From"],
      s.settings.map((x) => [
        el("td", { class: "id", text: x.key }),
        el("span", {}, x.value, x.problem ? el("div", {}, pill(x.problem, "warn")) : null),
        x.source === "env" ? ".env" : x.source === "default" ? "Default" : "–",
      ]),
      "No settings reported.",
    );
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
  const items = attentionItems(s);
  document.title = items.length ? `(${items.length}) ${TITLE}` : TITLE;
  drawHealth(s, items.length);
  drawSessions(s);
  drawAttention(items);
  drawHeld(s);
  drawRuns(s);
  drawPauses(s);
  drawPeople(s);
  drawHistory(s);
  drawBackup(s);
  drawQuota(s);
  drawSettings(s);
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
  }
  const alert = connectionAlert(connectionProblem);
  if ($("error").textContent !== alert) $("error").textContent = alert;
  const age = $("stale");
  age.hidden = !(stale && lastOkAt);
  if (!age.hidden) age.textContent = `Showing data from ${new Date(lastOkAt).toLocaleTimeString()} (${span(Date.now() - lastOkAt)} ago).`;
  // "All clear" would be stale too while the relay can't be reached.
  if (stale) $("summary").hidden = true;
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
  const answer = await sendInvite(p.user, (busy) => setBusy(key, busy));
  if (!answer) return;
  await refresh();
  restoreFocus(key, "people");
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
  const key = button.dataset.key ?? `revoke:${p.user}`;
  const before = keysIn($("people"));
  setBusy(key, true);
  const answer = await send("revoke", { user: p.user });
  setBusy(key, false);
  if (!answer) return;
  if (answer.ok) notice(...toldText(`Revoked ${name}`, answer.data.told));
  else failed(`revoke ${name}`, answer);
  await refresh();
  restoreFocus(key, "people", before);
}

/**
 * @param {Person} p
 * @param {HTMLElement} button
 */
async function unpair(p, button) {
  const name = nameOf(p.user);
  if (!window.confirm(unpairQuestion(name, p))) return;
  const key = button.dataset.key ?? `unpair:${p.user}`;
  const before = keysIn($("people"));
  setBusy(key, true);
  const answer = await send("unpair", { user: p.user });
  setBusy(key, false);
  if (!answer) return;
  if (answer.ok) notice(...toldText(`Unpaired ${name}'s machine`, answer.data.told));
  else failed(`unpair ${name}`, answer);
  await refresh();
  restoreFocus(key, "people", before);
}

/**
 * @param {Person} p
 * @param {HTMLElement} button
 */
async function cancelInvites(p, button) {
  const name = nameOf(p.user);
  if (!window.confirm(`Cancel ${name}'s open invites? A link they already have stops working. They stay on the list.`)) return;
  const key = button.dataset.key ?? `cancel:${p.user}`;
  const before = keysIn($("people"));
  setBusy(key, true);
  const answer = await send("cancel_invites", { user: p.user });
  setBusy(key, false);
  if (!answer) return;
  if (answer.ok) notice(`Cancelled ${plural(answer.data.cancelled ?? 0, "open invite")} for ${name}.`);
  else failed(`cancel ${name}'s invites`, answer);
  await refresh();
  restoreFocus(key, "people", before);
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
  const before = keysIn($("pauses"));
  setBusy(key, true);
  const answer = await send("resume", { scope });
  setBusy(key, false);
  if (!answer) return;
  if (answer.status === 404) notice(`It wasn't paused ${place}.`, "info");
  else if (!answer.ok) failed(`resume ${place}`, answer);
  else if (answer.data.stillPausedEverywhere) notice(`Resumed ${place}, but the pause on everywhere still refuses new requests there.`, "warn");
  else notice(`Resumed ${place}.`);
  await refresh();
  restoreFocus(key, "pauses", before);
}

/**
 * @param {Held} h
 * @param {HTMLElement} button
 */
async function drop(h, button) {
  const name = nameOf(h.owner);
  if (!window.confirm(`Drop this request from ${name}? They're told it wasn't delivered.`)) return;
  const key = button.dataset.key ?? `drop:${h.owner}:${h.id}`;
  const before = keysIn($("waiting"));
  setBusy(key, true);
  const answer = await send("drop", { owner: h.owner, id: h.id });
  setBusy(key, false);
  if (!answer) return;
  if (!answer.ok) failed(`drop ${name}'s request`, answer);
  else if (answer.data.told === false) notice("Dropped, but the sender couldn't be told.", "warn");
  else notice("Dropped.");
  await refresh();
  restoreFocus(key, "waiting", before);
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
  // A field's error goes as soon as it's edited.
  $("allow-user").addEventListener("input", (e) => fieldError(/** @type {HTMLInputElement} */ (e.currentTarget), $("allow-error"), ""));
  $("pause-scope").addEventListener("input", (e) => fieldError(/** @type {HTMLInputElement} */ (e.currentTarget), $("pause-error"), ""));
  // A tap on an action's message dismisses it (on a phone it covers the bottom of the screen), but
  // not when it ends a text selection, so its text can still be copied.
  for (const id of ["action-error", "status"])
    $(id).addEventListener("click", () => {
      const sel = window.getSelection();
      if (sel && !sel.isCollapsed && sel.anchorNode && $(id).contains(sel.anchorNode)) return;
      clearTimeout(noticeTimers[id]);
      clearNotice(id);
    });
  $("logout").addEventListener("click", logout);
  $("logout-others").addEventListener("click", logoutOthers);
  $("live-only").addEventListener("change", () => last && drawRuns(last));
  $("history-chips").addEventListener("click", (e) => {
    const chip = /** @type {HTMLElement} */ (e.target).closest("[data-chip]");
    const group = chip?.getAttribute("data-chip");
    if (!group || !(group in historyShown)) return;
    historyShown[group] = !historyShown[group];
    if (last) drawHistory(last);
  });
  // A link into a folded section (a "Show" link, a nav link) opens the fold first.
  document.addEventListener("click", (e) => {
    const a = /** @type {HTMLElement} */ (e.target).closest?.("a[href^='#']");
    if (a) reveal((a.getAttribute("href") ?? "").slice(1));
  });
  window.addEventListener("hashchange", () => reveal(window.location.hash.slice(1)));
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
