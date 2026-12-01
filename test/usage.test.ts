import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { mkdirSync } from "node:fs";
import { claudeTurnUsage, codexTurnUsage, latestTurnUsage } from "../src/agent/usage.ts";
import { buildInitialPrompt } from "../src/agent/prompt.ts";

const dir = mkdtempSync(path.join(os.tmpdir(), "cookie-usage-"));
const write = (name: string, lines: object[]) => {
  const f = path.join(dir, name);
  writeFileSync(f, lines.map((l) => JSON.stringify(l)).join("\n"));
  return f;
};

describe("session log usage", () => {
  it("sums Claude Code usage after the last prompt, counting each message once", () => {
    const f = write("claude.jsonl", [
      { type: "user", message: { content: "first prompt" } },
      { type: "assistant", message: { id: "m0", usage: { input_tokens: 999, output_tokens: 999 } } },
      { type: "user", message: { content: [{ type: "text", text: "follow-up" }] } },
      {
        type: "assistant",
        message: { id: "m1", usage: { input_tokens: 10, cache_read_input_tokens: 500, cache_creation_input_tokens: 50, output_tokens: 20 } },
      },
      {
        type: "assistant",
        message: { id: "m1", usage: { input_tokens: 10, cache_read_input_tokens: 500, cache_creation_input_tokens: 50, output_tokens: 20 } },
      },
      { type: "user", message: { content: [{ type: "tool_result", content: "ok" }] } },
      { type: "assistant", message: { id: "m2", usage: { input_tokens: 5, cache_read_input_tokens: 600, cache_creation_input_tokens: 0, output_tokens: 30 } } },
    ]);
    expect(claudeTurnUsage(f)).toEqual({
      inputTokens: 15,
      cacheReadTokens: 1100,
      cacheWriteTokens: 50,
      outputTokens: 50,
      reasoningTokens: 0,
      source: "claude-log",
    });
  });

  it("diffs Codex cumulative totals for the last turn", () => {
    const tc = (input: number, cached: number, output: number) => ({
      type: "event_msg",
      payload: {
        type: "token_count",
        info: { total_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output, reasoning_output_tokens: 0 } },
      },
    });
    const f = write("codex.jsonl", [{ type: "turn_context" }, tc(1000, 0, 50), { type: "turn_context" }, tc(3000, 1500, 90)]);
    expect(codexTurnUsage(f)).toEqual({
      inputTokens: 500,
      cacheReadTokens: 1500,
      cacheWriteTokens: 0,
      outputTokens: 40,
      reasoningTokens: 0,
      source: "codex-log",
    });
  });

  it("finds the session a real Slacko prompt started, and not one that only mentions the request", () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "slacko-home-"));
    const proj = path.join(home, ".claude", "projects", "-work");
    mkdirSync(proj, { recursive: true });
    const prompt = buildInitialPrompt({
      requestId: "mwx-abc123",
      ownerId: "U1",
      ownerName: "Priya",
      channelKind: "dm",
      outputsDir: "/tmp/o",
      messages: ["hi"],
    });
    const assistant = (id: string, out: number) => ({ type: "assistant", message: { id, usage: { input_tokens: 1, output_tokens: out } } });
    writeFileSync(
      path.join(proj, "other.jsonl"),
      [{ type: "user", message: { content: "debugging" } }, { type: "user", message: { content: prompt } }, assistant("x", 999)]
        .map((l) => JSON.stringify(l))
        .join("\n"),
    );
    writeFileSync(path.join(proj, "real.jsonl"), [{ type: "user", message: { content: prompt } }, assistant("a", 42)].map((l) => JSON.stringify(l)).join("\n"));
    expect(latestTurnUsage("claudeAgent", "mwx-abc123", 0, home)).toMatchObject({ outputTokens: 42, source: "claude-log" });
    expect(latestTurnUsage("claudeAgent", "mwx-nope", 0, home)).toBeNull();
  });
});
