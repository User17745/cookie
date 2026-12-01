// Token usage for the latest turn of an agent session, read from the agent's own session log.
// T3 only records a context-window snapshot per turn; the session logs have every API call.
//
//   Claude Code: ~/.claude/projects/<cwd>/<session>.jsonl, usage on each assistant message
//   Codex:       ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl, cumulative token_count events
//
// Sessions are found by the request marker (requestMarker in prompt.ts), which every prompt contains.
import { readdirSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { requestMarker } from "./prompt.ts";

export interface TurnUsage {
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  source: "claude-log" | "codex-log";
}

const HOME = os.homedir();

/** Files under `dir` (recursively, to `depth`) modified since `sinceMs`, newest first. */
function recentFiles(dir: string, sinceMs: number, depth: number, ext = ".jsonl"): string[] {
  const out: Array<{ file: string; mtime: number }> = [];
  const walk = (d: string, left: number) => {
    let entries: string[];
    try {
      entries = readdirSync(d);
    } catch {
      return;
    }
    for (const name of entries) {
      const p = path.join(d, name);
      let st;
      try {
        st = statSync(p);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        if (left > 0) walk(p, left - 1);
      } else if (name.endsWith(ext) && st.mtimeMs >= sinceMs) {
        out.push({ file: p, mtime: st.mtimeMs });
      }
    }
  };
  walk(dir, depth);
  return out.sort((a, b) => b.mtime - a.mtime).map((f) => f.file);
}

/**
 * The session the bot started for this request: its *first* user prompt carries the request
 * marker. (Other sessions, e.g. one debugging the bot, may mention the ID later.)
 */
function findSession(dir: string, depth: number, requestId: string, sinceMs: number): string | undefined {
  const marker = requestMarker(requestId);
  for (const f of recentFiles(dir, sinceMs, depth)) {
    try {
      const text = readFileSync(f, "utf8");
      if (!text.includes(marker)) continue;
      if (firstPromptText(text).includes(marker)) return f;
    } catch {
      // unreadable: skip
    }
  }
  return undefined;
}

/** Text of the first user prompt in a Claude Code or Codex session log. */
function firstPromptText(fileText: string): string {
  for (const line of fileText.split("\n")) {
    if (!line) continue;
    let e: Record<string, any>;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    // Claude Code
    if (e.type === "user" && !e.isMeta) {
      const c = e.message?.content;
      if (typeof c === "string") return c;
      if (Array.isArray(c) && !c.some((b) => b?.type === "tool_result")) {
        return c.map((b) => (typeof b?.text === "string" ? b.text : "")).join("\n");
      }
    }
    // Codex
    if (e.type === "event_msg" && e.payload?.type === "user_message") return String(e.payload.message ?? "");
    if (e.type === "response_item" && e.payload?.role === "user") {
      const c = e.payload.content;
      const text = Array.isArray(c) ? c.map((b) => b?.text ?? "").join("\n") : String(c ?? "");
      if (!text.startsWith("<environment_context>") && !text.startsWith("<user_instructions>")) return text;
    }
  }
  return "";
}

function parseLines(file: string): Array<Record<string, any>> {
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .flatMap((l) => {
      try {
        return [JSON.parse(l)];
      } catch {
        return [];
      }
    });
}

/** Usage after the last real user prompt in a Claude Code session log. */
export function claudeTurnUsage(file: string): TurnUsage {
  const lines = parseLines(file);
  const isPrompt = (e: Record<string, any>) => {
    if (e.type !== "user" || e.isMeta) return false;
    const c = e.message?.content;
    if (typeof c === "string") return true;
    return Array.isArray(c) && c.some((b) => b?.type === "text") && !c.some((b) => b?.type === "tool_result");
  };
  let start = 0;
  lines.forEach((e, i) => {
    if (isPrompt(e)) start = i;
  });
  // Claude Code logs one line per content block, repeating the message's usage: keep the last.
  const byId = new Map<string, Record<string, number>>();
  for (const e of lines.slice(start)) {
    if (e.type === "assistant" && e.message?.usage) byId.set(e.message.id ?? `${byId.size}`, e.message.usage);
  }
  const u = { inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, reasoningTokens: 0 };
  for (const x of byId.values()) {
    u.inputTokens += x.input_tokens ?? 0;
    u.cacheReadTokens += x.cache_read_input_tokens ?? 0;
    u.cacheWriteTokens += x.cache_creation_input_tokens ?? 0;
    u.outputTokens += x.output_tokens ?? 0;
    u.reasoningTokens += (x as any).output_tokens_details?.thinking_tokens ?? 0;
  }
  return { ...u, source: "claude-log" };
}

/** Usage for the last turn of a Codex rollout log (difference of cumulative totals). */
export function codexTurnUsage(file: string): TurnUsage {
  type Totals = {
    input_tokens?: number;
    cached_input_tokens?: number;
    cache_write_input_tokens?: number;
    output_tokens?: number;
    reasoning_output_tokens?: number;
  };
  let last: Totals = {};
  let base: Totals = {};
  for (const e of parseLines(file)) {
    if (e.type === "turn_context") base = last;
    const total = e.type === "event_msg" && e.payload?.type === "token_count" ? e.payload?.info?.total_token_usage : undefined;
    if (total) last = total;
  }
  const d = (k: keyof Totals) => Math.max(0, (last[k] ?? 0) - (base[k] ?? 0));
  const cached = d("cached_input_tokens");
  return {
    // Codex counts cached tokens inside input_tokens; report them separately like Claude does.
    inputTokens: Math.max(0, d("input_tokens") - cached),
    cacheReadTokens: cached,
    cacheWriteTokens: d("cache_write_input_tokens"),
    outputTokens: d("output_tokens"),
    reasoningTokens: d("reasoning_output_tokens"),
    source: "codex-log",
  };
}

/** Finds the session for this request and returns the latest turn's usage, if it can. */
export function latestTurnUsage(provider: string | undefined, requestId: string, sinceMs: number, home = HOME): TurnUsage | null {
  try {
    if (provider === "codex") {
      const f = findSession(path.join(home, ".codex", "sessions"), 3, requestId, sinceMs);
      return f ? codexTurnUsage(f) : null;
    }
    if (provider === "claudeAgent") {
      const f = findSession(path.join(home, ".claude", "projects"), 1, requestId, sinceMs);
      return f ? claudeTurnUsage(f) : null;
    }
  } catch {
    // Usage is best-effort; never fail a reply over it.
  }
  return null;
}
