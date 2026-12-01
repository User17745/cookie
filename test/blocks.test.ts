import { describe, expect, it } from "vitest";
import { defuseBroadcasts, splitTables, withFooter } from "../src/slack/blocks.ts";

const table = ["| App | Auth | Risk |", "|---|:---:|---:|", "| `rtr-web` | **Cognito** | Low |", "| api | | High |"].join("\n");

describe("tables", () => {
  it("turns the first Markdown table into a Slack table block between the text around it", () => {
    const blocks = withFooter(`Per app:\n\n${table}\n\nThen the plan.`, "for Priya") as Array<Record<string, any>>;
    expect(blocks.map((b) => b.type)).toEqual(["section", "table", "section", "context"]);
    const t = blocks[1]!;
    expect(t.column_settings.map((c: { align: string }) => c.align)).toEqual(["left", "center", "right"]);
    // Plain cell text (markers stripped), and a space for an empty cell (Slack rejects empty text).
    expect(t.rows.map((r: Array<{ text: string }>) => r.map((c) => c.text))).toEqual([
      ["App", "Auth", "Risk"],
      ["rtr-web", "Cognito", "Low"],
      ["api", " ", "High"],
    ]);
    expect(blocks[0]!.text.text).toBe("Per app:");
    expect(blocks[2]!.text.text).toBe("Then the plan.");
  });

  it("leaves tables inside code blocks, second tables, oversized tables and plain pipes as text", () => {
    expect(splitTables("```\n" + table + "\n```").map((s) => s.kind)).toEqual(["text"]);
    expect(splitTables(`${table}\n\nAnd:\n\n${table}`).map((s) => s.kind)).toEqual(["table", "text"]);
    const wide = `| ${Array.from({ length: 21 }, (_, i) => `c${i}`).join(" | ")} |\n|${"---|".repeat(21)}\n| ${"x | ".repeat(21)}`;
    expect(splitTables(wide).map((s) => s.kind)).toEqual(["text"]);
    expect(splitTables("a | b without a separator line").map((s) => s.kind)).toEqual(["text"]);
  });

  it("can build the plain-text version (the fallback if Slack ever rejects a table)", () => {
    const blocks = withFooter(table, "", { tables: false }) as Array<{ type: string }>;
    expect(blocks.map((b) => b.type)).toEqual(["section"]);
  });
});

describe("broadcast mentions", () => {
  const J = "\u2060";
  it("turns @here, @channel, @everyone and group tokens into text that doesn't notify", () => {
    expect(defuseBroadcasts("<!here> <!channel> <!everyone|everyone> <!subteam^S0123|@devs> <!subteam^S0456>")).toBe(
      `@${J}here @${J}channel @${J}everyone @${J}devs @${J}group`,
    );
    expect(defuseBroadcasts("ping @here, @Channel and @everyone.")).toBe(`ping @${J}here, @${J}Channel and @${J}everyone.`);
    // After punctuation too: Slack converts these.
    expect(defuseBroadcasts("*@channel* (@here) a.@here ~@everyone~ @here!")).toBe(`*@${J}channel* (@${J}here) a.@${J}here ~@${J}everyone~ @${J}here!`);
  });

  it("covers code too, since Slack parses mentions inside it", () => {
    expect(defuseBroadcasts("`@here` and\n```\n@channel\n```")).toBe(`\`@${J}here\` and\n\`\`\`\n@${J}channel\n\`\`\``);
  });

  it("leaves people, addresses, longer words and already-safe text alone", () => {
    const same = [
      "<@U0123ABCD> said hi",
      "mail me@here.com",
      "x@here",
      "_@here_",
      "@heretic @channels",
      `@${J}here`,
      "&lt;!here&gt;",
      "<!date^1392734382^{date}|Feb 18>",
    ];
    for (const t of same) expect(defuseBroadcasts(t)).toBe(t);
  });
});
