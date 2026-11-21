import { describe, expect, it } from "vitest";
import { SIGNATURE_REACTION, pickOpening, reactionDelayMs } from "../src/copy/lines.ts";
import { classifyFailure, failureMessage } from "../src/copy/failures.ts";

describe("pickOpening", () => {
  it("treats a short thanks as no-run with Slacko's own reaction", () => {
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

  it("gives praise Slacko's own emoji, runs it when there's also a request, and spots complaints", () => {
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

  it.each(["quota", "auth", "network", "timeout", "restart", "agent", "unknown"] as const)("%s speaks to the owner, with no cookie jokes or admin pings", (kind) => {
    const m = failureMessage(kind);
    expect(m.startsWith("⚠️ ")).toBe(true);
    expect(m).not.toMatch(/cookie|oven|bak|pinged|admin/i);
  });
});
