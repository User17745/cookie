// The widget kit (src/slack/widgets.ts) and Jira's widget builders (src/jira/widgets.ts): Slack's
// limits, token checks, and the pure helpers. The relay end to end is in relay.test.ts.
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { RelayDb } from "../src/relay/db.ts";
import {
  LIMITS,
  TOKEN_TTL_MS,
  WIDGET_EXPIRED,
  WIDGET_NOT_YOURS,
  WidgetKit,
  answerText,
  answerWidget,
  blockProblems,
  cleanHome,
  cleanWidget,
  linkedTickets,
} from "../src/slack/widgets.ts";
import { card, failedChecks, signOffWidget } from "../src/jira/widgets.ts";
import type { RequestRow } from "../src/store/db.ts";

const long = "x".repeat(5000);

describe("cleanWidget", () => {
  it("cuts every text to Slack's limits, so a long label never breaks a post", () => {
    const kit = new WidgetKit();
    const w = cleanWidget({
      buttons: Array.from({ length: 30 }, (_, i) => ({
        action: "jira_test",
        label: long,
        ref: `r${i}`,
        confirm: { title: long, text: long, yes: long },
        form: { title: long, submit: long, intro: long, fields: [{ label: long, choices: Array.from({ length: 150 }, () => long) }] },
      })),
      menu: { action: "jira_move", placeholder: long, ref: "BUG-1", options: Array.from({ length: 150 }, (_, i) => ({ label: long, value: `v${i}` })) },
      links: [{ label: long, url: `https://x.dev/${"a".repeat(10)}` }],
    });
    expect(w.buttons).toHaveLength(10);
    expect(w.menu!.options).toHaveLength(LIMITS.options);
    const blocks = kit.blocks("U1", w);
    expect(blockProblems(blocks)).toEqual([]);
    const out = kit.click({ actionId: "w:button:0", value: (blocks[0] as { elements: Array<{ value: string }> }).elements[0]!.value, userId: "U1" });
    expect(out!.kind).toBe("form");
    expect(blockProblems((out as { view: unknown }).view)).toEqual([]);
  });

  it("rejects what isn't a widget, and drops links that aren't https", () => {
    expect(() => cleanWidget(null)).toThrow();
    expect(() => cleanWidget({ buttons: [{ action: "jira_test", label: "x", ref: "" }] })).toThrow(/ref/);
    expect(() => cleanWidget({ buttons: [{ action: "jira_test", label: "x", ref: "r", form: { fields: [] } }] })).toThrow(/form/);
    expect(
      cleanWidget({
        links: [
          { label: "x", url: "https://ok.dev/a" },
          { label: "y", url: "https://bad.dev/<script>" },
        ],
      }).links,
    ).toEqual([{ label: "x", url: "https://ok.dev/a" }]);
  });

  it("a Home spec is cut to size too", () => {
    const kit = new WidgetKit();
    const home = cleanHome({
      title: long,
      sections: Array.from({ length: 10 }, () => ({
        title: long,
        items: Array.from({ length: 20 }, () => ({ text: long, widget: { buttons: [{ action: "jira_test", label: "t", ref: "r" }] } })),
      })),
    });
    expect(home.sections).toHaveLength(6);
    expect(blockProblems(kit.homeView("U1", home))).toEqual([]);
  });
});

describe("WidgetKit tokens", () => {
  it("only the owner's click counts, and old buttons expire", () => {
    let now = 0;
    const kit = new WidgetKit(() => now);
    const [actions] = kit.blocks("U1", { buttons: [{ action: "jira_test", label: "Test", ref: "row1" }] }) as Array<{
      elements: Array<{ action_id: string; value: string }>;
    }>;
    const b = actions!.elements[0]!;
    expect(kit.click({ actionId: b.action_id, value: b.value, userId: "U2" })).toEqual({ kind: "notice", text: WIDGET_NOT_YOURS });
    expect(kit.click({ actionId: b.action_id, value: b.value, userId: "U1", channel: "D1", ts: "1.2" })).toEqual({
      kind: "deliver",
      owner: "U1",
      event: { action: "jira_test", ref: "row1", channel: "D1", ts: "1.2" },
    });
    expect(kit.click({ actionId: b.action_id, value: "made-up", userId: "U1" })).toEqual({ kind: "notice", text: WIDGET_EXPIRED });
    now += TOKEN_TTL_MS + 1;
    expect(kit.click({ actionId: b.action_id, value: b.value, userId: "U1" })).toEqual({ kind: "notice", text: WIDGET_EXPIRED });
  });

  it("the relay's own buttons come back to the relay, only from their owner, and never as a worker event or form", () => {
    const kit = new WidgetKit();
    const blocks = kit.relayButtons("U1", [
      { action: "pair_confirm", label: "Confirm", ref: "ask1", style: "primary" },
      { action: "pair_cancel", label: "Cancel", ref: "ask1" },
    ]) as Array<{ elements: Array<{ action_id: string; value: string; style?: string }> }>;
    expect(blockProblems(blocks)).toEqual([]);
    const [confirm, cancel] = blocks[0]!.elements;
    expect(confirm!.style).toBe("primary");
    expect(kit.click({ actionId: confirm!.action_id, value: confirm!.value, userId: "U1", channel: "D1", ts: "1.2" })).toEqual({
      kind: "relay",
      owner: "U1",
      action: "pair_confirm",
      ref: "ask1",
    });
    expect(kit.click({ actionId: cancel!.action_id, value: cancel!.value, userId: "U1" })).toMatchObject({ kind: "relay", action: "pair_cancel" });
    expect(kit.click({ actionId: confirm!.action_id, value: confirm!.value, userId: "U2" })).toEqual({ kind: "notice", text: WIDGET_NOT_YOURS });
    // A forged form submit with a relay token is refused.
    expect(kit.submit({ privateMetadata: JSON.stringify({ id: confirm!.value }), userId: "U1", state: {} })).toEqual({
      kind: "errors",
      errors: { f0: WIDGET_NOT_YOURS },
    });
    // And a worker can't ask for one.
    expect(() => cleanWidget({ buttons: [{ action: "pair_confirm", label: "Confirm", ref: "ask1" }] })).toThrow(/invalid widget action/);
  });

  it("GitHub's card buttons pass the check and come back as the GitHub action", () => {
    const kit = new WidgetKit();
    const w = cleanWidget({
      buttons: [{ action: "gh_ready", label: "🚀 Mark ready", ref: "gh:mf1x2-a1b2c3:42", style: "primary" }],
      links: [{ label: "Open on GitHub ↗", url: "https://github.com/acme/app/pull/42" }],
    });
    const [a] = kit.blocks("U1", w) as Array<{ elements: Array<{ action_id: string; value?: string; url?: string }> }>;
    expect(a!.elements.map((e) => e.url ?? e.action_id)).toEqual(["w:button:0", "https://github.com/acme/app/pull/42"]);
    expect(kit.click({ actionId: "w:button:0", value: a!.elements[0]!.value, userId: "U1", channel: "C1", ts: "1.2" })).toEqual({
      kind: "deliver",
      owner: "U1",
      event: { action: "gh_ready", ref: "gh:mf1x2-a1b2c3:42", channel: "C1", ts: "1.2" },
    });
    expect(() => cleanWidget({ buttons: [{ action: "gh_deploy", label: "x", ref: "gh:r:1" }] })).toThrow("invalid widget action");
  });

  it("a skills release's Install update comes back as skills_install with its version ref", () => {
    const kit = new WidgetKit();
    const w = cleanWidget({ buttons: [{ action: "skills_install", label: "Install update", ref: "skills:2.2.0", style: "primary" }] });
    const [a] = kit.blocks("U1", w) as Array<{ elements: Array<{ value: string }> }>;
    expect(kit.click({ actionId: "w:button:0", value: a!.elements[0]!.value, userId: "U1", channel: "D1", ts: "1.2" })).toEqual({
      kind: "deliver",
      owner: "U1",
      event: { action: "skills_install", ref: "skills:2.2.0", channel: "D1", ts: "1.2" },
    });
    expect(kit.click({ actionId: "w:button:0", value: a!.elements[0]!.value, userId: "U2", channel: "D1", ts: "1.2" })).toMatchObject({ kind: "notice" });
  });

  it("the status line's Stop asks first and comes back as run_stop", () => {
    const kit = new WidgetKit();
    const w = cleanWidget({
      buttons: [{ action: "run_stop", label: "⏹️ Stop", ref: "run:mf1x2-a1b2c3", confirm: { title: "Stop this request?", text: "Sure?", yes: "Stop" } }],
    });
    const [a] = kit.blocks("U1", w) as Array<{ elements: Array<{ value: string; confirm?: unknown }> }>;
    expect(a!.elements[0]!.confirm).toBeTruthy();
    expect(kit.click({ actionId: "w:button:0", value: a!.elements[0]!.value, userId: "U1" })).toMatchObject({
      kind: "deliver",
      event: { action: "run_stop", ref: "run:mf1x2-a1b2c3" },
    });
  });

  it("a full map drops tokens from older renders first; a form opened from one still works until then", () => {
    const kit = new WidgetKit();
    type Els = Array<{ elements: Array<{ action_id: string; value: string }> }>;
    const tokenOf = (blocks: unknown[]) => (blocks as Els)[0]!.elements[0]!.value;
    const click = (value: string) => kit.click({ actionId: "w:button:0", value, userId: "U1" });
    // A card on screen, and a sign-off whose Send back form is open while the message is re-rendered.
    const card = kit.blocks("U1", { buttons: [{ action: "jira_test", label: "Test", ref: "card" }] });
    kit.shown("C1:1.0", card);
    const first = kit.blocks("U1", cleanWidget(signOffWidget("r:1", "fail", {}, "")));
    kit.shown("C1:2.0", first);
    const form = click((first as Els)[0]!.elements[1]!.value) as unknown as { view: { private_metadata: string } };
    kit.shown("C1:2.0", kit.blocks("U1", cleanWidget(signOffWidget("r:1", "fail", {}, ""))));
    expect(kit.submit({ privateMetadata: form.view.private_metadata, userId: "U1", state: { reason: { v: { value: "x" } } } })).toMatchObject({
      kind: "deliver",
    });
    // A status line re-rendered until the map fills (20,000 tokens).
    let status: unknown[] = [];
    for (let i = 0; i < 20_000; i++) kit.shown("C1:3.0", (status = kit.blocks("U1", { buttons: [{ action: "run_stop", label: "Stop", ref: "run:r1" }] })));
    // Old renders went; everything on screen is still live.
    expect(click(tokenOf(card))).toMatchObject({ kind: "deliver", event: { ref: "card" } });
    expect(click(tokenOf(status))).toMatchObject({ kind: "deliver", event: { ref: "run:r1" } });
    expect(kit.submit({ privateMetadata: form.view.private_metadata, userId: "U1", state: { reason: { v: { value: "x" } } } })).toMatchObject({
      kind: "errors",
    });
  });

  it("a full map of tokens all on screen still makes room, oldest first", () => {
    const kit = new WidgetKit();
    const values: string[] = [];
    for (let i = 0; i < 20_001; i++)
      values.push(
        (kit.blocks("U1", { buttons: [{ action: "jira_test", label: "T", ref: "r" }] }) as Array<{ elements: Array<{ value: string }> }>)[0]!.elements[0]!
          .value,
      );
    expect(kit.click({ actionId: "w:button:0", value: values[0]!, userId: "U1" })).toEqual({ kind: "notice", text: WIDGET_EXPIRED });
    expect(kit.click({ actionId: "w:button:0", value: values.at(-1)!, userId: "U1" })).toMatchObject({ kind: "deliver" });
  });

  it("a form's choices come back as the chosen text, never a forged one", () => {
    const kit = new WidgetKit();
    const w = cleanWidget(answerWidget("jira_answer", "row1:1", "Your answer is posted on the ticket.", ["Colour?"], [["Blue", "Red"]]));
    const [a] = kit.blocks("U1", w) as Array<{ elements: Array<{ action_id: string; value: string }> }>;
    const out = kit.click({ actionId: a!.elements[0]!.action_id, value: a!.elements[0]!.value, userId: "U1" }) as unknown as {
      view: { private_metadata: string };
    };
    const got = kit.submit({
      privateMetadata: out.view.private_metadata,
      userId: "U1",
      state: { q0: { v: { selected_option: { value: "1" } } }, more: { v: { value: "" } } },
    });
    expect(got).toMatchObject({ kind: "deliver", event: { values: { q0: "Red" } } });
    const forged = kit.submit({ privateMetadata: out.view.private_metadata, userId: "U1", state: { q0: { v: { selected_option: { value: "9" } } } } });
    expect(forged).toMatchObject({ kind: "deliver", event: { values: {} } });
  });
});

describe("the ✍️ Answer form (Jira and GitHub)", () => {
  it("GitHub's form passes the check, and only its owner can open or send it", () => {
    const kit = new WidgetKit();
    const w = cleanWidget(
      answerWidget("gh_answer", "gh:mf1x2-a1b2c3:1", "Your answer is posted on the issue or PR, then sent to the agent.", ["Which browser?"]),
    );
    const [a] = kit.blocks("U1", w) as Array<{ elements: Array<{ action_id: string; value: string }> }>;
    const b = a!.elements[0]!;
    expect(kit.click({ actionId: b.action_id, value: b.value, userId: "U2" })).toEqual({ kind: "notice", text: WIDGET_NOT_YOURS });
    const out = kit.click({ actionId: b.action_id, value: b.value, userId: "U1", channel: "D1", ts: "1.2" }) as unknown as {
      kind: string;
      view: { private_metadata: string };
    };
    expect(out.kind).toBe("form");
    const state = { q0: { v: { value: "Safari" } }, more: { v: { value: "" } } };
    // A form someone else got hold of is refused when sent.
    expect(kit.submit({ privateMetadata: out.view.private_metadata, userId: "U2", state })).toMatchObject({ kind: "errors", errors: { q0: WIDGET_NOT_YOURS } });
    expect(kit.submit({ privateMetadata: out.view.private_metadata, userId: "U1", state })).toMatchObject({
      kind: "deliver",
      owner: "U1",
      event: { action: "gh_answer", ref: "gh:mf1x2-a1b2c3:1", values: { q0: "Safari" } },
    });
  });

  it("the button reads plain 'Answer': the line above it already has the ✍️", () => {
    const w = cleanWidget(answerWidget("gh_answer", "gh:mf1x2-a1b2c3:1", "Your answer is posted on the issue or PR.", ["Which browser?"]));
    const [a] = new WidgetKit().blocks("U1", w) as Array<{ elements: Array<{ text: { text: string } }> }>;
    expect(a!.elements[0]!.text.text).toBe("Answer");
  });
});

describe("Jira widget helpers", () => {
  it("failedChecks keeps the failed rows of a table or list", () => {
    const report =
      "| Check | Result |\n|---|---|\n| Login on iPad | Fail: hidden |\n| Login on web | Pass |\n- Logout: failed, stays signed in\n- Profile: pass";
    expect(failedChecks(report)).toBe("Login on iPad · Fail: hidden\nLogout: failed, stays signed in");
    expect(failedChecks("all good")).toBe("");
  });

  it("answerText pairs each answer with its question and skips blanks", () => {
    expect(answerText(["Colour?", "Page?"], { q0: "Blue", q1: " ", more: "thanks" })).toBe("Colour?\n→ Blue\n\nthanks");
    expect(answerText([], { q0: "just do it" })).toBe("just do it");
  });

  it("sign-off labels follow the verdict", () => {
    expect(signOffWidget("r:1", "fail", { pass: "Done" }, "").buttons![0]!.label).toBe("✅ Approve anyway");
    expect(signOffWidget("r:1", "pass", { pass: "Done" }, "").buttons![0]).toMatchObject({ label: "✅ Approve → Done", style: "primary" });
  });

  it("the card has no Test button while a job runs", () => {
    const row = {
      id: "r1",
      jiraKey: "BUG-1",
      jiraMode: "build",
      status: "running",
      prUrl: null,
      prState: null,
      jiraQa: null,
      jiraSigned: 0,
    } as unknown as RequestRow;
    const c = card({ row, url: "https://x/browse/BUG-1", summary: "s", via: "Jira", build: row, unwatched: false, moves: [] });
    expect(c.widget.buttons!.map((b) => b.action)).toEqual(["jira_unfollow"]);
    expect(c.widget.menu).toBeUndefined();
  });

  it("linkedTickets finds links to the watched projects on the owner's site only", () => {
    const text =
      "see https://acme.atlassian.net/browse/BUG-1 and <https://acme.atlassian.net/browse/BUG-2|BUG-2>, not https://evil.dev/browse/BUG-3 or https://acme.atlassian.net/browse/OPS-4 or BUG-5";
    expect(linkedTickets(text, "https://acme.atlassian.net", ["BUG"])).toEqual(["BUG-1", "BUG-2"]);
  });
});

describe("buttons outlive a relay restart", () => {
  const storeOf = (db: RelayDb) => ({
    load: (since: number) => db.widgetTokens(since),
    save: (id: string, t: Parameters<RelayDb["saveWidgetToken"]>[1]) => db.saveWidgetToken(id, t),
    drop: (ids: string[]) => db.dropWidgetTokens(ids),
  });
  const tokenOf = (blocks: unknown[], i = 0) => (blocks[0] as { elements: Array<{ value: string }> }).elements[i]!.value;
  const fresh = () => path.join(mkdtempSync(path.join(os.tmpdir(), "tokens-")), "relay.db");

  it("a button made before a restart still works after it, form and menu values too", () => {
    const file = fresh();
    let now = 1_000_000;
    const db1 = new RelayDb(file, () => now);
    const kit1 = new WidgetKit(() => now, storeOf(db1));
    const blocks = kit1.blocks("U1", {
      buttons: [
        { action: "gh_pause", label: "Pause", ref: "pr:1" },
        { action: "gh_answer", label: "Answer", ref: "ask:1", form: { title: "Answer", submit: "Send", fields: [{ id: "a", label: "Which URL?" }] } },
      ],
      menu: { action: "jira_move", placeholder: "Move", ref: "BUG-1", options: [{ label: "Done", value: "31" }] },
    });
    db1.close();
    // A new relay process over the same file.
    now += 60_000;
    const db2 = new RelayDb(file, () => now);
    const kit2 = new WidgetKit(() => now, storeOf(db2));
    expect(kit2.click({ actionId: "w:button:0", value: tokenOf(blocks), userId: "U1" })).toMatchObject({
      kind: "deliver",
      event: { action: "gh_pause", ref: "pr:1" },
    });
    expect(kit2.click({ actionId: "w:button:1", value: tokenOf(blocks, 1), userId: "U1" })).toMatchObject({ kind: "form" });
    const menu = (blocks[0] as { elements: Array<{ options?: Array<{ value: string }> }> }).elements.find((e) => e.options)!;
    expect(kit2.click({ actionId: "w:menu:0", value: menu.options![0]!.value, userId: "U1" })).toMatchObject({ kind: "deliver", event: { value: "31" } });
    // Still only its owner's.
    expect(kit2.click({ actionId: "w:button:0", value: tokenOf(blocks), userId: "U2" })).toEqual({ kind: "notice", text: WIDGET_NOT_YOURS });
    db2.close();
  });

  it("past its 14 days a button is gone, from memory and the database", () => {
    const file = fresh();
    let now = 1_000_000;
    const db = new RelayDb(file, () => now);
    const kit = new WidgetKit(() => now, storeOf(db));
    const blocks = kit.blocks("U1", { buttons: [{ action: "gh_pause", label: "Pause", ref: "pr:1" }] });
    now += 15 * 24 * 3600_000;
    kit.sweep();
    expect(db.widgetTokens(0)).toEqual([]);
    expect(kit.click({ actionId: "w:button:0", value: tokenOf(blocks), userId: "U1" })).toEqual({ kind: "notice", text: WIDGET_EXPIRED });
    // An old token another process left is never loaded.
    db.saveWidgetToken("stale", { owner: "U1", action: "gh_pause", ref: "pr:1", at: 1 });
    expect(new WidgetKit(() => now, storeOf(db)).click({ actionId: "w:button:0", value: "stale", userId: "U1" })).toEqual({
      kind: "notice",
      text: WIDGET_EXPIRED,
    });
    db.close();
  });

  it("revoking or unpairing someone ends their buttons at once, and the relay's own forgetOwner too", () => {
    const file = fresh();
    const now = 1_000_000;
    const db = new RelayDb(file, () => now);
    const kit = new WidgetKit(() => now, storeOf(db));
    db.allow("U1", "UADMIN");
    db.allow("U2", "UADMIN");
    const mine = kit.blocks("U1", { buttons: [{ action: "gh_pause", label: "Pause", ref: "pr:1" }] });
    const theirs = kit.blocks("U2", { buttons: [{ action: "gh_pause", label: "Pause", ref: "pr:2" }] });
    db.revoke("U1", "UADMIN");
    kit.forgetOwner("U1");
    expect(kit.click({ actionId: "w:button:0", value: tokenOf(mine), userId: "U1" })).toEqual({ kind: "notice", text: WIDGET_EXPIRED });
    expect(db.widgetTokens(0).map(([, t]) => t.owner)).toEqual(["U2"]);
    // Another process's view after the revoke has only U2's.
    expect(new WidgetKit(() => now, storeOf(db)).click({ actionId: "w:button:0", value: tokenOf(theirs), userId: "U2" })).toMatchObject({ kind: "deliver" });
    db.close();
  });
});
