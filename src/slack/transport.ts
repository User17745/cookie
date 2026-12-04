// The seam between a worker and Slack. A worker only ever talks to Slack through a transport:
// - standalone: BoltTransport, the worker's own Slack app;
// - relay mode: RelayClient (src/worker/relay-client.ts), which sends each call to the relay to be
//   checked and made there.
// Both understand the same calls, including one addition to Slack's API: `footer` on
// chat.postMessage / chat.update, shown as small grey text under the message.
import { createReadStream, writeFileSync } from "node:fs";
import path from "node:path";
import type { App } from "@slack/bolt";
import type { SlackFileRef } from "../shared/protocol.ts";
import { defuseBroadcasts, withFooter } from "./blocks.ts";
import { brand } from "../brand.ts";

export interface SlackTransport {
  /** A Slack Web API call. Rejects with the Slack error code (e.g. "not_in_channel"). */
  call(method: string, args: Record<string, unknown>): Promise<any>;
  /** Downloads a Slack file to `dest`. Returns false when it couldn't. */
  download(file: SlackFileRef, dest: string): Promise<boolean>;
  upload(channel: string, threadTs: string, files: Array<{ path: string; title: string }>): Promise<void>;
}

type WebClient = App["client"];
const MAX_DOWNLOAD = 50 * 1024 * 1024;

/** Slack's error code from a Web API error, if it has one. */
export function slackErrorCode(err: unknown): string | undefined {
  return (err as { data?: { error?: string } })?.data?.error;
}

const RETRYABLE = new Set(["relay_disconnected", "relay_timeout", "ratelimited", "internal_error", "fatal_error", "service_unavailable", "request_timeout"]);

/**
 * A Slack call that may work if tried again later (the relay is offline, a rate limit, the network),
 * as opposed to a refusal that won't change (an archived channel, a deleted thread).
 */
export function retryable(err: unknown): boolean {
  const code = (err as { code?: string })?.code;
  if (code === "slack_webapi_rate_limited_error" || code === "slack_webapi_request_error") return true;
  return RETRYABLE.has(slackErrorCode(err) ?? "");
}

/** The Web API method from a Slack API URL ("https://slack.com/api/chat.update" → "chat.update"). */
function methodOfUrl(url: string | undefined): string {
  return (url ?? "").split("/").pop() || "a call";
}

/**
 * Logs when Slack rate-limits the app, and when the wait ends. On a 429 Slack's client pauses its
 * whole request queue for the wait Slack asked for, so every call through that client stops at
 * once. In the worker that's every Slack call. The relay has one client for reads and one for
 * posts, and names which one in `scope` ("reads" or "posts"). Without these lines a long wait looks
 * exactly like a broken bot. A 429 during a wait extends it; the end is logged once, when the last
 * wait runs out. `onLimit` gets each 429's method and wait (only the method is read from the
 * request: its body carries the message text).
 */
export function logRateLimits(
  client: { on(event: "rate_limited", fn: (retrySec: number, req: { url?: string }) => void): unknown },
  log: (msg: string) => void,
  now: () => number = Date.now,
  opts: { scope?: string; onLimit?: (method: string, retrySec: number) => void } = {},
): void {
  const waiting = opts.scope ? `the relay's ${opts.scope} wait` : "every Slack call waits";
  const again = opts.scope
    ? `The relay's ${opts.scope} are going through again after the rate limit`
    : "Slack calls are going through again after the rate limit";
  let until = 0;
  let timer: NodeJS.Timeout | null = null;
  client.on("rate_limited", (retrySec, req) => {
    const method = methodOfUrl(req.url);
    opts.onLimit?.(method, retrySec);
    log(`Slack rate-limited ${method}: ${waiting} ${retrySec} s`);
    const end = now() + retrySec * 1000;
    if (end <= until) return;
    until = end;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      log(again);
    }, end - now());
    timer.unref();
  });
}

export class BoltTransport implements SlackTransport {
  readonly #client: WebClient;
  /** Name/icon on messages. Needs chat:write.customize; dropped if Slack refuses it. */
  #persona: { username?: string; icon_url?: string } | null;

  constructor(client: WebClient, persona: { username?: string; iconUrl?: string } = {}) {
    this.#client = client;
    this.#persona = persona.username || persona.iconUrl ? { username: persona.username, icon_url: persona.iconUrl } : null;
  }

  async call(method: string, args: Record<string, unknown>): Promise<any> {
    if (method === "chat.postMessage" || method === "chat.update") return this.#post(method, args);
    return this.#client.apiCall(method, args);
  }

  async #post(method: string, args: Record<string, unknown>) {
    const { footer, ...rest } = args;
    // An @here or @channel the agent copied from somewhere doesn't ping the whole channel.
    if (typeof rest.text === "string") rest.text = defuseBroadcasts(rest.text);
    const base = {
      ...rest,
      ...(method === "chat.postMessage" ? { unfurl_links: false } : {}),
      ...(typeof footer === "string" && footer ? { blocks: withFooter(String(rest.text ?? ""), defuseBroadcasts(footer)) } : {}),
    };
    if (this.#persona && method === "chat.postMessage") {
      try {
        return await this.#client.apiCall(method, { ...base, ...this.#persona });
      } catch (err) {
        const code = slackErrorCode(err);
        if (code !== "missing_scope" && code !== "not_allowed_token_type") throw err;
        console.warn(`${brand.tag} custom name/icon needs the chat:write.customize scope; posting as the bot user`);
        this.#persona = null;
      }
    }
    return this.#client.apiCall(method, base);
  }

  async download(file: SlackFileRef, dest: string): Promise<boolean> {
    const token = this.#client.token;
    if (!token) return false;
    let url = file.url_private_download ?? file.url_private;
    if (!url) {
      const info = (await this.#client.files.info({ file: file.id }).catch(() => null)) as { file?: SlackFileRef } | null;
      url = info?.file?.url_private_download ?? info?.file?.url_private;
    }
    if (!url) return false;
    // A stalled connection would otherwise hang the whole request silently.
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(60_000) });
    const type = res.headers.get("content-type") ?? "";
    // Without files:read, Slack answers with its HTML login page instead of the file.
    if (!res.ok || type.startsWith("text/html")) return false;
    const body = Buffer.from(await res.arrayBuffer());
    if (body.length > MAX_DOWNLOAD) return false;
    writeFileSync(dest, body);
    return true;
  }

  async upload(channel: string, threadTs: string, files: Array<{ path: string; title: string }>) {
    await this.#client.files.uploadV2({
      channel_id: channel,
      thread_ts: threadTs,
      file_uploads: files.map((f) => ({ file: createReadStream(f.path), filename: path.basename(f.path), title: f.title })),
    });
  }
}
