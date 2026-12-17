import { mkdirSync, mkdtempSync, utimesSync, writeFileSync, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { applyCleanup, biggerThan, formatPlan, planCleanup, pruneHeavy } from "../src/worker/retention.ts";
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

describe("pruneHeavy", () => {
  const opts = { days: 2, minBytes: 1000 };
  const req = (store: Store, id: string, status: string) =>
    store.create({
      id,
      channel: "C1",
      threadTs: id,
      requesterId: "U1",
      requesterName: "P",
      channelKind: "dm",
      channelName: null,
      permalink: null,
      status: status as never,
    });
  const file = (p: string, bytes: number) => {
    mkdirSync(path.dirname(p), { recursive: true });
    writeFileSync(p, Buffer.alloc(bytes));
  };

  it("removes big folders from requests quiet for the set days, keeping small files and folders", async () => {
    const now = Date.now();
    const ws = mkdtempSync(path.join(os.tmpdir(), "heavy-"));
    const runs = path.join(workspaceData(ws), "runs");
    // Requests made 3 days ago: quiet past the 2 days.
    let clock = now - 3 * DAY;
    const store = new Store(":memory:", () => clock);
    req(store, "old", "done");
    req(store, "asking", "needs_input");
    req(store, "busy", "running");
    clock = now;
    req(store, "fresh", "done");
    for (const id of ["old", "asking", "busy", "fresh"]) {
      file(path.join(runs, id, "security-review", "node_modules", "big.bin"), 2000);
      file(path.join(runs, id, "report.pdf"), 5000);
      file(path.join(runs, id, "assets", "shot.png"), 100);
    }
    const gone = await pruneHeavy(ws, store, now, opts);
    expect(gone).toEqual([path.join(runs, "old", "security-review")]);
    // The big clone went; a big file and a small folder at the top stay.
    expect(existsSync(path.join(runs, "old", "security-review"))).toBe(false);
    expect(existsSync(path.join(runs, "old", "report.pdf"))).toBe(true);
    expect(existsSync(path.join(runs, "old", "assets", "shot.png"))).toBe(true);
    // Waiting on an answer, running, or active lately: untouched.
    for (const id of ["asking", "busy", "fresh"]) expect(existsSync(path.join(runs, id, "security-review"))).toBe(true);
  });

  it("leaves alone a folder in runs/ that isn't a request's, however old", async () => {
    const now = Date.now();
    const ws = mkdtempSync(path.join(os.tmpdir(), "heavy-"));
    const runs = path.join(workspaceData(ws), "runs");
    // An agent's clone straight in runs/: removing its .git would leave a broken checkout.
    file(path.join(runs, "some-repo-clone", ".git", "objects.bin"), 2000);
    aged(path.join(runs, "some-repo-clone"), 30, now);
    expect(await pruneHeavy(ws, new Store(":memory:"), now, opts)).toEqual([]);
    expect(existsSync(path.join(runs, "some-repo-clone", ".git"))).toBe(true);
  });

  it("keeps an open draft's clone (committed locally, not pushed), and trims it once there's a PR", async () => {
    const now = Date.now();
    const ws = mkdtempSync(path.join(os.tmpdir(), "heavy-"));
    const runs = path.join(workspaceData(ws), "runs");
    const clock = now - 5 * DAY;
    const store = new Store(":memory:", () => clock);
    req(store, "draft", "done");
    store.update("draft", { draftAt: clock });
    file(path.join(runs, "draft", "repo", "a.bin"), 2000);
    expect(await pruneHeavy(ws, store, now, opts)).toEqual([]);
    store.update("draft", { prUrl: "https://github.com/o/r/pull/1" });
    expect(await pruneHeavy(ws, store, now, opts)).toEqual([path.join(runs, "draft", "repo")]);
  });

  it("does nothing when there's no runs folder yet", async () => {
    const ws = mkdtempSync(path.join(os.tmpdir(), "heavy-"));
    expect(await pruneHeavy(ws, new Store(":memory:"), Date.now(), opts)).toEqual([]);
  });

  it("counts a folder's files until they pass the limit", async () => {
    const d = mkdtempSync(path.join(os.tmpdir(), "big-"));
    file(path.join(d, "a", "x.bin"), 600);
    file(path.join(d, "b", "y.bin"), 600);
    expect(await biggerThan(d, 1000)).toBe(true);
    expect(await biggerThan(path.join(d, "a"), 1000)).toBe(false);
    expect(await biggerThan(path.join(d, "missing"), 1)).toBe(false);
  });
});
