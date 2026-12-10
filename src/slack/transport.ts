// The seam between a worker and Slack. A worker only ever talks to Slack through a transport:
// RelayClient (src/worker/relay-client.ts), which sends each call to the relay to be checked and
// made there. It understands one addition to Slack's API: `footer` on chat.postMessage /
// chat.update, shown as small grey text under the message. Tests use fakes of the same interface.
import type { SlackFileRef } from "../shared/protocol.ts";

export interface SlackTransport {
  /** A Slack Web API call. Rejects with the Slack error code (e.g. "not_in_channel"). */
  call(method: string, args: Record<string, unknown>): Promise<any>;
  /** Downloads a Slack file to `dest`. False when it couldn't; "too_large" when the relay refused its size. */
  download(file: SlackFileRef, dest: string): Promise<boolean | "too_large">;
  upload(channel: string, threadTs: string, files: Array<{ path: string; title: string }>): Promise<void>;
}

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
 * once. The relay has one client for reads and one for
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
