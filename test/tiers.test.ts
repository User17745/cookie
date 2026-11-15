import { describe, expect, it } from "vitest";
import { classifyTier, higherTier, parseTierModel } from "../src/agent/tiers.ts";

describe("classifyTier", () => {
  it.each([
    ["Yo cook", "chat"],
    ["Hey cookio", "chat"],
    ["there?", "chat"],
    ["thanks!", "chat"],
    ["<@UBOT> hi", "chat"],
    ["good morning cookie", "chat"],
  ])("chat: %s", (text, tier) => expect(classifyTier(text)).toBe(tier));

  it.each([
    ["what does DPDP stand for?", "answer"],
    ["can you explain what a KRA is in simple words", "answer"],
    ["what did you mean by base branch earlier?", "answer"],
  ])("answer: %s", (text, tier) => expect(classifyTier(text)).toBe(tier));

  it.each([
    ["Which repo has the WealthLens campaign site, and what's its base branch?", "agentic"],
    ["Cookie, on bcl-campaign: what's on the landing page hero and which file controls it?", "agentic"],
    ["how many users signed up yesterday?", "agentic"],
    ["any new errors in sentry today?", "agentic"],
    ["summarize the open jira tickets for RTR", "agentic"],
  ])("agentic: %s", (text, tier) => expect(classifyTier(text)).toBe(tier));

  it.each([
    ["change the hero tagline to 'Retire on your terms'", "code"],
    ["make the CTA neon green", "code"],
    ["fix the broken signup button on mobile", "code"],
    ["open a PR for that", "code"],
    ["Cookie, on bcl-campaign update the form title to FY 2025-26", "code"],
  ])("code: %s", (text, tier) => expect(classifyTier(text)).toBe(tier));
});

describe("tier helpers", () => {
  it("compares tiers", () => {
    expect(higherTier("chat", "code")).toBe("code");
    expect(higherTier("agentic", "answer")).toBe("agentic");
  });

  it("parses tier model settings and rejects max", () => {
    expect(parseTierModel("codex/gpt-6-luna/low")).toEqual({ provider: "codex", model: "gpt-6-luna", effort: "low" });
    expect(parseTierModel("claudeAgent/claude-opus-5-5")).toEqual({
      provider: "claudeAgent",
      model: "claude-opus-5-5",
      effort: undefined,
    });
    expect(() => parseTierModel("claudeAgent/claude-opus-5-5/max")).toThrow(/no max/);
    expect(() => parseTierModel("opus")).toThrow();
  });
});
