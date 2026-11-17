import { describe, expect, it } from "vitest";
import { addressesBotByName, route, type IncomingMessage, type RouteContext } from "../src/slack/route.ts";
import type { RequestRow } from "../src/store/db.ts";
import { SIGNATURE_REACTION } from "../src/copy/lines.ts";

const BOT = "UBOT";
const row = { id: "r1", status: "done" } as RequestRow;

function ctx(over: Partial<RouteContext> = {}): RouteContext {
  return {
    botUserId: BOT,
    isAllowed: () => true,
    findThread: () => undefined,
    hasOpenBurst: () => false,
    isNoRun: (t) => /^thanks/i.test(t),
    ...over,
  };
}

const msg = (over: Partial<IncomingMessage>): IncomingMessage => ({
  channel: "C1",
  channelType: "channel",
  user: "U1",
  text: "",
  ts: "100.1",
  ...over,
});

describe("addressesBotByName", () => {
  it.each([
    "Cookie, can you change the tagline?",
    "cookie can you check the banner",
    "hey cook make it green",
    "Hi Cookieo!",
    "Cookio: what's the base branch for bcl-campaign?",
    "cook, help",
    "can you take a look, cookie?",
    "thanks, Cookio",
  ])("addresses Cookie: %s", (text) => {
    expect(addressesBotByName(text)).toBe(true);
  });

  it.each([
    "Cookie banner is broken on mobile",
    "cookie consent popup overlaps the CTA",
    "we should cook up a plan",
    "who ate my cookie",
    "cookies are cleared on logout",
  ])("does not address Cookie: %s", (text) => {
    expect(addressesBotByName(text)).toBe(false);
  });
});

describe("route", () => {
  it("ignores bots, edits and unrelated channel chatter", () => {
    expect(route(msg({ botId: "B1", text: `<@${BOT}> hi` }), ctx()).kind).toBe("ignore");
    expect(route(msg({ subtype: "message_changed", text: `<@${BOT}> hi` }), ctx()).kind).toBe("ignore");
    expect(route(msg({ text: "lunch?" }), ctx()).kind).toBe("ignore");
  });

  it("collects a channel mention with the mention stripped", () => {
    expect(route(msg({ text: `<@${BOT}> make the CTA green` }), ctx())).toEqual({
      kind: "collect",
      key: "C1:top:U1",
      anchorTs: "100.1",
      text: "make the CTA green",
    });
  });

  it("collects every DM message", () => {
    expect(route(msg({ channelType: "im", text: "make it green" }), ctx()).kind).toBe("collect");
  });

  it("collects channel messages without a mention while a burst is open", () => {
    const r = route(msg({ text: "and the font bigger" }), ctx({ hasOpenBurst: (k) => k === "C1:top:U1" }));
    expect(r.kind).toBe("collect");
  });

  it("routes thread replies in a Cookie thread as follow-ups", () => {
    const r = route(msg({ ts: "101.1", threadTs: "100.1", text: "make it bigger" }), ctx({ findThread: () => row }));
    expect(r).toMatchObject({ kind: "collect", key: "C1:100.1:U1", anchorTs: "100.1", row });
  });

  it("flags thread follow-ups that tag someone else without naming Cookie", () => {
    const t = (text: string) => route(msg({ ts: "101.1", threadTs: "100.1", text }), ctx({ findThread: () => row }));
    expect(t("<@U9> is this good?")).toMatchObject({ kind: "collect", toOthers: true });
    expect(t("<@U9|bhanu> is this good?")).toMatchObject({ toOthers: true });
    expect(t("Cookie, push it once <@U9> approves")).not.toHaveProperty("toOthers");
    expect(t(`<@${BOT}> <@U9> please push it`)).not.toHaveProperty("toOthers");
    expect(t("make it bigger")).not.toHaveProperty("toOthers");
  });

  it("ignores replies in unrelated threads unless mentioned", () => {
    expect(route(msg({ ts: "101.1", threadTs: "100.1", text: "ok" }), ctx()).kind).toBe("ignore");
    expect(route(msg({ ts: "101.1", threadTs: "100.1", text: `<@${BOT}> help` }), ctx()).kind).toBe("collect");
  });

  it("handles retry in a Cookie thread", () => {
    expect(route(msg({ ts: "101.1", threadTs: "100.1", text: "retry" }), ctx({ findThread: () => row }))).toEqual({
      kind: "retry",
      row,
    });
  });

  it("only reacts to thanks", () => {
    expect(route(msg({ channelType: "im", text: "thanks!" }), ctx())).toEqual({
      kind: "react_only",
      reaction: SIGNATURE_REACTION,
    });
  });

  it("treats addressing Cookie by nickname like a mention", () => {
    expect(route(msg({ text: "Cookio, make the CTA green" }), ctx())).toMatchObject({
      kind: "collect",
      text: "Cookio, make the CTA green",
    });
  });

  it("treats an untagged message as for Cookie while that person is mid-conversation with it", () => {
    const text = "what apps do we have in RTR and how are they related?";
    expect(route(msg({ text }), ctx()).kind).toBe("ignore");
    expect(route(msg({ text }), ctx({ inConversation: (c, u) => c === "C1" && u === "U1" })).kind).toBe("collect");
    expect(route(msg({ text, user: "U2" }), ctx({ inConversation: (_c, u) => u === "U1" })).kind).toBe("ignore");
  });

  it("answers every top-level message in a listening channel", () => {
    const text = "How many new users have we had on prod in the last 30 days?";
    expect(route(msg({ text }), ctx()).kind).toBe("ignore");
    expect(route(msg({ text, user: "U2" }), ctx({ isListening: (c) => c === "C1" })).kind).toBe("collect");
    // Unrelated threads stay ignored even when listening.
    expect(route(msg({ text, ts: "101.1", threadTs: "100.1" }), ctx({ isListening: () => true })).kind).toBe("ignore");
  });

  it("turns listen mode on and off with a command", () => {
    expect(route(msg({ text: `<@${BOT}> listen here` }), ctx())).toEqual({ kind: "listen", on: true });
    expect(route(msg({ text: "Cookie, listen to everything here" }), ctx())).toEqual({ kind: "listen", on: true });
    expect(route(msg({ text: "stop listening" }), ctx({ isListening: () => true }))).toEqual({ kind: "listen", on: false });
    expect(route(msg({ text: `<@${BOT}> listen here`, channelType: "im" }), ctx()).kind).toBe("collect");
  });

  it("turns away users who aren't allowed", () => {
    expect(route(msg({ text: `<@${BOT}> hi` }), ctx({ isAllowed: () => false }))).toEqual({
      kind: "not_allowed",
      replyTs: "100.1",
    });
  });
});
