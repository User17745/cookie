// Masking personal details in Slack text. All numbers here are well-known dummy test values.
import { describe, expect, it } from "vitest";
import { isTextFile, MASK, redactDeep, redactFileBody, redactFileName, redactText, slimUser } from "../src/relay/redact.ts";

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
    // Any network, whatever its first digits (an 81 RuPay range here).
    expect(redactText("card 8100 0000 0000 0002")).toBe(`card ${MASK.card}`);
  });

  it("doesn't take a timestamp that happens to pass the card checksum for a card", () => {
    expect(redactText("at 1731571200004 ms")).toBe("at 1731571200004 ms");
    expect(redactText("run 20261204101533 done")).toBe("run 20261204101533 done");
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

  // 555-01xx numbers are reserved for fiction; +44 20 7946 0xxx is Ofcom's drama range.
  it.each([
    ["(415) 555-0100"],
    ["(415)555-0100"],
    ["415-555-0100"],
    ["415.555.0100"],
    ["1 (415) 555-0100"],
    ["+1 (415) 555-0100"],
    ["+1 415 555 0100"],
    ["+1-415-555-0100"],
    ["+1.415.555.0100"],
    ["+1 415.555.0100"],
    ["+14155550100"],
    ["+44 20 7946 0958"],
    ["+44 (0)20 7946 0958"],
    ["+44 7700 900123"],
    ["+49 30 901820"],
    ["+61 2 9876 5432"],
    ["+33 1 23 45 67 89"],
    ["+91 98765 43210"],
  ])("masks the phone number %s", (phone) => {
    expect(redactText(`call ${phone} today`)).toBe(`call ${MASK.phone} today`);
  });

  it("masks a phone number at the end of a sentence, in brackets or after a label with no space", () => {
    expect(redactText("Call 415-555-0100.")).toBe(`Call ${MASK.phone}.`);
    expect(redactText("Ring me (+44 20 7946 0958)")).toBe(`Ring me (${MASK.phone})`);
    expect(redactText("Phone:9876543210")).toBe(`Phone:${MASK.phone}`);
    expect(redactText("tel: 415.555.0100, or email")).toBe(`tel: ${MASK.phone}, or email`);
    expect(redactText("call 415-555-0100 24/7")).toBe(`call ${MASK.phone} 24/7`);
    expect(redactText("(415) 555-0100 9am to 5pm")).toBe(`${MASK.phone} 9am to 5pm`);
    expect(redactText("a,415-555-0100,b")).toBe(`a,${MASK.phone},b`);
  });

  it.each([
    ["an order ID", "order 1234567890"],
    ["a build number", "build 20261122"],
    ["a Slack ts", "1700000000.000100"],
    ["a Slack permalink id", "https://x.slack.com/archives/C01/p1700000000000100"],
    ["a Jira key", "BUG-4155550100"],
    ["a short Jira key", "fixed in BUG-123 and RTR-1234"],
    ["a git SHA", "e07595714a467e18c750107137d2c2e50f0c3530"],
    ["a short SHA with digits", "commit 4155550100abc"],
    ["a version", "v4.155.550100"],
    ["a dotted version", "release 2026.12.04"],
    ["semver", "1.2.3"],
    ["an IP address", "192.168.1.100"],
    ["a date", "2026-12-04"],
    ["an ISO timestamp", "2026-12-04T10:15:30Z"],
    ["a clock time", "12:30:45"],
    ["epoch milliseconds", "at 1700000000123 ms"],
    ["a compact timestamp", "20261204101530"],
    ["a number with an invalid area code", "123-456-7890"],
    ["a bracketed invalid area code", "(123) 456-7890"],
    ["a 7-digit local number", "555-0100"],
    ["a number with one digit too many", "id 415-555-01001"],
    ["dotted digits with one too many", "415.555.01001"],
    ["a number glued to letters", "x415-555-0100"],
    ["a URL path", "/orders/4155550100/items"],
    ["an issue number", "#4155550100"],
    ["a reference after a colon", "ref:4155550100-a"],
    ["an ISBN", "ISBN 978-3-16-148410-0"],
    ["a decimal", "3.14159265358979"],
    ["money", "$1,234,567.89"],
    ["a signed small number", "+5 points"],
    ["ports", "port 8080 and 443"],
    ["a dashed list of digits", "1-2-3-4-5-6-7-8-9-0-1"],
    ["a colon-separated list", "45:15:55:50:100"],
  ])("leaves %s alone", (_what, text) => {
    expect(redactText(text)).toBe(text);
  });

  it("stays fast on long text with no personal details (a large log file)", () => {
    const started = Date.now();
    for (const t of ["a".repeat(200_000), "1".repeat(200_000), "a.".repeat(100_000), "1-".repeat(100_000), "<mailto:".repeat(25_000)]) redactText(t);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe("file names and text files", () => {
  it("masks a file name and keeps its extension", () => {
    expect(redactFileName("jane@acme.com.pdf")).toBe(`${MASK.email}.pdf`);
    expect(redactFileName("jane@acme.com resume.pdf")).toBe(`${MASK.email} resume.pdf`);
    expect(redactFileName("report 9876543210.csv")).toBe(`report ${MASK.phone}.csv`);
    expect(redactFileName("screenshot.png")).toBe("screenshot.png");
  });

  it("doesn't leave part of a masked value behind as an extension", () => {
    expect(redactFileName("call 415.555.0100")).toBe(`call ${MASK.phone}`);
    expect(redactFileName("jane@acme.com")).toBe(MASK.email);
  });

  it("knows text files by Slack snippet, extension or content type", () => {
    for (const name of ["a.txt", "a.md", "a.csv", "a.TSV", "a.json", "a.log", "a.yaml", "a.yml", "a.xml", "a.html"]) expect(isTextFile({ name })).toBe(true);
    expect(isTextFile({ name: "Untitled", mode: "snippet" })).toBe(true);
    expect(isTextFile({ name: "notes", mimetype: "text/plain; charset=utf-8" })).toBe(true);
    expect(isTextFile({ name: "data", mimetype: "application/json" })).toBe(true);
  });

  it("leaves images, PDFs and other binary files alone", () => {
    for (const name of ["a.png", "a.jpg", "a.pdf", "a.mp4", "a.zip", "a.docx", "noextension"]) expect(isTextFile({ name })).toBe(false);
    expect(isTextFile({ name: "a.png", mimetype: "image/png" })).toBe(false);
    expect(isTextFile({ name: "upload", mimetype: "application/octet-stream" })).toBe(false);
  });

  it("masks a text file's contents, and keeps the same bytes when there's nothing to mask", () => {
    const csv = Buffer.from("name,email,phone\nJane,jane@acme.com,+1 415 555 0100\n");
    expect(redactFileBody(csv).toString()).toBe(`name,email,phone\nJane,${MASK.email},${MASK.phone}\n`);
    const plain = Buffer.from("﻿no details here\r\n");
    expect(redactFileBody(plain)).toBe(plain);
  });

  it("passes bytes that aren't UTF-8 through as they are", () => {
    const latin1 = Buffer.concat([Buffer.from("caf"), Buffer.from([0xe9]), Buffer.from(" jane@acme.com")]);
    expect(redactFileBody(latin1)).toBe(latin1);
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

  it("masks file names, titles and previews in a message's files, and nothing else in them", () => {
    const file = {
      id: "F01",
      name: "jane@acme.com resume.pdf",
      title: "call 415-555-0100",
      preview: "Jane: +44 20 7946 0958",
      mimetype: "application/pdf",
      url_private_download: "https://files.slack.com/files-pri/T1-F01/jane@acme.com.pdf",
      size: 12,
    };
    const out = redactDeep({ text: "see file", files: [file], attachments: [{ files: [{ ...file }] }] });
    const masked = {
      ...file,
      name: `${MASK.email} resume.pdf`,
      title: `call ${MASK.phone}`,
      preview: `Jane: ${MASK.phone}`,
    };
    expect(out.files[0]).toEqual(masked);
    // A forwarded message's files too.
    expect(out.attachments[0]!.files[0]).toEqual(masked);
  });

  it("leaves a field called name outside files alone (a channel name from conversations.info)", () => {
    expect(redactDeep({ channel: { id: "C1", name: "9876543210" } })).toEqual({ channel: { id: "C1", name: "9876543210" } });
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
