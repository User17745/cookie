// The admin page's script: reads /api/state every few seconds and draws it. Text only ever goes in
// through textContent, never as HTML, since names and IDs come from workers and Slack.
"use strict";

const REFRESH_MS = 5000;
const ACTIVE = new Set(["queued", "running", "needs_input"]);
const STATUS = {
  queued: ["Queued", "warn"],
  running: ["Running", "ok"],
  needs_input: ["Needs input", "warn"],
  done: ["Done", ""],
  failed: ["Failed", "bad"],
};

let last = null;
let timer = null;

const $ = (id) => document.getElementById(id);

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

/** "just now", "4 min ago", "3 h ago", "2 days ago". */
function ago(ms, now) {
  if (!ms) return "";
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return "just now";
  if (s < 90 * 60) return `${Math.round(s / 60)} min ago`;
  if (s < 36 * 3600) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} days ago`;
}

/** "45 s", "12 min", "2 h 5 min". */
function span(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  const m = Math.round(s / 60);
  return m < 90 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
}

const stamp = (ms) => (ms ? new Date(ms).toLocaleString() : "");
const nameOf = (id) => last?.names[id] || id;

/** Fills a table: a header row, then rows (arrays of cells), or one "empty" row. */
function fill(table, headers, rows, empty) {
  table.replaceChildren(
    el(
      "thead",
      {},
      el(
        "tr",
        {},
        headers.map((h) => el("th", { text: h })),
      ),
    ),
  );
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

function person(id) {
  return el("span", { title: id }, nameOf(id));
}

/** Makes a change; true when it went through. */
async function post(action, body, confirmText) {
  if (confirmText && !window.confirm(confirmText)) return false;
  let ok = false;
  try {
    const res = await fetch(`/api/${action}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-relay-admin": "1" },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) {
      window.location.replace("/");
      return false;
    }
    if (!res.ok) throw new Error(data.error || `${res.status}`);
    showError("");
    ok = true;
  } catch (err) {
    showError(`Couldn't ${action}: ${err.message}`);
  }
  await refresh();
  return ok;
}

function showError(text) {
  $("error").textContent = text;
  $("error").hidden = !text;
}

function drawHealth(s) {
  const r = s.relay;
  $("version").textContent =
    `v${r.version}${r.commit ? ` (${r.commit})` : ""} · protocol ${r.protocol.speaks} (accepts ${r.protocol.accepts}+) · up ${span(s.now - r.startedAt)}`;
  const online = s.people.filter((p) => p.connected).length;
  const live = s.runs.filter((x) => ACTIVE.has(x.status)).length;
  const pills = [
    pill(r.checks.slack ? "Slack connected" : "Slack disconnected", r.checks.slack ? "ok" : "bad"),
    // Slack reports more connections for the app than this relay's: another relay may be taking messages.
    r.warning ? pill(`${r.slackConnections} Slack connections`, "bad") : null,
    pill(r.checks.db ? "Database OK" : "Database error", r.checks.db ? "ok" : "bad"),
    pill(`${online} of ${s.people.length} workers online`, online ? "ok" : ""),
    pill(`${live} live request${live === 1 ? "" : "s"}`, live ? "ok" : ""),
    s.held.length ? pill(`${s.held.length} waiting for a worker`, "warn") : null,
    s.pauses.length ? pill(`${s.pauses.length} pause${s.pauses.length === 1 ? "" : "s"}`, "warn") : null,
    r.pairingWaiting ? pill(`${r.pairingWaiting} pairing`, "warn") : null,
  ];
  $("health").replaceChildren(...pills.filter(Boolean));
  $("warning").textContent = r.warning ?? "";
  $("warning").hidden = !r.warning;
}

function drawPeople(s) {
  fill(
    $("people-table"),
    ["Person", "Member ID", "Machine", "Version", "Protocol", "Live", "Waiting", ""],
    s.people.map((p) => {
      const machine = !p.paired
        ? pill("Not paired")
        : p.connected
          ? el("span", {}, pill("Online", "ok"), ` since ${ago(p.since, s.now)}`)
          : p.lastSeen === null
            ? pill("Paired, never connected")
            : el(
                "span",
                {},
                pill("Offline", "bad"),
                ` · last seen ${ago(p.lastSeen, s.now)}`,
                p.closeReason ? el("div", { class: "muted", text: p.closeReason }) : null,
              );
      return [
        person(p.user),
        el("td", { class: "id", text: p.user }),
        machine,
        p.version ? `v${p.version}` : "",
        p.protocol ? String(p.protocol) : "",
        String(p.live || ""),
        String(p.held || ""),
        el(
          "td",
          { class: "actions" },
          el("button", {
            class: "danger",
            type: "button",
            text: "Revoke",
            onclick: () =>
              post(
                "revoke",
                { user: p.user },
                `Revoke ${nameOf(p.user)}? Their pairing is removed and their worker disconnected. They'd need to be allowed and pair again.`,
              ),
          }),
        ),
      ];
    }),
    "Nobody is allowed yet.",
  );
}

function drawRuns(s) {
  const liveOnly = $("live-only").checked;
  const runs = s.runs.filter((x) => !liveOnly || ACTIVE.has(x.status));
  fill(
    $("runs-table"),
    ["Person", "State", "From", "Where", "Started", "Last change", "Turns", "Request"],
    runs.map((x) => {
      const [label, kind] = STATUS[x.status] || [x.status, ""];
      const state = el(
        "span",
        {},
        pill(label, kind),
        x.heldAt ? el("div", { class: "muted", text: `on hold since ${ago(x.heldAt, s.now)} (worker offline)` }) : null,
      );
      const where = x.link && /^https:\/\//.test(x.link) ? el("a", { href: x.link, target: "_blank", rel: "noopener noreferrer", text: x.channel }) : x.channel;
      return [
        person(x.owner),
        state,
        x.source === "jira" ? "Jira" : "Slack",
        where,
        ago(x.startedAt, s.now),
        ago(x.updatedAt, s.now),
        String(x.turns),
        el("td", { class: "id", text: x.id }),
      ];
    }),
    liveOnly ? "Nothing running." : "No requests reported in the last day.",
  );
}

function drawHeld(s) {
  fill(
    $("held-table"),
    ["Person", "Where", "Why", "Messages", "Waiting", ""],
    s.held.map((h) => [
      person(h.owner),
      h.channel,
      { dm: "DM", mention: "Mention", solo: "Own channel" }[h.trigger] || h.trigger,
      String(h.messages),
      span(s.now - h.at),
      el(
        "td",
        { class: "actions" },
        el("button", {
          class: "danger",
          type: "button",
          text: "Drop",
          onclick: () => post("drop", { owner: h.owner, id: h.id }, `Drop this request from ${nameOf(h.owner)}? They're told it wasn't delivered.`),
        }),
      ),
    ]),
    "Nothing is waiting.",
  );
}

function drawPauses(s) {
  fill(
    $("pauses-table"),
    ["Where", "Reason", "Since", ""],
    s.pauses.map((p) => [
      p.scope === "*" ? el("strong", { text: "Everywhere" }) : p.scope,
      p.reason || "",
      ago(p.at, s.now),
      el(
        "td",
        { class: "actions" },
        el("button", { type: "button", text: "Resume", onclick: () => post("resume", { scope: p.scope === "*" ? "all" : p.scope }) }),
      ),
    ]),
    "Nothing is paused.",
  );
}

/** The "Slack quota" section: per-method bars (a <meter>, since the CSP allows no inline styles). */
function drawQuota(s) {
  const q = s.quota;
  const paused = q.paused.map((p) => `${p.client} paused for another ${span(p.until - s.now)}`);
  const pause = $("quota-pause");
  pause.textContent = paused.length ? `Paused now: ${paused.join(", ")}.` : "Nothing is paused.";
  pause.className = paused.length ? "quota-paused" : "muted";
  fill(
    $("quota-methods"),
    ["Method", "Client", "Tier", "Last minute", ""],
    q.methods.map((m) => [
      el("td", { class: "id", text: m.method }),
      m.client,
      m.tier ? String(m.tier) : "",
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
        : "",
    ]),
    "No Slack calls in the last minute.",
  );
  fill(
    $("quota-limits"),
    ["When", "Method", "Client", "Wait"],
    q.recentLimits.map((r) => [el("span", { title: stamp(r.at) }, ago(r.at, s.now)), el("td", { class: "id", text: r.method }), r.client, `${r.retrySec} s`]),
    "No rate limits since the relay started.",
  );
  fill(
    $("quota-owners"),
    ["Person", "Calls", "Refused (last hour)"],
    q.topOwners.map((o) => [person(o.owner), String(o.calls), o.refused ? String(o.refused) : ""]),
    "No worker calls in the last 10 minutes.",
  );
  const e = q.edits;
  $("quota-edits").textContent =
    `Status-line edits: ${e.saved} merged into a later one (Slack calls saved), ${e.delayed} sent after waiting, ${e.waiting} waiting now.`;
}

function drawSettings(s) {
  fill(
    $("settings-table"),
    ["Setting", "Value"],
    s.settings.map((x) => [el("td", { class: "id", text: x.key }), x.value]),
    "",
  );
}

function drawActivity(s) {
  fill(
    $("audit-table"),
    ["When", "Change", "Who or where", "By", "Note"],
    s.audit.map((a) => [
      el("span", { title: stamp(a.at) }, ago(a.at, s.now)),
      a.action,
      /^[UW][A-Z0-9]+$/.test(a.target) ? person(a.target) : a.target,
      /^[UW][A-Z0-9]+$/.test(a.actor) ? person(a.actor) : a.actor,
      a.detail || "",
    ]),
    "No admin changes recorded yet.",
  );
  const log = $("log");
  const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 20;
  log.textContent = s.log.join("\n") || "Nothing logged yet.";
  if (atBottom) log.scrollTop = log.scrollHeight;
}

function draw(s) {
  last = s;
  drawHealth(s);
  drawPeople(s);
  drawRuns(s);
  drawHeld(s);
  drawPauses(s);
  drawQuota(s);
  drawSettings(s);
  drawActivity(s);
  $("updated").textContent = `Updated ${new Date(s.now).toLocaleTimeString()}`;
}

async function refresh() {
  try {
    const res = await fetch("/api/state");
    // Signed out (the session ended, or the relay restarted): back to the sign-in page.
    if (res.status === 401) return window.location.replace("/");
    if (!res.ok) throw new Error(`${res.status}`);
    draw(await res.json());
    if ($("error").textContent.startsWith("Can't reach")) showError("");
  } catch (err) {
    showError(`Can't reach the relay (${err.message}). Is it running?`);
  }
}

function schedule() {
  clearTimeout(timer);
  if (!document.hidden)
    timer = setTimeout(async () => {
      await refresh();
      schedule();
    }, REFRESH_MS);
}

document.addEventListener("DOMContentLoaded", () => {
  $("allow-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const input = e.target.elements.user;
    post("allow", { user: input.value.trim() }).then((ok) => ok && (input.value = ""));
  });
  $("pause-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const f = e.target.elements;
    const scope = f.scope.value.trim();
    post("pause", { scope, reason: f.reason.value.trim() }, scope === "all" ? "Pause new requests everywhere?" : undefined).then((ok) => {
      if (!ok) return;
      f.scope.value = "";
      f.reason.value = "";
    });
  });
  $("logout").addEventListener("click", async () => {
    await fetch("/logout", { method: "POST", headers: { "Content-Type": "application/json", "x-relay-admin": "1" }, body: "{}" }).catch(() => {});
    window.location.replace("/");
  });
  $("live-only").addEventListener("change", () => last && drawRuns(last));
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) refresh();
    schedule();
  });
  refresh().then(schedule);
});
