import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { claudeTurnUsage, codexTurnUsage } from "../src/agent/usage.ts";
import { classifyTierWithReason } from "../src/agent/tiers.ts";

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
      { type: "assistant", message: { id: "m1", usage: { input_tokens: 10, cache_read_input_tokens: 500, cache_creation_input_tokens: 50, output_tokens: 20 } } },
      { type: "assistant", message: { id: "m1", usage: { input_tokens: 10, cache_read_input_tokens: 500, cache_creation_input_tokens: 50, output_tokens: 20 } } },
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
      payload: { type: "token_count", info: { total_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output, reasoning_output_tokens: 0 } } },
    });
    const f = write("codex.jsonl", [
      { type: "turn_context" },
      tc(1000, 0, 50),
      { type: "turn_context" },
      tc(3000, 1500, 90),
    ]);
    expect(codexTurnUsage(f)).toEqual({
      inputTokens: 500,
      cacheReadTokens: 1500,
      cacheWriteTokens: 0,
      outputTokens: 40,
      reasoningTokens: 0,
      source: "codex-log",
    });
  });
});

describe("classifier reasons", () => {
  it("explains the tier it picked", () => {
    expect(classifyTierWithReason("make the CTA neon green")).toEqual({ tier: "code", reason: 'classifier: change "make" + "cta"' });
    expect(classifyTierWithReason("this looks off", true)).toEqual({ tier: "agentic", reason: "classifier: has attachments" });
    expect(classifyTierWithReason("yo cook").tier).toBe("chat");
  });
});
