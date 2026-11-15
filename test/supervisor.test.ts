import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { Supervisor, type NewRequestInput, type SlackPort } from "../src/runs/supervisor.ts";
import { Store } from "../src/store/db.ts";
import type { T3Port, ThreadView } from "../src/agent/t3.ts";

class FakeSlack implements SlackPort {
  posts: Array<{ channel: string; threadTs: string; text: string; broadcast?: boolean; ts: string }> = [];
  updates: Array<{ ts: string; text: string }> = [];
  uploads: Array<Array<{ path: string; title: string }>> = [];
  dms: string[] = [];
  #n = 0;
  async post(channel: string, threadTs: string, text: string, opts: { broadcast?: boolean } = {}) {
    const ts = `m${++this.#n}`;
    this.posts.push({ channel, threadTs, text, broadcast: opts.broadcast, ts });
    return ts;
  }
  async update(_c: string, ts: string, text: string) {
    this.updates.push({ ts, text });
  }
  async upload(_c: string, _t: string, files: Array<{ path: string; title: string }>) {
    this.uploads.push(files);
  }
  async dm(_u: string, text: string) {
    this.dms.push(text);
  }
}

class FakeT3 implements T3Port {
  started: Array<{ prompt: string }> = [];
  sent: Array<{ threadId: string; prompt: string }> = [];
  view: ThreadView = { threadId: "t1", status: "running", latestRunId: "run:1", pendingRequestCount: 0, messages: [] };
  startError: Error | null = null;
  showError: Error | null = null;
  async ensureProject() {}
  async start(_dir: string, prompt: string) {
    if (this.startError) throw this.startError;
    this.started.push({ prompt });
    return { threadId: "t1" };
  }
  async send(threadId: string, prompt: string) {
    this.sent.push({ threadId, prompt });
  }
  async show() {
    if (this.showError) throw this.showError;
    return structuredClone(this.view);
  }
  finish(runId: string, text: string, status = "completed") {
    this.view = {
      ...this.view,
      status,
      latestRunId: runId,
      model: "claude-opus-5-5",
      providerInstanceId: "claudeAgent",
      link: "https://app.t3.codes/t1",
      messages: [{ role: "assistant", runId, text }],
    };
  }
}

const result = (obj: object) => `\n\n\`\`\`json cookie-result\n${JSON.stringify(obj)}\n\`\`\``;

describe("Supervisor", () => {
  let now: number;
  let slack: FakeSlack;
  let t3: FakeT3;
  let store: Store;
  let workspace: string;
  let sup: Supervisor;

  const input = (over: Partial<NewRequestInput> = {}): NewRequestInput => ({
    channel: "C1",
    threadTs: "100.1",
    requester: { id: "U1", name: "Priya" },
    channelKind: "channel",
    channelName: "marketing",
    messages: ["make the CTA green"],
    opening: "Preheating the oven 🍪",
    ...over,
  });

  function make(maxConcurrentRuns = 5) {
    sup = new Supervisor({
      config: {
        botName: "Cookie",
        adminSlackId: "UADMIN",
        workspace,
        maxConcurrentRuns,
        heartbeatMs: 180_000,
        runTimeoutMs: 45 * 60_000,
      },
      store,
      t3,
      slack,
      cookieMode: "# Cookie mode",
      now: () => now,
      rand: () => 0,
      log: () => {},
    });
  }

  beforeEach(() => {
    now = 1_000_000;
    slack = new FakeSlack();
    t3 = new FakeT3();
    store = new Store(":memory:", () => now);
    workspace = mkdtempSync(path.join(os.tmpdir(), "cookie-test-"));
    make();
  });

  it("starts a run, posts a status message, and delivers the reply with footer, media and PR", async () => {
    const row = await sup.submitNew(input({ messages: ["change tagline", "make CTA green"] }));
    expect(row.status).toBe("running");
    expect(t3.started[0]!.prompt).toContain("> change tagline");
    expect(slack.posts[0]!.text).toContain("Got your 2 messages");

    const out = sup.outputsDir(row.id);
    mkdirSync(out, { recursive: true });
    writeFileSync(path.join(out, "after.png"), "png");
    t3.finish(
      "run:1",
      "All done, CTA is green." +
        result({
          status: "done",
          prUrl: "https://github.com/o/r/pull/7",
          summary: "CTA → neon green",
          media: [
            { kind: "after", path: path.join(out, "after.png") },
            { kind: "secret", path: "/etc/passwd" },
          ],
        }),
    );
    await sup.tick();

    // The answer is a new message (Slack notifies on new messages, not edits)…
    const reply = slack.posts.find((p) => p.text.includes("All done, CTA is green."))!;
    expect(reply).toBeDefined();
    expect(reply.ts).not.toBe(row.statusMsgTs);
    // …and the status message is edited into a short "done" line.
    expect(slack.updates.at(-1)).toMatchObject({ ts: row.statusMsgTs, text: expect.stringContaining("Baked in") });
    expect(reply.text).toContain("Cookie · claude-opus-5-5 via claudeAgent · requested by <@U1>");
    expect(reply.text).not.toContain("cookie-result");
    expect(slack.uploads).toHaveLength(1);
    expect(slack.uploads[0]!.map((f) => path.basename(f.path))).toEqual(["after.png"]);
    const done = slack.posts.at(-1)!;
    expect(done.text).toContain("https://github.com/o/r/pull/7");
    expect(done.broadcast).toBe(true);
    expect(store.get(row.id)!.status).toBe("done");
  });

  it("does not finish on the baseline run before T3 picks up a follow-up", async () => {
    const row = await sup.submitNew(input());
    t3.finish("run:1", "first" + result({ status: "answered" }));
    await sup.tick();
    expect(store.get(row.id)!.status).toBe("done");

    await sup.submitFollowUp(store.get(row.id)!, { id: "U1", name: "Priya" }, ["make it bigger"]);
    expect(t3.sent[0]!.prompt).toContain("> make it bigger");
    await sup.tick(); // T3 still reports run:1 completed
    expect(store.get(row.id)!.status).toBe("running");

    t3.finish("run:2", "bigger now" + result({ status: "done" }));
    await sup.tick();
    expect(store.get(row.id)!.status).toBe("done");
    expect(slack.posts.some((p) => p.text.includes("bigger now"))).toBe(true);
  });

  it("queues beyond the concurrency limit and starts the next when a slot frees", async () => {
    make(1);
    const a = await sup.submitNew(input({ threadTs: "1.1" }));
    const b = await sup.submitNew(input({ threadTs: "2.2" }));
    expect(store.get(a.id)!.status).toBe("running");
    expect(store.get(b.id)!.status).toBe("queued");
    expect(slack.updates.some((u) => u.text.includes("next in the oven"))).toBe(true);

    t3.finish("run:1", "ok" + result({ status: "answered" }));
    await sup.tick();
    expect(store.get(a.id)!.status).toBe("done");
    expect(store.get(b.id)!.status).toBe("running");
  });

  it("posts a cookie failure and alerts the admin when T3 can't start", async () => {
    t3.startError = new Error("connect ECONNREFUSED 127.0.0.1:3773");
    const row = await sup.submitNew(input());
    expect(store.get(row.id)!.status).toBe("failed");
    expect(slack.updates.at(-1)!.text).toContain("oven won't turn on");
    expect(slack.dms[0]).toContain("ECONNREFUSED");
  });

  it("fails after repeated poll errors", async () => {
    const row = await sup.submitNew(input());
    t3.showError = new Error("socket hang up");
    for (let i = 0; i < 5; i++) await sup.tick();
    expect(store.get(row.id)!.status).toBe("failed");
  });

  it("sends a heartbeat and times out long runs", async () => {
    const row = await sup.submitNew(input());
    now += 181_000;
    await sup.tick();
    expect(slack.updates.at(-1)!.text).toContain("Still baking… (3 min)");

    now += 45 * 60_000;
    await sup.tick();
    expect(store.get(row.id)!.status).toBe("failed");
    expect(slack.updates.at(-1)!.text).toMatch(/burn/);
  });

  it("retries a failed request in the same T3 thread", async () => {
    const row = await sup.submitNew(input());
    t3.finish("run:1", "could not do it" + result({ status: "failed", summary: "tests fail" }));
    await sup.tick();
    expect(store.get(row.id)!.status).toBe("failed");
    expect(slack.dms.at(-1)).toContain("tests fail");

    await sup.retry(store.get(row.id)!);
    expect(store.get(row.id)!.status).toBe("running");
    expect(t3.sent.at(-1)!.prompt).toContain("Please retry");
  });

  it("doesn't fail a run while T3 is still creating its thread", async () => {
    let releaseStart!: () => void;
    const gate = new Promise<void>((r) => (releaseStart = r));
    const realStart = t3.start.bind(t3);
    t3.start = async (dir, prompt) => {
      await gate;
      return realStart(dir, prompt);
    };

    const pending = sup.submitNew(input());
    await new Promise((r) => setImmediate(r)); // submitNew is now waiting on `t3 thread start`
    const row = store.listByStatus("running")[0]!;
    expect(row.t3ThreadId).toBeNull();

    await sup.tick(); // the poll lands in the gap
    expect(store.get(row.id)!.status).toBe("running");
    expect(slack.dms).toEqual([]);

    releaseStart();
    await pending;
    expect(store.get(row.id)!).toMatchObject({ status: "running", t3ThreadId: "t1" });
  });

  it("recovers after a restart: fails runs that never reached T3", async () => {
    store.create({
      id: "orphan",
      channel: "C1",
      threadTs: "9.9",
      requesterId: "U1",
      requesterName: "Priya",
      channelKind: "channel",
      channelName: null,
      permalink: null,
      status: "running",
      statusMsgTs: "m0",
    });
    await sup.recover();
    expect(store.get("orphan")!.status).toBe("failed");
    expect(slack.updates.at(-1)!.text).toContain("restart");
  });
});
