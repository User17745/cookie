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
