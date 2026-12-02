import { mkdirSync, mkdtempSync, utimesSync, writeFileSync, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { applyCleanup, formatPlan, planCleanup } from "../src/worker/retention.ts";
import { Store } from "../src/store/db.ts";
import { workspaceData } from "../src/brand.ts";

const DAY = 24 * 3600_000;

function aged(p: string, daysOld: number, now: number) {
  const t = (now - daysOld * DAY) / 1000;
  utimesSync(p, t, t);
}

describe("cleanup", () => {
  it("previews, then removes, only old inbox batches and finished requests' outputs", () => {
    const now = Date.now();
    const ws = mkdtempSync(path.join(os.tmpdir(), "retention-"));
    const store = new Store(":memory:");
    // The worker's own folders sit in its data folder; the workspace's own inbox/ and runs/ are the user's.
    const mk = (rel: string, daysOld: number, bytes = 10, base = workspaceData(ws)) => {
      const dir = path.join(base, rel);
      mkdirSync(dir, { recursive: true });
      const f = path.join(dir, "f.bin");
      writeFileSync(f, Buffer.alloc(bytes));
      aged(f, daysOld, now);
      aged(dir, daysOld, now);
      return dir;
    };
    const oldInbox = mk("inbox/old", 30, 2048);
    const newInbox = mk("inbox/new", 2);
    const doneRun = mk("runs/done1", 40);
    const runningRun = mk("runs/run1", 40);
    store.create({
      id: "done1",
      channel: "C1",
      threadTs: "1",
      requesterId: "U1",
      requesterName: "P",
      channelKind: "dm",
      channelName: null,
      permalink: null,
      status: "done",
    });
    store.create({
      id: "run1",
      channel: "C1",
      threadTs: "2",
      requesterId: "U1",
      requesterName: "P",
      channelKind: "dm",
      channelName: null,
      permalink: null,
      status: "running",
    });
    // A folder whose own date is old but holds a recent file is still in use.
    const touched = mk("runs/touched", 40);
    writeFileSync(path.join(touched, "new.txt"), "x");

    const usersOwn = [mk("inbox/mine", 90, 10, ws), mk("runs/mine", 90, 10, ws)];

    const plan = planCleanup(ws, store, 14, now);
    expect(plan.map((i) => path.relative(workspaceData(ws), i.path)).sort()).toEqual([path.join("inbox", "old"), path.join("runs", "done1")]);
    expect(formatPlan(plan, 14)).toBe(
      [
        "Older than 14 days, would be removed:",
        "- downloaded Slack files (inbox): 1 (2 KB)",
        "- request outputs folders (runs): 1 (10 B)",
        "",
        "Nothing in Slack, Jira, GitHub or T3 is touched. Run again with --yes to remove them.",
      ].join("\n"),
    );
    // The preview removed nothing.
    expect(existsSync(oldInbox)).toBe(true);
    expect(applyCleanup(plan)).toBe(2);
    expect([oldInbox, doneRun].map(existsSync)).toEqual([false, false]);
    expect([newInbox, runningRun, touched, ...usersOwn].map(existsSync)).toEqual([true, true, true, true, true]);
    expect(formatPlan(planCleanup(ws, store, 14, now), 14)).toBe("Nothing older than 14 days in the inbox or outputs folders.");
  });

  it("copes with a workspace that has no inbox or runs folder yet", () => {
    const ws = mkdtempSync(path.join(os.tmpdir(), "retention-"));
    expect(planCleanup(ws, new Store(":memory:"), 14)).toEqual([]);
  });
});
