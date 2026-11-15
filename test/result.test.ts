import { describe, expect, it } from "vitest";
import { parseAgentReply } from "../src/agent/result.ts";
import { buildFollowUpPrompt, buildInitialPrompt, type PromptContext } from "../src/agent/prompt.ts";

describe("parseAgentReply", () => {
  it("splits the reply from the result block", () => {
    const text = [
      "Done! The CTA is now neon green.",
      "",
      "```json cookie-result",
      '{"status":"done","prUrl":"https://github.com/o/r/pull/1","tests":{"passed":12,"failed":0},',
      '"media":[{"kind":"after","path":"/tmp/a.png"}]}',
      "```",
    ].join("\n");
    const { reply, result } = parseAgentReply(text);
    expect(reply).toBe("Done! The CTA is now neon green.");
    expect(result).toMatchObject({ status: "done", prUrl: "https://github.com/o/r/pull/1", tests: { passed: 12 } });
    expect(result?.media).toEqual([{ kind: "after", path: "/tmp/a.png" }]);
  });

  it("uses the last block when there are several", () => {
    const text = '```json cookie-result\n{"status":"failed"}\n```\nretrying\n```json cookie-result\n{"status":"done"}\n```';
    expect(parseAgentReply(text).result?.status).toBe("done");
  });

  it("returns the whole text and no result when the block is missing or broken", () => {
    expect(parseAgentReply("just an answer")).toEqual({ reply: "just an answer", result: null });
    expect(parseAgentReply("hi\n```json cookie-result\n{oops\n```").result).toBeNull();
  });

  it("defaults unknown statuses to answered", () => {
    expect(parseAgentReply('```json cookie-result\n{"status":"weird"}\n```').result?.status).toBe("answered");
  });
});

describe("prompts", () => {
  const ctx: PromptContext = {
    botName: "Cookie",
    requestId: "r1",
    requesterId: "U1",
    requesterName: "Priya",
    adminSlackId: "UADMIN",
    channelKind: "channel",
    channelName: "marketing",
    permalink: "https://slack/p1",
    outputsDir: "/w/runs/r1",
    messages: ["change the tagline", "and make it green"],
  };

  it("includes the mode, requester, outputs folder, messages and result format", () => {
    const p = buildInitialPrompt(ctx, "# Cookie mode\nrules");
    expect(p).toContain("# Cookie mode");
    expect(p).toContain("Priya (Slack ID U1) in #marketing");
    expect(p).toContain("NOT the requester");
    expect(p).toContain("/w/runs/r1");
    expect(p).toContain("> change the tagline");
    expect(p).toContain("```json cookie-result");
  });

  it("marks the owner as requester when they are", () => {
    expect(buildInitialPrompt({ ...ctx, requesterId: "UADMIN" }, "m")).toContain("is the requester");
  });

  it("builds a short follow-up prompt", () => {
    const p = buildFollowUpPrompt({ ...ctx, messages: ["make it bigger"] });
    expect(p).toContain("Follow-up from Priya");
    expect(p).toContain("> make it bigger");
    expect(p).not.toContain("# Cookie mode");
  });
});
