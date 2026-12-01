// Masking personal details in Slack text. All numbers here are well-known dummy test values.
import { describe, expect, it } from "vitest";
import { MASK, redactDeep, redactText, slimUser } from "../src/relay/redact.ts";

describe("redactText", () => {
  it("masks email addresses, including Slack mailto links", () => {
    expect(redactText("mail jane.doe+x@example.co.in now")).toBe(`mail ${MASK.email} now`);
    expect(redactText("<mailto:jane@example.com|jane@example.com> said hi")).toBe(`${MASK.email} said hi`);
  });

  it("masks phone numbers: international, Indian mobile, and tel links", () => {
    expect(redactText("call +1 415-555-0100 today")).toBe(`call ${MASK.phone} today`);
    expect(redactText("call 9876543210 or 09876543210 or 91 98765 43210")).toBe(`call ${MASK.phone} or ${MASK.phone} or ${MASK.phone}`);
    expect(redactText("<tel:+919876543210|+91 98765 43210>")).toBe(MASK.phone);
  });

  it("masks card numbers only when the checksum is valid", () => {
    expect(redactText("card 4111 1111 1111 1111 ok")).toBe(`card ${MASK.card} ok`);
    expect(redactText("card 4111-1111-1111-1112")).toBe("card 4111-1111-1111-1112");
  });

  it("masks Aadhaar numbers only when the checksum is valid", () => {
    expect(redactText("aadhaar 2341 2341 2346")).toBe(`aadhaar ${MASK.aadhaar}`);
    expect(redactText("order 987654321090")).toBe("order 987654321090");
  });

  it("masks PAN numbers", () => {
    expect(redactText("PAN ABCPE1234F filed")).toBe(`PAN ${MASK.pan} filed`);
    expect(redactText("ticket RTR-1234 and ABCDE12345")).toBe("ticket RTR-1234 and ABCDE12345");
  });

  it("leaves IDs, timestamps, URLs and ordinary numbers alone", () => {
    const keep = [
      "<@U0123ABCD> see PR #4521 in <https://github.com/acme/app/pull/4521|app#4521>",
      "deployed at 1700000000.000100 to build 20261122",
      "revenue was 1234567890 last year",
      "https://example.com/orders/9876543210/items",
      "sha e07595714a467e18c750107137d2c2e50f0c3530",
    ];
    for (const t of keep) expect(redactText(t)).toBe(t);
  });
});

describe("redactDeep", () => {
  it("masks text fields of messages and attachments, and leaves IDs and URLs alone", () => {
    const msg = {
      user: "U0000001",
      ts: "1700000000.000100",
      text: "ping jane@example.com",
      files: [{ id: "F01", url_private: "https://files.slack.com/x/jane@example.com.png" }],
      attachments: [{ text: "forwarded: 9876543210", fallback: "jane@example.com", from_url: "https://x.slack.com/p1" }],
      blocks: [{ type: "rich_text", elements: [{ type: "text", text: "card 4111111111111111" }] }],
    };
    const out = redactDeep(msg);
    expect(out.text).toBe(`ping ${MASK.email}`);
    expect(out.attachments[0]).toEqual({ text: `forwarded: ${MASK.phone}`, fallback: MASK.email, from_url: "https://x.slack.com/p1" });
    expect(out.blocks[0]!.elements[0]!.text).toBe(`card ${MASK.card}`);
    expect(out.files).toEqual(msg.files);
    expect(out.user).toBe("U0000001");
    expect(msg.text).toBe("ping jane@example.com"); // the original isn't changed
  });
});

describe("slimUser", () => {
  it("keeps only the name and bot flag from a profile", () => {
    const res = {
      ok: true,
      user: { id: "U1", name: "jane", is_bot: false, profile: { display_name: "Jane", real_name: "Jane Doe", email: "jane@example.com", phone: "9876543210" } },
    };
    expect(slimUser(res)).toEqual({
      ok: true,
      user: { id: "U1", name: "jane", is_bot: false, deleted: undefined, profile: { display_name: "Jane", real_name: "Jane Doe" } },
    });
  });
});

describe("the agent's prompt", () => {
  it("explains the masking and request_secret in relay mode only", async () => {
    const { buildInitialPrompt, PII_NOTE } = await import("../src/agent/prompt.ts");
    const ctx = { requestId: "r1", ownerId: "U1", ownerName: "Jane", channelKind: "dm" as const, outputsDir: "/tmp/o", messages: ["hi"] };
    expect(buildInitialPrompt({ ...ctx, redacted: true })).toContain(PII_NOTE);
    expect(buildInitialPrompt(ctx)).not.toContain("request_secret");
    const { PII_NOTE_FORM } = await import("../src/agent/prompt.ts");
    expect(buildInitialPrompt({ ...ctx, redacted: true, secretForm: true })).toContain(PII_NOTE_FORM);
  });
});
