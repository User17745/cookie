import { describe, expect, it } from "vitest";
import { SIGNATURE_REACTION, pickOpening } from "../src/copy/lines.ts";
import { classifyFailure, failureMessage } from "../src/copy/failures.ts";

const first = () => 0;

describe("pickOpening", () => {
  it("treats a short thanks as no-run with a cookie reaction", () => {
    expect(pickOpening("thanks!")).toEqual({ reaction: SIGNATURE_REACTION, reply: null, run: false });
    expect(pickOpening("Thank you so much")).toMatchObject({ run: false });
  });

  it("does not treat a long message that starts with thanks as no-run", () => {
    expect(pickOpening("thanks, now also change the hero image on the pricing page please").run).toBe(true);
  });

  it("matches design, bug, urgent and question rules", () => {
    expect(pickOpening("make the CTA neon green", first).reaction).toBe("art");
    expect(pickOpening("the signup form is broken", first).reaction).toBe("beetle");
    expect(pickOpening("urgent: fix the banner", first).reaction).toBe("rotating_light");
    expect(pickOpening("how many users signed up yesterday?", first).reaction).toBe("thinking_face");
  });

  it("falls back to a generic opening", () => {
    const o = pickOpening("update the FAQ section", first);
    expect(o.run).toBe(true);
    expect(o.reply).toBeTruthy();
  });
});

describe("classifyFailure", () => {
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

  it("fills in the admin mention", () => {
    expect(failureMessage("quota", "<@UADMIN>", first)).toContain("<@UADMIN>");
    expect(failureMessage("quota", "<@UADMIN>", first)).not.toContain("{admin}");
  });
});

describe("failureMessage without an admin ping", () => {
  it.each(["quota", "auth", "network", "timeout", "restart", "agent", "unknown"] as const)(
    "%s doesn't claim anyone was pinged",
    (kind) => {
      for (const r of [0, 0.99]) {
        const m = failureMessage(kind, null, () => r);
        expect(m).not.toMatch(/pinged|\{admin\}|knows|is on it/);
        expect(m.length).toBeGreaterThan(10);
      }
    },
  );
});
