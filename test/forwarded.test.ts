import { describe, expect, it } from "vitest";
import { extractForwarded } from "../src/slack/forwarded.ts";

describe("extractForwarded", () => {
  it("credits forwarded messages to their author and collects their files", () => {
    const f = extractForwarded([
      {
        is_share: true,
        author_id: "U2",
        author_subname: "Priya Sharma",
        text: "The CTA is hard to see on mobile\nCan we make it bigger?",
        files: [{ id: "F1", name: "screenshot.png" }],
      },
    ]);
    expect(f.text).toBe(
      "Forwarded message from Priya Sharma (U2):\n> The CTA is hard to see on mobile\n> Can we make it bigger?\n> [1 attached file]",
    );
    expect(f.files).toEqual([{ id: "F1", name: "screenshot.png" }]);
  });

  it("ignores ordinary link previews and handles nothing forwarded", () => {
    expect(extractForwarded([{ title: "Some website", text: "preview" }])).toEqual({ text: "", files: [] });
    expect(extractForwarded(undefined)).toEqual({ text: "", files: [] });
  });

  it("handles pasted message links (unfurls) too", () => {
    expect(extractForwarded([{ is_msg_unfurl: true, author_name: "Rahul", text: "fix the footer" }]).text).toContain(
      "Forwarded message from Rahul:\n> fix the footer",
    );
  });
});

describe("parseMessageLinks", async () => {
  const { parseMessageLinks, formatLinked } = await import("../src/slack/forwarded.ts");

  it("finds top-level and thread-reply links, in raw and labelled form, once each", () => {
    const text =
      "See <https://acme.slack.com/archives/C0CE15S5NQJ/p1763112345123456|Bhanu in rrt-feedback> & " +
      "<https://acme.slack.com/archives/C0CE15S5NQJ/p1763119999000100?thread_ts=1763112345.123456&amp;cid=C0CE15S5NQJ> " +
      "and again https://acme.slack.com/archives/C0CE15S5NQJ/p1763112345123456";
    expect(parseMessageLinks(text)).toEqual([
      { channel: "C0CE15S5NQJ", ts: "1763112345.123456" },
      { channel: "C0CE15S5NQJ", ts: "1763119999.000100", threadTs: "1763112345.123456" },
    ]);
  });

  it("ignores ordinary links", () => {
    expect(parseMessageLinks("https://github.com/o/r/pull/1 and https://acme.slack.com/team/U1")).toEqual([]);
  });

  it("formats a linked message like a forwarded one", () => {
    expect(formatLinked("Bhanu (U9)", "line 1\nline 2", 3)).toBe(
      "Linked message from Bhanu (U9):\n> line 1\n> line 2\n> [3 attached files]",
    );
  });
});
