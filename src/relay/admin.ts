// The relay's admin page: who's set up, what each worker is doing, what's waiting for a worker, the
// settings and recent activity, with allow, revoke, unpair, cancel invites, pause, resume, drop,
// back up now and sign out other sessions. It has its
// own port on 127.0.0.1 (RELAY_ADMIN_PORT, default 8788; 0 turns it off), so the tunnel never
// reaches it. To open it from elsewhere, put an HTTPS proxy in front (`tailscale serve`, an SSH
// tunnel) and list its host name in RELAY_ADMIN_HOSTS. See docs/RELAY.md, "Admin page".
//
// Guards, since anything on this machine and any web page in the admin's browser can reach it:
// - a password (RELAY_ADMIN_PASSWORD in the relay's .env; without one the page stays off). Signing
//   in gives a random session cookie (HttpOnly, SameSite=Strict) kept in memory for 12 hours; a
//   restart signs everyone out. The cookie's name carries the page's port (relay_admin_<port>, and
//   through the HTTPS proxy __Host-relay_admin_<port>), so two relays on one machine (a dev copy
//   next to the live one) don't sign each other's sessions out. After 5 wrong tries from one address, sign-in from there is locked
//   for a minute, doubling with each lock after that (up to 15 minutes). After 20 from everywhere
//   together, except straight from this machine, sign-in is locked for everyone but this machine for
//   a minute, doubling the same way. Tries straight from this machine (see isDirect) neither count
//   toward that nor wait for it, so guesses from elsewhere can't lock the admin out here. Each try
//   is counted before anything is awaited, so tries sent all at once can't slip past the count.
//   Only sign-ins and locks for everyone are kept in relay.db's events (anyone can cause a wrong
//   try, so those are only logged);
//   Shell access on this machine is admin access anyway: the `pnpm relay` commands need no password;
// - the Host header must be this port on 127.0.0.1 or localhost, or a host listed in
//   RELAY_ADMIN_HOSTS (so DNS rebinding can't reach it);
// - a change must be a JSON POST with the x-relay-admin header (a web page can't send that to another
//   origin without a CORS preflight, which this server never allows), from this page's own origin;
// - the page only ever puts text in with textContent, and its CSP allows only its own script.
//
// This file also holds the small checks main.ts makes on the page's settings and on `pnpm relay`
// arguments (parseAdminHosts, adminHostOverlap, adminPortFrom, adminPasswordProblem,
// normalizeSlackId, homePath, relayCli, parseDuration), so they can be tested without starting a relay.
import { readFileSync } from "node:fs";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PING_MS, QUEUE_TTL_MS, type DropHistory, type InviteResult, type Readiness, type Relay } from "./relay.ts";
import type { BackupView } from "./backup.ts";
import { maskAddresses, securityLine, stripAddressFields, type RelayDb } from "./db.ts";
import { redactText } from "./redact.ts";
import { docUrl } from "../brand.ts";
import { OWNER_WINDOW_MS, type QuotaView } from "./quota.ts";
import { REFUSAL_WINDOW_MS } from "./budget.ts";
import type { SettingRow } from "./settings.ts";
import { PROTOCOL } from "../shared/protocol.ts";

export const ADMIN_HEADER = "x-relay-admin";
/** Who the audit log says made a change from the page. */
export const ADMIN_ACTOR = "admin page";

const USER = /^[UW][A-Z0-9]{6,}$/;
const SCOPE = /^(?:[CGD][A-Z0-9]{6,}|all)$/;
/** The largest request body read, in bytes; a bigger one gets 413. */
const MAX_BODY = 10_000;
/** How much of a too-big body is read (and thrown away) so the 413 reaches the browser; past this the connection is closed. */
const MAX_DRAIN = 1_000_000;
const ACTIVE = new Set(["queued", "running", "needs_input"]);
/** The session cookie's name, before the port (see cookieName). */
const COOKIE = "relay_admin";
export const SESSION_MS = 12 * 3600_000;
/** Wrong passwords from one address before sign-in is locked there, and how long the first lock lasts. */
export const MAX_TRIES = 5;
export const LOCK_MS = 60_000;
/** Each further lock on the same address lasts twice as long as the one before, up to this. */
export const MAX_LOCK_MS = 15 * 60_000;
/** Wrong passwords from every address together, except straight from this machine, before sign-in is locked for everyone (see isDirect). */
export const GLOBAL_MAX_TRIES = 20;
/** Wrong tries are forgotten after this long with none; locks (for the doubling) after a quiet day. */
export const TRIES_FORGET_MS = 15 * 60_000;
export const LOCKS_FORGET_MS = 24 * 3600_000;
/** Addresses tracked at once; the oldest is dropped beyond this (the global count still holds). */
export const MAX_SOURCES = 1000;
const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
/** Headers a proxy adds (lower case; also any header starting with `tailscale-`): a request with one came through a proxy. */
const PROXY_HEADERS = ["x-forwarded-for", "x-forwarded-host", "forwarded"];
/** Wrong Host headers logged (once each) per server; past this, new ones aren't logged. */
const MAX_BAD_HOSTS = 50;
/** A Host header is echoed or logged only when it's this short and made of [A-Za-z0-9.:-]. */
const SAFE_HOST = /^[A-Za-z0-9.:-]{1,255}$/;
/** What the page shows of the audit log and of the relay's log. */
const AUDIT_ROWS = 100;
const EVENT_ROWS = 200;
const LOG_LINES = 200;
/** The longest pause reason kept. */
const MAX_REASON = 200;
/** "Back up now" makes at most one backup this often. Each makes a new file and prunes past RELAY_BACKUP_KEEP, so pressing it again and again would push out the older daily copies. */
export const BACKUP_GAP_MS = 60_000;
/** Where the page's backup line points for restoring one (docs/RELAY.md, "Backups"). */
const RESTORE_DOCS = docUrl("docs/RELAY.md#backups");
/** How often the page reads /api/state (admin.js's REFRESH_MS). */
export const REFRESH_HINT_MS = 5000;
/** A request sent to a worker and not acknowledged for this long needs a look (Needs attention). Generous: a worker acks only once it has saved a request, which can wait behind the one before it in the same thread. */
export const STUCK_UNACKED_MS = 5 * 60_000;
/** Failed runs this recent show in Needs attention. */
export const FAILED_RECENT_MS = 3600_000;
/** A Slack method's last minute at this share of its tier's limit or more is a warning. */
export const QUOTA_WARN_SHARE = 0.8;
/** The longest timed pause (the pause action's `minutes`, `pnpm relay pause --for`): a week. */
export const MAX_PAUSE_MS = 7 * 24 * 3600_000;
/** The admin page's default port; RELAY_ADMIN_PORT=0 turns it off. */
export const DEFAULT_ADMIN_PORT = 8788;
/** The shortest admin page password accepted (after trimming spaces). */
export const MIN_ADMIN_PASSWORD = 12;

const here = path.dirname(fileURLToPath(import.meta.url));
interface Asset {
  file: string;
  type: string;
}
const ASSETS: Record<string, Asset> = {
  "/": { file: "admin.html", type: "text/html; charset=utf-8" },
  "/admin.js": { file: "admin.js", type: "text/javascript; charset=utf-8" },
  "/admin.css": { file: "admin.css", type: "text/css; charset=utf-8" },
  "/login.js": { file: "login.js", type: "text/javascript; charset=utf-8" },
  // The chosen theme, applied before either page is drawn (a plain script in their <head>).
  "/theme.js": { file: "theme.js", type: "text/javascript; charset=utf-8" },
  // The tab's icon: the avatar (site/favicon.png), credited at the foot of both pages.
  "/favicon.png": { file: "favicon.png", type: "image/png" },
  // The same avatar at 512 px (Flaticon's own size), for the sign-in page's big, watching one.
  "/avatar.png": { file: "avatar.png", type: "image/png" },
};
/** The sign-in page, served for any page path while signed out. */
const LOGIN_PAGE: Asset = { file: "login.html", type: "text/html; charset=utf-8" };
/** What a visitor without a session may load: the sign-in page and what it needs. */
const PUBLIC = new Set(["/admin.css", "/login.js", "/theme.js", "/favicon.png", "/avatar.png"]);

export interface AdminOptions {
  relay: Relay;
  db: RelayDb;
  /** The relay's settings as shown on the page (settings.ts relaySettings). Secrets are shown only as "set" or "missing". */
  settings: SettingRow[];
  /** Setting problems that need the admin now (relaySettings' `warnings`). */
  settingsWarnings?: string[];
  /** How to restart the relay so a changed .env takes effect (settings.ts restartCommand). */
  restartCommand?: string;
  /** True when RELAY_PUBLIC_URL is on this machine only, so invites work only for workers here (see isLoopbackUrl). */
  invitesLocalOnly?: boolean;
  startedAt: number;
  /** The relay's latest log lines, oldest first. */
  recentLog: () => string[];
  /** How backups stand (BackupStatus.view); without it the page shows none. */
  backup?: () => BackupView;
  /**
   * Makes one backup now (the `backup` action): the new file's name (no folder) and how many are
   * kept. Throws when it fails, after logging why. Without it, the action answers 404.
   */
  runBackup?: () => { file: string; kept: number };
  /** The admin password (RELAY_ADMIN_PASSWORD). */
  password: string;
  /**
   * Extra host names (with port, as the browser sends them) the page answers to over HTTPS, from a
   * proxy in front of it, e.g. `machine.tailnet.ts.net:8446` for `tailscale serve`. Lower case;
   * see parseAdminHosts.
   */
  hosts?: string[];
  /**
   * Where sign-ins, refused ones, wrong hosts and errors are logged. Sign-ins and locks for everyone
   * are also kept in `db`'s events (see login).
   */
  log?: (line: string) => void;
  now?: () => number;
}

// ---- Settings and command-line checks (used by main.ts) -----------------------------------------

/**
 * RELAY_ADMIN_HOSTS as a list of host names the page answers to: comma-separated, lower-cased, with
 * any `https://` and trailing `/` taken off, and `:443` dropped (browsers leave out the default port).
 */
export function parseAdminHosts(raw: string | undefined): string[] {
  return (raw ?? "")
    .split(",")
    .map((h) =>
      h
        .trim()
        .toLowerCase()
        .replace(/^[a-z][a-z0-9+.-]*:\/\//, "")
        .replace(/\/+$/, "")
        .replace(/:443$/, ""),
    )
    .filter(Boolean);
}

/**
 * The RELAY_ADMIN_HOSTS entries (as parseAdminHosts gives them) that are RELAY_PUBLIC_URL's own
 * host and port: listing one puts the admin page wherever the public address reaches. Ports are
 * compared too, with the scheme's default when one is left out (443 for an admin host, which is
 * HTTPS), so a tailnet-only `serve` port next to a public `funnel` on the same name isn't flagged.
 */
export function adminHostOverlap(adminHosts: string[], publicUrl: string | undefined): string[] {
  const m = /^(https?|wss?):\/\/([^/?#\s]+)/i.exec(publicUrl?.trim() ?? "");
  if (!m) return [];
  const secure = /^(https|wss)$/i.test(m[1]!);
  const withPort = (host: string, fallback: number) => (/:\d+$/.test(host) && !host.endsWith("]") ? host : `${host}:${fallback}`);
  const pub = withPort(m[2]!.toLowerCase().replace(/^[^@]*@/, ""), secure ? 443 : 80);
  return adminHosts.filter((h) => withPort(h.toLowerCase(), 443) === pub);
}

/**
 * A pause length as typed (`30m`, `1h`, `2d`, or a bare number of minutes) in milliseconds, or
 * undefined when it isn't one or is outside 1 minute to MAX_PAUSE_MS.
 */
export function parseDuration(raw: string): number | undefined {
  const m = /^(\d{1,5})\s*(m|min|mins|minutes?|h|hours?|d|days?)?$/i.exec(raw.trim());
  if (!m) return undefined;
  const unit = (m[2] ?? "m").toLowerCase()[0];
  const ms = Number(m[1]) * (unit === "d" ? 24 * 3600_000 : unit === "h" ? 3600_000 : 60_000);
  return ms >= 60_000 && ms <= MAX_PAUSE_MS ? ms : undefined;
}

/** RELAY_ADMIN_PORT as a port (unset: DEFAULT_ADMIN_PORT; 0: off), or what's wrong with it. */
export function adminPortFrom(raw: string | undefined): { port: number } | { problem: string } {
  const v = raw?.trim() ?? "";
  if (!v) return { port: DEFAULT_ADMIN_PORT };
  if (/^\d{1,5}$/.test(v) && Number(v) <= 65535) return { port: Number(v) };
  return { problem: `RELAY_ADMIN_PORT=${v} isn't a port (0-65535); admin page off` };
}

/**
 * Why the admin password can't be used, for the log, or undefined when it's fine. `envFile`: the
 * settings file the relay loaded, so the message says where to fix it.
 */
export function adminPasswordProblem(password: string | undefined, envFile: string): string | undefined {
  const length = password?.trim().length ?? 0;
  if (!length) return `admin page is off: set RELAY_ADMIN_PASSWORD (${MIN_ADMIN_PASSWORD}+ characters) in ${envFile} and restart`;
  if (length < MIN_ADMIN_PASSWORD)
    return `admin page is off: RELAY_ADMIN_PASSWORD in ${envFile} is shorter than ${MIN_ADMIN_PASSWORD} characters (if it contains #, put it in quotes: single quotes if it also has " or \\); set a longer one and restart`;
  return undefined;
}

/** True when a relay address (RELAY_PUBLIC_URL) points at this machine, so only workers here can reach it. */
export function isLoopbackUrl(url: string | undefined): boolean {
  const m = /^(?:https?|wss?):\/\/(\[[^\]]+\]|[^/:]+)/i.exec(url?.trim() ?? "");
  if (!m) return false;
  const host = m[1]!.toLowerCase().replace(/^\[|\]$/g, "");
  return host === "localhost" || host === "::1" || /^127\.\d+\.\d+\.\d+$/.test(host);
}

/** A Slack ID as it appears in a Slack link's path. */
const ID_IN_LINK = /^[UWCGD][A-Z0-9]{6,}$/;

/**
 * A Slack ID as typed or pasted: trimmed and upper-cased, from a mention (`<@U0123ABCD>`,
 * `<#C0123ABCD|general>`), any Slack link with an ID in its path (`…/archives/C0123ABCD/p…`,
 * `…/team/U0123ABCD`, `…/client/T…/C0123ABCD/thread/…`: the first ID-shaped part) or with a leading
 * # or @. "all" in any case is "all". A name (see looksLikeName) comes back as typed, so the
 * caller's ID check refuses it rather than upper-casing it into something that looks like an ID.
 * Anything else comes back trimmed and upper-cased, for the caller's own check.
 *
 * The admin page has the same function (admin.js); test/admin-page.test.ts runs both over one table.
 */
export function normalizeSlackId(raw: string): string {
  const v = String(raw ?? "").trim();
  if (/^all$/i.test(v)) return "all";
  const mention = /^<[@#]([A-Za-z0-9]+)(?:\|[^>]*)?>$/.exec(v);
  if (mention) return mention[1]!.toUpperCase();
  if (/^https?:\/\//i.test(v)) return v.split(/[/?#]/).find((part) => ID_IN_LINK.test(part)) ?? v;
  if (looksLikeName(v)) return v;
  return v.replace(/^[#@]/, "").toUpperCase();
}

/**
 * A channel or user name rather than an ID: letters (and . _ -) with no digit, either after # or @
 * (`#General`) or with some lower case (`general`). Real IDs are typed or pasted in capitals.
 */
export function looksLikeName(v: string): boolean {
  if (!/^[#@]?[A-Za-z][A-Za-z._-]*$/.test(v)) return false;
  return /^[#@]/.test(v) || /[a-z]/.test(v);
}

/**
 * A path as the admin page shows it: `~` for the home folder (`home`) when it's under it, so a
 * screenshot doesn't carry the account's name. Any other path is shown as it is.
 */
export function homePath(p: string, home: string): string {
  const base = home.replace(/[\\/]+$/, "");
  if (!base) return p;
  if (p === base) return "~";
  for (const sep of ["/", "\\"]) if (p.startsWith(base + sep)) return `~${sep}${p.slice(base.length + 1)}`;
  return p;
}

/**
 * `homePath` for paths inside a text (a log line, an error message): every path under the home
 * folder `home` starts with `~` instead. Only a whole folder name matches, so `/home/some` leaves
 * `/home/someone/…` alone.
 */
export function homeInText(text: string, home: string): string {
  const base = home.replace(/[\\/]+$/, "");
  if (!base) return text;
  const escaped = base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return text.replace(new RegExp(`(?<![\\w.~/\\\\-])${escaped}(?=[\\/\\\\]|$|[^\\w.-])`, "g"), "~");
}

/**
 * How to run the relay's commands in messages it prints: `pnpm relay` in a checkout, or with
 * RELAY_ENV_FILE set (an installer-managed relay), the full command the installer's summary prints.
 * `mainPath`: src/relay/main.ts; `node`: the Node binary running it.
 */
export function relayCli(o: { envFile?: string; mainPath: string; node: string; platform: NodeJS.Platform }): string {
  if (!o.envFile) return "pnpm relay";
  const cmd = `"${o.node}" "${o.mainPath}"`;
  return o.platform === "win32" ? `$env:RELAY_ENV_FILE="${o.envFile}"; & ${cmd}` : `RELAY_ENV_FILE="${o.envFile}" ${cmd}`;
}

// ---- Sign-in counts ---------------------------------------------------------------------------

/** Wrong-password tries from one address, or from all of them together. */
interface Tries {
  /** Wrong tries since the last lock (or since they were forgotten). */
  wrong: number;
  /** Locks so far, for the doubling. */
  locks: number;
  lockedUntil: number;
  /** When the last try was counted. */
  lastAt: number;
}

/** Sessions, the wrong-password counts and the wrong hosts seen: per server, in memory. */
interface Gate {
  /** Session token → when it expires. */
  sessions: Map<string, number>;
  /** By the address a sign-in comes from (see sourceOf). */
  sources: Map<string, Tries>;
  /** Every address together (except straight from this machine): the ceiling when guesses come from many places. */
  all: Tries;
  /** Wrong Host headers already logged (sanitized), at most MAX_BAD_HOSTS. */
  badHosts: Set<string>;
  /** When "Back up now" last made a backup (see BACKUP_GAP_MS); 0 for never. A failed one doesn't count. */
  lastBackupAt: number;
}

const noTries = (): Tries => ({ wrong: 0, locks: 0, lockedUntil: 0, lastAt: 0 });

/** How long the `n`th lock in a row lasts (on one address, or for everyone): LOCK_MS, doubling each time, up to MAX_LOCK_MS. */
function lockLength(n: number): number {
  return Math.min(LOCK_MS * 2 ** (n - 1), MAX_LOCK_MS);
}

/**
 * Counts one try against `t`, before its password is checked. Returns how long a lock it started
 * (0 for none): reaching `limit` locks for lockLength.
 */
function countTry(t: Tries, limit: number, now: number): number {
  if (now - t.lastAt > TRIES_FORGET_MS) t.wrong = 0;
  if (now - t.lastAt > LOCKS_FORGET_MS) t.locks = 0;
  t.lastAt = now;
  if (++t.wrong < limit) return 0;
  t.wrong = 0;
  t.locks++;
  const ms = lockLength(t.locks);
  t.lockedUntil = now + ms;
  return ms;
}

/** One address's tries, made on first use. Keeps at most MAX_SOURCES, dropping the oldest. */
function triesFor(gate: Gate, from: string): Tries {
  let t = gate.sources.get(from);
  if (t) return t;
  if (gate.sources.size >= MAX_SOURCES) gate.sources.delete(gate.sources.keys().next().value!);
  t = noTries();
  gate.sources.set(from, t);
  return t;
}

/**
 * True when a request comes straight from this machine, not through a proxy: to a local Host
 * (`hostIsLocal`), from a loopback address, with none of the headers a proxy adds. A proxy on this
 * machine (`tailscale serve`, nginx) also connects from loopback and may pass the browser's Host on,
 * so the Host and the address alone could let a caller elsewhere pass as local. A forwarder that
 * adds none of these headers and keeps the local Host (`ssh -L`, socat, a TCP-mode tunnel) can't
 * be told apart and passes as direct.
 */
function isDirect(req: IncomingMessage, hostIsLocal: boolean): boolean {
  if (!hostIsLocal || !LOOPBACK.has(req.socket.remoteAddress ?? "")) return false;
  return !Object.keys(req.headers).some((h) => PROXY_HEADERS.includes(h) || h.startsWith("tailscale-"));
}

/**
 * Where a sign-in comes from: the connecting address. Through a proxy (not `direct`, and connecting
 * from this machine), the address the proxy appended last to X-Forwarded-For, when it sets one.
 * Anyone can send that header, so it's believed only from a connection on this machine. A local
 * caller can still forge it on every try for a fresh count each time; those tries count toward the
 * lock for everyone, which still caps the guessing.
 */
function sourceOf(req: IncomingMessage, direct: boolean): string {
  const peer = req.socket.remoteAddress ?? "unknown";
  if (direct || !LOOPBACK.has(peer)) return peer;
  const last = String(req.headers["x-forwarded-for"] ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .at(-1);
  return last && /^[0-9A-Fa-f:.]{2,45}$/.test(last) ? last : peer;
}

// ---- The server ---------------------------------------------------------------------------------

/** The admin page's http server (not listening yet). */
export function adminServer(o: AdminOptions): Server {
  if (!o.password) throw new Error("the admin page needs a password (RELAY_ADMIN_PASSWORD)");
  const gate: Gate = { sessions: new Map(), sources: new Map(), all: noTries(), badHosts: new Set(), lastBackupAt: 0 };
  const server: Server = createServer((req, res) => {
    handle(o, gate, server, req, res).catch((err) => {
      // The details go to the relay's log, not to the browser.
      (o.log ?? (() => {}))(`admin page: a request failed: ${(err as Error)?.message ?? String(err)}`);
      if (!res.headersSent) json(res, 500, { error: "something went wrong; see the relay log" });
      else res.destroy();
    });
  });
  return server;
}

/** One request, after the Host check: what every step below needs. */
interface Ctx {
  o: AdminOptions;
  gate: Gate;
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  now: number;
  log: (line: string) => void;
  /** The Host header, lower-cased: one the page answers to. */
  host: string;
  /** Looks straight from this machine: no proxy header and a local Host (see isDirect). Such sign-ins skip the lock for everyone. */
  direct: boolean;
  /** "; Secure" through the HTTPS proxy, so the cookie is never sent over plain http. */
  secure: string;
  /** The session cookie's name here (see sessionName). */
  sessionName: string;
  /** A JSON request with the x-relay-admin header, from this page's own origin. */
  fromPage: boolean;
  session: string | null;
}

async function handle(o: AdminOptions, gate: Gate, server: Server, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const log = o.log ?? (() => {});
  const checked = hostCheck(o, gate, server, req, res, log);
  if (!checked) return;
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  );
  const now = (o.now ?? Date.now)();
  const origin = req.headers.origin;
  const name = sessionName((server.address() as AddressInfo).port, checked.viaProxy);
  const origins = [...checked.local.map((h) => `http://${h}`), ...(o.hosts ?? []).map((h) => `https://${h}`)];
  const c: Ctx = {
    o,
    gate,
    req,
    res,
    url: new URL(req.url ?? "/", "http://admin"),
    now,
    log,
    host: checked.host,
    direct: isDirect(req, !checked.viaProxy),
    secure: checked.viaProxy ? "; Secure" : "",
    sessionName: name,
    fromPage: req.headers[ADMIN_HEADER] === "1" && String(req.headers["content-type"]).startsWith("application/json") && (!origin || origins.includes(origin)),
    session: sessionOf(req, gate, now, name),
  };
  if (req.method === "POST" && c.url.pathname === "/login") return login(c);
  if (req.method === "POST" && c.url.pathname === "/logout") return logout(c);
  return api(c);
}

/**
 * The Host header must be one this page answers to (127.0.0.1 or localhost on its port, or a host
 * in RELAY_ADMIN_HOSTS), or DNS rebinding could reach it. Otherwise answers 421 with how to fix
 * it, logs each wrong host once, and returns null.
 */
function hostCheck(
  o: AdminOptions,
  gate: Gate,
  server: Server,
  req: IncomingMessage,
  res: ServerResponse,
  log: (line: string) => void,
): { host: string; local: string[]; viaProxy: boolean } | null {
  const port = (server.address() as AddressInfo | null)?.port;
  const local = [`127.0.0.1:${port}`, `localhost:${port}`];
  const proxied = o.hosts ?? [];
  const host = (req.headers.host ?? "").toLowerCase();
  if (port && local.includes(host)) return { host, local, viaProxy: false };
  if (port && proxied.includes(host)) return { host, local, viaProxy: true };
  // Anyone can send any Host: it's echoed and logged only when it's plainly a host name.
  const raw = req.headers.host ?? "";
  const safe = SAFE_HOST.test(raw) ? raw : undefined;
  const key = safe ?? "(invalid)";
  if (!gate.badHosts.has(key) && gate.badHosts.size < MAX_BAD_HOSTS) {
    gate.badHosts.add(key);
    log(securityLine("admin_wrong_host", { host: safe ?? "invalid" }));
  }
  // The host names it does answer to aren't listed: a DNS-rebinding page can read this answer, and
  // they can name the admin's machines. The relay's log has them ("admin page on …" at start).
  const text = [
    `This admin page doesn't answer at ${safe ? `"${safe}"` : "an invalid host"}.`,
    "It answers at 127.0.0.1 or localhost on its own port, and at the host names listed in RELAY_ADMIN_HOSTS in the relay's .env.",
    "To open it at this address, add the host name (with its port, unless it's 443) to RELAY_ADMIN_HOSTS, then restart the relay.",
    `The relay's log lists the addresses it answers at (the "admin page on" line at start), and logs this refused host.`,
    "",
  ].join("\n");
  req.resume();
  res.writeHead(421, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", Connection: "close" }).end(text);
  return null;
}

/** Same length, compared in constant time, so the answer's timing gives nothing away. */
function samePassword(given: string, real: string): boolean {
  const h = (v: string) => createHash("sha256").update(v).digest();
  return timingSafeEqual(h(given), h(real));
}

/**
 * The session cookie's name: relay_admin_<port>, with the port this server listens on (never the
 * proxy's), so a second relay's page on the same machine (another port) keeps its own cookie in
 * the same browser. Through the HTTPS proxy it has the __Host- prefix (the browser then insists on
 * Secure, Path=/ and no Domain); plain http on this machine can't use that prefix.
 */
export function sessionName(port: number, viaProxy: boolean): string {
  return `${viaProxy ? "__Host-" : ""}${COOKIE}_${port}`;
}

/** Sessions that haven't expired: how many there are (the page's "signed in elsewhere" count). */
function liveSessions(gate: Gate, now: number): number {
  let n = 0;
  for (const until of gate.sessions.values()) if (until >= now) n++;
  return n;
}

function sessionOf(req: IncomingMessage, gate: Gate, now: number, name: string): string | null {
  const m = new RegExp(`(?:^|;\\s*)${name.replace(/[^\w-]/g, "")}=([A-Za-z0-9_-]{20,100})`).exec(req.headers.cookie ?? "");
  if (!m) return null;
  const until = gate.sessions.get(m[1]!);
  if (!until || until < now) {
    gate.sessions.delete(m[1]!);
    return null;
  }
  return m[1]!;
}

/**
 * POST /login. 401 { error, triesLeft, nextLockMs } for a wrong password: this address's tries left
 * and its next lock (never the count for everyone, which would tell anyone how close it is);
 * 429 { error: "locked", retryInMs, scope: "you" | "everyone" } while locked; 413 for a body over
 * MAX_BODY (still counted as a wrong try); 200 with the session cookie when right.
 */
async function login(c: Ctx): Promise<void> {
  const { gate, now, res } = c;
  if (!c.fromPage) return early(c, 403, { error: "sign in from the admin page" });
  const from = sourceOf(c.req, c.direct);
  const where = { from, host: c.host };
  const mine = triesFor(gate, from);
  // Tries straight from this machine neither count toward the lock for everyone nor wait for it:
  // guesses from elsewhere can't lock the admin out of their own machine.
  const counted = !c.direct;
  const allUntil = counted ? gate.all.lockedUntil : 0;
  const lockedUntil = Math.max(mine.lockedUntil, allUntil);
  if (lockedUntil > now) return early(c, 429, { error: "locked", retryInMs: lockedUntil - now, scope: allUntil >= mine.lockedUntil ? "everyone" : "you" });
  // Counted as wrong now, before the body is awaited, so tries sent all at once can't all get
  // past the limit; taken back below if the password is right.
  const myLock = countTry(mine, MAX_TRIES, now);
  const allLock = counted ? countTry(gate.all, GLOBAL_MAX_TRIES, now) : 0;
  const body = await readJson(c.req);
  const given = typeof body.value?.password === "string" ? body.value.password : "";
  if (!given || !samePassword(given, c.o.password)) {
    // Anyone can send a wrong password, so these are only logged: kept in relay.db, they could push
    // everything else out of its events. A lock for everyone happens at most once a minute.
    c.log(securityLine("admin_login_refused", { ...where, tries: String(mine.wrong || MAX_TRIES) }));
    if (myLock) c.log(securityLine("admin_login_locked", { ...where, forSeconds: String(myLock / 1000) }));
    if (allLock) keep(c, securityLine("admin_login_locked", { scope: "everyone", forSeconds: String(allLock / 1000) }));
    if (myLock || allLock) return json(res, 429, { error: "locked", retryInMs: Math.max(myLock, allLock), scope: allLock >= myLock ? "everyone" : "you" });
    if (body.problem === "too big") return json(res, 413, { error: "request too big" }, true);
    return json(res, 401, { error: "wrong password", triesLeft: MAX_TRIES - mine.wrong, nextLockMs: lockLength(mine.locks + 1) });
  }
  // The right password: this try wasn't a wrong one after all.
  gate.sources.delete(from);
  if (allLock) {
    // The lock it started is undone, and not counted for the doubling.
    gate.all.lockedUntil = 0;
    gate.all.locks--;
  } else if (counted) gate.all.wrong = Math.max(0, gate.all.wrong - 1);
  for (const [t, until] of gate.sessions) if (until < now) gate.sessions.delete(t);
  const token = randomBytes(32).toString("base64url");
  gate.sessions.set(token, now + SESSION_MS);
  keep(c, securityLine("admin_login", where));
  res.setHeader("Set-Cookie", `${c.sessionName}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MS / 1000}${c.secure}`);
  return json(res, 200, { ok: true });
}

/** Logs a security line and keeps it in relay.db's events, so a restart doesn't erase it. */
function keep(c: Ctx, line: string): void {
  c.log(line);
  try {
    c.o.db.recordSecurityLine(line);
  } catch (err) {
    c.log(`admin page: couldn't record a security line in relay.db: ${(err as Error)?.message ?? String(err)}`);
  }
}

/** POST /logout: ends the session and clears the cookie. */
function logout(c: Ctx): void {
  if (!c.fromPage) return early(c, 403, { error: "sign out from the admin page" });
  if (c.session) c.gate.sessions.delete(c.session);
  c.res.setHeader("Set-Cookie", `${c.sessionName}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${c.secure}`);
  return json(c.res, 200, { ok: true });
}

/**
 * Everything else: the page's files, GET /api/state, and POST /api/<action> (see ACTIONS). Every
 * /api/ answer is JSON, with an "error" string when it's refused.
 */
async function api(c: Ctx): Promise<void> {
  const { req, res, url } = c;
  const isApi = url.pathname.startsWith("/api/");
  // Not signed in: the sign-in page (any page path), its files, and nothing else.
  if (!c.session) {
    if (req.method === "GET" && PUBLIC.has(url.pathname)) return sendAsset(res, ASSETS[url.pathname]!);
    if (req.method === "GET" && !isApi) return sendAsset(res, LOGIN_PAGE);
    return early(c, 401, { error: "signed out" });
  }
  if (!isApi) {
    if (req.method !== "GET") {
      req.resume();
      return void res.writeHead(405, { Connection: "close" }).end("not allowed");
    }
    const file = ASSETS[url.pathname];
    return file ? sendAsset(res, file) : void res.writeHead(404).end("not found");
  }
  const name = url.pathname.slice("/api/".length);
  if (name === "state")
    return req.method === "GET"
      ? json(res, 200, await state(c.o, { sessions: liveSessions(c.gate, c.now) }))
      : early(c, 405, { error: "use GET for /api/state" });
  const action = Object.hasOwn(ACTIONS, name) ? ACTIONS[name as keyof AdminAnswers] : undefined;
  if (!action) return early(c, 404, { error: "unknown action" });
  if (req.method !== "POST") return early(c, 405, { error: "changes are POST requests" });
  if (!c.fromPage) return early(c, 403, { error: "changes come from the admin page only" });
  const body = await readJson(req);
  if (body.problem === "too big") return json(res, 413, { error: "request too big" }, true);
  if (!body.value) return json(res, 400, { error: "bad request body" });
  const [code, answer] = await action({ o: c.o, body: body.value, now: c.now, gate: c.gate, log: c.log, session: c.session });
  return json(res, code, answer);
}

// ---- Actions ------------------------------------------------------------------------------------

/** What an action gets: the server's options, the request's JSON body (an object), the clock, the server's own state, its log and the caller's session. */
interface ActionInput {
  o: AdminOptions;
  body: Record<string, unknown>;
  now: number;
  gate: Gate;
  log: (line: string) => void;
  /** The session token of whoever sent it. */
  session: string;
}

/**
 * What each action answers when it works (status 200), by name. admin.js reads these fields through
 * this type (its checkJs, tsconfig.admin.json), so renaming one here fails the type check there.
 */
export interface AdminAnswers {
  allow: { ok: true } & InviteResult;
  /** `told`: they were DMed why (false: Slack refused it); null when no DM was sent, because they never paired a machine. */
  revoke: { ok: true; told: boolean | null };
  /** `told`: as for revoke. */
  unpair: { ok: true; told: boolean | null };
  /** `cancelled`: how many open invites were cancelled. */
  cancel_invites: { ok: true; cancelled: number };
  /** `until`: when a timed pause ends by itself; null for one until resumed. */
  pause: { ok: true; replaced: boolean; until: number | null };
  resume: { ok: true; stillPausedEverywhere?: boolean };
  drop: { ok: true; told: boolean };
  backup: { ok: true; file: string; kept: number };
  /** `signedOut`: how many other sessions were ended. */
  logout_others: { ok: true; signedOut: number };
}

/** An action's answer: the HTTP status and the JSON body (its AdminAnswers entry, or { error: "…" } when refused). */
type ActionResult<T> = [status: number, body: T | { error: string }];

/** A string field from a body, trimmed; "" when it's missing or not a string. */
const field = (body: Record<string, unknown>, key: string): string => (typeof body[key] === "string" ? (body[key] as string).trim() : "");

/**
 * The changes the page can make: POST /api/<name> with a JSON body. Before one runs, the request
 * has been checked for a session, the x-relay-admin header, the page's origin and the body's size.
 * To add one: add an entry here that checks every field it reads, answers 4xx with an "error"
 * string (shown to the admin as is) when it refuses, and records the change in the audit log with
 * ADMIN_ACTOR; its answer in AdminAnswers; a row in the guard test's table (admin-server.test.ts,
 * "every action"); then a control in admin.js that calls send("<name>", body).
 *
 * The rules for any change to the page (static files only through ASSETS, no inline script or
 * style, every change an ACTIONS entry and no GET that changes anything, text only through
 * textContent) are in this file's header comment.
 *
 * Settings stay read-only here. An action may only do the kind of thing these already do: who's
 * allowed or paired, invites, pauses, waiting requests, a backup, the page's own sessions. These never become page actions: the tokens, the
 * admin password, RELAY_ADMIN_HOSTS and the ports, RELAY_DB, RELAY_BACKUP_DIR, and what goes into
 * the invite's install line (RELAY_PUBLIC_URL, RELAY_SCRIPT_BASE, RELAY_SKILLS). A stolen session
 * could use any of them to widen who reaches the relay or to ship code to teammates. They're
 * changed in the relay's .env, with a restart. See docs/RELAY.md, "Admin page".
 */
const ACTIONS: { [K in keyof AdminAnswers]: (a: ActionInput) => Promise<ActionResult<AdminAnswers[K]>> | ActionResult<AdminAnswers[K]> } = {
  /**
   * Allows someone and DMs them an invite (the one-line install that pairs them, no code). Answers
   * { ok, sent, error?, text?, alreadyAllowed, paired }: `text`, the invite with its token, only
   * when the DM failed, for the admin to send themselves. This answer is the only place it's shown.
   */
  allow: async ({ o, body }) => {
    const user = field(body, "user");
    if (!USER.test(user)) return [400, { error: "a Slack member ID looks like U0123ABCD" }];
    return [200, { ok: true, ...(await o.relay.invite(user, ADMIN_ACTOR)) }];
  },
  /**
   * Revokes someone and closes their worker now, DMing them why when they had a machine paired
   * (connected or not). 404 when there was nothing of theirs to remove (not listed, paired,
   * invited or connected).
   */
  revoke: async ({ o, body }) => {
    const user = field(body, "user");
    if (!USER.test(user)) return [400, { error: "bad member ID" }];
    if (normalizeSlackId(user) === normalizeSlackId(o.relay.adminView().adminId))
      return [400, { error: "that's the relay's admin (RELAY_ADMIN_SLACK_ID); change that setting instead" }];
    const { removed, told } = await o.relay.revoke(user, ADMIN_ACTOR);
    return removed ? [200, { ok: true, told }] : [404, { error: "they aren't on the list, paired or invited" }];
  },
  /**
   * Unpairs someone's machine and closes their worker, keeping them on the list (a new invite pairs
   * them again). Their open invites go too. 404 when no machine was paired or connected.
   */
  unpair: async ({ o, body }) => {
    const user = field(body, "user");
    if (!USER.test(user)) return [400, { error: "bad member ID" }];
    const { unpaired, told } = await o.relay.unpair(user, ADMIN_ACTOR);
    return unpaired ? [200, { ok: true, told }] : [404, { error: "they have no machine paired" }];
  },
  /** Cancels someone's open invites, leaving them on the list and any machine they paired. 404 when they had none open. */
  cancel_invites: ({ o, body }) => {
    const user = field(body, "user");
    if (!USER.test(user)) return [400, { error: "bad member ID" }];
    const cancelled = o.db.cancelInvites(user, ADMIN_ACTOR);
    return cancelled ? [200, { ok: true, cancelled }] : [404, { error: "they have no open invite" }];
  },
  /**
   * Holds back new requests in a channel or everywhere. `minutes` (optional, a whole number up to a
   * week): it ends by itself after that. `replaced`: it was paused already (its reason and end are replaced).
   */
  pause: ({ o, body, now }) => {
    const scope = field(body, "scope");
    if (!SCOPE.test(scope)) return [400, { error: `a channel ID looks like C0123ABCD, or use "all"` }];
    const minutes = body.minutes;
    let until: number | undefined;
    if (minutes !== undefined && minutes !== null && minutes !== "") {
      const ms = typeof minutes === "number" && Number.isInteger(minutes) ? minutes * 60_000 : NaN;
      if (!(ms >= 60_000 && ms <= MAX_PAUSE_MS))
        return [400, { error: `a pause lasts 1 to ${MAX_PAUSE_MS / 60_000} minutes, or leave it out to pause until resumed` }];
      until = now + ms;
    }
    const replaced = o.db.pause(scope === "all" ? "*" : scope, field(body, "reason").slice(0, MAX_REASON) || undefined, ADMIN_ACTOR, until);
    return [200, { ok: true, replaced, until: until ?? null }];
  },
  /**
   * Lets new requests through again. 404 when it wasn't paused. For a channel, `stillPausedEverywhere`
   * says a pause on everything still holds them back.
   */
  resume: ({ o, body }) => {
    const scope = field(body, "scope");
    if (!SCOPE.test(scope)) return [400, { error: `a channel ID looks like C0123ABCD, or use "all"` }];
    const key = scope === "all" ? "*" : scope;
    if (!o.db.resume(key, ADMIN_ACTOR)) return [404, { error: "it wasn't paused" }];
    if (key === "*") return [200, { ok: true }];
    return [200, { ok: true, stillPausedEverywhere: o.db.pauses().some((p) => p.scope === "*") }];
  },
  /**
   * Drops a request waiting for its worker, or sent to its connected worker and not acknowledged
   * yet (that sender is told it may not have been delivered). `told`: the notice to the sender was
   * posted. 404 when it's neither any more (taken, or acknowledged meanwhile).
   */
  drop: async ({ o, body }) => {
    const owner = field(body, "owner");
    const id = field(body, "id");
    if (!USER.test(owner) || !id) return [400, { error: "bad request" }];
    const { dropped, told } = await o.relay.dropHeld(owner, id, ADMIN_ACTOR);
    return dropped ? [200, { ok: true, told }] : [404, { error: "it isn't waiting any more" }];
  },
  /**
   * Backs relay.db up now (as `pnpm relay backup` does). Answers the new file's name (never its
   * folder, which would put the host's home folder in the audit log) and how many are kept. At
   * most one per BACKUP_GAP_MS (a failed one doesn't count, so it can be retried at once); 404 when this relay doesn't make backups for the page.
   */
  backup: ({ o, now, gate, log }) => {
    if (!o.runBackup) return [404, { error: "this relay doesn't make backups from the page" }];
    const wait = gate.lastBackupAt + BACKUP_GAP_MS - now;
    if (gate.lastBackupAt && wait > 0) return [429, { error: `Back up now was used less than a minute ago; try again in ${Math.ceil(wait / 1000)} s` }];
    let made: { file: string; kept: number };
    try {
      made = o.runBackup();
    } catch (err) {
      // Not counted towards the minute: a failed backup normally made no file (it can fail after one, while pruning), so a retry pushes nothing out.
      log(`admin page: the backup failed: ${(err as Error)?.message ?? String(err)}`);
      return [500, { error: "the backup failed; the Backups line and the relay log say why" }];
    }
    gate.lastBackupAt = now;
    const file = path.basename(made.file);
    o.db.audit("backup", file, ADMIN_ACTOR);
    return [200, { ok: true, file, kept: made.kept }];
  },
  /** Ends every session but the caller's (a phone left signed in). Audited with the count, never where they were. */
  logout_others: ({ o, gate, session, now }) => {
    // Every other token goes; only live ones count (as liveSessions does), so the audit doesn't claim expired ones.
    let signedOut = 0;
    for (const [token, until] of [...gate.sessions]) {
      if (token === session) continue;
      gate.sessions.delete(token);
      if (until >= now) signedOut++;
    }
    o.db.audit("logout_others", "admin page", ADMIN_ACTOR, `${signedOut} signed out`);
    return [200, { ok: true, signedOut }];
  },
};

/** Every action's name (POST /api/<name>), for the tests that check each one is guarded. */
export const ACTION_NAMES = Object.keys(ACTIONS) as Array<keyof AdminAnswers>;

// ---- What the page shows ------------------------------------------------------------------------

type RosterRow = ReturnType<RelayDb["roster"]>[number];

/** One person on the page. Their roster row from relay.db, without its `online` copy (see `connected`). */
export interface AdminPerson extends Omit<RosterRow, "online"> {
  /** A worker is connected to this relay now. The live truth; relay.db's `online` can lag behind it. */
  connected: boolean;
  /** Messages sent to their connected worker and not acknowledged yet. */
  unacked: number;
  /** Requests their worker reports as queued, running or waiting for an answer; counted only while it's connected. */
  live: number;
  /** The same, as last reported by a worker that isn't connected now: possibly out of date. */
  staleRuns: number;
  /** Requests waiting here for their worker to connect. */
  held: number;
  /** When the oldest message sent to their connected worker and not acknowledged yet was sent; null with none. */
  oldestUnackedAt: number | null;
  /** Each message sent to their connected worker and not acknowledged yet, oldest first: its request ID and when it was sent. No text. */
  unackedRequests: Array<{ id: string; sentAt: number }>;
  /** Their worker's disconnections since the relay started: how many in the last day, and the latest few. */
  drops: DropHistory;
  /**
   * Not on the allowed list, yet their worker is still connected (revoked from the command line;
   * the relay closes it within PING_MS, or sooner on its next message). Such a row has no roster details (nulls).
   */
  revokedButConnected: boolean;
}

/** Numbers the page's copy uses, so it doesn't hard-code them. All in milliseconds. */
export interface AdminLimits {
  /** How long a request waits for its worker to connect before it's dropped (relay.ts QUEUE_TTL_MS). */
  queueTtlMs: number;
  /** How far back the quota's "top callers" looks (quota.ts OWNER_WINDOW_MS). */
  ownerWindowMs: number;
  /** The first sign-in lock (on one address, or for everyone). */
  lockMs: number;
  /** The longest sign-in lock. */
  maxLockMs: number;
  /** How often the page reads /api/state. */
  refreshHintMs: number;
  /** Over the window quota.topOwners' `refused` counts (budget.ts REFUSAL_WINDOW_MS). */
  refusalWindowMs: number;
  /** An unacknowledged request this old needs a look (STUCK_UNACKED_MS). */
  stuckUnackedMs: number;
  /** Failed runs this recent need a look (FAILED_RECENT_MS). */
  failedRecentMs: number;
  /** A method's last minute at this share of its tier's limit is a warning (QUOTA_WARN_SHARE). */
  quotaWarnShare: number;
  /** How often the relay pings workers (relay.ts PING_MS). */
  pingMs: number;
  /** The longest timed pause (MAX_PAUSE_MS). */
  maxPauseMs: number;
}

/** GET /api/state: everything the page shows, in one read. No message text, keys or invite tokens. */
export interface AdminState {
  /** The relay's clock when this was read. */
  now: number;
  /** The relay: protocol, start time, readiness (version, commit, checks, warning), batches being delivered, sockets waiting to pair, and its admin's member ID. */
  relay: Readiness & {
    protocol: typeof PROTOCOL;
    startedAt: number;
    delivering: number;
    pairingWaiting: number;
    adminId: string;
    /** What Slack's latest hello said about the app's connections: this relay alone ("ok"), more ("extra"), or nothing ("unknown"). */
    slackConnectionsStatus: "ok" | "extra" | "unknown";
  };
  /**
   * Real names by member ID, for everyone the page shows; the ID itself when Slack didn't answer in
   * time. People named only in events get a name only if the relay already knew it (no lookup).
   */
  names: Record<string, string>;
  /** For each DM channel (D…) the page shows that the relay has seen: whose DM with the bot it is. Never other channels' names. */
  dmUsers: Record<string, string>;
  /** Channel names (no "#") by ID, as workers reported them with their requests. */
  channelNames: Record<string, string>;
  /** Everyone allowed, then anyone revoked whose worker is still connected. */
  people: AdminPerson[];
  /** Every request workers reported, live ones first (relay.db). */
  runs: ReturnType<RelayDb["runs"]>;
  /** Requests waiting for their worker to connect. */
  held: ReturnType<Relay["adminView"]>["held"];
  /** Unused, unexpired invites: who for, when each expires, who issued it. Never the token. */
  invites: ReturnType<RelayDb["pendingInvites"]>;
  /** Where new requests are held back ("*" is everywhere). */
  pauses: ReturnType<RelayDb["pauses"]>;
  /** Slack calls a minute by method, recent 429s, paused clients, top callers, merged status edits. */
  quota: QuotaView;
  /** The latest admin changes, newest first (AUDIT_ROWS of them). Notes are masked (see masked). */
  audit: ReturnType<RelayDb["auditLog"]>;
  /** The latest request outcomes, security lines and Slack 429s, newest first (EVENT_ROWS of them). No text; notes masked. */
  events: ReturnType<RelayDb["events"]>;
  /** How backups stand, or null when the relay didn't say. */
  backup: BackupView | null;
  /** "Back up now" works on this relay (see the backup action). */
  canBackUp: boolean;
  /** Where the docs say how to restore a backup. */
  restoreDocsUrl: string;
  /** The relay's settings: value in effect, source and any problem; secrets only as "set" or "missing". */
  settings: SettingRow[];
  /** Setting problems that need the admin now (e.g. RELAY_ADMIN_HOSTS naming the public address). */
  settingsWarnings: string[];
  /** How to restart the relay so a changed .env takes effect; null when the relay didn't say. */
  restartCommand: string | null;
  /** Admin page sessions signed in now, this one included. */
  sessions: number;
  /** RELAY_PUBLIC_URL points at this machine, so invites work only for a worker on it. */
  invitesLocalOnly: boolean;
  /** Numbers the page's copy needs (timeouts, lock lengths, refresh interval). */
  limits: AdminLimits;
  /** The relay's latest log lines, oldest first (LOG_LINES of them), masked (see masked). The log file itself keeps them whole. */
  log: string[];
}

/**
 * Text as the page shows it from the log, the audit log and the events: no network addresses
 * (a security line's ip=/previous_ip=/from= fields go, any other address becomes [address]), and
 * personal details masked as in Slack text (redact.ts), and paths under the home folder (`home`)
 * shown with `~` (homeInText). The page is for one admin, but it ends up in screenshots; the
 * relay's log file keeps everything, for working out a lockout.
 */
export function masked(text: string, home: string = os.homedir()): string {
  return maskAddresses(redactText(stripAddressFields(homeInText(text, home))));
}

/** The backup status as the page shows it: its last error masked like the log (it can quote the backup folder's path). */
function backupShown(b: BackupView | null): BackupView | null {
  return b?.lastError ? { ...b, lastError: masked(b.lastError) } : b;
}

/**
 * Everything the page shows, in one read. Message text is never part of it: the relay doesn't keep
 * any. `extra.sessions`: the server's live session count (1 when called without one).
 */
export async function state(o: AdminOptions, extra: { sessions?: number } = {}): Promise<AdminState> {
  const now = (o.now ?? Date.now)();
  const view = o.relay.adminView();
  const roster = o.db.roster();
  const runs = o.db.runs();
  const quota = o.relay.quotaView();
  const audit = o.db.auditLog(AUDIT_ROWS).map((a) => ({ ...a, detail: a.detail === null ? null : masked(a.detail) }));
  const invites = o.db.pendingInvites();
  const events = o.db.events(EVENT_ROWS).map((e) => ({ ...e, detail: e.detail === null ? null : masked(e.detail) }));
  const pauses = o.db.pauses();
  const conns = new Map(view.connected.map((c) => [c.owner, c]));
  // DM channels shown on the page, labelled by whose DM it is (relay.db's dms; no Slack call).
  const dmUsers: Record<string, string> = {};
  for (const ch of new Set([
    ...runs.map((r) => r.channel),
    ...view.held.map((h) => h.channel),
    ...events.map((e) => e.channel),
    ...pauses.map((p) => p.scope),
  ])) {
    if (!ch?.startsWith("D")) continue;
    const who = o.relay.dmUser(ch);
    if (who) dmUsers[ch] = who;
  }
  // Channels' names, as workers reported them with their requests (no Slack call).
  const channelNames: Record<string, string> = {};
  for (const r of runs) if (r.channelName && !channelNames[r.channel]) channelNames[r.channel] = r.channelName;
  const allowed = new Set(roster.map((r) => r.user));
  const users = new Set([
    ...allowed,
    ...conns.keys(),
    ...runs.map((r) => r.owner),
    ...view.held.map((h) => h.owner),
    ...quota.topOwners.map((t) => t.owner),
    ...invites.map((i) => i.user),
    ...audit.flatMap((a) => [a.target, a.actor]).filter((id) => USER.test(id)),
  ]);
  const names: Record<string, string> = {};
  await Promise.all([...users].map(async (u) => (names[u] = await o.relay.nameOf(u).catch(() => u))));
  // Events can name anyone (a stranger refused in a security line): only names already known, no lookups.
  // The same for whose DM a channel is (the owners of runs and held requests are named above).
  for (const u of [...events.map((e) => e.user), ...Object.values(dmUsers)]) if (u && !names[u]) names[u] = o.relay.cachedName(u) ?? u;
  const leftover = (user: string): RosterRow => ({
    user,
    addedAt: null,
    paired: o.db.hasKey(user),
    pairedAt: null,
    online: true,
    since: null,
    lastSeen: null,
    version: null,
    protocol: null,
    closeReason: null,
  });
  const rows = [...roster, ...[...conns.keys()].filter((u) => !allowed.has(u)).map(leftover)];
  const people = rows.map(({ online: _online, ...r }): AdminPerson => {
    const connected = conns.has(r.user);
    const active = runs.filter((x) => x.owner === r.user && ACTIVE.has(x.status)).length;
    return {
      ...r,
      connected,
      unacked: conns.get(r.user)?.unacked ?? 0,
      oldestUnackedAt: conns.get(r.user)?.oldestUnackedAt ?? null,
      unackedRequests: conns.get(r.user)?.unackedRequests ?? [],
      live: connected ? active : 0,
      staleRuns: connected ? 0 : active,
      held: view.held.filter((h) => h.owner === r.user).length,
      drops: view.drops[r.user] ?? { count24h: 0, recent: [] },
      revokedButConnected: !allowed.has(r.user),
    };
  });
  return {
    now,
    // Readiness carries the version, the git commit, and any warning (a second relay on the app).
    relay: {
      protocol: PROTOCOL,
      startedAt: o.startedAt,
      ...view.readiness,
      delivering: view.delivering,
      pairingWaiting: view.pairingWaiting,
      adminId: view.adminId,
      slackConnectionsStatus: view.slackConnections,
    },
    names,
    dmUsers,
    channelNames,
    people,
    runs,
    held: view.held,
    invites,
    pauses,
    quota,
    audit,
    events,
    backup: backupShown(o.backup?.() ?? null),
    canBackUp: Boolean(o.runBackup),
    restoreDocsUrl: RESTORE_DOCS,
    settings: o.settings,
    settingsWarnings: o.settingsWarnings ?? [],
    restartCommand: o.restartCommand ?? null,
    sessions: extra.sessions ?? 1,
    invitesLocalOnly: o.invitesLocalOnly ?? false,
    limits: {
      queueTtlMs: QUEUE_TTL_MS,
      ownerWindowMs: OWNER_WINDOW_MS,
      lockMs: LOCK_MS,
      maxLockMs: MAX_LOCK_MS,
      refreshHintMs: REFRESH_HINT_MS,
      refusalWindowMs: REFUSAL_WINDOW_MS,
      stuckUnackedMs: STUCK_UNACKED_MS,
      failedRecentMs: FAILED_RECENT_MS,
      quotaWarnShare: QUOTA_WARN_SHARE,
      pingMs: PING_MS,
      maxPauseMs: MAX_PAUSE_MS,
    },
    log: o
      .recentLog()
      .slice(-LOG_LINES)
      .map((line) => masked(line)),
  };
}

// ---- Small helpers ------------------------------------------------------------------------------

function sendAsset(res: ServerResponse, a: Asset): void {
  res.writeHead(200, { "Content-Type": a.type }).end(readFileSync(path.join(here, "admin", a.file)));
}

/** A JSON answer. `close`: close the connection after it (a too-big body may still be arriving). */
function json(res: ServerResponse, code: number, body: unknown, close = false): void {
  res.writeHead(code, { "Content-Type": "application/json", ...(close ? { Connection: "close" } : {}) }).end(JSON.stringify(body));
}

/**
 * A JSON answer sent before the request's body is read. The body is thrown away as it arrives
 * (req.resume), and unless it's a GET or HEAD (no body), the connection is closed after the answer,
 * so a body still on its way can't hold it open.
 */
function early(c: Ctx, code: number, body: unknown): void {
  c.req.resume();
  json(c.res, code, body, c.req.method !== "GET" && c.req.method !== "HEAD");
}

/** A request body read as a JSON object: `value`, or `problem` when it's too big or not a JSON object. */
type Body = { value: Record<string, unknown>; problem?: undefined } | { value?: undefined; problem: "too big" | "malformed" };

/**
 * Reads a JSON object body of at most MAX_BODY bytes. A bigger one is read on without being kept,
 * up to MAX_DRAIN, so the 413 that follows reaches the browser; past that, reading stops at once
 * (the 413 closes the connection), so an endless body can't keep the server busy. An empty body is {}.
 */
function readJson(req: IncomingMessage): Promise<Body> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= MAX_BODY) chunks.push(chunk);
      else if (size > MAX_DRAIN) {
        req.pause();
        resolve({ problem: "too big" });
      }
    });
    req.on("error", () => resolve({ problem: "malformed" }));
    req.on("end", () => {
      if (size > MAX_BODY) return resolve({ problem: "too big" });
      try {
        const v = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        resolve(v && typeof v === "object" && !Array.isArray(v) ? { value: v as Record<string, unknown> } : { problem: "malformed" });
      } catch {
        resolve({ problem: "malformed" });
      }
    });
  });
}
