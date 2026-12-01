import { describe, expect, it } from "vitest";
import { parseAgentReply } from "../src/agent/result.ts";
import { buildFollowUpPrompt, buildInitialPrompt, channelKindOf, type PromptContext } from "../src/agent/prompt.ts";
import { chunkText, withFooter } from "../src/slack/blocks.ts";

describe("parseAgentReply", () => {
  it("splits the reply from the result block", () => {
    const text = [
      "Done! The CTA is now neon green.",
      "",
      "```json reply-result",
      '{"status":"done","prUrl":"https://github.com/o/r/pull/1","tests":{"passed":12,"failed":0},',
      '"media":[{"kind":"after","path":"/tmp/a.png"}],"delivery":"thread","draft":true}',
      "```",
    ].join("\n");
    const { reply, result } = parseAgentReply(text);
    expect(reply).toBe("Done! The CTA is now neon green.");
    expect(result).toMatchObject({ status: "done", prUrl: "https://github.com/o/r/pull/1", tests: { passed: 12 }, delivery: "thread", draft: true });
    expect(result?.media).toEqual([{ kind: "after", path: "/tmp/a.png" }]);
  });

  it("still reads the block under its old name (cookie-result), from agent threads that loaded the skill before the rename", () => {
    const { reply, result } = parseAgentReply('Done.\n\n```json cookie-result\n{"status":"done"}\n```');
    expect(reply).toBe("Done.");
    expect(result?.status).toBe("done");
  });

  it("uses the last block when there are several", () => {
    const text = '```json reply-result\n{"status":"failed"}\n```\nretrying\n```json reply-result\n{"status":"done"}\n```';
    expect(parseAgentReply(text).result?.status).toBe("done");
  });

  it("returns the whole text and no result when the block is missing or broken", () => {
    expect(parseAgentReply("just an answer")).toEqual({ reply: "just an answer", result: null });
    expect(parseAgentReply("hi\n```json reply-result\n{oops\n```").result).toBeNull();
  });

  it("defaults unknown statuses (including Cookie's old escalate) to answered", () => {
    expect(parseAgentReply('```json reply-result\n{"status":"weird"}\n```').result?.status).toBe("answered");
    expect(parseAgentReply('```json reply-result\n{"status":"escalate","escalateTo":"code"}\n```').result?.status).toBe("answered");
  });
});

describe("prompts", () => {
  const ctx: PromptContext = {
    requestId: "r1",
    ownerId: "U1",
    ownerName: "Priya",
    channelKind: "channel",
    channelName: "marketing",
    permalink: "https://slack/p1",
    outputsDir: "/w/runs/r1",
    messages: ["change the tagline", "and make it green"],
    transcript: [{ who: "Bhanu (U2)", text: "[10:01] the tagline reads oddly" }],
    attachments: ["/w/inbox/x/F1-shot.png"],
  };

  it("is exactly the design's fixed prompt", () => {
    expect(buildInitialPrompt(ctx)).toBe(
      [
        "Here's my slack chat transcript:",
        "Bhanu (U2): [10:01] the tagline reads oddly",
        "",
        "For you:",
        "change the tagline",
        "",
        "and make it green",
        "",
        "Attached files:",
        "- /w/inbox/x/F1-shot.png",
        "",
        "Request: r1 · In: #marketing",
        "Slack thread: https://slack/p1 · Outputs folder: /w/runs/r1",
        "",
        "Use the 'slack-reply' skill to come up with the final response.",
        "Tables: write a Markdown table (| a | b |). Slack shows it as a real table; spaced code blocks drift on phones.",
      ].join("\n"),
    );
  });

  it("keeps the latest messages whole (a long message, then a bare tag) and clips older ones", () => {
    const long = `"Data dumps: masked ones."\n - Ya, use rtr-query.\n${"detail ".repeat(3000)}END`;
    const old = Array.from({ length: 6 }, (_, i) => ({ who: "Bhanu (U2)", text: `old ${i} ${"x".repeat(600)}` }));
    const p = buildInitialPrompt({ ...ctx, transcript: [...old, { who: "Priya (U1)", text: long }] });
    expect(p).toContain(long); // no length cap on the latest messages
    // The cut is spelled out, so it can't be mistaken for someone's own trailing "…".
    expect(p).toContain("old 0 " + "x".repeat(494) + " [cut here: 106 more characters not shown]");
    expect(p).toContain("old 5 " + "x".repeat(600) + "\n");
    expect(p).not.toContain("…");
  });

  it("says when there's no earlier conversation, and names DMs", () => {
    const p = buildInitialPrompt({ ...ctx, transcript: [], attachments: [], channelKind: "dm" });
    expect(p).toContain("Here's my slack chat transcript:\n(no earlier messages)");
    expect(p).toContain("Request: r1 · In: DM");
    expect(p).not.toContain("U1");
    expect(p).not.toContain("Attached files");
  });

  it("doesn't call unreadable or cut-short history an empty conversation", () => {
    const unread = buildInitialPrompt({ ...ctx, transcript: [], history: "unavailable" });
    expect(unread).toContain("Here's my slack chat transcript:\n(I couldn't load the earlier messages from Slack. If they matter, ask me.)");
    expect(unread).not.toContain("(no earlier messages)");
    const cut = buildInitialPrompt({ ...ctx, transcript: [{ who: "Priya (U1)", text: "latest" }], history: "partial" });
    expect(cut).toContain(
      "Here's my slack chat transcript:\n(Only the latest messages are here; there are earlier ones. If they matter, ask me.)\nPriya (U1): latest",
    );
  });

  it("builds a follow-up with only the new messages and what others posted since", () => {
    const p = buildFollowUpPrompt({ ...ctx, messages: ["make it bigger"], attachments: [], transcript: [{ who: "Bhanu (U2)", text: "looks small" }] });
    expect(p.startsWith("Posted in the Slack thread since your last reply:\nBhanu (U2): looks small")).toBe(true);
    expect(p).toContain("For you (follow-up in the same Slack thread):\nmake it bigger");
    expect(p).toContain("Use the 'slack-reply' skill");
    expect(p).not.toContain("Here's my slack chat transcript");
  });

  it("maps Slack channel types", () => {
    expect([channelKindOf("im"), channelKindOf("mpim"), channelKindOf("group"), channelKindOf("channel")]).toEqual([
      "dm",
      "group_dm",
      "private_channel",
      "channel",
    ]);
  });
});

describe("Slack blocks", () => {
  it("keeps short text in one block and puts the footer in a context block", () => {
    const blocks = withFooter("hello", "model · link") as Array<{ type: string }>;
    expect(blocks.map((b) => b.type)).toEqual(["section", "context"]);
  });

  it("splits long text under the section limit at paragraph breaks", () => {
    const para = "x".repeat(1500);
    const chunks = chunkText([para, para, para].join("\n\n"));
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((c) => c.length <= 2900)).toBe(true);
    expect(chunks.join("").replace(/\s/g, "").length).toBe(4500);
  });

  it("closes and reopens a code block split across sections, keeping its indentation", () => {
    const code = Array.from({ length: 200 }, (_, i) => `  const line${i} = ${i};`);
    const chunks = chunkText(`Here is the fix:\n\n\`\`\`ts\n${code.join("\n")}\n\`\`\`\n\nThat's it.`);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((c) => c.length <= 2900)).toBe(true);
    // Every section has balanced fences, and every one after the first reopens the same block.
    for (const c of chunks) expect((c.match(/```/g) ?? []).length % 2).toBe(0);
    for (const c of chunks.slice(1, -1)) expect(c.startsWith("```ts\n  const")).toBe(true);
    // No code line is lost or loses its indentation.
    const lines = chunks
      .join("\n")
      .split("\n")
      .filter((l) => l.includes("const line"));
    expect(lines).toEqual(code);
    expect(chunks.at(-1)!.endsWith("That's it.")).toBe(true);
  });

  it("always finishes on code with one long unbroken line, an opener with a space, or a huge opener", { timeout: 2000 }, () => {
    const inputs = [
      "```ts\n  " + "x".repeat(4000) + "\n```", // a space, then nothing to break at
      "``` ts\n" + "y".repeat(4000) + "\n```", // a space inside the opener line
    ];
    // An opener line longer than a whole section can't stay whole: it just has to finish and fit.
    expect(chunkText("```" + "z".repeat(3000) + "\n" + "w ".repeat(2000) + "\n```").every((c) => c.length <= 2900)).toBe(true);
    // Random mixes of fences, spaces, newlines and long runs.
    let seed = 7;
    const rnd = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
    const bits = ["\n```\n", "\n```ts\n", "\n``` js\n", "\n", " ", "\n\n", "a".repeat(700), "b", "  indented"];
    for (let n = 0; n < 200; n++) inputs.push(Array.from({ length: 40 }, () => bits[Math.floor(rnd() * bits.length)]).join(""));
    for (const input of inputs) {
      const chunks = chunkText(input);
      expect(chunks.every((c) => c.length <= 2900)).toBe(true);
      // Nothing but whitespace and fence lines is added or lost.
      const content = (s: string) =>
        s
          .split("\n")
          .filter((l) => !/^\s*```/.test(l))
          .join("")
          .replace(/\s/g, "");
      expect(content(chunks.join("\n"))).toBe(content(input));
    }
  });

  it("splits text without code blocks as before", () => {
    const words = Array.from({ length: 1200 }, (_, i) => `word${i}`).join(" ");
    const chunks = chunkText(words);
    expect(chunks.every((c) => c.length <= 2900 && !c.includes("```"))).toBe(true);
    expect(chunks.join(" ")).toBe(words);
  });

  it("reads a private-value ask", () => {
    const { result } = parseAgentReply('Need a key.\n\n```json reply-result\n{"status":"needs_input","secret":{"label":"Stripe test key"}}\n```');
    expect(result).toMatchObject({ status: "needs_input", secret: { label: "Stripe test key" } });
    expect(parseAgentReply('x\n```json reply-result\n{"status":"needs_input","secret":{"label":""}}\n```').result!.secret).toBeUndefined();
  });
});
