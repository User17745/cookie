import { describe, expect, it } from "vitest";
import { otherWork, plainHome } from "../src/worker/home.ts";
import { homeSpec } from "../src/jira/widgets.ts";
import { cleanHome } from "../src/slack/widgets.ts";
import { Store } from "../src/store/db.ts";

const H = 3600_000;

function rows(now: number) {
  const store = new Store(":memory:", () => now);
  const mk = (id: string, status: string, over: Record<string, unknown> = {}) =>
    store.create({
      id,
      channel: "C1",
      threadTs: id,
      requesterId: "U1",
      requesterName: "P",
      channelKind: "channel",
      channelName: "web",
      permalink: `https://x.slack.com/p/${id}`,
      status: status as never,
      requestText: `do ${id}\nmore`,
      ...over,
    });
  mk("run", "running", { turnStartedAt: now - 12 * 60_000, turns: 1 });
  mk("q", "queued");
  mk("ask", "needs_input", { channelKind: "dm" });
  mk("bad", "failed", { error: "T3 run failed", prUrl: "https://github.com/o/r/pull/3" });
  mk("stopped", "failed", { error: "Stopped by you." });
  mk("ok", "done");
  mk("ticket", "running", { jiraKey: "BUG-1" });
  return store;
}

describe("Home tab: the owner's other conversations", () => {
  it("sorts Slack and GitHub conversations into waiting, running and recent, with turn-bound buttons", () => {
    const now = 1_000 * H;
    const w = otherWork(rows(now), now, true);
    expect(w.running.map((l) => l.text)).toEqual([
      "*<https://x.slack.com/p/run|do run>* · #web\nWorking, 12 min in.",
      "*<https://x.slack.com/p/q|do q>* · #web\nWaiting for a free slot.",
    ]);
    expect(w.running[0]!.widget!.buttons![0]).toMatchObject({ action: "run_stop", ref: "run:run:1" });
    expect(w.waiting.map((l) => l.text)).toEqual([
      "*<https://x.slack.com/p/ask|do ask>* · DM\nThe agent asked you something. Reply in the thread.",
      "*<https://x.slack.com/p/bad|do bad>* · #web · <https://github.com/o/r/pull/3|PR>\nFailed 0 min ago.",
    ]);
    expect(w.waiting[1]!.widget!.buttons![0]).toMatchObject({ action: "run_retry", ref: "retry:bad:0" });
    expect(w.recent.map((l) => l.text.split("\n")[1])).toEqual(["Stopped 0 min ago.", "Answered 0 min ago."]);
    // Jira jobs are Jira's to show.
    expect(JSON.stringify(w)).not.toContain("BUG-1");
  });

  it("leaves out anything older than a week, and buttons when the relay has none", () => {
    const now = 1_000 * H;
    const w = otherWork(rows(now), now + 8 * 24 * H, false);
    expect([...w.waiting, ...w.running, ...w.recent]).toEqual([]);
    const fresh = otherWork(rows(now), now, false);
    expect([...fresh.waiting, ...fresh.running].some((l) => l.widget)).toBe(false);
    // An older relay: Stop still, no Retry.
    const old = otherWork(rows(now), now, true, false);
    expect(old.running[0]!.widget).toBeDefined();
    expect(old.waiting.some((l) => l.widget)).toBe(false);
  });

  it("passes the relay's checks, without Jira and alongside it", () => {
    const now = 1_000 * H;
    const w = otherWork(rows(now), now, true);
    const plain = cleanHome(plainHome(w));
    expect(plain.title).toBe("Your work");
    expect(plain.sections.map((s) => s.items.length)).toEqual([2, 2, 2]);
    const merged = cleanHome(
      homeSpec({ waiting: [], running: [{ key: "BUG-1", url: "https://j/BUG-1", summary: "Fix", line: "Building." }], recent: [], otherRunning: 2, other: w }),
    );
    expect(merged.sections[1]!.items.map((i) => i.text.split("\n")[0])).toEqual([
      "*<https://j/BUG-1|BUG-1>* · Fix",
      "*<https://x.slack.com/p/run|do run>* · #web",
      "*<https://x.slack.com/p/q|do q>* · #web",
    ]);
    // Listed, so not counted again in the note.
    expect(merged.note).not.toContain("other conversation");
  });
});
