// The relay: a plain message router with no AI in it. It holds the only Slack connection, decides
// which worker (if any) a message is for, and makes Slack calls for workers after checking them.
// See docs/RELAY.md. The Slack connection is passed in (src/relay/index.ts), so tests can use a fake.
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { Readable, type Duplex } from "node:stream";
import { pipeline } from "node:stream/promises";
import { isIP } from "node:net";
import { randomUUID } from "node:crypto";
import { WebSocketServer, WebSocket } from "ws";
import { type RelayDb, securityLine, hashKey, INVITE_TTL_MS } from "./db.ts";
import { PolicyError, sharedOutside, vetCall, type ReadGrant } from "./policy.ts";
import { CallBudget, type BucketSpec, type BucketStats, type CallFamily } from "./budget.ts";
import { parseMessageLinks } from "../slack/forwarded.ts";
import { maskSecrets } from "../shared/secrets.ts";
import { isTextFile, redactDeep, redactFileBody, redactFileName, redactText, redactUploadBody, slimUser } from "./redact.ts";
import { seal, sealAad } from "../shared/seal.ts";
import { Batcher, batchKey, decide, isFromPerson, mentionAddedByEdit, SeenEvents, stripMention } from "../shared/router.ts";
import { BurstCollector, quietWindowFor } from "../slack/burst.ts";
import {
  CLOSE,
  cleanRunReports,
  isSlackLink,
  peerRevision,
  pickMessage,
  PROTOCOL,
  PROTOCOL_HEADER,
  REVISION,
  VERSION_HEADER,
  INVITE_HEADER,
  type RelayToWorker,
  type SlackMessage,
  type Trigger,
  type WorkerRequest,
  type WorkerToRelay,
} from "../shared/protocol.ts";
import { defuseBroadcasts, footerOf, withFooter, withWidget } from "../slack/blocks.ts";
import {
  TOKEN_TTL_MS,
  WIDGET_EXPIRED,
  WIDGET_OFFLINE,
  WidgetKit,
  cleanHome,
  linkedTickets,
  type RelayAction,
  type Widget,
  type WidgetEvent,
} from "../slack/widgets.ts";
import { slackErrorCode } from "../slack/transport.ts";
import { SIGNATURE_REACTION, pickOpening, reactionDelayMs, relayLines } from "../copy/lines.ts";
import { SCRIPT_BASE, brand } from "../brand.ts";
import { SlackQuota, StatusEdits, clientFor, type QuotaView, type SlackClientName } from "./quota.ts";
import { compareVersions, VERSION } from "../version.ts";
import type { ConnectionsStatus } from "./connections.ts";

/** The relay's Slack connection (Bolt's client in production, a fake in tests). */
export interface RelaySlack {
  call(method: string, args: Record<string, unknown>): Promise<any>;
  upload(args: { channel_id: string; thread_ts?: string; file: Buffer; filename: string; title: string; initial_comment?: string }): Promise<void>;
  /** GET a Slack-hosted file with the bot token. `signal` stops it when the worker goes away. */
  fetchFile(url: string, signal?: AbortSignal): Promise<Response>;
}

export interface RelayOptions {
  db: RelayDb;
  slack: RelaySlack;
  botUserId: string;
  /** This bot's bot ID (auth.test's bot_id), told to workers in hello so they know their own posts. */
  botId?: string;
  /** Always allowed; named in "ask … to add you". */
  adminId: string;
  /** Base wait for a person's next message (adapted per message; see quietWindowFor). */
  quietMs: number;
  /** Linked from "the bot isn't set up for you yet". */
  guideUrl: string;
  /** For invite DMs: where install.sh and install.ps1 are served, this relay's address for workers, and a skills repo other than the default. */
  invite?: { scriptBase: string; relayUrl?: string; skills?: string };
  displayName?: string;
  iconUrl?: string;
  signatureEmoji?: string;
  /** Pause before each reaction (default 1 to 2 s, so it doesn't feel instant). 0 reacts at once. */
  reactionDelayMs?: () => number;
  /**
   * Ask before acting on an untagged reply in a thread where the sender's worker just answered
   * (see "Follow-ups without a tag" in docs/RELAY.md). On by default; the Slack app needs
   * interactivity turned on for the buttons to work. To turn it off, change the default here.
   */
  followUpAsk?: boolean;
  /**
   * The private-value form: a worker can ask its owner for a value (a key, a password, a real
   * customer detail) through a Slack form. On by default; needs interactivity on.
   */
  secretForm?: boolean;
  /**
   * Buttons, menus and forms on workers' messages, the Home tab and link prompts (src/slack/widgets.ts).
   * On by default; needs interactivity on (and, for the Home tab, the app_home_opened event).
   */
  widgets?: boolean;
  /**
   * Take requests in channels shared with another organisation (Slack Connect). Off by default:
   * a tag there gets a private note instead, and workers can't read those channels.
   * RELAY_ALLOW_EXTERNAL=on in the relay's .env turns it on.
   */
  allowExternal?: boolean;
  /** This workspace's team ID (auth.test): a message from someone in another team counts as external. */
  teamId?: string;
  /** Per-owner budgets for worker calls (src/relay/budget.ts). Defaults to DEFAULT_BUDGETS. */
  budgets?: Record<CallFamily, BucketSpec>;
  /** True while the Slack Socket Mode connection is up (for /ready). Defaults to always up. */
  slackConnected?: () => boolean;
  /** How many Socket Mode connections Slack reports for the app, and a warning when that's too many (connections.ts). */
  slackConnections?: () => ConnectionsStatus;
  /** What's running, for /ready and the admin page: the release version and, when its folder is a git clone, the commit. */
  build?: { version: string; commit?: string };
  now?: () => number;
  log?: (msg: string, extra?: unknown) => void;
}

/** What /ready reports: whether the relay can take Slack messages now, and how many workers are on. */
export interface Readiness {
  ready: boolean;
  checks: { slack: boolean; db: boolean };
  /** Not part of `ready`: one person's machine being asleep doesn't make the relay unready. */
  workersConnected: number;
  /** The relay's release version, and the git commit of the folder it runs from, when known. */
  version: string;
  commit?: string;
  /** Socket Mode connections Slack reported for the app in its latest hello (1 is this relay alone). */
  slackConnections?: number;
  /** Something to look at that doesn't stop the relay working, e.g. a second relay on the same app. */
  warning?: string;
}

/** What `invite` did. */
export interface InviteResult {
  /** Whether the invite DM was posted. */
  sent: boolean;
  /** Slack's error code when it wasn't, e.g. "user_not_found". */
  error?: string;
  /** Only when it wasn't sent: the exact invite message (with its token), for the admin to send themselves. */
  text?: string;
  /** They were on the list before this invite. */
  alreadyAllowed: boolean;
  /** They already have a machine paired (an invite used now replaces it). */
  paired: boolean;
}

/**
 * What happened to a request (a closed batch), recorded once per step in relay.db's events and the
 * log (see #outcome): sent to its worker, queued for it, refused (not set up, paused), or dropped
 * from the queue (waited too long, sent too often without an acknowledgement, by the admin,
 * because its owner was revoked or unpaired, or because the relay shut down: the queue lives only
 * in memory).
 */
export type RequestOutcome =
  | "delivered"
  | "queued"
  | "not_set_up"
  | "paused"
  | "expired"
  | "dropped_unacked"
  | "dropped_by_admin"
  | "dropped_revoked"
  | "dropped_shutdown";

/** A worker's recent disconnections, for the admin page: how many in the last day, and the latest few. */
export interface DropHistory {
  count24h: number;
  /** Newest first, at most DROPS_SHOWN. */
  recent: Array<{ at: number; reason: string }>;
}

/** A queued request waits this long for its worker to (re)connect. */
export const QUEUE_TTL_MS = 2 * 60_000;
/** Run reports not reported again for this long are deleted, unless their worker is connected. */
export const STALE_RUN_MS = 24 * 3600_000;
/** Disconnections shown per person on the admin page. */
const DROPS_SHOWN = 5;
/** Disconnection times kept per person for the 24-hour count (a worker that keeps dropping can't grow it past this). */
const DROPS_KEPT = 500;
const DAY_MS = 24 * 3600_000;
/**
 * Most times one request is sent to its worker without being acknowledged (each dropped connection
 * sends it again). Past it, it's dropped, as if its worker never came back.
 */
export const MAX_SENDS = 5;
/** An untagged reply this soon after the sender's worker last posted in the thread gets the follow-up ask. */
export const FOLLOW_UP_WINDOW_MS = 5 * 60_000;
/** An unanswered follow-up ask lapses after this long; no answer means no action. */
export const FOLLOW_UP_TTL_MS = 10 * 60_000;
/** Button action IDs for the follow-up ask (main.ts routes them to onFollowUpAnswer). */
export const FOLLOW_UP_ACTIONS = { yes: "followup_yes", no: "followup_no" } as const;
/** The "Enter it privately" button and the form it opens (main.ts routes them). */
export const SECRET_ACTION = "secret_open";
export const SECRET_VIEW = "secret_submit";
/** An unanswered private-value ask lapses after this long. */
export const SECRET_TTL_MS = 60 * 60_000;
/** How long the relay waits for the worker to confirm it saved a value before asking again. */
export const SECRET_ACK_MS = 15_000;
/** Slack's limit for a text input. Longer values go through T3's own card instead. */
export const SECRET_MAX_CHARS = 3000;
/** Someone other than the bot is addressed: a user, a user group, @here, @channel or @everyone. */
const ADDRESSES_OTHERS = (botUserId: string) => new RegExp(`<@(?!${botUserId}>)[UW][A-Z0-9]+>|<!(here|channel|everyone)\\b|<!subteam\\^`);
const MEMBERS_TTL_MS = 2 * 60_000;
/** The oldest member list used while Slack has the reads client paused (see #memberIds). */
const STALE_MEMBERS_MS = 10 * 60_000;
/** Slack's own error for a rate limit, which a worker treats as "try again later" (see retryable()). */
const ratelimitedError = () => Object.assign(new Error("ratelimited"), { data: { error: "ratelimited" } });
/** Slack's answers for a conversation that doesn't exist or the bot can't see: remembered as having nobody (see #memberIds). */
const NO_SUCH_CONVERSATION = new Set(["channel_not_found", "not_in_channel"]);
/** How long a worker is offline before its runs' status lines are marked on hold. */
export const OFFLINE_HOLD_MS = 15 * 60_000;
/**
 * How long a worker that stopped cleanly (it closed its connection, so not a machine asleep or off
 * the network) stays away before its owner is DMed (#110). An update or a restart is back well
 * within this; a stop nothing restarts isn't, and Jira and GitHub requests wait unseen meanwhile.
 */
export const STOPPED_ALERT_MS = 10 * 60_000;
/** The disconnect reason recorded when the worker itself closed the connection. */
export const WORKER_STOPPED = "the worker stopped";
/** How long a channel's "not solo" is remembered. */
const SOLO_TTL_MS = 10 * 60_000;
/** How long the relay remembers whether a channel is shared with another organisation. */
const EXTERNAL_TTL_MS = 10 * 60_000;
/**
 * A request opens its conversation (and the messages it links to) for its worker to read for this
 * long. Workers read when they pick a request up, which is usually at once.
 */
export const READ_GRANT_MS = 30 * 60_000;
/** While the worker reports the request still going (`runs`, revision 4), up to this long. */
export const READ_GRANT_MAX_MS = 24 * 3600_000;
/** Most messages one grant lets a worker read: a channel window (3 reads of 50), a thread (two reads of 1000+), a link. */
const GRANT_CAP = { history: 150, thread: 2400, linkedThread: 400, message: 120 } as const;
/** Most pasted links per message that open a read (the worker reads up to 10). */
const MAX_LINKS = 10;
/** Most read grants kept per owner; the oldest go first. */
const MAX_GRANTS = 200;
/** How long a channel's "solo" is trusted before the members are read again. */
const SOLO_RECHECK_MS = 60_000;
/** How long a person's name is used before it's read from Slack again (they can change it). */
const NAME_TTL_MS = 60 * 60_000;
/** The admin page waits this long for a name before showing the member ID instead. */
const NAME_WAIT_MS = 1500;
/** After a name lookup for the admin page failed or took too long, it isn't tried again for this long. */
const NAME_MISS_MS = 5 * 60_000;
/** The most of a worker's own footer text shown before the relay's label. */
const FOOTER_MAX = 200;
/** A footer part that says "for …", which could pass for the relay's label: dropped. */
const LOOKS_LIKE_LABEL = /(?:^|[^\p{L}\p{N}])for(?![\p{L}\p{N}])/iu;
/**
 * What a footer part may not hold, since it could hide a fake label from the checks above: an
 * invisible format character (zero-width space or joiner, direction marks), or a letter from
 * another script that can look like a Latin one (Cyrillic "о" in "fоr").
 */
const DISGUISE = /[\p{Cf}]|(?![\p{Script=Latin}])\p{L}/u;
/** Something shaped like a Slack member ID, which only the relay's label may show. */
const MEMBER_ID = /(?<![A-Za-z0-9])[UW][A-Z0-9]{6,}(?![A-Za-z0-9])/;
/** Message subtypes that are a new post (not an edit, deletion or join), from a person or an app. */
const NEW_POST_SUBTYPES = new Set([undefined, "bot_message", "file_share", "me_message", "thread_broadcast"]);
/** Message subtypes Slack posts when someone joins or leaves a conversation. */
const MEMBERSHIP_SUBTYPES = new Set(["channel_join", "channel_leave", "group_join", "group_leave"]);
/** How often the relay pings each worker (each answer updates the worker's lastSeen in relay.db). */
export const PING_MS = 30_000;
/** On shutdown, how long to wait for batches still being sent before closing worker connections. */
const STOP_WAIT_MS = 10_000;
/**
 * The most the relay holds in memory for one file: an upload, or a text file it masks on the way
 * down. Other downloads (images, videos, PDFs) stream through with no cap but Slack's own.
 */
const MAX_FILE = 50 * 1024 * 1024;
/** A file posted this soon after its owner's labelled message in the same thread needs no label of its own. */
const LABEL_COVERS_MS = 10 * 60_000;
const MAX_PENDING_CODES = 50;
const PAIR_PER_IP = 5;
const PAIR_WINDOW_MS = 10 * 60_000;
const CONVERSATION = /^[CGD][A-Z0-9]{6,}$/;
const TS = /^\d{10}\.\d{6}$/;
/** A 1:1 DM with the bot. Membership is checked first, so it's the owner's own DM. */
const ownDm = (channel: string) => channel.startsWith("D");
const PAIR = /^\s*pair\s+(\d{4}-\d{4})\s*$/i;
const UNPAIR = /^\s*unpair\s*$/i;
/** Why #fromOutside refuses a sender whose Slack team isn't this workspace's. */
const SENDER_OUTSIDE = "sender from another Slack team";
/** The worker's own stop words (src/worker/worker.ts): these pass a pause. */
const STOP_WORD = /^(please )?(stop|cancel)( it| this| now)?\W*$/i;

interface Conn {
  ws: WebSocket;
  keyHash: string;
  owner: string;
  /** The address it connected from (see #clientIp), to tell a reconnect from another machine. */
  ip: string;
  alive: boolean;
  /** Requests sent on this connection but not yet acknowledged, by request id. */
  unacked: Map<string, Held>;
  /**
   * Requests the admin dropped while they were unacknowledged here (see dropHeld). The worker may
   * still save and run one, so its late ack still records the run it went into.
   */
  adminDropped: Map<string, Held>;
  /** The worker's public key for sealed values; private values are refused until it has sent one. */
  publicKey?: string;
  /** Why the relay is closing this connection, when it's the relay's doing (for the roster). */
  closeWhy?: string;
  /** The protocol revision the worker speaks (its header), so what's new is only sent to workers that read it. */
  protocol: number;
}

/** At most this often, a person whose worker is behind the relay's release is told a newer one is out. */
export const VERSION_NUDGE_GAP_MS = 7 * 24 * 60 * 60 * 1000;

/** Where invites point the one-line install by default. */
export const DEFAULT_SCRIPT_BASE = SCRIPT_BASE;

/** What a worker said about itself when it connected (headers), for the admin's roster. */
interface PeerInfo {
  ip: string;
  protocol: number;
  version?: string;
}

/** Plain words for a close the relay didn't make, by WebSocket close code. */
function closeReason(code: number): string {
  if (code === 1000 || code === 1001) return WORKER_STOPPED;
  if (code === 1006) return "the connection dropped (network or sleep)";
  return `closed (code ${code})`;
}

/**
 * A Slack name made safe for the label: no formatting, links, separators or line breaks, and no
 * @here-style broadcast. Empty when nothing is left.
 */
function plainName(name: string): string {
  return defuseBroadcasts(
    name
      .replace(/[<>&*_~`|·()\p{Cc}]/gu, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 80),
  );
}

/**
 * A worker's own footer text (model, T3 thread link), made safe to show before the relay's label.
 * Each " · " part is kept on one line, with mentions removed, and its text, link labels and link
 * targets masked like message text (a target is shown to anyone who hovers or clicks it).
 * A part whose visible text says "for …" or shows a member ID is dropped, so it can't pass for a
 * second owner label; so is one with invisible characters or letters from a non-Latin script,
 * which could disguise either. Parts past FOOTER_MAX characters are left off whole (cutting one could
 * break a link).
 */
function cleanFooter(footer: string): string {
  let out = "";
  for (const raw of footer.split("·")) {
    const one = raw
      .replace(/<@[UW][A-Z0-9]+(?:\|[^>]*)?>/g, "")
      .replace(/\s+/g, " ")
      .trim();
    // What Slack shows: a link's label, or its target when it has none. Compared in NFKC form, so
    // full-width or styled letters ("ｆｏｒ") read as the plain ones they look like.
    const visible = one
      .replace(/<[^|>]*\|([^>]*)>/g, "$1")
      .replace(/<([^>]*)>/g, "$1")
      .normalize("NFKC");
    if (!visible || DISGUISE.test(visible) || LOOKS_LIKE_LABEL.test(visible) || MEMBER_ID.test(visible)) continue;
    const part = defuseBroadcasts(
      one.replace(/<(?!mailto:|tel:)([^|>]+)\|([^>]*)>|[^<]+|</gi, (m, target?: string, label?: string) =>
        target === undefined ? redactText(m) : `<${redactText(target)}|${redactText(label ?? "")}>`,
      ),
    );
    const next = out ? `${out} · ${part}` : part;
    if (next.length > FOOTER_MAX) break;
    out = next;
  }
  return out;
}

/** Whether a worker's widget has a run's Stop button: only a run's status line does. */
function hasStopButton(widget: unknown): boolean {
  const buttons = (widget as { buttons?: unknown } | undefined)?.buttons;
  return Array.isArray(buttons) && buttons.some((b) => (b as { action?: unknown } | null)?.action === "run_stop");
}

/** A private value a worker asked its owner for. Holds no value: only where the ask is. */
interface SecretAsk {
  owner: string;
  requestId: string;
  label: string;
  channel: string;
  /** The ask message (with the button). */
  ts: string;
  expiresAt: number;
  /** The key of the machine that asked: the value goes only to that machine, not one paired since. */
  keyHash: string | undefined;
  /** Set while a sealed value is on its way to the worker. */
  sending?: NodeJS.Timeout;
}

interface Held {
  req: WorkerRequest;
  /** When it was queued (or put back in the queue after its connection closed unacknowledged). */
  at: number;
  /** Times it was sent to a worker; its reads are opened on the first only (see #sendRequest). */
  sends?: number;
  /** When it was last sent to a worker, for the admin page's oldest unacknowledged request. */
  sentAt?: number;
}

/** A worker run ID as an ack may carry it (the same shape as RunReport ids). */
const RUN_ID = /^[\w.:-]{1,100}$/;

/** A `pair NNNN-NNNN` DM waiting for its Confirm or Cancel. Nothing is paired until Confirm. */
interface PairAsk {
  /** Who DMed the code: the only person whose click counts. */
  user: string;
  code: string;
  /** The key the code was shown for; Confirm pairs only that key. */
  keyHash: string;
  /** The code's own expiry: the ask lapses with it. */
  expiresAt: number;
  /** The DM with the buttons, edited once it's answered or lapses. */
  channel: string;
  ts?: string;
}

/** A follow-up ask waiting for the sender's Yes or No. */
interface PendingAsk {
  owner: string;
  /** The batch key (sender + thread) it covers; later untagged bursts there join it. */
  key: string;
  messages: SlackMessage[];
  expiresAt: number;
}

/** What a worker may read, and when the relay allowed it (see ReadGrant in policy.ts). */
interface HeldGrant {
  channel: string;
  grant: ReadGrant;
  at: number;
}

export class Relay {
  readonly #o: Required<Omit<RelayOptions, "iconUrl" | "signatureEmoji" | "displayName" | "reactionDelayMs" | "teamId" | "budgets" | "botId">> &
    Pick<RelayOptions, "iconUrl" | "signatureEmoji" | "displayName" | "reactionDelayMs" | "teamId" | "budgets" | "botId">;
  readonly #wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  /** Live worker connections, by owner's Slack ID. */
  readonly #conns = new Map<string, Conn>();
  /**
   * Every worker connection whose close hasn't landed yet: the live ones, and replaced ones still
   * closing (no longer in #conns, but holding requests their worker hasn't acknowledged).
   */
  readonly #open = new Set<Conn>();
  /** Set once stop() has taken the queue: nothing may be queued after that, it would be lost untold. */
  #stopping = false;
  /** Connections waiting for their owner to DM the pairing code, by key hash. */
  readonly #pairing = new Map<string, WebSocket>();
  /** For each waiting socket: stops its pairing wait (timer and close listener) once it's paired. */
  readonly #pairingDone = new WeakMap<WebSocket, () => void>();
  /**
   * What the latest socket for each key waiting to pair said about itself, by key hash: shown in
   * the pairing confirmation, and used once it's paired. Kept while the key has a live code.
   */
  readonly #codePeers = new Map<string, PeerInfo>();
  /** Pairing confirmations waiting for Confirm or Cancel, by random id (the buttons' ref). */
  readonly #pairAsks = new Map<string, PairAsk>();
  /** Requests waiting for a worker to connect, by owner. */
  readonly #queue = new Map<string, Held[]>();
  readonly #members = new Map<string, { ids: Set<string>; at: number }>();
  readonly #solo = new Map<string, { value: boolean; at: number }>();
  readonly #isBot = new Map<string, boolean>();
  /** People's real names from users.info, and when each was read (see #name). */
  /** Per person: their real name (for labels), the name as relays before revision 6 labelled with (`shown`), and when it was read. */
  readonly #names = new Map<string, { name: string; shown: string; at: number }>();
  /** For the admin page: when a name lookup last failed or took too long, by member ID (see nameOf). */
  readonly #nameMisses = new Map<string, number>();
  /** The last labelled message per thread (`${channel}:${thread_ts}`): whose it was, and when. */
  readonly #lastLabel = new Map<string, { owner: string; at: number }>();
  /** "Not set up" / "offline" notices already sent today: `${user}:${kind}:${day}`. */
  readonly #noticed = new Set<string>();
  readonly #pairAttempts = new Map<string, number[]>();
  readonly #batcher: Batcher;
  /** Closed batches on their way to a worker; `stop` waits for these. */
  readonly #delivering = new Set<Promise<void>>();
  /** When each owner's worker last posted in a thread: `${channel}:${thread_ts}:${owner}` → time. */
  readonly #lastReply = new Map<string, number>();
  /** The thread each worker post sits in (`${channel}:${ts}` → thread_ts), so an update counts as a reply there. */
  readonly #postThread = new Map<string, string>();
  /** Untagged follow-up messages collected until the sender pauses, then asked about. */
  readonly #maybe: BurstCollector<SlackMessage>;
  /** Open follow-up asks by their random id; `#askFor` finds one by batch key. */
  readonly #asks = new Map<string, PendingAsk>();
  readonly #askFor = new Map<string, string>();
  /** Private-value asks by random id. */
  readonly #secretAsks = new Map<string, SecretAsk>();
  /** Buttons and forms on workers' messages: tokens and templates (in memory only). */
  readonly #kit: WidgetKit;
  /** Jira links each owner's worker wants a prompt for (sent by the worker on each connect). */
  readonly #linkWatch = new Map<string, { site: string; projects: string[] }>();
  /** Link prompts already shown: `${owner}:${key}:${day}`, so one ticket prompts once a day. */
  readonly #linkPrompted = new Set<string>();
  /** Slack event IDs already handled (Slack can deliver one event more than once). */
  readonly #events: SeenEvents;
  /** What each owner's worker may read, by owner: opened by the requests sent to it. */
  readonly #grants = new Map<string, HeldGrant[]>();
  /** Whether a channel is shared with another organisation, as Slack last said. */
  readonly #external = new Map<string, { value: boolean; at: number }>();
  /** Each owner's budget for worker calls. */
  readonly #budget: CallBudget;
  #timers: NodeJS.Timeout[] = [];
  #persona: { username?: string; icon_url?: string } | null;
  /** The bot's own emoji; dropped (falls back to :+1:) once Slack says the workspace doesn't have it. */
  #signatureEmoji: string | undefined;
  /** Every Slack call the relay makes and Slack's 429s, for the admin page (src/relay/quota.ts). */
  readonly #quota: SlackQuota;
  /** Status-line edits waiting to be merged into the next one. */
  readonly #edits: StatusEdits;
  /** Each owner's worker disconnections (not replacements): the latest few, and times in the last day. */
  readonly #drops = new Map<string, { recent: Array<{ at: number; reason: string }>; times: number[] }>();

  constructor(opts: RelayOptions) {
    const now = opts.now ?? Date.now;
    const quota = new SlackQuota(now);
    this.#quota = quota;
    this.#o = {
      now,
      log: (m, e) => console.log(`[relay] ${m}`, e ?? ""),
      followUpAsk: true,
      secretForm: true,
      widgets: true,
      allowExternal: false,
      slackConnected: () => true,
      slackConnections: () => ({}),
      build: { version: VERSION },
      invite: { scriptBase: DEFAULT_SCRIPT_BASE },
      ...opts,
      // Every call is counted on its way out, whoever makes it.
      slack: {
        call: (method, args) => {
          quota.called(method);
          return opts.slack.call(method, args);
        },
        upload: (args) => {
          quota.called("files.uploadV2");
          return opts.slack.upload(args);
        },
        fetchFile: (url, signal) => opts.slack.fetchFile(url, signal),
      },
    };
    this.#edits = new StatusEdits({
      now,
      updatesLastMinute: () => quota.lastMinute("chat.update"),
      onError: (key, err) => this.#o.log(`a merged status edit to ${key} failed`, slackErrorCode(err) ?? err),
    });
    // Buttons outlive a restart: their tokens are kept in relay.db.
    const db = this.#o.db;
    this.#kit = new WidgetKit(this.#o.now, {
      load: (since) => db.widgetTokens(since),
      save: (id, t) => db.saveWidgetToken(id, t),
      drop: (ids) => db.dropWidgetTokens(ids),
    });
    db.pruneWidgetTokens(this.#o.now() - TOKEN_TTL_MS);
    this.#budget = new CallBudget(this.#o.now, opts.budgets);
    this.#events = new SeenEvents(this.#o.now);
    this.#persona = opts.displayName || opts.iconUrl ? { username: opts.displayName, icon_url: opts.iconUrl } : null;
    this.#signatureEmoji = opts.signatureEmoji;
    this.#o.db.allow(opts.adminId);
    // Nobody is connected to a relay that just started, whatever the last run recorded.
    this.#o.db.allWorkersOffline("the relay restarted");
    this.#batcher = new Batcher(opts.quietMs, (owner, trigger, messages) => {
      const p = this.#deliver(owner, trigger, messages);
      const done = () => void this.#delivering.delete(p);
      this.#delivering.add(p);
      p.then(done, done);
    });
    this.#maybe = new BurstCollector<SlackMessage>(
      (m) => quietWindowFor(m.text ?? "", opts.quietMs),
      (key, messages) => void this.#askAbout(key, messages),
    );
  }

  // ---- HTTP and WebSocket plumbing -------------------------------------------------------------

  /** Serves /worker (WebSocket), /files/:id, /upload and /health on an http server. */
  attach(server: Server): void {
    server.on("upgrade", (req, socket, head) => this.#onUpgrade(req, socket, head));
    server.on("request", (req, res) => this.#onHttp(req, res).catch((err) => this.#o.log("an HTTP request failed", err)));
    this.#timers.push(setInterval(() => this.ping(), PING_MS));
    this.#timers.push(setInterval(() => this.sweep().catch((err) => this.#o.log("the sweep failed", err)), 10_000));
    this.#timers.push(setInterval(() => this.#edits.flush().catch((err) => this.#o.log("sending waiting edits failed", err)), 5_000));
  }

  /**
   * Sends every batch still being collected, waits for those sends to finish, closes the worker
   * connections, and tells the senders of requests no worker took in time. All of it within
   * `maxWaitMs`, so shutdown can't hang. Safe to call twice.
   */
  async stop(maxWaitMs = STOP_WAIT_MS): Promise<void> {
    for (const t of this.#timers) clearInterval(t);
    this.#timers = [];
    let timer: NodeJS.Timeout | undefined;
    const timeUp = new Promise((r) => (timer = setTimeout(r, maxWaitMs)));
    this.#batcher.flushAll();
    // Untagged messages are only ever asked about, never sent; on shutdown they're dropped.
    this.#maybe.discardAll();
    // A channel batch checks who's in the channel before it's sent, so it isn't sent yet: wait for it.
    // Status-line edits still waiting are sent too, so no line is left on an older text.
    const sending = [...this.#delivering, this.#edits.flush(true)];
    await Promise.race([Promise.allSettled(sending), timeUp]);
    // The queue lives only in memory (it holds message text, so it isn't saved to disk): what's in it
    // now is lost. Taken here, before the connections close: a closing connection would put what
    // its worker hadn't acknowledged back in the queue. From here on nothing is queued: a delivery
    // or a close that lands later tells its sender instead (see #lostToShutdown).
    const lost = this.#takeAllHeld();
    this.#stopping = true;
    for (const c of this.#open) {
      // Not "the worker stopped": that would read as the worker's own stop, and DM its owner (#110).
      c.closeWhy ??= "the relay stopped";
      c.ws.close(1001);
    }
    for (const ws of this.#pairing.values()) ws.close(1001);
    this.#wss.close();
    // Slack is still connected (main.ts stops it after this), so the senders can be told.
    const notices = lost.map(({ owner, held, sent }) => this.#lostToShutdown(owner, held, sent));
    await Promise.race([Promise.allSettled(notices), timeUp]);
    clearTimeout(timer);
  }

  /**
   * Empties the queue and the unacknowledged requests of every connection not yet closed (a
   * replaced one still closing too), returning what was there (`sent`: it was on a connection, not
   * yet acknowledged). Nothing awaits in between, so nothing is missed or taken twice.
   */
  #takeAllHeld(): Array<{ owner: string; held: Held; sent: boolean }> {
    const taken: Array<{ owner: string; held: Held; sent: boolean }> = [];
    for (const [owner, items] of this.#queue) for (const held of items) taken.push({ owner, held, sent: false });
    this.#queue.clear();
    for (const c of this.#open) {
      for (const held of c.unacked.values()) taken.push({ owner: c.owner, held, sent: true });
      c.unacked.clear();
    }
    return taken;
  }

  /**
   * A request the relay is shutting down without delivering: its outcome recorded and its sender
   * told (`sent`: it went to a worker that hadn't acknowledged it, so it may have it). After
   * stop() returns, Slack may already be closing: then the notice is a best effort.
   */
  #lostToShutdown(owner: string, held: Held, sent: boolean): Promise<unknown> {
    const where = held.req.messages.at(-1)!;
    // Revoked or unpaired: dropped without a notice, as everywhere else.
    if (!this.#canReceive(owner)) {
      this.#outcome("dropped_revoked", owner, where, held.req.id);
      return Promise.resolve();
    }
    this.#outcome("dropped_shutdown", owner, where, held.req.id);
    return this.#notice(owner, where, sent ? relayLines.maybeDroppedShutdown : relayLines.droppedShutdown);
  }

  /** Whether the relay can do its job right now (GET /ready). No names, IDs or message content. */
  readiness(): Readiness {
    const slack = this.#o.slackConnected();
    const db = this.#o.db.ping();
    const { count, warning } = this.#o.slackConnections();
    return {
      ready: slack && db,
      checks: { slack, db },
      workersConnected: this.#conns.size,
      version: this.#o.build.version,
      ...(this.#o.build.commit ? { commit: this.#o.build.commit } : {}),
      ...(count !== undefined ? { slackConnections: count } : {}),
      ...(warning ? { warning } : {}),
    };
  }

  // ---- Admin page (src/relay/admin.ts) --------------------------------------------------------

  /**
   * What only the running relay knows: live connections and requests waiting for a worker, who the
   * relay's admin is (RELAY_ADMIN_SLACK_ID, who can't be revoked from the page), each worker's
   * recent disconnections, and whether Slack reports extra connections for the app. No text.
   */
  adminView(): {
    adminId: string;
    readiness: Readiness;
    /** "unknown" when Slack's hello gave no count, "extra" when it gave more than this relay's own. */
    slackConnections: "ok" | "extra" | "unknown";
    /**
     * `oldestUnackedAt`: when the oldest request sent and not yet acknowledged was sent; null with
     * none. `unackedRequests`: each of those, oldest first (its ID and when it was sent; no text), so
     * the page can drop one (dropHeld).
     */
    connected: Array<{ owner: string; unacked: number; oldestUnackedAt: number | null; unackedRequests: Array<{ id: string; sentAt: number }> }>;
    held: Array<{ owner: string; id: string; at: number; channel: string; trigger: Trigger; messages: number }>;
    drops: Record<string, DropHistory>;
    delivering: number;
    pairingWaiting: number;
  } {
    const { count, warning } = this.#o.slackConnections();
    const now = this.#o.now();
    const drops: Record<string, DropHistory> = {};
    for (const [owner, d] of this.#drops) drops[owner] = { count24h: d.times.filter((t) => now - t < DAY_MS).length, recent: [...d.recent] };
    return {
      adminId: this.#o.adminId,
      readiness: this.readiness(),
      slackConnections: warning ? "extra" : count === undefined ? "unknown" : "ok",
      drops,
      connected: [...this.#conns.values()].map((c) => {
        const unackedRequests = [...c.unacked.values()].map((h) => ({ id: h.req.id, sentAt: h.sentAt ?? h.at })).sort((a, b) => a.sentAt - b.sentAt);
        return {
          owner: c.owner,
          unacked: c.unacked.size,
          oldestUnackedAt: unackedRequests.length ? unackedRequests[0]!.sentAt : null,
          unackedRequests,
        };
      }),
      held: [...this.#queue].flatMap(([owner, items]) =>
        items.map((h) => ({
          owner,
          id: h.req.id,
          at: h.at,
          channel: h.req.messages.at(-1)?.channel ?? "",
          trigger: h.req.trigger,
          messages: h.req.messages.length,
        })),
      ),
      delivering: this.#delivering.size,
      pairingWaiting: this.#pairing.size,
    };
  }

  /**
   * Each owner's budget for worker calls, per kind of call (post, read, other): tokens left now and
   * calls refused in the last hour. Read-only, for the admin page. Owners with full buckets and no
   * recent refusals may be left out.
   */
  rateStats(): BucketStats[] {
    return this.#budget.stats();
  }

  /**
   * Slack calls, 429s, merged status edits and each owner's calls refused by their budget, for the
   * admin page's "Slack quota". No text.
   */
  quotaView(): QuotaView {
    const stats = this.rateStats();
    const refused = new Map<string, Partial<Record<CallFamily, number>>>();
    for (const b of stats) {
      if (!b.refusedLastHour) continue;
      const by = refused.get(b.owner) ?? {};
      by[b.family] = (by[b.family] ?? 0) + b.refusedLastHour;
      refused.set(b.owner, by);
    }
    const view = this.#quota.view(this.#edits.stats(), refused);
    // Each top caller's emptiest budget (tokens left of capacity). None means every one is full:
    // the sweep forgets full buckets.
    const share = (b: BucketStats) => b.tokens / b.capacity;
    const topOwners = view.topOwners.map((o) => {
      const low = stats.filter((b) => b.owner === o.owner).sort((a, b) => share(a) - share(b))[0];
      return low ? { ...o, lowest: { family: low.family, tokens: low.tokens, capacity: low.capacity } } : o;
    });
    return { ...view, topOwners };
  }

  /** Slack answered 429 on one of the relay's clients (main.ts reports it from Bolt's event). Kept in relay.db's events too. */
  rateLimited(client: SlackClientName, method: string, retrySec: number): void {
    this.#quota.rateLimited(client, method, retrySec);
    this.#keep(() => this.#o.db.recordEvent({ kind: "rate_limit", detail: `client=${client} method=${method} retry_sec=${retrySec}` }));
  }

  /** Runs a write to relay.db's events that must never break what it records (e.g. a delivery). */
  #keep(write: () => void): void {
    try {
      write();
    } catch (err) {
      this.#o.log("couldn't record an event in relay.db", err);
    }
  }

  /**
   * Records what happened to a request: one log line and (`keep`) one event, with IDs only (never
   * its text). `where` is the request's last message.
   */
  #outcome(outcome: RequestOutcome, owner: string, where: SlackMessage, id?: string, keep = true): void {
    this.#o.log(`request outcome=${outcome} user=${owner} channel=${where.channel}${id ? ` id=${id}` : ""}`);
    if (keep)
      this.#keep(() => this.#o.db.recordEvent({ kind: "request", user: owner, channel: where.channel, ...(id ? { requestId: id } : {}), detail: outcome }));
  }

  /**
   * Logs a security line, and (`keep`) keeps it in relay.db's events so a restart doesn't erase it.
   * Lines anyone can cause without being allowed (a made-up key at /worker, a request from another
   * Slack team, `pair` from someone not on the list) are only logged, so they can't push everything
   * else out of the table.
   */
  #security(action: string, fields: Record<string, string>, keep = true): void {
    const line = securityLine(action, fields);
    this.#o.log(line);
    if (keep) this.#keep(() => this.#o.db.recordSecurityLine(line));
  }

  /** Whether requests may still go to this owner's worker: they're allowed and have a machine paired. */
  #canReceive(owner: string): boolean {
    return this.#o.db.isAllowed(owner) && this.#o.db.hasKey(owner);
  }

  /** Drops every request queued for an owner without telling them (they were revoked or unpaired). */
  #dropQueued(owner: string): void {
    const items = this.#queue.get(owner) ?? [];
    this.#queue.delete(owner);
    for (const held of items) this.#outcome("dropped_revoked", owner, held.req.messages.at(-1)!, held.req.id);
  }

  /**
   * A person's real name from Slack (cached for an hour), for the admin page. Their member ID
   * instead while Slack has reads paused, when the lookup takes longer than NAME_WAIT_MS, or for
   * NAME_MISS_MS after one failed, so the page's refresh neither hangs nor keeps asking Slack.
   */
  async nameOf(user: string): Promise<string> {
    const hit = this.#names.get(user);
    if (hit && this.#o.now() - hit.at < NAME_TTL_MS) return hit.name;
    // Until Slack answers: the last name known, else the member ID.
    const fallback = hit?.name ?? user;
    if (this.#quota.paused("reads")) return fallback;
    const missedAt = this.#nameMisses.get(user);
    if (missedAt !== undefined && this.#o.now() - missedAt < NAME_MISS_MS) return fallback;
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), NAME_WAIT_MS);
      timer.unref();
    });
    // A late lookup carries on and fills the cache for the next refresh.
    const name = await Promise.race([this.#name(user), late]).finally(() => clearTimeout(timer));
    // #name doesn't throw: when Slack fails it falls back too, leaving the cache as it was.
    const after = this.#names.get(user);
    if (name === null || !after || this.#o.now() - after.at >= NAME_TTL_MS) {
      this.#nameMisses.set(user, this.#o.now());
      return after?.name ?? user;
    }
    this.#nameMisses.delete(user);
    return after.name;
  }

  /** A person's real name if the relay already knows it (however old), else undefined. Never asks Slack. */
  cachedName(user: string): string | undefined {
    return this.#names.get(user)?.name;
  }

  /** The person a DM channel with the bot belongs to, if the relay has seen it (relay.db). */
  dmUser(channel: string): string | undefined {
    return this.#o.db.dmUser(channel);
  }

  /**
   * Drops a request waiting for its worker, or sent to its live worker and not yet acknowledged
   * (the admin page lists those once the oldest is stuck), telling the person. `dropped` is false when it's
   * neither; `told` says whether the notice to them was posted.
   */
  async dropHeld(owner: string, id: string, actor: string): Promise<{ dropped: boolean; told: boolean }> {
    const items = this.#queue.get(owner) ?? [];
    const conn = this.#conns.get(owner);
    const sent = conn?.unacked.get(id);
    const held = items.find((h) => h.req.id === id) ?? sent;
    if (!held) return { dropped: false, told: false };
    const rest = items.filter((h) => h !== held);
    if (rest.length) this.#queue.set(owner, rest);
    else this.#queue.delete(owner);
    // Out of the unacknowledged ones too, so a closing connection doesn't queue it again. Its worker
    // may still have it, so a late ack still says which run it went into.
    if (conn && sent) {
      conn.unacked.delete(id);
      conn.adminDropped.set(id, sent);
    }
    this.#o.db.audit("drop", owner, actor, `request ${id}`);
    this.#outcome("dropped_by_admin", owner, held.req.messages.at(-1)!, id);
    // Sent but not acknowledged: the worker may have it, so they aren't told it never got there.
    const told = await this.#notice(owner, held.req.messages.at(-1)!, sent ? relayLines.maybeDroppedByAdmin : relayLines.droppedByAdmin);
    return { dropped: true, told };
  }

  /**
   * Revokes a person, drops their requests waiting for a worker, and closes their worker's
   * connection now (the command line can't reach it). `removed` is false when there was nothing to
   * do: not on the list, no key or invite, and no worker connected.
   *
   * Someone with a machine paired (connected or not) is DMed why. `told`: Slack took that DM; null
   * when none was sent, because they never paired a machine (an invite or the list alone).
   */
  async revoke(user: string, actor: string): Promise<{ removed: boolean; told: boolean | null }> {
    const paired = this.#o.db.hasKey(user);
    const removed = this.#o.db.revoke(user, actor);
    this.#kit.forgetOwner(user);
    this.#edits.dropOwner(user);
    this.#dropQueued(user);
    const conn = this.#conns.get(user);
    if (conn) {
      conn.closeWhy = "key revoked";
      conn.ws.close(CLOSE.revoked, "key revoked");
    }
    if (!paired && !conn) return { removed, told: null };
    // Marked, so their worker's next try to connect today doesn't DM them a second time.
    this.#onceToday(user, "closed-revoked");
    const told = await this.#dm(user, conn ? relayLines.closedRevoked(this.#o.adminId) : relayLines.removedOffline(this.#o.adminId));
    return { removed: removed || !!conn, told };
  }

  /**
   * Unpairs a person's machine from the admin page, keeping them on the list (they can pair again
   * by invite or code): drops their key, open invites, run reports and waiting requests, and closes
   * their worker now. `unpaired` is false when they had no machine paired and none connected.
   * `told`: as for revoke (null: nothing was paired, so no DM).
   */
  async unpair(user: string, actor: string): Promise<{ unpaired: boolean; told: boolean | null }> {
    const had = this.#o.db.unpair(user);
    const conn = this.#conns.get(user);
    // Nothing paired and nothing connected: nothing changes (their invites and waiting requests stay).
    if (!had && !conn) return { unpaired: false, told: null };
    this.#kit.forgetOwner(user);
    this.#edits.dropOwner(user);
    this.#dropQueued(user);
    if (had) this.#o.db.audit("unpair", user, actor);
    if (conn) {
      conn.closeWhy = "unpaired by the admin";
      conn.ws.close(CLOSE.revoked, "unpaired");
    }
    this.#onceToday(user, "closed-revoked");
    const text = conn ? relayLines.closedUnpaired(this.#o.adminId) : relayLines.unpairedOffline(this.#o.adminId);
    return { unpaired: true, told: await this.#dm(user, text) };
  }

  /** Worker sockets the WebSocket server still tracks (for tests: closed ones must not stay). */
  get openSockets(): number {
    return this.#wss.clients.size;
  }

  /** "Once a day" notice markers held (for tests: earlier days' must not pile up). */
  get noticeMarkers(): number {
    return this.#noticed.size;
  }

  /** The bearer key from a request, or null. */
  #keyOf(req: IncomingMessage): string | null {
    const m = /^Bearer\s+(\S{32,200})$/.exec(req.headers.authorization ?? "");
    return m ? m[1]! : null;
  }

  #onUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    if (new URL(req.url ?? "/", "http://relay").pathname !== "/worker") return void socket.destroy();
    const key = this.#keyOf(req);
    if (!key) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      return void socket.destroy();
    }
    const speaks = peerRevision(req.headers[PROTOCOL_HEADER]);
    this.#wss.handleUpgrade(req, socket, head, (ws) => {
      // A bad frame (too big, not masked, not UTF-8) makes ws emit "error" and close the socket.
      // With no listener, Node throws it and the whole relay stops, for every worker.
      ws.on("error", (err) => this.#o.log(`worker socket error: ${err.message}`));
      // Too old to talk to: refused before pairing or delivery, with a close code the worker reports.
      if (speaks < PROTOCOL.accepts) {
        this.#security("worker_refused", { reason: `protocol ${speaks} is older than ${PROTOCOL.accepts}` }, false);
        // A paired person's worker stops for good on this, so they're told what to do about it.
        const owner = this.#o.db.ownerOf(hashKey(key));
        if (owner) void this.#dmOnce(owner, "closed-outdated", relayLines.closedOutdated(this.#o.guideUrl));
        return void ws.close(CLOSE.outdated, `protocol ${speaks} is too old; this relay accepts ${PROTOCOL.accepts} and up`);
      }
      const v = req.headers[VERSION_HEADER];
      const version = typeof v === "string" && /^[\w.+-]{1,40}$/.test(v) ? v : undefined;
      const i = req.headers[INVITE_HEADER];
      const invite = typeof i === "string" && /^[\w-]{20,100}$/.test(i) ? i : undefined;
      this.#onWorker(ws, hashKey(key), { ip: this.#clientIp(req), protocol: speaks, version }, invite);
    });
  }

  /**
   * The address a worker connected from. Behind the Cloudflare tunnel every connection comes from
   * localhost, and Cloudflare passes the real one. It's shown to people (pairing confirmations,
   * "replaced" DMs), so a header that isn't a plain IP address is ignored, never shown.
   */
  #clientIp(req: IncomingMessage): string {
    const raw = req.headers["cf-connecting-ip"];
    const cf = (Array.isArray(raw) ? raw[0] : raw)?.trim();
    if (cf && isIP(cf)) return cf;
    return req.socket.remoteAddress || "unknown";
  }

  #onWorker(ws: WebSocket, keyHash: string, peer: PeerInfo, invite?: string): void {
    const { ip } = peer;
    const owner = this.#o.db.ownerOf(keyHash);
    if (owner) return void this.#connectOwner(ws, keyHash, owner, peer);

    // An invite pairs the key at once. A bad one falls back to a code (and counts as an attempt).
    if (invite) {
      const r = this.#o.db.redeemInvite(invite, keyHash);
      // The invite DM went only to that person, so it pairs with no Confirm step.
      if (r.ok) return void this.#paired(r.user, keyHash, { via: "invite", actor: r.actor ?? "invite", replaced: r.replaced, peer, ws, channel: r.user });
      this.#security("invite_refused", { reason: r.reason }, false);
    }

    // Not paired yet: hand out a code, within limits (this socket needs no prior secret).
    const now = this.#o.now();
    // A key reconnecting while its code is still live (e.g. after a network blip) gets the same
    // code back, so the one on screen keeps working and it doesn't count as a new attempt.
    const live = this.#o.db.liveCode(keyHash);
    if (live) return void this.#awaitPairing(ws, keyHash, live, peer);
    const recent = (this.#pairAttempts.get(ip) ?? []).filter((t) => now - t < PAIR_WINDOW_MS);
    if (recent.length >= PAIR_PER_IP || this.#o.db.pendingCodes() >= MAX_PENDING_CODES) {
      this.#security("pairing_limited", { reason: recent.length >= PAIR_PER_IP ? "too many attempts from one address" : "too many codes waiting" }, false);
      ws.close(1008, "too many pairing attempts; try again later");
      return;
    }
    this.#pairAttempts.set(ip, [...recent, now]);
    this.#awaitPairing(ws, keyHash, this.#o.db.createCode(keyHash), peer);
  }

  /** Shows the code and keeps the socket until its owner DMs it, or it expires. */
  #awaitPairing(ws: WebSocket, keyHash: string, { code, expiresAt }: { code: string; expiresAt: number }, peer: PeerInfo): void {
    const now = this.#o.now();
    const old = this.#pairing.get(keyHash);
    this.#pairing.set(keyHash, ws);
    this.#codePeers.set(keyHash, peer);
    if (old && old !== ws) old.close(CLOSE.replaced, "a newer pairing attempt took over");
    this.#send(ws, { type: "pairCode", code, expiresAt, botHandle: brand.handle });
    const expiry = setTimeout(() => {
      if (this.#pairing.get(keyHash) === ws) {
        this.#pairing.delete(keyHash);
        ws.close(CLOSE.unpaired, "pairing code expired");
      }
    }, expiresAt - now);
    const onClose = () => {
      clearTimeout(expiry);
      if (this.#pairing.get(keyHash) === ws) this.#pairing.delete(keyHash);
    };
    ws.on("close", onClose);
    // Once paired, the socket stops waiting. Only this listener goes: `ws` has its own close
    // listener that drops the socket from the server's client list.
    this.#pairingDone.set(ws, () => {
      clearTimeout(expiry);
      ws.off("close", onClose);
    });
  }

  async #connectOwner(ws: WebSocket, keyHash: string, owner: string, peer?: PeerInfo): Promise<void> {
    // Look the name up first: once the connection is registered, requests may be sent on it, and
    // the worker must have its hello before any of them.
    const name = await this.#name(owner);
    if (ws.readyState !== WebSocket.OPEN) return;
    // Revoked, unpaired or re-paired while the name was looked up: not connected. Told why (once a
    // day) only when they have no machine paired now: after a re-pair, the new machine is theirs.
    if (this.#o.db.ownerOf(keyHash) !== owner) {
      this.#security("revoked_key_used", { user: owner });
      if (!this.#o.db.hasKey(owner)) {
        const text = this.#o.db.isAllowed(owner) ? relayLines.closedUnpaired(this.#o.adminId) : relayLines.closedRevoked(this.#o.adminId);
        void this.#dmOnce(owner, "closed-revoked", text);
      }
      ws.close(CLOSE.revoked, "key revoked");
      return;
    }
    // One live connection per key: a second one replaces the first.
    const old = this.#conns.get(owner);
    const conn: Conn = {
      ws,
      keyHash,
      owner,
      ip: peer?.ip ?? "unknown",
      alive: true,
      unacked: new Map(),
      adminDropped: new Map(),
      protocol: peer?.protocol ?? 1,
    };
    this.#send(ws, {
      type: "hello",
      botUserId: this.#o.botUserId,
      botHandle: brand.handle,
      ...(this.#o.botId ? { botId: this.#o.botId } : {}),
      owner: { id: owner, name },
      features: { secretForm: !!this.#o.secretForm, widgets: !!this.#o.widgets },
      protocol: PROTOCOL.speaks,
    });
    this.#conns.set(owner, conn);
    this.#open.add(conn);
    if (old) {
      // A connection the relay is already closing (its machine was just re-paired) was dealt with
      // there; otherwise it's the same key connecting again, from this machine or another one.
      if (!old.closeWhy && old.keyHash === keyHash) this.#sameKeyReplaced(owner, old, conn.ip);
      old.closeWhy = "replaced by a newer connection";
      old.ws.close(CLOSE.replaced, "replaced by a newer connection");
    }
    ws.on("pong", () => {
      conn.alive = true;
      this.#o.db.workerSeen(owner);
    });
    // One worker's bad message must never stop the relay for everyone else.
    ws.on("message", (data) => this.#onWorkerMessage(conn, String(data)).catch((err) => this.#o.log(`a message from ${conn.owner}'s worker failed`, err)));
    ws.on("close", (code) => this.#onWorkerClose(conn, code));
    this.#o.db.workerConnected(owner, { version: peer?.version, protocol: peer?.protocol });
    this.#o.log(`worker connected for ${owner}${peer?.version ? ` (v${peer.version})` : ""}`);
    // Told it had stopped (#110): told it's back. Unmarked before sending, so two quick reconnects
    // can't both send it; marked again if it didn't go, so they're told on a later connect.
    let told: number | null = null;
    this.#keep(() => {
      told = this.#o.db.clearStoppedTold(owner);
    });
    const wasTold = told as number | null;
    if (wasTold !== null) void this.#dm(owner, relayLines.workerBack).then((ok) => ok || this.#keep(() => this.#o.db.restoreStoppedTold(owner, wasTold)));
    // A worker on an older protocol still works, but misses what's newer and will be refused once
    // the relay stops accepting it. With many people the admin can't chase each one, so the owner
    // is told once per protocol revision (not per release, which would be too often).
    // Marked before sending, so two quick reconnects can't both send it; unmarked if it didn't go
    // (Slack throttled, say), so they're told on a later connect.
    if (conn.protocol < PROTOCOL.speaks && this.#o.db.firstUpdateNudge(owner, PROTOCOL.speaks))
      void this.#dm(owner, relayLines.updateWorker(this.#o.guideUrl)).then((told) => told || this.#keep(() => this.#o.db.forgetUpdateNudge(owner)));
    else this.#versionNudge(owner, peer?.version);
    this.#flushQueue(owner);
  }

  /**
   * A worker older than this relay's release still works, but misses the fixes since. Its owner is
   * told at most once a week (releases come too often to tell them about each one), with the
   * one-line update. Only when the worker said its version and it's older: a relay that hasn't been
   * updated yet never tells anyone. Same mark-before-send, unmark-if-it-didn't-go as the protocol nudge.
   */
  #versionNudge(owner: string, workerVersion: string | undefined): void {
    const latest = this.#o.build.version;
    if (!workerVersion || !/^v?\d+\.\d+\.\d+(?:[-+][\w.]+)?$/.test(workerVersion) || compareVersions(workerVersion, latest) >= 0) return;
    const claim = this.#o.db.claimVersionNudge(owner, VERSION_NUDGE_GAP_MS);
    if (!claim.claimed) return;
    const text = relayLines.newerVersion({ current: workerVersion.replace(/^v/, ""), latest, scriptBase: this.#o.invite.scriptBase, guide: this.#o.guideUrl });
    void this.#dm(owner, text).then((told) => told || this.#keep(() => this.#o.db.forgetVersionNudge(owner, claim.before)));
  }

  #onWorkerClose(conn: Conn, code = 1006): void {
    this.#open.delete(conn);
    // A replaced connection isn't recorded or logged as a disconnection: the one that replaced it is
    // the live one (#sameKeyReplaced records the replacement itself).
    if (this.#conns.get(conn.owner) === conn) {
      this.#conns.delete(conn.owner);
      const reason = conn.closeWhy ?? closeReason(code);
      this.#o.db.workerDisconnected(conn.owner, reason);
      this.#noteDrop(conn.owner, reason);
      this.#o.log(`worker disconnected for ${conn.owner}: ${reason} (code ${code})`);
    }
    if (!conn.unacked.size) return;
    const unacked = [...conn.unacked.values()];
    conn.unacked.clear();
    // Shutting down: the queue would die with the process, so its senders are told now.
    if (this.#stopping) {
      for (const held of unacked) void this.#lostToShutdown(conn.owner, held, true);
      return;
    }
    // Revoked or unpaired: their requests go, without a notice (nobody's worker will take them).
    if (!this.#canReceive(conn.owner)) {
      for (const held of unacked) this.#outcome("dropped_revoked", conn.owner, held.req.messages.at(-1)!, held.req.id);
      return;
    }
    // Anything sent on this connection but not acknowledged goes back in the queue, to be
    // resent on reconnect (or to the connection that replaced it). Workers acknowledge once a
    // request is saved, which can take a while, so its 2-minute wait for a worker starts now.
    const now = this.#o.now();
    const back = unacked.map((held) => ({ ...held, at: now }));
    this.#queue.set(conn.owner, [...back, ...(this.#queue.get(conn.owner) ?? [])]);
    this.#flushQueue(conn.owner);
  }

  /** Remembers a worker disconnection for the admin page (see DropHistory). */
  #noteDrop(owner: string, reason: string): void {
    const now = this.#o.now();
    const d = this.#drops.get(owner) ?? { recent: [], times: [] };
    d.recent = [{ at: now, reason }, ...d.recent].slice(0, DROPS_SHOWN);
    d.times = [...d.times.filter((t) => now - t < DAY_MS), now].slice(-DROPS_KEPT);
    this.#drops.set(owner, d);
  }

  /**
   * A second connection with the same key took over from another. From the same address it's the
   * same machine reconnecting (e.g. after sleep): only logged. From another address it's either the
   * same machine on a new network (Wi-Fi to tethering, a VPN) whose old connection died without the
   * relay noticing yet, or another machine holding this person's key (a copied key file, or
   * malware). Audited either way; the person is told (at most once a day per new address) only when
   * the old connection was still there: it answers the relay's close, which a dead one can't.
   */
  #sameKeyReplaced(owner: string, old: Conn, ip: string): void {
    const previousIp = old.ip;
    this.#security("connection_replaced", { user: owner, ip, previous_ip: previousIp });
    if (ip === previousIp) return;
    this.#o.db.audit("replaced", owner, "same key", `a connection from ${ip} replaced one from ${previousIp}`);
    const at = this.#o.now();
    old.ws.once("close", (code) => {
      // Its machine echoed the close: it was alive. A dead socket closes as 1006 (no close frame).
      if (code !== CLOSE.replaced) return;
      void this.#dmOnce(owner, `replaced-${ip}`, relayLines.connectionReplaced({ ip, previousIp, at }, this.#o.adminId));
    });
  }

  /**
   * The heartbeat, every PING_MS: pings every worker, closes one that stopped answering, and checks
   * each one's key, so a revoke from the command line closes its worker without waiting for traffic.
   * Public for tests.
   */
  ping(): void {
    // Pairing sockets carry no traffic for up to 10 minutes; pings keep proxies (Cloudflare closes
    // idle WebSockets after ~100 s) from dropping them.
    for (const ws of this.#pairing.values()) ws.ping();
    for (const c of [...this.#conns.values()]) {
      // One the relay is already closing has been dealt with.
      if (!c.closeWhy && !this.#stillValid(c)) continue;
      if (!c.alive) {
        c.closeWhy = "stopped answering pings";
        c.ws.terminate();
        continue;
      }
      c.alive = false;
      c.ws.ping();
    }
  }

  #send(ws: WebSocket, msg: RelayToWorker): boolean {
    if (ws.readyState !== WebSocket.OPEN) return false;
    ws.send(JSON.stringify(msg));
    return true;
  }

  /** Re-checks a connection's key on every use, so `revoke` and `unpair` take effect at once. */
  #stillValid(conn: Conn): boolean {
    if (this.#o.db.ownerOf(conn.keyHash) === conn.owner) return true;
    // Kept in relay.db once per connection; a worker still sending before its close lands is only logged.
    this.#security("revoked_key_used", { user: conn.owner }, !conn.closeWhy);
    // Not closed by this relay yet: the change came from outside it (`pnpm relay revoke`), so the
    // person hasn't been told.
    if (!conn.closeWhy) {
      const text = this.#o.db.isAllowed(conn.owner) ? relayLines.closedUnpaired(this.#o.adminId) : relayLines.closedRevoked(this.#o.adminId);
      void this.#dmOnce(conn.owner, "closed-revoked", text);
    }
    conn.closeWhy = "key revoked";
    conn.ws.close(CLOSE.revoked, "key revoked");
    return false;
  }

  async #onWorkerMessage(conn: Conn, raw: string): Promise<void> {
    let msg: WorkerToRelay;
    try {
      msg = JSON.parse(raw) as WorkerToRelay;
    } catch {
      return;
    }
    // Valid JSON that isn't a message (`null`, `[]`, `"x"`) is ignored like invalid JSON.
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) return;
    if (!this.#stillValid(conn)) return;
    if (msg.type === "ack") {
      // One the admin dropped meanwhile still counts: the worker has it, and says which run it's in.
      const held = conn.unacked.get(msg.id) ?? conn.adminDropped.get(msg.id);
      if (!held) return;
      conn.unacked.delete(msg.id);
      conn.adminDropped.delete(msg.id);
      // A worker that made or joined a run for it says which (RUN_ID); absent when it made none,
      // or from a worker before this. Recorded once, on the ack that settled it.
      const runId = typeof msg.runId === "string" && RUN_ID.test(msg.runId) ? msg.runId : undefined;
      if (runId) {
        const where = held.req.messages.at(-1);
        this.#o.log(`request accepted user=${conn.owner} id=${msg.id} run=${runId}`);
        this.#keep(() =>
          this.#o.db.recordEvent({
            kind: "request",
            user: conn.owner,
            ...(where ? { channel: where.channel } : {}),
            requestId: msg.id,
            detail: `accepted run=${runId}`,
          }),
        );
      }
      return;
    }
    if (msg.type === "publicKey") {
      if (typeof msg.key === "string" && msg.key.length < 200) conn.publicKey = msg.key;
      return;
    }
    if (msg.type === "secretAck") return void this.#onSecretAck(conn.owner, String(msg.id), msg.ok === true);
    if (msg.type === "runs") return void this.#o.db.replaceRuns(conn.owner, cleanRunReports(msg.runs));
    if (msg.type !== "call" || typeof msg.id !== "string" || typeof msg.method !== "string") return;
    try {
      const data = await this.callFor(conn.owner, msg.method, msg.args);
      this.#send(conn.ws, { type: "result", id: msg.id, ok: true, data });
    } catch (err) {
      const error = err instanceof PolicyError ? err.code : (slackErrorCode(err) ?? (err as Error).message ?? "error");
      this.#send(conn.ws, { type: "result", id: msg.id, ok: false, error });
    }
  }

  // ---- Slack calls for workers ----------------------------------------------------------------

  /** Checks a worker's call against its owner, then makes it. Public for tests. */
  async callFor(owner: string, method: string, args: unknown): Promise<unknown> {
    // Over budget: refused as Slack would, so the worker tries again later (see budget.ts). A delete
    // isn't charged: it can only remove a message the owner's worker posted (vetCall checks), once
    // (below), so it was paid for then, and a finished run's status line must go even after a reply
    // spent the budget.
    if (method !== "chat.delete" && !this.#budget.take(owner, method)) throw new PolicyError("ratelimited");
    // Counted for "top callers" only once allowed: refusals are counted by the budget instead.
    this.#quota.calledFor(owner);
    if (method === "relay.askSecret") return this.#askSecret(owner, args);
    if (method === "relay.publishHome") return this.#publishHome(owner, args);
    if (method === "relay.watchLinks") return this.#watchLinks(owner, args);
    // A post must not queue behind the reads client while Slack has it paused: the worker tries again.
    if (clientFor(method) === "posts" && !this.#names.has(owner) && this.#quota.paused("reads")) throw new PolicyError("ratelimited");
    const name = await this.#name(owner);
    const vetted = await vetCall(method, args, {
      owner: { id: owner, name },
      isMember: (channel) => this.isMember(owner, channel, clientFor(method) === "posts", owner),
      postOwner: (channel, ts) => this.#o.db.postOwner(channel, ts),
      reads: (channel) => this.#reads(owner, channel),
      isExternal: (channel) => this.#isExternal(channel),
    });
    if (vetted.method === "chat.update") {
      // A run's status-line edit (same buttons as the last one, Stop among them, new text) may wait
      // and be merged into the next one; anything else goes at once (see StatusEdits). A kept edit
      // is answered with ok at once: the worker's call doesn't wait 30 s, and its text will be
      // shown, or replaced by a newer one. Cards (Jira, GitHub) are never kept: their workers record
      // a card as current once the edit succeeds, so a failed send has to reach them.
      const { widget } = vetted.args;
      const key = `${vetted.args.channel}:${vetted.args.ts}`;
      // A kept edit is sent up to 30 s later: not if its owner was revoked or unpaired meanwhile,
      // which `pnpm relay revoke` does without this relay hearing of it.
      const could = this.#canReceive(owner);
      const send = async () => (could && !this.#canReceive(owner) ? undefined : this.#postFor(owner, vetted));
      const res = await this.#edits.submit(key, owner, hasStopButton(widget) ? JSON.stringify(widget) : null, send);
      return res ?? { ok: true, channel: vetted.args.channel, ts: vetted.args.ts };
    }
    if (vetted.method === "chat.postMessage") return this.#postFor(owner, vetted);
    // A free delete is for one post, once: it's forgotten now, before anything is awaited, so a
    // repeat (even one sent at the same time) is refused here and never reaches Slack.
    const del = vetted.method === "chat.delete" ? { channel: String(vetted.args.channel), ts: String(vetted.args.ts) } : null;
    if (del && !this.#o.db.forgetPost(del.channel, del.ts, owner)) throw new PolicyError("not_your_message");
    let res;
    try {
      res = await this.#o.slack.call(vetted.method, vetted.args);
    } catch (err) {
      // Not deleted, and the message is still there: it can be tried again.
      if (del && slackErrorCode(err) !== "message_not_found") this.#o.db.recordPost(del.channel, del.ts, owner);
      throw err;
    } finally {
      // A read was charged its limit up front (vetCall): now it counts what Slack returned (none on an error).
      if (vetted.grant) vetted.grant.served += (Array.isArray(res?.messages) ? res.messages.length : 0) - (vetted.reserved ?? 0);
    }
    if (vetted.method === "conversations.open" && res?.channel?.id) this.#o.db.recordDm(res.channel.id, owner);
    // A deleted message (a finished run's status line) shows no buttons any more, and an edit still
    // waiting for it is dropped.
    if (vetted.method === "chat.delete") {
      this.#kit.shown(`${vetted.args.channel}:${vetted.args.ts}`, []);
      this.#edits.drop(`${vetted.args.channel}:${vetted.args.ts}`);
    }
    // What a worker reads from Slack has personal details masked; profiles are cut to name and bot flag.
    if (vetted.method === "users.info") return slimUser(res);
    const out = redactDeep(res);
    if (vetted.method === "conversations.history" || vetted.method === "conversations.replies")
      await this.#labelForOldWorker(owner, String(vetted.args.channel), out);
    return out;
  }

  /**
   * Sends a worker's vetted chat.postMessage or chat.update: buttons, the "for <name> (<ID>)" label and
   * masking are added here, at send time, so an edit merged into a later one mints no button tokens.
   */
  async #postFor(owner: string, vetted: { method: string; args: Record<string, unknown>; recordPost?: boolean }) {
    const { footer, widget, ...rest } = vetted.args;
    // Buttons only when they're on; tokens are made fresh for each post or edit. An edit without a
    // widget removes the buttons (that's how a worker retires them).
    const controls = this.#o.widgets && widget ? this.#kit.blocks(owner, widget as Widget) : [];
    // Personal details, tokens and keys are masked on the way out too, so an agent can't post them
    // to Slack, and an @here or @channel the agent copied from somewhere doesn't ping the whole channel.
    rest.text = defuseBroadcasts(redactText(maskSecrets(String(rest.text))));
    // The relay adds whose worker this is; the worker can't remove or change it. Not needed in the
    // owner's own DM with the bot (vetCall checked it's theirs): only they can see it.
    // The worker's own footer comes first, cleaned so it can't hold personal details or a fake label.
    const label = ownDm(String(rest.channel)) ? undefined : await this.#label(owner);
    const foot = footerOf(typeof footer === "string" ? cleanFooter(maskSecrets(footer)) : undefined, label);
    let res;
    let shown = controls;
    try {
      res = await this.#post(vetted.method, { ...rest, blocks: withWidget(withFooter(String(rest.text), foot), controls) });
    } catch (err) {
      // If Slack ever rejects a table or a widget, send the reply as plain text rather than lose it.
      if (!/invalid_blocks/.test(slackErrorCode(err) ?? "")) throw err;
      this.#o.log(`Slack rejected the message blocks (${slackErrorCode(err)}); sending without tables or buttons`);
      res = await this.#post(vetted.method, { ...rest, blocks: withFooter(String(rest.text), foot, { tables: false }) });
      shown = [];
    }
    // The buttons this message showed before are now only reachable from a form left open.
    const at = vetted.method === "chat.postMessage" ? res?.ts : rest.ts;
    if (at) this.#kit.shown(`${rest.channel}:${at}`, shown);
    if (vetted.recordPost && res?.ts) this.#o.db.recordPost(String(rest.channel), res.ts, owner);
    this.#noteReply(owner, String(rest.channel), vetted.method === "chat.postMessage" ? res?.ts : String(rest.ts), rest.thread_ts as string | undefined);
    if (label && vetted.method === "chat.postMessage") this.#lastLabel.set(`${rest.channel}:${rest.thread_ts ?? ""}`, { owner, at: this.#o.now() });
    return res;
  }

  async #post(method: string, args: Record<string, unknown>) {
    const base = method === "chat.postMessage" ? { ...args, unfurl_links: false } : args;
    if (this.#persona && method === "chat.postMessage") {
      try {
        return await this.#o.slack.call(method, { ...base, ...this.#persona });
      } catch (err) {
        const code = slackErrorCode(err);
        if (code !== "missing_scope" && code !== "not_allowed_token_type") throw err;
        this.#persona = null;
      }
    }
    return this.#o.slack.call(method, base);
  }

  /**
   * True when `user` is a member of the conversation. Throws (see #memberIds) when Slack won't say
   * who's in a channel, so the call is refused with an error the worker can retry. `forPost`: the
   * check is for a call through the posts client, which mustn't wait while Slack has reads paused.
   * `payer`: the owner whose worker call needs the check. A lookup Slack has to answer (nothing
   * known or cached) is charged to their "lookup" budget, and refused as `ratelimited` when it's
   * spent, so one worker calling into new conversations can't use up Slack's reads for everyone.
   */
  async isMember(user: string, channel: string, forPost = false, payer?: string): Promise<boolean> {
    if (!CONVERSATION.test(channel)) return false;
    if (channel.startsWith("D")) {
      const known = this.#o.db.dmUser(channel);
      if (known) return known === user;
      // A DM Slack said it doesn't know (or the bot isn't in) is remembered as nobody's for a while.
      const missing = this.#members.get(channel);
      if (missing && this.#o.now() - missing.at < MEMBERS_TTL_MS) return false;
      if (forPost && this.#quota.paused("reads")) throw ratelimitedError();
      this.#chargeLookup(payer);
      try {
        const info = await this.#o.slack.call("conversations.info", { channel });
        const other = info?.channel?.user as string | undefined;
        if (other) this.#o.db.recordDm(channel, other);
        return other === user;
      } catch (err) {
        if (NO_SUCH_CONVERSATION.has(slackErrorCode(err) ?? "")) this.#members.set(channel, { ids: new Set(), at: this.#o.now() });
        return false;
      }
    }
    return (await this.#memberIds(channel, forPost, payer)).has(user);
  }

  /** Charges one member lookup to `payer`'s budget (see isMember); throws `ratelimited` when it's spent. */
  #chargeLookup(payer: string | undefined): void {
    if (payer && !this.#budget.takeFrom(payer, "lookup")) throw ratelimitedError();
  }

  /** Who's in a channel. `payer`: whose budget a lookup is charged to, one token a page (see isMember). */
  async #memberIds(channel: string, forPost = false, payer?: string): Promise<Set<string>> {
    const hit = this.#members.get(channel);
    if (hit && this.#o.now() - hit.at < MEMBERS_TTL_MS) return hit.ids;
    // While Slack has the reads client paused, a post uses a list up to STALE_MEMBERS_MS old rather
    // than wait behind it; with none, the worker is told to try again (ratelimited). Reads just wait.
    if (forPost && this.#quota.paused("reads")) {
      if (hit && this.#o.now() - hit.at < STALE_MEMBERS_MS) return hit.ids;
      throw ratelimitedError();
    }
    // The first page needs a token; the rest of a long list is charged even past zero (it can't
    // stop halfway), and the owner waits longer for their next lookup.
    this.#chargeLookup(payer);
    const ids = new Set<string>();
    try {
      let cursor: string | undefined;
      do {
        if (cursor && payer) this.#budget.takeFrom(payer, "lookup", true);
        const res = await this.#o.slack.call("conversations.members", { channel, limit: 200, cursor });
        for (const id of res?.members ?? []) ids.add(id);
        cursor = res?.response_metadata?.next_cursor || undefined;
      } while (cursor && ids.size < 5000);
    } catch (err) {
      // A channel Slack says doesn't exist, or the bot isn't in, has nobody for now: remembered like
      // a member list, so asking again costs nothing (a join clears it: see onMembershipChange).
      const code = slackErrorCode(err) ?? "service_unavailable";
      if (NO_SUCH_CONVERSATION.has(code)) {
        this.#members.set(channel, { ids, at: this.#o.now() });
        return ids;
      }
      // Can't read it for now: nobody counts as a member (fail closed), and nothing is cached. The
      // error is Slack's own (or service_unavailable when Slack couldn't be reached), not
      // not_in_channel, so a worker tries its reply again later instead of dropping it as refused.
      throw Object.assign(new Error(code), { data: { error: code } });
    }
    this.#members.set(channel, { ids, at: this.#o.now() });
    return ids;
  }

  // ---- What a worker may read ------------------------------------------------------------------
  // A worker reads only what a request sent to it opened: the conversation it was called into, and
  // the messages its owner linked to. See docs/RELAY.md, "Slack calls: the allow-list".

  /**
   * Opens what the worker reads to pick this request up, mirroring src/worker/worker.ts and
   * src/slack/adapter.ts: a request in a thread opens that thread; one at the top level opens the
   * last 24 hours of the channel before it, and the thread under each of its messages (a follow-up
   * to a request answered there). Each pasted message link opens that message (or its thread).
   * Sending a request again opens them again, from the start.
   */
  #grantReads(owner: string, messages: SlackMessage[]): void {
    const first = messages[0];
    const last = messages.at(-1);
    if (!first || !last) return;
    const add: Array<{ channel: string; grant: ReadGrant }> = [];
    const open = (kind: ReadGrant["kind"], ts: string, cap: number, more: Partial<ReadGrant> = {}) => ({ kind, ts, served: 0, cap, ...more });
    const inThread = !!first.thread_ts && first.thread_ts !== first.ts;
    if (inThread) add.push({ channel: first.channel, grant: open("thread", first.thread_ts!, GRANT_CAP.thread, { paging: true }) });
    else {
      add.push({ channel: first.channel, grant: open("history", last.ts, GRANT_CAP.history, { from: first.ts }) });
      for (const m of messages) add.push({ channel: m.channel, grant: open("thread", m.ts, GRANT_CAP.thread, { paging: true }) });
    }
    for (const m of messages) {
      for (const link of parseMessageLinks(m.text ?? "").slice(0, MAX_LINKS)) {
        add.push({
          channel: link.channel,
          grant: link.threadTs ? open("thread", link.threadTs, GRANT_CAP.linkedThread) : open("message", link.ts, GRANT_CAP.message),
        });
      }
    }
    const at = this.#o.now();
    const same = (a: HeldGrant, b: { channel: string; grant: ReadGrant }) =>
      a.channel === b.channel && a.grant.kind === b.grant.kind && a.grant.ts === b.grant.ts && !!a.grant.paging === !!b.grant.paging;
    const kept = (this.#grants.get(owner) ?? []).filter((h) => !add.some((n) => same(h, n)));
    this.#grants.set(owner, [...kept, ...add.map((n) => ({ ...n, at }))].slice(-MAX_GRANTS));
  }

  /**
   * What the owner's worker may read in a conversation now: grants from the last READ_GRANT_MS, or
   * up to READ_GRANT_MAX_MS while the worker reports a request there still going. A report alone
   * never opens anything: it only keeps open what a request sent to the worker opened.
   */
  #reads(owner: string, channel: string): ReadGrant[] {
    const now = this.#o.now();
    const here = (this.#grants.get(owner) ?? []).filter((h) => h.channel === channel && now - h.at < READ_GRANT_MAX_MS);
    if (!here.length) return [];
    const live = here.some((h) => now - h.at >= READ_GRANT_MS) && this.#o.db.hasLiveRun(owner, channel);
    return here.filter((h) => now - h.at < READ_GRANT_MS || live).map((h) => h.grant);
  }

  /**
   * True when a conversation is shared with another organisation and the relay doesn't take those
   * (RELAY_ALLOW_EXTERNAL). A 1:1 DM with the bot is never external here. Throws (a code the worker
   * retries) when Slack won't say, so a worker's read fails closed.
   */
  async #isExternal(channel: string): Promise<boolean> {
    if (this.#o.allowExternal || channel.startsWith("D")) return false;
    const hit = this.#external.get(channel);
    if (hit && this.#o.now() - hit.at < EXTERNAL_TTL_MS) return hit.value;
    let info;
    try {
      info = await this.#o.slack.call("conversations.info", { channel });
    } catch (err) {
      const code = slackErrorCode(err) ?? "service_unavailable";
      throw Object.assign(new Error(code), { data: { error: code } });
    }
    const value = sharedOutside(info?.channel);
    this.#external.set(channel, { value, at: this.#o.now() });
    return value;
  }

  /**
   * Why a message comes from outside this workspace, or null when it doesn't (or the relay takes
   * those): its sender is in another Slack team (`user_team`), or its channel is shared with another
   * organisation. When Slack won't say what the channel is, the message counts as from inside
   * (logged): a worker still can't read that channel until Slack answers.
   */
  async #fromOutside(event: Record<string, unknown>, m: SlackMessage): Promise<string | null> {
    if (this.#o.allowExternal) return null;
    const raw = (event.subtype === "message_changed" && event.message && typeof event.message === "object" ? event.message : event) as Record<string, unknown>;
    const team = raw.user_team;
    if (this.#o.teamId && typeof team === "string" && team && team !== this.#o.teamId) return SENDER_OUTSIDE;
    if (m.channel_type === "im") return null;
    const shared = await this.#isExternal(m.channel).catch((err) => {
      this.#o.log("couldn't tell whether a channel is shared outside the workspace", slackErrorCode(err) ?? err);
      return false;
    });
    return shared ? "channel shared with another organisation" : null;
  }

  /**
   * True when the channel has exactly one human member. "Not solo" is kept for 10 minutes; "solo"
   * only for a minute, since a wrong "solo" turns everyone's untagged chatter into requests. A
   * join or leave clears both at once (see onMembershipChange).
   */
  async #isSolo(channel: string): Promise<boolean> {
    const hit = this.#solo.get(channel);
    if (hit && this.#o.now() - hit.at < (hit.value ? SOLO_RECHECK_MS : SOLO_TTL_MS)) return hit.value;
    // Count from a fresh member list, not one cached for the membership checks.
    this.#members.delete(channel);
    let humans = 0;
    // Members unreadable: not solo (a tag is needed), as before.
    for (const id of await this.#memberIds(channel).catch(() => new Set<string>())) {
      let bot = this.#isBot.get(id);
      if (bot === undefined) {
        const u = await this.#o.slack.call("users.info", { user: id }).catch(() => null);
        bot = !!(u?.user?.is_bot || id === "USLACKBOT");
        this.#isBot.set(id, bot);
      }
      if (!bot && ++humans > 1) break;
    }
    const value = humans === 1;
    this.#solo.set(channel, { value, at: this.#o.now() });
    return value;
  }

  /**
   * A person's real name from Slack, not their display name (which anyone can set to a colleague's).
   * Read again after an hour; if Slack can't be reached, the last name known, then their member ID.
   */
  async #name(user: string): Promise<string> {
    const hit = this.#names.get(user);
    // While Slack has the reads client paused, a known name is used even past its hour, so a post
    // doesn't wait behind the pause for a label.
    if (hit && (this.#o.now() - hit.at < NAME_TTL_MS || this.#quota.paused("reads"))) return hit.name;
    try {
      const res = await this.#o.slack.call("users.info", { user });
      const u = res?.user;
      const name = plainName(u?.profile?.real_name || u?.real_name || u?.name || "") || user;
      const shown = u?.profile?.display_name || u?.profile?.real_name || u?.name || user;
      this.#names.set(user, { name, shown, at: this.#o.now() });
      return name;
    } catch {
      return hit?.name ?? user;
    }
  }

  /** "for <real name> (<member ID>)": the label on everything a worker posts outside its owner's DM. */
  async #label(user: string): Promise<string> {
    return relayLines.forOwner(await this.#name(user), user);
  }

  /**
   * For a worker older than revision 6, puts the label on worker posts in a conversation it read
   * back the way that worker can match it. Such a worker finds its own last reply only by its label
   * ("for <display name>", the name it looked up when it started) or by no label at all; with the
   * new label it would take a whole thread, its own replies included, for "what others posted
   * since". So its own posts lose the label (the name it cached may be out of date: its owner can
   * rename themselves), and other owners' posts get "for <display name>", as relays before this one
   * wrote it. Only posts the relay recorded as a worker's are changed (anyone's webhook can write a
   * footer); what Slack shows stays as it is. `res` is the result about to go to the worker,
   * changed in place.
   */
  async #labelForOldWorker(owner: string, channel: string, res: unknown): Promise<void> {
    const conn = this.#conns.get(owner);
    const messages = (res as { messages?: unknown } | null)?.messages;
    if (!conn || conn.protocol >= REVISION.ownerIdLabel || !Array.isArray(messages)) return;
    for (const m of messages as Array<{ ts?: unknown; blocks?: unknown }>) {
      if (typeof m?.ts !== "string" || !Array.isArray(m.blocks)) continue;
      const poster = this.#o.db.postOwner(channel, m.ts);
      // The footer an older worker reads: the last element of the last context block.
      const footer = (m.blocks as Array<{ type?: string; elements?: Array<{ text?: unknown }> }>)
        .filter((b) => b?.type === "context")
        .at(-1)
        ?.elements?.at(-1);
      const text = footer?.text;
      if (!footer || !poster || typeof text !== "string") continue;
      // The relay's label: "for <name> (<ID>)", or "for <ID>" when it had no name for them.
      if (!(text.endsWith(` (${poster})`) || text === `for ${poster}` || text.endsWith(` · for ${poster}`))) continue;
      if (poster === owner) {
        footer.text = text.replace(/(?:^| · )for [^·]*$/, "");
        continue;
      }
      await this.#name(poster);
      const shown = this.#names.get(poster)?.shown ?? poster;
      footer.text = text.replace(/(^|· )for [^·]*$/, (_m, lead: string) => `${lead}for ${shown}`);
    }
  }

  // ---- Slack events -----------------------------------------------------------------------------

  /**
   * Someone joined or left a conversation (Slack's member_joined_channel / member_left_channel
   * events, or a join or leave message): forget its members and whether it's solo, so a second
   * person's arrival stops untagged messages counting as requests at once.
   */
  onMembershipChange(channel: string): void {
    this.#solo.delete(channel);
    this.#members.delete(channel);
  }

  /**
   * A person or another app posted (not an edit, and not this bot's own post): the last labelled
   * post in that place is no longer right above the next upload, so the upload needs its own label.
   * A reply also sent to the channel lands in both the thread and the channel. Workers' posts and
   * uploads go through the relay and update #lastLabel themselves.
   */
  #forgetLabelAbove(m: SlackMessage): void {
    // A post this relay made can echo back without the bot's user ID (with a custom name and
    // icon); it's known by its recorded ts. One whose echo beats the record only adds a label.
    const otherApp = !!m.bot_id && m.user !== this.#o.botUserId && NEW_POST_SUBTYPES.has(m.subtype) && !this.#o.db.postOwner(m.channel, m.ts);
    if (!otherApp && !isFromPerson(m, this.#o.botUserId)) return;
    const inThread = !!m.thread_ts && m.thread_ts !== m.ts;
    this.#lastLabel.delete(`${m.channel}:${inThread ? m.thread_ts : ""}`);
    if (m.subtype === "thread_broadcast") this.#lastLabel.delete(`${m.channel}:`);
  }

  /**
   * Every message event from Slack comes through here. `eventId` is Slack's `event_id` from the
   * envelope; a repeat of one already handled is dropped.
   */
  async onSlackMessage(event: Record<string, unknown>, eventId?: string): Promise<void> {
    if (!this.#events.first(eventId)) return this.#o.log("duplicate Slack event dropped", eventId);
    // Slack apps made before the member_joined_channel subscription still get these.
    if (MEMBERSHIP_SUBTYPES.has(String(event.subtype)) && typeof event.channel === "string") this.onMembershipChange(event.channel);
    this.#forgetLabelAbove(pickMessage(event));
    // A tag added by editing counts as sent now, except where every message already reached
    // the bot when first sent (DMs and channels where the sender is the only human).
    const edited = mentionAddedByEdit(event, this.#o.botUserId);
    const m = edited ?? pickMessage(event);
    if (!isFromPerson(m, this.#o.botUserId)) return;
    if (edited && (m.channel_type === "im" || (await this.#isSolo(m.channel)))) return;
    if (m.channel_type === "im") {
      this.#o.db.recordDm(m.channel, m.user!);
      const text = (m.text ?? "").trim();
      const pair = PAIR.exec(text);
      if (pair) return this.#pair(m, pair[1]!);
      if (UNPAIR.test(text)) return this.#unpair(m);
    }
    const d = await decide(m, { botUserId: this.#o.botUserId, hasOpenBatch: (k) => this.#batcher.has(k), isSolo: (c) => this.#isSolo(c) });
    if (d.kind === "ignore") {
      // Only someone set up gets a link prompt or a follow-up ask, and not from outside the workspace.
      if (!this.#o.db.isAllowed(m.user!) || !this.#o.db.hasKey(m.user!) || (await this.#fromOutside(event, m))) return;
      // A pasted Jira link gets a private prompt instead of the follow-up ask, not both.
      if (await this.#linkPrompt(m)) return;
      return this.#maybeFollowUp(m);
    }
    // A channel shared with another organisation (or a sender from one): not passed on, said privately.
    const outside = await this.#fromOutside(event, m);
    if (outside) {
      this.#security("request_refused", { user: m.user ?? "", channel: m.channel, reason: outside }, false);
      if (d.kind === "collect") {
        // Said for what's really outside: the sender's team, or the channel (a DM never is).
        const sender = outside === SENDER_OUTSIDE;
        await this.#noticeOnce(m.user!, sender ? "external-sender" : "external", m, sender ? relayLines.externalSender(this.#o.adminId) : relayLines.external);
      }
      return;
    }
    // A tag settles it: untagged messages waiting to be asked about, or an open ask, are dropped.
    // The worker reads the whole thread anyway, so nothing the person wrote is lost.
    if (d.kind === "collect") this.#cancelAsk(batchKey(m));
    const setUp = this.#o.db.hasKey(m.user!) && this.#o.db.isAllowed(m.user!);
    if (d.kind === "thanks") {
      if (setUp) await this.#react(m, SIGNATURE_REACTION);
      return;
    }
    const count = this.#batcher.add(d.key, d.trigger, m);
    if (setUp) await this.#react(m, count === 1 ? pickOpening(stripMention(m.text ?? "", this.#o.botUserId)).reaction : "eyes");
  }

  // ---- Follow-ups without a tag ------------------------------------------------------------------
  // An untagged reply in a thread, from the person whose worker posted there in the last 5 minutes,
  // is collected until they pause and then asked about, privately: "were those for me?". Only a
  // Yes from that same person sends it. See docs/RELAY.md, "Follow-ups without a tag".

  /** Remembers that the owner's worker just posted (or updated a post) in a thread. */
  #noteReply(owner: string, channel: string, ts: string | undefined, threadTs: string | undefined): void {
    if (!this.#o.followUpAsk || !ts) return;
    const thread = threadTs ?? this.#postThread.get(`${channel}:${ts}`);
    if (!thread) return; // Top-level posts: only threads get follow-ups.
    this.#postThread.set(`${channel}:${ts}`, thread);
    this.#lastReply.set(`${channel}:${thread}:${owner}`, this.#o.now());
  }

  /** An ignored message: collect it for an ask if it's a follow-up to the sender's own worker. */
  #maybeFollowUp(m: SlackMessage): void {
    if (!this.#o.followUpAsk || m.channel_type === "im") return;
    const inThread = !!m.thread_ts && m.thread_ts !== m.ts;
    if (!inThread || !this.#o.db.isAllowed(m.user!) || !this.#o.db.hasKey(m.user!)) return;
    const last = this.#lastReply.get(`${m.channel}:${m.thread_ts}:${m.user}`);
    if (last === undefined || this.#o.now() - last > FOLLOW_UP_WINDOW_MS) return;
    this.#maybe.add(batchKey(m), m);
  }

  /** The sender paused: ask once, unless the burst was for someone else or only a "thanks". */
  async #askAbout(key: string, messages: SlackMessage[]): Promise<void> {
    const others = ADDRESSES_OTHERS(this.#o.botUserId);
    if (messages.some((m) => others.test(m.text ?? ""))) return;
    const worthAsking = messages.some((m) => m.files?.length || m.attachments?.length || pickOpening(stripMention(m.text ?? "", this.#o.botUserId)).run);
    if (!worthAsking) return;
    const owner = messages[0]!.user!;
    const now = this.#o.now();
    // Still waiting on an earlier ask here: add to it instead of asking again.
    const openId = this.#askFor.get(key);
    const open = openId ? this.#asks.get(openId) : undefined;
    if (open && open.expiresAt > now) {
      open.messages.push(...messages);
      open.expiresAt = now + FOLLOW_UP_TTL_MS;
      return;
    }
    const id = randomUUID();
    this.#asks.set(id, { owner, key, messages: [...messages], expiresAt: now + FOLLOW_UP_TTL_MS });
    this.#askFor.set(key, id);
    const where = messages.at(-1)!;
    const text = relayLines.followUpAsk(messages.length);
    await this.#o.slack
      .call("chat.postEphemeral", {
        channel: where.channel,
        user: owner,
        thread_ts: where.thread_ts,
        text,
        blocks: [
          { type: "section", text: { type: "mrkdwn", text } },
          {
            type: "actions",
            elements: [
              { type: "button", action_id: FOLLOW_UP_ACTIONS.yes, style: "primary", text: { type: "plain_text", text: relayLines.followUpYes }, value: id },
              { type: "button", action_id: FOLLOW_UP_ACTIONS.no, text: { type: "plain_text", text: relayLines.followUpNo }, value: id },
            ],
          },
        ],
      })
      .catch((err) => {
        this.#o.log("follow-up ask failed", slackErrorCode(err) ?? err);
        // Never shown, so nobody can answer it: close it, so the next burst gets an ask of its own
        // instead of joining this one.
        this.#asks.delete(id);
        if (this.#askFor.get(key) === id) this.#askFor.delete(key);
      });
  }

  #cancelAsk(key: string): void {
    this.#maybe.discard(key);
    const id = this.#askFor.get(key);
    if (id) this.#asks.delete(id);
    this.#askFor.delete(key);
  }

  /**
   * A Yes or No on a follow-up ask. Returns the text that replaces the ask. Only the person it
   * was asked of can answer; the button's value is just a lookup id, nothing in it is trusted.
   */
  async onFollowUpAnswer(answer: { actionId: string; value: string; userId: string }): Promise<string> {
    const ask = this.#asks.get(answer.value);
    if (ask && ask.owner !== answer.userId) return relayLines.followUpNotYours;
    if (!ask || ask.expiresAt <= this.#o.now()) return relayLines.followUpExpired;
    this.#asks.delete(answer.value);
    if (this.#askFor.get(ask.key) === answer.value) this.#askFor.delete(ask.key);
    if (answer.actionId !== FOLLOW_UP_ACTIONS.yes) return relayLines.followUpDropped;
    // Same path as a tagged request: the allow-list and pairing are checked again there.
    await this.#deliver(ask.owner, "mention", ask.messages);
    await this.#react(ask.messages.at(-1)!, "eyes");
    return relayLines.followUpSent;
  }

  // ---- Private values through a Slack form ------------------------------------------------------
  // The agent asks for a value; the relay posts "Enter it privately" in the thread. Only the owner
  // can open the form or submit it. The value is sealed to the owner's worker at once (only that
  // machine can open it), never stored, logged or queued here, and the form is cleared on Slack's
  // side by closing it. See docs/RELAY.md, "Private values".

  async #askSecret(owner: string, raw: unknown): Promise<{ ok: true; ts: string }> {
    if (!this.#o.secretForm) throw new PolicyError("secret_form_off");
    const a = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const channel = typeof a.channel === "string" && CONVERSATION.test(a.channel) ? a.channel : "";
    const thread = typeof a.thread_ts === "string" && TS.test(a.thread_ts) ? a.thread_ts : undefined;
    const requestId = typeof a.requestId === "string" && /^[\w.:-]{1,100}$/.test(a.requestId) ? a.requestId : "";
    // Masked as a post's text is (tokens and keys too), then cut, so the cut can't leave half a token.
    const label = defuseBroadcasts(redactText(maskSecrets(typeof a.label === "string" ? a.label.replace(/\s+/g, " ").trim() : ""))).slice(0, 140);
    if (!channel || !requestId || !label) throw new PolicyError("invalid_arguments");
    if (!(await this.isMember(owner, channel, false, owner))) throw new PolicyError("not_in_channel");
    const id = randomUUID();
    const res = await this.#o.slack.call("chat.postMessage", {
      channel,
      ...(thread ? { thread_ts: thread } : {}),
      text: relayLines.secretAsk(owner, label),
      blocks: this.#secretBlocks(owner, label, id),
      unfurl_links: false,
      ...(this.#persona ?? {}),
    });
    if (!res?.ts) throw new PolicyError("post_failed");
    this.#o.db.recordPost(channel, res.ts, owner);
    this.#secretAsks.set(id, {
      owner,
      requestId,
      label,
      channel,
      ts: res.ts,
      expiresAt: this.#o.now() + SECRET_TTL_MS,
      keyHash: this.#conns.get(owner)?.keyHash,
    });
    return { ok: true, ts: res.ts };
  }

  #secretBlocks(owner: string, label: string, id: string, note?: string): unknown[] {
    return [
      { type: "section", text: { type: "mrkdwn", text: note ? `${relayLines.secretAsk(owner, label)}\n_${note}_` : relayLines.secretAsk(owner, label) } },
      {
        type: "actions",
        elements: [{ type: "button", action_id: SECRET_ACTION, style: "primary", value: id, text: { type: "plain_text", text: relayLines.secretButton } }],
      },
    ];
  }

  #liveAsk(id: string, userId: string): SecretAsk | string {
    const ask = this.#secretAsks.get(id);
    if (!ask || ask.expiresAt <= this.#o.now()) return relayLines.secretExpired;
    if (ask.owner !== userId) return relayLines.secretNotYours;
    return ask;
  }

  /**
   * "Enter it privately" was clicked. Opens the form for the owner; tells anyone else (privately)
   * that it isn't theirs. `triggerId` expires 3 s after the click, so this runs straight away.
   */
  async onSecretOpen(click: { id: string; userId: string; triggerId: string; channel?: string; threadTs?: string }): Promise<void> {
    const ask = this.#liveAsk(click.id, click.userId);
    if (typeof ask === "string") {
      if (click.channel) {
        await this.#o.slack
          .call("chat.postEphemeral", { channel: click.channel, user: click.userId, text: ask, ...(click.threadTs ? { thread_ts: click.threadTs } : {}) })
          .catch(() => {});
      }
      return;
    }
    await this.#o.slack.call("views.open", {
      trigger_id: click.triggerId,
      view: {
        type: "modal",
        callback_id: SECRET_VIEW,
        // Only the ask's id: never the value or anything about it.
        private_metadata: click.id,
        title: { type: "plain_text", text: "Private detail" },
        submit: { type: "plain_text", text: "Send privately" },
        close: { type: "plain_text", text: "Cancel" },
        blocks: [
          { type: "section", text: { type: "mrkdwn", text: `*${ask.label}*` } },
          {
            type: "input",
            block_id: "secret",
            label: { type: "plain_text", text: "Value" },
            element: { type: "plain_text_input", action_id: "value", multiline: true, max_length: SECRET_MAX_CHARS, focus_on_load: true },
          },
          { type: "context", elements: [{ type: "mrkdwn", text: relayLines.secretFormNote }] },
        ],
      },
    });
  }

  /**
   * The form was submitted. Returns null to close it, or an error to show on the field. The value is
   * sealed and sent at once, or refused; it is never kept here.
   */
  onSecretSubmit(submit: { id: string; userId: string; value: string }): string | null {
    const ask = this.#liveAsk(submit.id, submit.userId);
    if (typeof ask === "string") return ask;
    if (!submit.value.trim()) return relayLines.secretEmpty;
    if (ask.sending) return relayLines.secretBusy;
    const conn = this.#conns.get(ask.owner);
    if (!conn?.publicKey || !this.#stillValid(conn)) return relayLines.secretOffline;
    // Another machine was paired with the owner since this was asked: it never asked, so it gets
    // nothing. The ask is closed; the machine they use now asks again if it needs the value.
    if (conn.keyHash !== ask.keyHash) {
      this.#secretAsks.delete(submit.id);
      const text = relayLines.secretLapsed(ask.label);
      void this.#o.slack
        .call("chat.update", { channel: ask.channel, ts: ask.ts, text, blocks: [{ type: "section", text: { type: "mrkdwn", text } }] })
        .catch(() => {});
      return relayLines.secretOtherMachine;
    }
    const sealed = seal(conn.publicKey, submit.value, sealAad(ask.owner, ask.requestId));
    if (!this.#send(conn.ws, { type: "secret", id: submit.id, requestId: ask.requestId, label: ask.label, sealed })) return relayLines.secretOffline;
    ask.sending = setTimeout(() => void this.#onSecretAck(ask.owner, submit.id, false), SECRET_ACK_MS);
    void this.#o.slack
      .call("chat.update", {
        channel: ask.channel,
        ts: ask.ts,
        text: relayLines.secretSending(ask.label),
        blocks: [{ type: "section", text: { type: "mrkdwn", text: relayLines.secretSending(ask.label) } }],
      })
      .catch(() => {});
    return null;
  }

  async #onSecretAck(owner: string, id: string, ok: boolean): Promise<void> {
    const ask = this.#secretAsks.get(id);
    if (!ask || ask.owner !== owner || !ask.sending) return;
    clearTimeout(ask.sending);
    ask.sending = undefined;
    if (ok) {
      this.#secretAsks.delete(id);
      const text = relayLines.secretSaved(ask.label);
      await this.#o.slack
        .call("chat.update", { channel: ask.channel, ts: ask.ts, text, blocks: [{ type: "section", text: { type: "mrkdwn", text } }] })
        .catch(() => {});
      return;
    }
    // Not saved: the button comes back so the owner can enter it again.
    await this.#o.slack
      .call("chat.update", {
        channel: ask.channel,
        ts: ask.ts,
        text: relayLines.secretAsk(ask.owner, ask.label),
        blocks: this.#secretBlocks(ask.owner, ask.label, id, relayLines.secretRetry),
      })
      .catch(() => {});
  }

  // ---- Widgets: buttons, menus and forms on workers' messages --------------------------------
  // A worker describes a widget from a fixed set; the relay renders it (src/slack/widgets.ts) with a
  // random token per control. A click from anyone but the owner is refused; the owner's reaches their
  // worker as an `action`. Form values are masked like messages before they leave the relay. Tokens
  // and form templates are kept in relay.db too, so buttons outlive a restart (14 days).

  /**
   * A widget button or menu was used. `triggerId` (3 s) opens a form at once if the button has one.
   * False when the click couldn't reach the owner's worker (offline), so the caller keeps a private
   * prompt for another try; true when it was handled.
   */
  async onWidgetClick(c: { actionId: string; value?: string; userId: string; triggerId?: string; channel?: string; ts?: string }): Promise<boolean> {
    let out = this.#kit.click(c);
    if (!out) return true; // a link button: Slack opened the page
    // Revoked or unpaired from the command line (another process): its buttons are expired too.
    if ((out.kind === "deliver" || out.kind === "form") && !this.#o.db.hasKey(c.userId)) {
      this.#kit.forgetOwner(c.userId);
      out = { kind: "notice", text: WIDGET_EXPIRED };
    }
    // The relay's own buttons (pairing Confirm / Cancel) never go to a worker.
    if (out.kind === "relay") {
      await this.#onPairAnswer(out.action, out.ref, out.owner, c);
      return true;
    }
    if (out.kind === "form") {
      await this.#o.slack
        .call("views.open", { trigger_id: c.triggerId, view: out.view })
        .catch((err) => this.#o.log("couldn't open a widget form", slackErrorCode(err) ?? err));
      return true;
    }
    if (out.kind === "notice") {
      await this.#widgetNotice(c.userId, c.channel, c.triggerId, out.text, c.ts);
      return true;
    }
    if (out.event.action === "dismiss") return true; // the prompt is removed by the caller
    if (this.#sendAction(out.owner, out.event)) return true;
    await this.#widgetNotice(c.userId, c.channel, c.triggerId, WIDGET_OFFLINE);
    return false;
  }

  /** A widget form was submitted. Returns field errors to show, or null to close it. */
  onWidgetSubmit(s: {
    privateMetadata: string;
    userId: string;
    state: Record<string, Record<string, { value?: string | null; selected_option?: { value?: string } | null }>>;
  }): Record<string, string> | null {
    const out = this.#kit.submit(s);
    if (out.kind === "errors") return out.errors;
    // Typed text is masked before it reaches the worker, the same as a message.
    const values = Object.fromEntries(Object.entries(out.event.values ?? {}).map(([k, v]) => [k, redactText(v)]));
    if (!this.#sendAction(out.owner, { ...out.event, values })) return { [Object.keys(s.state)[0] ?? "f0"]: WIDGET_OFFLINE };
    return null;
  }

  #sendAction(owner: string, event: WidgetEvent): boolean {
    const conn = this.#conns.get(owner);
    if (!conn || !this.#stillValid(conn)) return false;
    return this.#send(conn.ws, { type: "action", id: randomUUID(), event });
  }

  async #widgetNotice(user: string, channel: string | undefined, triggerId: string | undefined, text: string, ts?: string): Promise<void> {
    if (channel) {
      // "Reply in the thread" links to it, so it's one tap away (the notice shows in the channel).
      const link = ts && text.includes("Reply in the thread") ? await this.#permalink(channel, ts) : null;
      const said = link ? text.replace("Reply in the thread", `Reply in <${link}|the thread>`) : text;
      await this.#o.slack.call("chat.postEphemeral", { channel, user, text: said }).catch(() => {});
      return;
    }
    // On the Home tab there's no channel: a small window says it.
    if (triggerId) {
      await this.#o.slack
        .call("views.open", {
          trigger_id: triggerId,
          view: {
            type: "modal",
            title: { type: "plain_text", text: brand.name.slice(0, 24) },
            close: { type: "plain_text", text: "OK" },
            blocks: [{ type: "section", text: { type: "mrkdwn", text } }],
          },
        })
        .catch(() => {});
    }
  }

  /** A message's permalink (it opens its thread), or null when Slack won't give one. */
  async #permalink(channel: string, ts: string): Promise<string | null> {
    try {
      const res = (await this.#o.slack.call("chat.getPermalink", { channel, message_ts: ts })) as { permalink?: unknown };
      return typeof res.permalink === "string" && isSlackLink(res.permalink) ? res.permalink : null;
    } catch {
      return null;
    }
  }

  /** The owner opened the bot's Home tab: their worker publishes it, or a static view says why not. */
  async onHomeOpened(user: string): Promise<void> {
    if (!this.#o.widgets) return;
    const conn = this.#conns.get(user);
    if (conn && this.#stillValid(conn) && this.#send(conn.ws, { type: "homeOpened" })) return;
    const why = this.#o.db.isAllowed(user) && this.#o.db.hasKey(user) ? relayLines.homeOffline : relayLines.notSetUp(this.#o.guideUrl, this.#o.invite.relayUrl);
    await this.#o.slack
      .call("views.publish", { user_id: user, view: { type: "home", blocks: [{ type: "section", text: { type: "mrkdwn", text: why } }] } })
      .catch((err) => this.#o.log("home tab publish failed", slackErrorCode(err) ?? err));
  }

  /** A worker's Home tab: only ever published for that worker's own owner. */
  async #publishHome(owner: string, raw: unknown): Promise<{ ok: true }> {
    if (!this.#o.widgets) throw new PolicyError("widgets_off");
    let home;
    try {
      home = cleanHome((raw as { home?: unknown } | null)?.home, redactText);
    } catch (err) {
      throw new PolicyError(`invalid_arguments: ${(err as Error).message}`);
    }
    const view = this.#kit.homeView(owner, home);
    await this.#o.slack.call("views.publish", { user_id: owner, view });
    this.#kit.shown(`home:${owner}`, view.blocks as unknown[]);
    return { ok: true };
  }

  /** Which Jira links this owner wants a prompt for (their site and watched projects). */
  #watchLinks(owner: string, raw: unknown): { ok: true } {
    const a = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const site = typeof a.site === "string" && /^https:\/\/[\w.-]+$/.test(a.site) ? a.site : "";
    const projects = Array.isArray(a.projects)
      ? a.projects.filter((p): p is string => typeof p === "string" && /^[A-Z][A-Z0-9_]{0,20}$/.test(p)).slice(0, 50)
      : [];
    if (!site || !projects.length) this.#linkWatch.delete(owner);
    else this.#linkWatch.set(owner, { site, projects });
    return { ok: true };
  }

  /**
   * The owner pasted a link to a ticket in a watched project (not to the bot): a private prompt with
   * Build it / Test it. Only the sender's own worker, only their own message, at most once a day per
   * ticket. Nothing reaches the worker unless they click. True when a prompt was shown.
   */
  async #linkPrompt(m: SlackMessage): Promise<boolean> {
    if (!this.#o.widgets || m.channel_type === "im" || !m.user) return false;
    const watch = this.#linkWatch.get(m.user);
    if (!watch || !this.#conns.has(m.user)) return false;
    const day = new Date(this.#o.now()).toISOString().slice(0, 10);
    const key = linkedTickets(m.text ?? "", watch.site, watch.projects).find((k) => !this.#linkPrompted.has(`${m.user}:${k}:${day}`));
    if (!key) return false;
    const marker = `${m.user}:${key}:${day}`;
    this.#linkPrompted.add(marker);
    const where = m.thread_ts ?? m.ts;
    const widget: Widget = {
      buttons: [
        { action: "jira_take", label: relayLines.linkBuild, ref: `build:${key}:${m.channel}:${where}`, style: "primary" },
        { action: "jira_take", label: relayLines.linkTest, ref: `test:${key}:${m.channel}:${where}` },
        { action: "dismiss", label: relayLines.linkDismiss, ref: "dismiss" },
      ],
    };
    const text = relayLines.linkPrompt(key);
    await this.#o.slack
      .call("chat.postEphemeral", {
        channel: m.channel,
        user: m.user,
        ...(m.thread_ts ? { thread_ts: m.thread_ts } : {}),
        text,
        blocks: [{ type: "section", text: { type: "mrkdwn", text } }, ...this.#kit.blocks(m.user, widget)],
      })
      .catch((err) => {
        this.#o.log("link prompt failed", slackErrorCode(err) ?? err);
        // Not shown: the next message with this link may prompt again today.
        this.#linkPrompted.delete(marker);
      });
    // True even when the post failed: the message still isn't a follow-up for the bot.
    return true;
  }

  /** Reacts after a short, human-feeling pause. Never blocks or fails the message's handling. */
  async #react(m: SlackMessage, name: string): Promise<void> {
    const delay = (this.#o.reactionDelayMs ?? (() => reactionDelayMs()))();
    const add = async () => {
      const signature = name === SIGNATURE_REACTION;
      const emoji = signature ? (this.#signatureEmoji ?? "+1") : name;
      try {
        await this.#o.slack.call("reactions.add", { channel: m.channel, timestamp: m.ts, name: emoji });
      } catch (err) {
        // The custom emoji isn't in the workspace (yet): say so once and use :+1: until restart.
        if (signature && emoji !== "+1" && slackErrorCode(err) === "invalid_name") {
          this.#o.log(`custom emoji :${emoji}: isn't in this workspace; reacting with :+1: instead. Upload it as :${emoji}:.`);
          this.#signatureEmoji = undefined;
          await this.#o.slack.call("reactions.add", { channel: m.channel, timestamp: m.ts, name: "+1" }).catch(() => {});
        }
      }
    };
    if (delay <= 0) return add();
    setTimeout(() => void add(), delay).unref?.();
  }

  /**
   * A closed batch: to the owner's worker, its queue, or a notice. Only ever the sender's own worker.
   * Every way out records the request's outcome (see RequestOutcome).
   */
  async #deliver(owner: string, trigger: Trigger, messages: SlackMessage[]): Promise<void> {
    const last = messages.at(-1)!;
    if (!this.#canReceive(owner)) {
      // Logged every time, but kept in relay.db once a day per person, with the notice: anyone in
      // the workspace can cause it, and mustn't push everything else out of the events.
      const first = this.#onceToday(owner, "setup");
      this.#outcome("not_set_up", owner, last, undefined, first);
      if (first) await this.#notice(owner, last, relayLines.notSetUp(this.#o.guideUrl, this.#o.invite.relayUrl));
      return;
    }
    // An admin paused new requests here (`relay pause`): held back, and the sender told why. A lone
    // `stop` still goes through, so work already running can be stopped during a pause.
    const onlyStop = this.#onlyStop(messages);
    if (await this.#heldByPause(owner, last, onlyStop)) return;
    // Personal details are masked before the messages leave the relay (see redact.ts).
    // Tagged or not, a channel with no other people gets DM-style replies (short answers inline).
    const solo = trigger === "solo" || (last.channel_type !== "im" && last.channel_type !== "mpim" && (await this.#isSolo(last.channel)));
    // Checking the channel's members can take a while: a pause set meanwhile still holds it back.
    if (await this.#heldByPause(owner, last, onlyStop)) return;
    const held: Held = { req: { id: randomUUID(), trigger, messages: redactDeep(messages), ...(solo ? { solo } : {}) }, at: this.#o.now() };
    const conn = this.#conns.get(owner);
    if (conn && this.#stillValid(conn) && this.#sendRequest(conn, held)) return;
    // The relay is shutting down and has already taken the queue: queued now, it would be lost untold.
    if (this.#stopping) return void (await this.#lostToShutdown(owner, held, false));
    this.#queue.set(owner, [...(this.#queue.get(owner) ?? []), held]);
    this.#outcome("queued", owner, last, held.req.id);
    await this.#noticeOnce(owner, "offline", last, relayLines.offline);
  }

  /** Whether a request is a lone `stop` (one message, nothing but a stop word), which passes a pause. */
  #onlyStop(messages: SlackMessage[]): boolean {
    return messages.length === 1 && STOP_WORD.test(stripMention(messages[0]!.text ?? "", this.#o.botUserId).trim());
  }

  /** True (and the sender told why) when a pause covers the request's channel and it isn't a lone `stop`. */
  async #heldByPause(owner: string, last: SlackMessage, onlyStop: boolean): Promise<boolean> {
    const paused = this.#o.db.pausedFor(last.channel);
    if (!paused || onlyStop) return false;
    this.#outcome("paused", owner, last);
    await this.#notice(owner, last, this.#pausedLine(paused));
    return true;
  }

  /** What the sender of a request held back by a pause is told. */
  #pausedLine(paused: { reason: string | null; until: number | null }): string {
    // The admin typed the reason, but it's posted back to Slack: masked like anything else posted (AGENTS.md, principle 8).
    return relayLines.paused(paused.reason ? redactText(maskSecrets(paused.reason)) : undefined, paused.until ?? undefined);
  }

  /** Sends a request to a worker; its first send is recorded as delivered. False when the socket isn't open. */
  #sendRequest(conn: Conn, held: Held): boolean {
    // Opened first: the worker reads the conversation as soon as the request arrives.
    if (!held.sends) this.#grantReads(conn.owner, held.req.messages);
    if (!this.#send(conn.ws, { type: "request", ...held.req })) return false;
    held.sends = (held.sends ?? 0) + 1;
    held.sentAt = this.#o.now();
    conn.unacked.set(held.req.id, held);
    if (held.sends === 1) this.#outcome("delivered", conn.owner, held.req.messages.at(-1)!, held.req.id);
    return true;
  }

  #flushQueue(owner: string): void {
    const conn = this.#conns.get(owner);
    const items = this.#queue.get(owner) ?? [];
    if (!conn || !items.length) return;
    this.#queue.delete(owner);
    // Revoked or unpaired: dropped without a notice ("didn't come back" would be wrong).
    if (!this.#canReceive(owner)) {
      for (const held of items) this.#outcome("dropped_revoked", owner, held.req.messages.at(-1)!, held.req.id);
      return;
    }
    const now = this.#o.now();
    for (const held of items) {
      const where = held.req.messages.at(-1)!;
      // Waited too long, or sent too often without being acknowledged.
      const why = now - held.at > QUEUE_TTL_MS ? "expired" : (held.sends ?? 0) >= MAX_SENDS ? "dropped_unacked" : null;
      // An admin paused new requests since it was queued: held back as at intake (see #heldByPause),
      // and a lone `stop` still goes. Checked here and the notice not awaited, since this runs
      // without waiting (on connect and on close) and the queue is already changed.
      const paused = why ? undefined : this.#o.db.pausedFor(where.channel);
      if (why) {
        this.#outcome(why, owner, where, held.req.id);
        void this.#notice(owner, where, relayLines.dropped);
      } else if (paused && !this.#onlyStop(held.req.messages)) {
        this.#outcome("paused", owner, where, held.req.id);
        void this.#notice(owner, where, this.#pausedLine(paused));
      } else if (!this.#sendRequest(conn, held)) this.#queue.set(owner, [...(this.#queue.get(owner) ?? []), held]);
    }
  }

  /**
   * Housekeeping every 10 s. Among it: drops queued requests whose worker didn't come back in time,
   * telling the person, and (silently) those of anyone revoked or unpaired; deletes run reports a
   * day old whose worker isn't connected; and keeps relay.db's events to the newest EVENTS_KEPT.
   */
  async sweep(): Promise<void> {
    const now = this.#o.now();
    this.#kit.sweep();
    if (this.#linkPrompted.size > 10_000) this.#linkPrompted.clear();
    // "Once a day" notices: only today's markers matter.
    const today = new Date(now).toISOString().slice(0, 10);
    for (const k of this.#noticed) if (!k.endsWith(`:${today}`)) this.#noticed.delete(k);
    for (const [id, ask] of this.#asks) {
      if (ask.expiresAt > now) continue;
      this.#asks.delete(id);
      if (this.#askFor.get(ask.key) === id) this.#askFor.delete(ask.key);
    }
    for (const [k, at] of this.#lastReply) if (now - at > FOLLOW_UP_WINDOW_MS) this.#lastReply.delete(k);
    // Pairing confirmations lapse with their code; the buttons go, and the DM says so.
    for (const [id, ask] of this.#pairAsks) {
      if (ask.expiresAt >= now) continue;
      this.#pairAsks.delete(id);
      await this.#settlePairAsk(ask, relayLines.pairAskExpired);
    }
    for (const k of this.#codePeers.keys()) if (!this.#pairing.has(k) && !this.#o.db.liveCode(k)) this.#codePeers.delete(k);
    for (const [id, ask] of this.#secretAsks) {
      if (ask.expiresAt > now || ask.sending) continue;
      this.#secretAsks.delete(id);
      const text = relayLines.secretLapsed(ask.label);
      await this.#o.slack
        .call("chat.update", { channel: ask.channel, ts: ask.ts, text, blocks: [{ type: "section", text: { type: "mrkdwn", text } }] })
        .catch(() => {});
    }
    // Post → thread entries only matter while a run may still update its posts. A hard cap keeps
    // the map small; losing an entry only means one status update doesn't extend the window.
    if (this.#postThread.size > 10_000) this.#postThread.clear();
    for (const [owner, held] of this.#grants) {
      const keep = held.filter((h) => now - h.at < READ_GRANT_MAX_MS);
      if (keep.length) this.#grants.set(owner, keep);
      else this.#grants.delete(owner);
    }
    for (const [channel, hit] of this.#external) if (now - hit.at >= EXTERNAL_TTL_MS) this.#external.delete(channel);
    this.#budget.sweep();
    for (const [owner, d] of this.#drops) {
      d.times = d.times.filter((t) => now - t < DAY_MS);
      // The latest few stay for the page until a day has passed since the last one.
      if (!d.times.length) this.#drops.delete(owner);
    }
    this.#keep(() => this.#o.db.pruneEvents());
    // Timed pauses whose time is up (pausedFor already ignores them): deleted and audited.
    for (const scope of this.#o.db.expirePauses()) this.#o.log(`pause on ${scope === "*" ? "everything" : scope} ended (its time was up)`);
    await this.#edits.flush();
    await this.#holdOfflineRuns(now);
    await this.#tellStopped(now);
    // A worker reports its runs only when they change, so a connected worker's old reports still hold.
    const stale = this.#o.db.dropRunsReportedBefore(now - STALE_RUN_MS, (owner) => this.#conns.has(owner));
    if (stale) this.#o.log(`deleted ${stale} run report${stale === 1 ? "" : "s"} not updated for a day`);
    // The queue is changed before any notice is sent: a request queued while a notice is on its way
    // must not be overwritten by this pass's older copy of the queue.
    const dropped: Array<{ owner: string; held: Held }> = [];
    for (const [owner, items] of this.#queue) {
      // Revoked or unpaired: all of theirs go at once, without a notice.
      if (!this.#canReceive(owner)) {
        this.#dropQueued(owner);
        continue;
      }
      const keep = items.filter((h) => now - h.at <= QUEUE_TTL_MS);
      for (const held of items) if (!keep.includes(held)) dropped.push({ owner, held });
      if (keep.length) this.#queue.set(owner, keep);
      else this.#queue.delete(owner);
    }
    for (const { owner, held } of dropped) {
      const where = held.req.messages.at(-1)!;
      this.#outcome("expired", owner, where, held.req.id);
      await this.#notice(owner, where, relayLines.dropped);
    }
  }

  /**
   * A run's ⏳ line would say it's working for ever if its worker went offline (the machine asleep, or
   * gone): once the worker has been away for OFFLINE_HOLD_MS, the line says the run is on hold. The
   * worker writes it again when it's back. Only a line the relay saw that worker post is touched.
   */
  async #holdOfflineRuns(now: number): Promise<void> {
    for (const r of this.#o.db.runsToHold(now - OFFLINE_HOLD_MS)) {
      // Marked first, so a line that can't be edited isn't tried again every sweep.
      this.#o.db.markHeld(r.owner, r.id);
      if (this.#conns.has(r.owner) || this.#o.db.postOwner(r.channel, r.statusTs) !== r.owner) continue;
      try {
        const label = ownDm(r.channel) ? "" : await this.#label(r.owner);
        // An edit still waiting would put the old line back over "on hold".
        this.#edits.drop(`${r.channel}:${r.statusTs}`);
        await this.#o.slack.call("chat.update", { channel: r.channel, ts: r.statusTs, text: relayLines.onHold, blocks: withFooter(relayLines.onHold, label) });
        // Its Stop and Open in T3 buttons went with the edit.
        this.#kit.shown(`${r.channel}:${r.statusTs}`, []);
        this.#o.log(`put ${r.owner}'s run ${r.id} on hold: their worker is offline`);
      } catch (err) {
        this.#o.log(`couldn't put ${r.owner}'s run ${r.id} on hold`, slackErrorCode(err) ?? err);
      }
    }
  }

  /**
   * A worker that stopped cleanly and hasn't come back in STOPPED_ALERT_MS: its owner is DMed once
   * per stop (#110). A sleeping or offline machine drops its connection without closing it, so it
   * isn't told about. Marked before sending, unmarked if the DM didn't go, so a later sweep tries again.
   */
  async #tellStopped(now: number): Promise<void> {
    for (const w of this.#o.db.stoppedUntold(WORKER_STOPPED, now - STOPPED_ALERT_MS)) {
      if (this.#conns.has(w.user) || !this.#o.db.markStoppedTold(w.user, w.since)) continue;
      this.#o.log(`DMing ${w.user}: their worker stopped ${Math.round((now - w.since) / 60_000)} minutes ago and hasn't come back`);
      if (!(await this.#dm(w.user, relayLines.workerStopped(w.since)))) this.#keep(() => this.#o.db.forgetStoppedTold(w.user));
    }
  }

  /** A DM from the bot to the person. Never throws: a failed DM mustn't stop what sent it. True when Slack took it. */
  async #dm(user: string, text: string, channel = user): Promise<boolean> {
    return this.#o.slack.call("chat.postMessage", { channel, text }).then(
      () => true,
      (err) => {
        this.#o.log("DM failed", slackErrorCode(err) ?? err);
        return false;
      },
    );
  }

  /** A DM sent at most once a day per person and `kind` (e.g. why their worker was disconnected). */
  async #dmOnce(user: string, kind: string, text: string): Promise<void> {
    const key = `${user}:${kind}:${new Date(this.#o.now()).toISOString().slice(0, 10)}`;
    if (this.#noticed.has(key)) return;
    this.#noticed.add(key);
    await this.#dm(user, text);
  }

  async #noticeOnce(user: string, kind: string, where: SlackMessage, text: string): Promise<void> {
    if (this.#onceToday(user, kind)) await this.#notice(user, where, text);
  }

  /** True the first time it's asked about this person and kind of notice today (UTC), false after that. */
  #onceToday(user: string, kind: string): boolean {
    const key = `${user}:${kind}:${new Date(this.#o.now()).toISOString().slice(0, 10)}`;
    if (this.#noticed.has(key)) return false;
    this.#noticed.add(key);
    return true;
  }

  /** A message only the person sees, next to the message it's about. True when Slack took it. */
  async #notice(user: string, where: SlackMessage, text: string): Promise<boolean> {
    const inThread = !!where.thread_ts && where.thread_ts !== where.ts;
    return this.#o.slack.call("chat.postEphemeral", { channel: where.channel, user, text, ...(inThread ? { thread_ts: where.thread_ts } : {}) }).then(
      () => true,
      (err) => {
        this.#o.log("notice failed", slackErrorCode(err) ?? err);
        return false;
      },
    );
  }

  // ---- Pairing ----------------------------------------------------------------------------------

  async #reply(m: SlackMessage, text: string): Promise<void> {
    await this.#o.slack.call("chat.postMessage", { channel: m.channel, text }).catch((err) => this.#o.log("reply failed", slackErrorCode(err) ?? err));
  }

  /**
   * `pair NNNN-NNNN` in a DM. Nothing is paired yet: the reply says which machine asked (its
   * address, version, and when the code was made) with Confirm and Cancel buttons only this person
   * can use. That stops a code someone else talked them into sending from pairing a stranger's
   * machine as them without a look.
   */
  async #pair(m: SlackMessage, code: string): Promise<void> {
    const user = m.user!;
    if (!this.#o.db.isAllowed(user)) {
      // Anyone in the workspace can DM `pair`: only logged (see #security).
      this.#security("pair_refused", { user, reason: "not allowed" }, false);
      return this.#reply(m, relayLines.notAllowed(this.#o.adminId));
    }
    const c = this.#o.db.peekCode(code);
    if (!c.ok) {
      this.#security("pair_refused", { user, reason: `${c.reason} code` });
      return this.#reply(m, relayLines.badCode);
    }
    const peer = this.#codePeers.get(c.keyHash);
    const ip = peer?.ip ?? "unknown";
    const id = randomUUID();
    const ask: PairAsk = { user, code, keyHash: c.keyHash, expiresAt: c.expiresAt, channel: m.channel };
    this.#pairAsks.set(id, ask);
    const text = relayLines.pairAsk(code, { ip, version: peer?.version, madeAt: c.createdAt }, this.#o.adminId);
    const buttons = this.#kit.relayButtons(user, [
      { action: "pair_confirm", label: relayLines.pairConfirm, ref: id, style: "primary" },
      { action: "pair_cancel", label: relayLines.pairCancel, ref: id },
    ]);
    this.#security("pair_asked", { user, ip });
    try {
      const res = await this.#o.slack.call("chat.postMessage", {
        channel: m.channel,
        text,
        blocks: [{ type: "section", text: { type: "mrkdwn", text } }, ...buttons],
      });
      ask.ts = res?.ts;
      if (ask.ts) this.#kit.shown(`${m.channel}:${ask.ts}`, buttons);
    } catch (err) {
      // Never shown, so nobody can answer it.
      this.#pairAsks.delete(id);
      this.#o.log("pairing confirmation failed", slackErrorCode(err) ?? err);
    }
  }

  /** Confirm or Cancel on a pairing confirmation. The kit has checked the click is its owner's. */
  async #onPairAnswer(action: RelayAction, id: string, user: string, c: { userId: string; channel?: string; triggerId?: string }): Promise<void> {
    const ask = this.#pairAsks.get(id);
    if (!ask || ask.user !== user) return this.#widgetNotice(c.userId, c.channel, c.triggerId, relayLines.pairAskExpired);
    // Taken before anything is awaited, so a double click can't act twice. Any other confirmation
    // of theirs for the same code (the code DMed twice) goes with it: only one answer counts, so a
    // Cancel on the other can't say "not paired" about a machine this Confirm just paired. Someone
    // else's confirmation for the code (they DMed it too) is theirs to answer: see `others`.
    this.#pairAsks.delete(id);
    const all = [ask];
    for (const [other, a] of this.#pairAsks)
      if (a.code === ask.code && a.user === user) {
        this.#pairAsks.delete(other);
        all.push(a);
      }
    /** Removes other people's open confirmations for this code, to settle them too. */
    const others = () => {
      const found: PairAsk[] = [];
      for (const [other, a] of this.#pairAsks)
        if (a.code === ask.code) {
          this.#pairAsks.delete(other);
          found.push(a);
        }
      return found;
    };
    const settle = async (text: string, also: PairAsk[] = []) => void (await Promise.all([...all, ...also].map((a) => this.#settlePairAsk(a, text))));
    if (ask.expiresAt < this.#o.now()) return settle(relayLines.pairAskExpired, others());
    const peer = this.#codePeers.get(ask.keyHash);
    const ip = peer?.ip ?? "unknown";
    if (action === "pair_cancel") {
      this.#security("pair_cancelled", { user, ip });
      // Someone else also has this code open: their answer still counts, so the code and the machine
      // waiting on it stay as they are. Only this person's confirmation goes.
      if ([...this.#pairAsks.values()].some((a) => a.code === ask.code)) return settle(relayLines.pairAskCancelled(this.#o.adminId));
      this.#o.db.dropCode(ask.code);
      // The machine that asked stops waiting on that code; if it tries again, it gets a new one.
      this.#pairing.get(ask.keyHash)?.close(CLOSE.unpaired, "pairing cancelled");
      return settle(relayLines.pairAskCancelled(this.#o.adminId));
    }
    // Checked again: the admin may have revoked them since they sent the code.
    if (!this.#o.db.isAllowed(user)) {
      this.#security("pair_refused", { user, reason: "not allowed" });
      return settle(relayLines.notAllowed(this.#o.adminId));
    }
    const r = this.#o.db.redeem(ask.code, user, ask.keyHash);
    // Revoked from another process (`relay revoke`) just now: redeem checks again under its lock.
    if (!r.ok && r.reason === "not allowed") {
      this.#security("pair_refused", { user, reason: "not allowed" });
      return settle(relayLines.notAllowed(this.#o.adminId));
    }
    if (!r.ok) {
      this.#security("pair_refused", { user, reason: `${r.reason} code` });
      return settle(relayLines.badCode, others());
    }
    // The pairing socket is taken now, before anything is awaited: if the machine reconnects while
    // Slack is slow, that new connection is the live one, and this socket mustn't replace it later.
    const ws = this.#pairing.get(r.keyHash);
    this.#pairing.delete(r.keyHash);
    if (ws && ws.readyState === WebSocket.OPEN) this.#pairingDone.get(ws)?.();
    const lost = others();
    await settle(relayLines.pairAskConfirmed);
    // Anyone else who DMed this code: it's used, and the machine isn't theirs now.
    await Promise.all(lost.map((a) => this.#settlePairAsk(a, relayLines.pairAskTakenByOther(this.#o.adminId))));
    await this.#paired(user, r.keyHash, { via: "code", actor: user, replaced: r.replaced, peer, ws, channel: ask.channel });
  }

  /** Replaces a pairing confirmation's text and removes its buttons. */
  async #settlePairAsk(ask: PairAsk, text: string): Promise<void> {
    if (!ask.ts) return;
    this.#kit.shown(`${ask.channel}:${ask.ts}`, []);
    await this.#o.slack
      .call("chat.update", { channel: ask.channel, ts: ask.ts, text, blocks: [{ type: "section", text: { type: "mrkdwn", text } }] })
      .catch((err) => this.#o.log("couldn't update the pairing confirmation", slackErrorCode(err) ?? err));
  }

  /**
   * A key was just paired to `user`, by a confirmed code or an invite. Closes the machine it
   * replaced (if that one is online), audits it with who did it and from where, tells the person
   * when it replaced a machine paired before (online or not), and connects the new worker.
   * `actor`: the person for a code, the invite's issuer for an invite. `channel`: where "Paired" goes.
   */
  async #paired(
    user: string,
    keyHash: string,
    o: { via: "code" | "invite"; actor: string; replaced: boolean; peer?: PeerInfo; ws?: WebSocket; channel: string },
  ): Promise<void> {
    const ip = o.peer?.ip ?? "unknown";
    this.#codePeers.delete(keyHash);
    const old = this.#conns.get(user);
    if (old && old.keyHash !== keyHash) {
      old.closeWhy = "a different machine was paired";
      old.ws.close(CLOSE.revoked, "paired a different machine");
    }
    const detail = [`by ${o.via}`, `from ${ip}`, ...(o.replaced ? ["replaced the machine paired before"] : [])].join("; ");
    this.#o.db.audit("pair", user, o.actor, detail);
    this.#o.log(`paired ${user} by ${o.via}`);
    // Every time, not once a day: each one is a different machine taking over this person's account.
    if (o.replaced) await this.#dm(user, relayLines.machineReplaced({ ip, version: o.peer?.version, at: this.#o.now(), via: o.via }, this.#o.adminId));
    await this.#dm(user, relayLines.paired, o.channel);
    // Not when the same machine has connected again since (a new socket for the same key): that one
    // is live, and this socket, maybe dead on the worker's side, mustn't replace it.
    const live = this.#conns.get(user);
    if (live && live.keyHash === keyHash && live.ws !== o.ws && live.ws.readyState === WebSocket.OPEN) {
      o.ws?.close(1000, "connected again");
      return;
    }
    if (o.ws && o.ws.readyState === WebSocket.OPEN) await this.#connectOwner(o.ws, keyHash, user, o.peer);
  }

  /**
   * Allows someone and DMs them an invite: the one-line install, with a one-use token that pairs
   * their machine as them. They're allowed either way, and can pair with a code. See InviteResult.
   */
  async invite(user: string, actor: string): Promise<InviteResult> {
    const { added, token, paired } = this.#o.db.transaction(() => {
      const added = this.#o.db.allow(user, actor);
      const { token } = this.#o.db.createInvite(user, actor);
      this.#o.db.audit("invite", user, actor);
      return { added, token, paired: this.#o.db.hasKey(user) };
    });
    const status = { alreadyAllowed: !added, paired };
    const text = relayLines.invite({
      token,
      scriptBase: this.#o.invite.scriptBase,
      relayUrl: this.#o.invite.relayUrl,
      skills: this.#o.invite.skills,
      hours: Math.round(INVITE_TTL_MS / 3_600_000),
    });
    try {
      await this.#o.slack.call("chat.postMessage", { channel: user, text });
      return { sent: true, ...status };
    } catch (err) {
      const error = slackErrorCode(err);
      this.#o.log("invite DM failed", error ?? err);
      // The admin sends it themselves: the text (token included) goes back only to whoever asked.
      return { sent: false, ...(error ? { error } : {}), text, ...status };
    }
  }

  async #unpair(m: SlackMessage): Promise<void> {
    const user = m.user!;
    const had = this.#o.db.unpair(user);
    this.#edits.dropOwner(user);
    this.#dropQueued(user);
    if (had) this.#o.db.audit("unpair", user, user);
    const conn = this.#conns.get(user);
    if (conn) {
      conn.closeWhy = "unpaired by its owner";
      conn.ws.close(CLOSE.revoked, "unpaired");
    }
    await this.#reply(m, had ? relayLines.unpaired : relayLines.nothingToUnpair);
  }

  // ---- File proxy -------------------------------------------------------------------------------

  async #onHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://relay");
    try {
      // Liveness: the process answers. Readiness: it can take Slack messages and reach its database.
      if (req.method === "GET" && url.pathname === "/health") return void res.writeHead(200).end("ok");
      if (req.method === "GET" && url.pathname === "/ready") {
        const r = this.readiness();
        return void res.writeHead(r.ready ? 200 : 503, { "Content-Type": "application/json" }).end(JSON.stringify(r));
      }
      if (url.pathname === "/worker") return void res.writeHead(426).end("WebSocket only");
      const key = this.#keyOf(req);
      const owner = key ? this.#o.db.ownerOf(hashKey(key)) : undefined;
      // A worker's own status, for `doctor`: is this key paired, and is a worker on it connected now?
      // Only about the caller's own key; checking doesn't open a socket (that would replace the live one).
      if (req.method === "GET" && url.pathname === "/me") {
        if (!key) return void res.writeHead(401).end("unauthorized");
        const body = owner ? { paired: true, online: this.#conns.has(owner), owner } : { paired: false, online: false };
        return void res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(body));
      }
      if (url.pathname.startsWith("/files/") || url.pathname === "/upload") {
        if (!owner) return void res.writeHead(401).end("unauthorized");
        if (req.method === "GET" && url.pathname.startsWith("/files/")) return await this.#download(owner, decodeURIComponent(url.pathname.slice(7)), res);
        if (req.method === "POST" && url.pathname === "/upload") return await this.#upload(owner, url, req, res);
      }
      res.writeHead(404).end("not found");
    } catch (err) {
      this.#o.log("http error", err);
      if (!res.headersSent) res.writeHead(500).end("error");
      else res.destroy();
    }
  }

  /**
   * Counts a file call for the owner and charges it to their budget, as callFor does for the rest.
   * Over budget: answers 429 `ratelimited` (try again in a second) and returns false.
   */
  #charge(owner: string, method: string, res: ServerResponse): boolean {
    if (this.#budget.take(owner, method)) {
      this.#quota.calledFor(owner);
      return true;
    }
    res.writeHead(429, { "Retry-After": "1" }).end("ratelimited");
    return false;
  }

  /**
   * GET /files/:id — a file shared in a conversation the owner is a member of. A text file is read
   * whole and masked, so it's capped at MAX_FILE (413 past it). Anything else streams from Slack to
   * the worker as it arrives: no cap, and never held whole in memory (ADR 0006).
   */
  async #download(owner: string, id: string, res: ServerResponse): Promise<void> {
    if (!/^F[A-Z0-9]{6,}$/.test(id)) return void res.writeHead(400).end("bad file id");
    if (!this.#charge(owner, "files.info", res)) return;
    const info = await this.#o.slack.call("files.info", { file: id }).catch(() => null);
    const f = info?.file as Record<string, any> | undefined;
    if (!f) return void res.writeHead(404).end("not found");
    const shares = f.shares ?? {};
    const where = new Set<string>([
      ...(f.channels ?? []),
      ...(f.groups ?? []),
      ...(f.ims ?? []),
      ...Object.keys(shares.public ?? {}),
      ...Object.keys(shares.private ?? {}),
    ]);
    let allowed = false;
    let limited = false;
    // A conversation whose members can't be read doesn't count; another one the file is in may.
    // Out of lookups (or Slack's reads paused) and in none known: try again shortly, not "not yours".
    const member = (c: string) =>
      this.isMember(owner, c, false, owner).catch((err) => {
        limited ||= slackErrorCode(err) === "ratelimited";
        return false;
      });
    for (const c of where) if ((allowed = await member(c))) break;
    if (!allowed && limited) return void res.writeHead(429, { "Retry-After": "1" }).end("ratelimited");
    if (!allowed) return void res.writeHead(403).end("not shared with you");
    // A text file is masked whole (see below), so it's the one kind with a cap.
    const text = isTextFile({ name: f.name, mode: f.mode, mimetype: f.mimetype });
    if (text && (f.size ?? 0) > MAX_FILE) return void res.writeHead(413).end("too large");
    const src = String(f.url_private_download ?? f.url_private ?? "");
    // Only ever fetch from Slack's own file host with the bot token.
    let host = "";
    try {
      host = new URL(src).hostname;
    } catch {
      // fall through
    }
    if (host !== "files.slack.com") return void res.writeHead(502).end("unexpected file host");
    // The worker hanging up (or its own timeout) stops the fetch from Slack too.
    const stop = new AbortController();
    res.on("close", () => stop.abort());
    const up = await this.#o.slack.fetchFile(src, stop.signal);
    const type = up.headers.get("content-type") ?? "application/octet-stream";
    if (!up.ok || type.startsWith("text/html")) return void res.writeHead(502).end("couldn't fetch the file");
    // A snippet or text file is masked like message text; images, PDFs and other binary files aren't.
    if (text || isTextFile({ name: f.name, mode: f.mode, mimetype: type })) {
      const raw = Buffer.from(await up.arrayBuffer());
      if (raw.length > MAX_FILE) return void res.writeHead(413).end("too large");
      const body = redactFileBody(raw);
      return void res.writeHead(200, { "Content-Type": type, "Content-Length": body.length }).end(body);
    }
    // fetch hands over a compressed body decompressed but keeps the compressed length: passed on,
    // it would make a cut-off file look whole. Only an uncompressed body's length is the file's.
    const length = up.headers.get("content-encoding") ? null : up.headers.get("content-length");
    res.writeHead(200, { "Content-Type": type, ...(length && /^\d+$/.test(length) ? { "Content-Length": length } : {}) });
    if (!up.body) return void res.end();
    // A failure partway (Slack or the worker dropped) just ends the response: the worker sees a
    // short or broken body and counts the file as not downloaded.
    await pipeline(Readable.fromWeb(up.body as import("node:stream/web").ReadableStream), res).catch(() => res.destroy());
  }

  /** POST /upload?channel=&thread_ts=&filename=&title= — raw bytes, into a conversation the owner is in. */
  async #upload(owner: string, url: URL, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const channel = url.searchParams.get("channel") ?? "";
    const threadTs = url.searchParams.get("thread_ts") || undefined;
    if (!CONVERSATION.test(channel) || (threadTs && !TS.test(threadTs))) return void res.writeHead(400).end("bad channel or thread");
    if (!this.#charge(owner, "files.uploadV2", res)) return;
    // Out of lookups (or Slack's reads paused): try again shortly, as for an upload over budget.
    const member = await this.isMember(owner, channel, false, owner).catch((err) => {
      if (slackErrorCode(err) === "ratelimited") return "ratelimited" as const;
      throw err;
    });
    if (member === "ratelimited") return void res.writeHead(429, { "Retry-After": "1" }).end("ratelimited");
    if (!member) return void res.writeHead(403).end("not_in_channel");
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > MAX_FILE) return void res.writeHead(413).end("too large");
      chunks.push(chunk as Buffer);
    }
    // Personal details are masked on the way out, as in chat.postMessage: in the file's name and
    // title always, and in its contents when they're text (see redactUploadBody), whatever the
    // file is called: the name is the worker's choice, so it can't decide whether masking runs.
    // Masked before anything is cut or cleaned up: cleaning turns an "@" into "_" and would hide an
    // address, and cutting could leave half of one.
    const asked = url.searchParams.get("filename") ?? "file";
    const filename =
      redactFileName(maskSecrets(asked))
        .replace(/[^\w.\- [\]]+/g, "_")
        .slice(0, 120) || "file";
    const title = defuseBroadcasts(redactText(maskSecrets(url.searchParams.get("title") ?? filename))).slice(0, 200);
    const file = redactUploadBody(Buffer.concat(chunks));
    // Files carry the owner's name too, unless the message right above them already does: the
    // owner's own labelled reply or file, posted moments ago in this thread with nobody's message
    // in between (a person's message clears it: see #forgetLabelAbove).
    const place = `${channel}:${threadTs ?? ""}`;
    const last = this.#lastLabel.get(place);
    const covered = ownDm(channel) || (last?.owner === owner && this.#o.now() - last.at < LABEL_COVERS_MS);
    await this.#o.slack.upload({
      channel_id: channel,
      thread_ts: threadTs,
      file,
      filename,
      title,
      ...(covered ? {} : { initial_comment: `_${await this.#label(owner)}_` }),
    });
    // A labelled file is now the labelled post right above the next one.
    if (!covered) this.#lastLabel.set(place, { owner, at: this.#o.now() });
    res.writeHead(200).end("ok");
  }
}
