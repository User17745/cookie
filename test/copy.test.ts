import { describe, expect, it } from "vitest";
import { SIGNATURE_REACTION, pickOpening } from "../src/copy/lines.ts";
import { classifyFailure, failureMessage } from "../src/copy/failures.ts";

describe("pickOpening", () => {
  it("treats a short thanks as no-run with Slacko's own reaction", () => {
    expect(pickOpening("thanks!")).toEqual({ reaction: SIGNATURE_REACTION, run: false });
    expect(pickOpening("Thank you so much")).toMatchObject({ run: false });
  });

  it("does not treat a long message that starts with thanks as no-run", () => {
    expect(pickOpening("thanks, now also change the hero image on the pricing page please").run).toBe(true);
  });

  it("matches bug, urgent and question rules, else eyes", () => {
    expect(pickOpening("the signup form is broken").reaction).toBe("beetle");
    expect(pickOpening("urgent: fix the banner").reaction).toBe("rotating_light");
    expect(pickOpening("how many users signed up yesterday?").reaction).toBe("thinking_face");
    expect(pickOpening("update the FAQ section")).toEqual({ reaction: "eyes", run: true });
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
