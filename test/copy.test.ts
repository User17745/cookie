import { describe, expect, it } from "vitest";
import { SIGNATURE_REACTION, STEP_CHARS, addStep, clipStep, pickOpening, reactionDelayMs, renderTimeline, TIMELINE_DONE_LABEL } from "../src/copy/lines.ts";
import { classifyFailure, failureMessage } from "../src/copy/failures.ts";
import { brand } from "../src/brand.ts";

describe("pickOpening", () => {
  it("treats a short thanks as no-run with the bot's own reaction", () => {
    expect(pickOpening("thanks!")).toEqual({ reaction: SIGNATURE_REACTION, run: false });
    expect(pickOpening("Thank you so much")).toMatchObject({ run: false });
  });

  it("does not treat a long message that starts with thanks as no-run", () => {
    expect(pickOpening("thanks, now also change the hero image on the pricing page please").run).toBe(true);
  });

  it("picks a reaction that fits, at random within its kind", () => {
    const first = () => 0;
    const last = () => 0.999;
    expect(pickOpening("the signup form is broken", first).reaction).toBe("beetle");
    expect(pickOpening("the signup form is broken", last).reaction).toBe("hammer_and_wrench");
    expect(pickOpening("urgent: fix the banner", first).reaction).toBe("rotating_light");
    expect(pickOpening("how many users signed up yesterday?", first).reaction).toBe("thinking_face");
    expect(pickOpening("improve the lighthouse score", first).reaction).toBe("zap");
    expect(pickOpening("ship it to dev", first).reaction).toBe("rocket");
    expect(pickOpening("update the FAQ section", first)).toEqual({ reaction: "eyes", run: true });
    expect(pickOpening("update the FAQ section", last).reaction).toBe("handshake");
  });

  it("gives praise the bot's own emoji, runs it when there's also a request, and spots complaints", () => {
    expect(pickOpening("great job!")).toEqual({ reaction: SIGNATURE_REACTION, run: false });
    expect(pickOpening("well done 🙌")).toEqual({ reaction: SIGNATURE_REACTION, run: false });
    expect(pickOpening("nice work, can you also add a test for it?")).toEqual({ reaction: SIGNATURE_REACTION, run: true });
    expect(pickOpening("the score is not great, fix it").reaction).not.toBe(SIGNATURE_REACTION);
    expect(pickOpening("that isn't perfect yet").run).toBe(true);
  });

  it("waits 1 to 2 s before reacting", () => {
    expect(reactionDelayMs(() => 0)).toBe(1000);
    expect(reactionDelayMs(() => 0.999)).toBe(1999);
  });
});

describe("status timeline", () => {
  it("adds new steps and merges rewordings or extensions of the last one", () => {
    let items = addStep([], "Reading the page.");
    items = addStep(items, "reading the page");
    expect(items).toEqual(["Reading the page."]);
    items = addStep(items, "Reading the page and its styles.");
    expect(items).toEqual(["Reading the page and its styles."]);
    items = addStep(items, "Building.");
    expect(items).toEqual(["Reading the page and its styles.", "Building."]);
  });

  it("puts the current step first, then finished steps newest first, and caps long runs", () => {
    expect(renderTimeline(["One"], 2)).toBe("⏳ _One_ (2 min)");
    expect(renderTimeline(["One", "Two"])).toBe(`⏳ _Two_\n${TIMELINE_DONE_LABEL}\n✅ One`);
    const many = ["s1", "s2", "s3", "s4", "s5", "s6", "s7", "s8"];
    expect(renderTimeline(many, 9).split("\n")).toEqual([
      "⏳ _s8_ (9 min)",
      TIMELINE_DONE_LABEL,
      "✅ s7",
      "✅ s6",
      "✅ s5",
      "✅ s4",
      "✅ s3",
      "_…2 earlier steps_",
    ]);
    expect(renderTimeline(["s1", "s2", "s3", "s4", "s5", "s6", "s7"]).split("\n").at(-1)).toBe("_…1 earlier step_");
    expect(renderTimeline(["One", "Two"], 5, "⏳ Tidying up")).toBe(`⏳ Tidying up\n${TIMELINE_DONE_LABEL}\n✅ Two\n✅ One`);
  });
});

describe("clipStep", () => {
  it("leaves a note within the limit alone", () => {
    const note = "x".repeat(STEP_CHARS);
    expect(clipStep(note)).toBe(note);
    expect(clipStep("Reading the page.")).toBe("Reading the page.");
  });

  it("cuts a long note at a word, never mid-word, and marks the cut", () => {
    const out = clipStep("since throwing would block the deploy ".repeat(12));
    expect(out.length).toBeLessThanOrEqual(STEP_CHARS);
    expect(out.endsWith("…")).toBe(true);
    // Every word before the "…" is whole.
    for (const w of out.slice(0, -1).split(" ")) expect(["since", "throwing", "would", "block", "the", "deploy"]).toContain(w);
  });

  it("drops trailing punctuation before the …", () => {
    expect(clipStep("aaaa bbbb, cccc", 12)).toBe("aaaa bbbb…");
  });

  it("hard-cuts when there's no space to cut at, e.g. one long URL", () => {
    const out = clipStep(`see https://example.com/${"a".repeat(400)}`);
    expect(out).toHaveLength(STEP_CHARS);
    expect(out.endsWith("a…")).toBe(true);
  });
});

describe("failures", () => {
  it.each([
    ["Error: rate limit exceeded (429)", "quota"],
    ["You've reached your usage limit", "quota"],
    ["401 Unauthorized", "auth"],
    ["connect ECONNREFUSED 127.0.0.1:3773", "network"],
    ["spawn /x/t3 ENOENT", "network"],
    ["request timed out", "timeout"],
    ["something odd", "unknown"],
  ])("%s → %s", (detail, kind) => {
    expect(classifyFailure(detail)).toBe(kind);
  });

  it.each(["quota", "auth", "network", "timeout", "restart", "agent", "unknown"] as const)(
    "%s speaks to the owner, with no cookie jokes or admin pings",
    (kind) => {
      const m = failureMessage(kind);
      expect(m.startsWith("⚠️ ")).toBe(true);
      // The @-tag is the bot's real handle (which may be "cookie"); the words around it must stay plain.
      expect(m).toContain(`@${brand.handle} retry`);
      expect(m.replaceAll(`@${brand.handle}`, "")).not.toMatch(/cookie|oven|bak|pinged|admin/i);
    },
  );
});
