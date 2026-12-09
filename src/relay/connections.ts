// Spots a second relay on the same Slack app. Slack hands each event to just one of an app's Socket
// Mode connections, so two relays running at once (an old host left on during a move, say) each
// see a random share of messages and workers. Nothing fails loudly; it only looks like flakiness.
//
// Slack's `hello` frame, sent when a connection opens, is expected to say how many connections the
// app has, as in Slack's Socket Mode docs:
//   {"type":"hello","num_connections":2,"debug_info":{…},"connection_info":{"app_id":"A…"}}
// Checked against the live app on 2026-12-07: the count includes the socket that's opening.
// @slack/socket-mode (3.2) never reads that field. It reads `hello` and drops the rest, so the
// relay reads the raw frame (main.ts passes each one in through the client's `ws_message`
// event). A hello with no usable count is logged once, so a change on Slack's side shows up as
// "unknown" rather than as one connection.
//
// While Slack refreshes a connection (a `disconnect` frame with reason `warning` or
// `refresh_requested`), the client opens the new one before the old one closes, so a count of 2
// is expected for a moment then. Only a count above what's expected raises the warning.
//
// The same goes after a socket of this relay's own closes (the client gave up on it: no pong for 5 s,
// or a socket error). When the network drops, nothing reaches Slack to say so, and Slack keeps
// counting the dead socket until its own pings go unanswered: about 40-45 s, measured on 2026-12-07.
// The client reconnects well inside that, so the new socket's hello counts the dead one too. Each
// socket closed in the last DEAD_SOCKET_GRACE_MS is expected to still be counted. A clean start has
// none, so a second relay found at start-up still warns.
//
// What /ready shows: Slack only reports a count when a socket opens, so a hello that counted a dead or
// refreshing socket of this relay's own would keep showing 2 until the next reconnect, long after
// Slack let the old socket go. Once LET_GO_MS has passed since that hello, the sockets it explained
// are left out, and the count reads 1 again. A count that raised the warning is shown as Slack gave it.
//
// Every raw frame passes through here, message text included. Only `type`, `num_connections` and
// a disconnect's `reason` are read; nothing else is kept or logged.
import { securityLine } from "./db.ts";

/** How long after a refresh notice a second connection is expected (the old one closing). */
export const REFRESH_GRACE_MS = 60_000;
/** How long Slack may keep counting one of this relay's sockets after it closed (measured at about 45 s). */
export const DEAD_SOCKET_GRACE_MS = 60_000;
/** After a hello, how long until Slack has surely dropped the old sockets it counted (the longer of the two graces). */
export const LET_GO_MS = Math.max(REFRESH_GRACE_MS, DEAD_SOCKET_GRACE_MS);

export interface ConnectionsStatus {
  /**
   * Connections Slack has for this app, when its hello said: the latest hello's count, less this
   * relay's own old sockets it counted once LET_GO_MS has passed (see the top).
   */
  count?: number;
  /** Set while that's more than this relay's own connection. */
  warning?: string;
}

export class SlackConnections {
  #count: number | undefined;
  /** How many of #count were this relay's own closing sockets, and when that hello came. */
  #ownOld = 0;
  #helloAt = 0;
  #warning: string | undefined;
  #refreshUntil = 0;
  /** When each of this relay's own sockets closed, within the last DEAD_SOCKET_GRACE_MS. */
  #closedAt: number[] = [];
  #told = false;
  #noCountLogged = false;
  readonly #o: {
    log: (line: string) => void;
    /** DMs the relay's admin (once per relay run). */
    tellAdmin: (count: number) => Promise<unknown>;
    /** The warning shown on /ready and the admin page. */
    warningText: (count: number) => string;
    now: () => number;
  };

  constructor(o: {
    log: (line: string) => void;
    tellAdmin: (count: number) => Promise<unknown>;
    warningText: (count: number) => string;
    now?: () => number;
  }) {
    this.#o = { now: Date.now, ...o };
  }

  /** What /ready and the admin page show. */
  status(): ConnectionsStatus {
    // Once Slack has had time to drop this relay's own old sockets, they're no longer counted.
    const settled = this.#o.now() - this.#helloAt >= LET_GO_MS;
    return {
      ...(this.#count !== undefined ? { count: this.#count - (settled ? this.#ownOld : 0) } : {}),
      ...(this.#warning ? { warning: this.#warning } : {}),
    };
  }

  /** One of this relay's own sockets closed: Slack may count it for a while yet (see the top). */
  onSocketClosed(): void {
    this.#closedAt.push(this.#o.now());
  }

  /** Reads one raw Socket Mode frame. Never throws: it runs inside the Slack client's own event. */
  onFrame(data: unknown): void {
    try {
      // Cheap filter first: most frames are events, and their text isn't parsed twice for nothing.
      if (typeof data !== "string" || !/"type"\s*:\s*"(hello|disconnect)"/.test(data)) return;
      const frame = JSON.parse(data) as { type?: unknown; num_connections?: unknown; reason?: unknown };
      if (frame.type === "disconnect") {
        if (frame.reason === "warning" || frame.reason === "refresh_requested") this.#refreshUntil = this.#o.now() + REFRESH_GRACE_MS;
        return;
      }
      if (frame.type !== "hello") return;
      const n = frame.num_connections;
      // A hello without the count says nothing either way: keep what's known, and say so once.
      if (typeof n !== "number" || !Number.isInteger(n) || n < 1) {
        if (!this.#noCountLogged) this.#o.log("Slack's hello gave no connection count: a second relay on this app can't be spotted");
        this.#noCountLogged = true;
        return;
      }
      this.#count = n;
      const now = this.#o.now();
      this.#helloAt = now;
      this.#closedAt = this.#closedAt.filter((t) => now - t < DEAD_SOCKET_GRACE_MS);
      const expected = 1 + (now < this.#refreshUntil ? 1 : 0) + this.#closedAt.length;
      if (n <= expected) {
        this.#ownOld = n - 1;
        if (this.#warning) this.#o.log(`Slack reports ${n} connection${n === 1 ? "" : "s"} for this app again`);
        this.#warning = undefined;
        return;
      }
      this.#ownOld = 0;
      this.#warning = this.#o.warningText(n);
      this.#o.log(securityLine("slack_connections", { count: String(n) }));
      if (this.#told) return;
      this.#told = true;
      this.#o.tellAdmin(n).catch(() => this.#o.log("couldn't DM the admin about the extra Slack connection"));
    } catch {
      // Not JSON, or not a shape we know: ignore it (and never log the frame).
    }
  }
}

/** Slack socket drops and returns recorded in relay.db's events at most this often (a flapping socket mustn't push out the request rows). */
export const SOCKET_EVENT_GAP_MS = 60_000;

/**
 * Records the relay's Slack socket going down and coming back, as "relay" events
 * (`slack_disconnected`, `slack_reconnected`): only on a real change, never the first connect. A
 * recorded drop always gets its return recorded, however soon (Slack's routine refresh reconnects
 * in seconds), so the rows always pair up. A new drop is recorded at most once per
 * SOCKET_EVENT_GAP_MS; drops inside that gap, and their returns, aren't, so a flapping socket
 * writes at most two rows a minute. Call the returned function with each up/down the Slack client
 * reports.
 */
export function socketEvents(o: { record: (detail: string) => void; now?: () => number; gapMs?: number }): (up: boolean) => void {
  const now = o.now ?? Date.now;
  const gap = o.gapMs ?? SOCKET_EVENT_GAP_MS;
  /** The state seen last (undefined before the first connect), and whether the last row is a drop still open. */
  let seen: boolean | undefined;
  let dropOpen = false;
  let lastDropAt = -Infinity;
  return (up) => {
    if (seen === undefined) {
      // Before the first connect there's nothing to compare with.
      if (up) seen = true;
      return;
    }
    if (up === seen) return;
    seen = up;
    if (up) {
      if (!dropOpen) return;
      dropOpen = false;
      o.record("slack_reconnected");
      return;
    }
    if (now() - lastDropAt < gap) return;
    dropOpen = true;
    lastDropAt = now();
    o.record("slack_disconnected");
  };
}
