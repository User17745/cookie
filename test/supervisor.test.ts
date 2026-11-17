import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { Supervisor, type NewRequestInput, type SlackPort } from "../src/runs/supervisor.ts";
import { Store } from "../src/store/db.ts";
import type { StartOptions, T3Port, ThreadView } from "../src/agent/t3.ts";
import { DEFAULT_TIER_MODELS } from "../src/agent/tiers.ts";
import type { TurnUsage } from "../src/agent/usage.ts";
import { isStatusQuestion, splitBubbles } from "../src/runs/supervisor.ts";

interface Post {
  channel: string;
  threadTs: string | null;
  text: string;
  broadcast?: boolean;
  footer?: string;
  ts: string;
}

class FakeSlack implements SlackPort {
  posts: Post[] = [];
  updates: Array<{ ts: string; text: string }> = [];
  removed: string[] = [];
  uploads: Array<Array<{ path: string; title: string }>> = [];
  dms: string[] = [];
  /** Everything Cookie showed in threads, in order (posts and edits). */
  said: string[] = [];
  #n = 0;
  async post(channel: string, threadTs: string | null, text: string, opts: { broadcast?: boolean; footer?: string } = {}) {
    const ts = `m${++this.#n}`;
    this.posts.push({ channel, threadTs, text, broadcast: opts.broadcast, footer: opts.footer, ts });
    this.said.push(text);
    return ts;
  }
  async update(_c: string, ts: string, text: string) {
    this.updates.push({ ts, text });
    this.said.push(text);
  }
  async remove(_c: string, ts: string) {
    this.removed.push(ts);
  }
  async upload(_c: string, _t: string, files: Array<{ path: string; title: string }>) {
    this.uploads.push(files);
  }
  async dm(_u: string, text: string) {
    this.dms.push(text);
  }
  last(): string {
    return this.said.at(-1) ?? "";
  }
}

class FakeT3 implements T3Port {
  started: Array<{ prompt: string; provider?: string; model?: string; threadId: string }> = [];
  sent: Array<{ threadId: string; prompt: string }> = [];
  view: ThreadView = { threadId: "t1", status: "running", latestRunId: "run:1", pendingRequestCount: 0, messages: [] };
  startError: Error | null = null;
  showError: Error | null = null;
  async ensureProject() {}
  async start(_dir: string, prompt: string, opts: StartOptions = {}) {
    if (this.startError) throw this.startError;
    const threadId = `t${this.started.length + 1}`;
    this.started.push({ prompt, provider: opts.provider, model: opts.model, threadId });
    // A fresh thread: running, no finished run yet.
    this.view = { threadId, status: "running", latestRunId: null, pendingRequestCount: 0, messages: [] };
    return { threadId };
  }
  async send(threadId: string, prompt: string) {
    this.sent.push({ threadId, prompt });
  }
  /** Front-desk replies; null makes ask() fail so the fallback is used. */
  deskReply: string | null = null;
  asked: Array<{ prompt: string; model?: string }> = [];
  async ask(_dir: string, prompt: string, opts: StartOptions = {}) {
    this.asked.push({ prompt, model: opts.model });
    if (this.deskReply === null) throw new Error("no desk");
    return this.deskReply;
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
const STATUS_DELAY = 20_000;

describe("Supervisor", () => {
  let now: number;
  let slack: FakeSlack;
  let t3: FakeT3;
  let store: Store;
  let workspace: string;
  let sup: Supervisor;
  let usage: TurnUsage | null;
  let prState: string | null;

  const input = (over: Partial<NewRequestInput> = {}): NewRequestInput => ({
    channel: "C1",
    threadTs: "100.1",
    requester: { id: "U1", name: "Priya" },
    channelKind: "channel",
    channelName: "marketing",
    messages: ["make the CTA green"],
    opening: "Preheating the oven 🍪",
    tier: "code",
    ...over,
  });

  function make(maxConcurrentRuns = 5, allowedUserIds: Set<string> | null = null) {
    sup = new Supervisor({
      config: {
        botName: "Cookie",
        allowedUserIds,
        adminSlackId: "UADMIN",
        workspace,
        maxConcurrentRuns,
        heartbeatMs: 180_000,
        runTimeoutMs: 45 * 60_000,
        statusDelayMs: STATUS_DELAY,
        tierModels: DEFAULT_TIER_MODELS,
        draftFollowUpMs: 4 * 3600_000,
      },
      store,
      t3,
      slack,
      cookieMode: "# Cookie mode",
      prSkill: "---\nname: cookie-pr\n---\n# Cookie PR\nWatch CI with gh pr checks.",
      usage: () => usage,
      prState: async () => prState,
      sleep: async () => {},
      now: () => now,
      rand: () => 0,
      log: () => {},
    });
  }

  beforeEach(() => {
    now = 1_000_000;
    usage = null;
    prState = null;
    slack = new FakeSlack();
    t3 = new FakeT3();
    store = new Store(":memory:", () => now);
    workspace = mkdtempSync(path.join(os.tmpdir(), "cookie-test-"));
    make();
  });

  it("answers a quick request with just the reply: no status message", async () => {
    const row = await sup.submitNew(input({ messages: ["hey cook"] }));
    expect(slack.posts).toEqual([]);

    t3.finish("run:1", "Hi Priya!" + result({ status: "answered", summary: "Said hi" }));
    now += 5_000;
    await sup.tick();

    expect(slack.posts).toHaveLength(1);
    expect(slack.posts[0]).toMatchObject({ text: "Hi Priya!" });
    expect(slack.updates).toEqual([]);
    expect(store.get(row.id)!).toMatchObject({ status: "done", replySummary: "Said hi" });
  });

  it("posts a status message for a slow run, then removes it when the answer arrives", async () => {
    const row = await sup.submitNew(input({ messages: ["change tagline", "make CTA green"] }));
    expect(row.status).toBe("running");
    expect(t3.started[0]!.prompt).toContain("> change tagline");

    await sup.tick(); // still quick: nothing yet
    expect(slack.posts).toEqual([]);
    now += STATUS_DELAY;
    await sup.tick(); // slow, but the agent hasn't said anything yet: the reaction is enough
    expect(slack.posts).toEqual([]);
    t3.view = { ...t3.view, messages: [{ role: "assistant", runId: "run:x", text: "Changing the tagline and running the tests." }], latestRunId: "run:x" };
    await sup.tick();
    expect(slack.posts[0]!.text).toBe("⏳ _Changing the tagline and running the tests._");
    const statusTs = slack.posts[0]!.ts;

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

    const reply = slack.posts.find((p) => p.text.includes("All done, CTA is green."))!;
    expect(reply.text).not.toContain("cookie-result");
    expect(reply.footer).toBe("claude-opus-5-5 (code) · for <@U1> · <https://app.t3.codes/t1|T3 thread>");
    expect(slack.removed).toEqual([statusTs]);
    expect(slack.uploads).toHaveLength(1);
    expect(slack.uploads[0]!.map((f) => path.basename(f.path))).toEqual(["after.png"]);
    const done = slack.posts.at(-1)!;
    expect(done.text).toBe("🍪 <@U1>, your PR is ready for review: <https://github.com/o/r/pull/7|pull request>");
    expect(done.broadcast).toBe(true);
    expect(store.get(row.id)!.status).toBe("done");
  });

  it("leaves the requester out of the footer in DMs", async () => {
    await sup.submitNew(input({ channelKind: "dm" }));
    t3.finish("run:1", "ok" + result({ status: "answered" }));
    await sup.tick();
    expect(slack.posts[0]!.footer).toBe("claude-opus-5-5 (code) · <https://app.t3.codes/t1|T3 thread>");
  });

  it("tells the agent about earlier conversations in the same channel only", async () => {
    const first = await sup.submitNew(input({ channel: "D1", channelKind: "dm", threadTs: "1.1", messages: ["hey cookio"] }));
    t3.finish("run:1", "Hi! I can answer questions…" + result({ status: "answered", summary: "Greeted and listed abilities" }));
    await sup.tick();
    expect(store.get(first.id)!.status).toBe("done");

    // Same person, other channel: nothing from the DM leaks in.
    await sup.submitNew(input({ channel: "C9", threadTs: "2.2", messages: ["cookie, status?"] }));
    expect(t3.started.at(-1)!.prompt).not.toContain("Earlier conversations");

    // Same person, same DM: the earlier exchange is included.
    await sup.submitNew(input({ channel: "D1", channelKind: "dm", threadTs: "3.3", messages: ["yo cook"] }));
    const prompt = t3.started.at(-1)!.prompt;
    expect(prompt).toContain("Earlier conversations with Priya here");
    expect(prompt).toContain('asked "hey cookio" → Greeted and listed abilities');
    expect(prompt).toContain("don't introduce yourself");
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
    expect(slack.said.some((t) => t.includes("next in the oven"))).toBe(true);

    t3.finish("run:1", "ok" + result({ status: "answered" }));
    await sup.tick();
    expect(store.get(a.id)!.status).toBe("done");
    expect(store.get(b.id)!.status).toBe("running");
  });

  it("posts a cookie failure and alerts the admin when T3 can't start", async () => {
    t3.startError = new Error("connect ECONNREFUSED 127.0.0.1:3773");
    const row = await sup.submitNew(input());
    expect(store.get(row.id)!.status).toBe("failed");
    expect(slack.last()).toContain("oven won't turn on");
    expect(slack.dms[0]).toContain("ECONNREFUSED");
  });

  it("doesn't DM the admin about their own failed requests", async () => {
    t3.startError = new Error("connect ECONNREFUSED 127.0.0.1:3773");
    await sup.submitNew(input({ requester: { id: "UADMIN", name: "Abhishek" } }));
    expect(slack.last()).toContain("oven won't turn on");
    expect(slack.dms).toEqual([]);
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
    expect(slack.last()).toBe("⏳ Still working (3 min)");

    now += 45 * 60_000;
    await sup.tick();
    expect(store.get(row.id)!.status).toBe("failed");
    expect(slack.last()).toMatch(/burn/);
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

  it("starts each tier on its own model", async () => {
    await sup.submitNew(input({ threadTs: "1.1", tier: "chat" }));
    await sup.submitNew(input({ threadTs: "2.2", tier: "agentic" }));
    await sup.submitNew(input({ threadTs: "3.3", tier: "code" }));
    expect(t3.started.map((s) => s.model)).toEqual(["claude-haiku-5-5", "claude-sonnet-5-5", "claude-opus-5-5"]);
    expect(t3.started[0]!.prompt).toContain("You are running as the *chat* tier");
    expect(t3.started[2]!.prompt).not.toContain('"escalate" with "escalateTo"');
  });

  it("answers a short top-level DM inline, and replies under that answer continue the conversation", async () => {
    const row = await sup.submitNew(
      input({ channel: "D1", channelKind: "dm", threadTs: "5.5", tier: "chat", topLevel: true, messages: ["yo cook"] }),
    );
    t3.finish("run:1", "Hey Priya! What's up?" + result({ status: "answered" }));
    await sup.tick();

    expect(slack.posts[0]).toMatchObject({ threadTs: null, text: "Hey Priya! What's up?" });
    const answerTs = slack.posts[0]!.ts;
    expect(store.findByThread("D1", answerTs)?.id).toBe(row.id);
  });

  it("keeps long answers, channel answers and follow-ups in the thread", async () => {
    await sup.submitNew(input({ channel: "D1", channelKind: "dm", threadTs: "6.6", tier: "answer", topLevel: true }));
    t3.finish("run:1", "x".repeat(800) + result({ status: "answered" }));
    await sup.tick();
    expect(slack.posts.at(-1)!.threadTs).toBe("6.6");

    await sup.submitNew(input({ channel: "C1", threadTs: "7.7", tier: "chat", topLevel: true }));
    t3.finish("run:1", "hi" + result({ status: "answered" }));
    await sup.tick();
    expect(slack.posts.at(-1)!.threadTs).toBe("7.7");
  });

  it("restarts on a bigger model when the agent escalates", async () => {
    const row = await sup.submitNew(input({ tier: "answer", messages: ["make the hero pop"] }));
    expect(t3.started[0]!.model).toBe("claude-haiku-5-5");

    t3.finish(
      "run:1",
      "On it, this needs a code change." + result({ status: "escalate", escalateTo: "code" }),
    );
    await sup.tick();

    expect(slack.posts).toEqual([]); // the hand-off is quiet
    expect(t3.started).toHaveLength(2);
    expect(t3.started[1]).toMatchObject({ model: "claude-opus-5-5", threadId: "t2" });
    expect(t3.started[1]!.prompt).toContain("A smaller model (answer tier) looked first");
    expect(t3.started[1]!.prompt).toContain("> make the hero pop");
    expect(store.get(row.id)!).toMatchObject({ tier: "code", t3ThreadId: "t2", status: "running" });

    t3.finish("run:1", "Done, PR is up." + result({ status: "done", prUrl: "https://github.com/o/r/pull/9" }));
    await sup.tick();
    expect(slack.posts.some((p) => p.text === "Done, PR is up.")).toBe(true);
    expect(store.get(row.id)!.status).toBe("done");
  });

  it("passes the recent chat on when the work moves to a bigger tier", async () => {
    await sup.submitNew(
      input({
        tier: "answer",
        messages: ["Cookie, that was for you"],
        recentChat: [{ who: "Priya", text: "How many new users have we had on prod in the last 30 days?" }],
      }),
    );
    t3.finish("run:1", "On it." + result({ status: "escalate", escalateTo: "agentic" }));
    await sup.tick();
    const prompt = t3.started.at(-1)!.prompt;
    expect(t3.started.at(-1)!.model).toBe("claude-sonnet-5-5");
    expect(prompt).toContain("- Priya: How many new users have we had on prod in the last 30 days?");
  });

  it("moves a finished conversation to a bigger model when a follow-up needs it", async () => {
    const row = await sup.submitNew(input({ tier: "answer", messages: ["what's on the pricing page?"] }));
    t3.finish("run:1", "A hero and a form." + result({ status: "answered", summary: "Hero and form" }));
    await sup.tick();

    await sup.submitFollowUp(store.get(row.id)!, { id: "U1", name: "Priya" }, ["change the form title to X"], "code");
    expect(t3.sent).toEqual([]); // not sent to the small model's thread
    expect(t3.started.at(-1)).toMatchObject({ model: "claude-opus-5-5" });
    const prompt = t3.started.at(-1)!.prompt;
    expect(prompt).toContain(`They first asked: "what's on the pricing page?"`);
    expect(prompt).toContain("Your earlier answer, in short: Hero and form");
    expect(prompt).toContain("> change the form title to X");
    expect(store.get(row.id)!.tier).toBe("code");
  });

  it("describes Cookie as the owner's personal assistant only when access is limited to the owner", async () => {
    make(5, new Set(["UADMIN"]));
    await sup.submitNew(input({ requester: { id: "UADMIN", name: "Abhishek" } }));
    const personal = t3.started.at(-1)!.prompt;
    expect(personal).toContain("You are Abhishek's personal assistant");
    expect(personal).not.toContain("You work for the team");

    make(5, null);
    await sup.submitNew(input({ threadTs: "5.5" }));
    const team = t3.started.at(-1)!.prompt;
    expect(team).toContain("You work for the team through Slack");
    expect(team).not.toContain("personal assistant");
  });

  it("keeps watching a code turn that ends without a result, nudges it, then delivers", async () => {
    const row = await sup.submitNew(input({ tier: "code" }));
    t3.finish("run:1", "Waiting on the full test run before opening the PR.");
    await sup.tick();
    expect(store.get(row.id)).toMatchObject({ status: "running", interimAt: now });
    expect(slack.last()).toContain("Still baking… Waiting on the full test run");
    expect(slack.posts.some((p) => p.footer)).toBe(false); // no final answer posted

    now += 2 * 60_000;
    await sup.tick();
    expect(t3.sent.at(-1)!.prompt).toContain("ended without the cookie-result block");
    expect(store.get(row.id)!.nudges).toBe(1);

    t3.finish("run:2", "PR is up, all checks passed." + result({ status: "done", prUrl: "https://github.com/o/r/pull/5" }));
    await sup.tick();
    expect(store.get(row.id)).toMatchObject({ status: "done", interimAt: null, prUrl: "https://github.com/o/r/pull/5" });
    expect(slack.posts.some((p) => p.text === "PR is up, all checks passed.")).toBe(true);
  });

  it("hands back to the person after two nudges with no result", async () => {
    const row = await sup.submitNew(input({ tier: "agentic" }));
    t3.finish("run:1", "Looking into it…");
    await sup.tick();
    for (let i = 0; i < 2; i++) {
      now += 2 * 60_000;
      await sup.tick();
    }
    expect(t3.sent).toHaveLength(2);
    now += 2 * 60_000;
    await sup.tick();
    expect(store.get(row.id)!.status).toBe("needs_input");
    expect(slack.last()).toContain("Reply `continue`");
  });

  it("still treats a chat answer without a result block as final", async () => {
    const row = await sup.submitNew(input({ tier: "chat" }));
    t3.finish("run:1", "hey!");
    await sup.tick();
    expect(store.get(row.id)!.status).toBe("done");
  });

  it("answers a status question itself while the agent works, without queueing it", async () => {
    const row = await sup.submitNew(input({ tier: "code" }));
    t3.view = { ...t3.view, latestRunId: "run:1", activeRunId: "run:1", messages: [{ role: "assistant", runId: "run:1", text: "Running the browser tests now." }] };
    now += 7 * 60_000;
    await sup.submitFollowUp(store.get(row.id)!, { id: "U1", name: "Priya" }, ["how are we doing?"]);
    expect(t3.sent).toEqual([]);
    expect(slack.last()).toBe("Still on it, 7 min in. Running the browser tests now.");
    expect(store.get(row.id)!.pendingTurns).toBe(1);
  });

  it("closes the request when queued follow-ups were folded into one run", async () => {
    const row = await sup.submitNew(input({ tier: "agentic" }));
    await sup.submitFollowUp(store.get(row.id)!, { id: "U1", name: "Priya" }, ["also check the footer"]);
    expect(store.get(row.id)!.pendingTurns).toBe(2);
    t3.finish("run:1", "Checked both." + result({ status: "answered" }));
    await sup.tick();
    expect(store.get(row.id)!.status).toBe("running"); // still expects one more run
    now += 91_000;
    await sup.tick();
    expect(store.get(row.id)).toMatchObject({ status: "done", pendingTurns: 0 });
  });

  it("delivers every run that finished between checks, keeping the PR link and media", async () => {
    const row = await sup.submitNew(input({ tier: "code" }));
    const r = (n: number) => `run:thread:t1:ordinal:${n}`;
    t3.finish(r(1), "first" + result({ status: "answered" }));
    await sup.tick();
    await sup.submitFollowUp(store.get(row.id)!, { id: "U1", name: "Priya" }, ["ship it"]);
    await sup.submitFollowUp(store.get(row.id)!, { id: "U1", name: "Priya" }, ["also, sorry for the wait?"]);
    expect(store.get(row.id)!.baselineRunId).toBe(r(1));

    const out = sup.outputsDir(row.id);
    mkdirSync(out, { recursive: true });
    writeFileSync(path.join(out, "after.png"), "png");
    t3.view = {
      ...t3.view,
      status: "completed",
      latestRunId: r(3),
      model: "claude-opus-5-5",
      messages: [
        { role: "assistant", runId: r(1), text: "first" },
        { role: "assistant", runId: r(2), text: "PR is up with screenshots." + result({ status: "done", prUrl: "https://github.com/o/r/pull/9", media: [{ kind: "after", path: path.join(out, "after.png") }] }) },
        { role: "assistant", runId: r(3), text: "No worries, all done." + result({ status: "answered" }) },
      ],
    };
    await sup.tick();
    const texts = slack.posts.map((p) => p.text);
    expect(texts.indexOf("PR is up with screenshots.")).toBeGreaterThan(-1);
    expect(texts.indexOf("PR is up with screenshots.")).toBeLessThan(texts.indexOf("No worries, all done."));
    expect(slack.uploads).toHaveLength(1);
    expect(store.get(row.id)).toMatchObject({ status: "done", pendingTurns: 0, prUrl: "https://github.com/o/r/pull/9" });
  });

  it("announces a PR once, not on every later turn", async () => {
    const row = await sup.submitNew(input({ tier: "code" }));
    t3.finish("run:1", "PR is up." + result({ status: "done", prUrl: "https://github.com/o/r/pull/7" }));
    await sup.tick();
    await sup.submitFollowUp(store.get(row.id)!, { id: "U1", name: "Priya" }, ["a bit smaller"]);
    t3.finish("run:2", "Made it smaller, same PR." + result({ status: "done", prUrl: "https://github.com/o/r/pull/7" }));
    await sup.tick();
    expect(slack.posts.filter((p) => p.text.includes("ready for review"))).toHaveLength(1);
    expect(slack.posts.some((p) => p.text === "Made it smaller, same PR.")).toBe(true);
  });

  it("shows the agent's latest progress note in the heartbeat", async () => {
    await sup.submitNew(input({ tier: "code" }));
    t3.view = { ...t3.view, status: "running", latestRunId: "run:1", messages: [{ role: "assistant", runId: "run:1", text: "All checks green, running the code review." }] };
    now += 181_000;
    await sup.tick();
    expect(slack.last()).toBe("⏳ (3 min) _All checks green, running the code review._");
  });

  it("replies to every mid-run message with progress from the run in progress", async () => {
    const row = await sup.submitNew(input({ tier: "code" }));
    // Run 11 is working; the person's earlier message is queued behind it as run 12.
    t3.view = {
      ...t3.view,
      status: "running",
      latestRunId: "run:t:ordinal:12",
      activeRunId: "run:t:ordinal:11",
      messages: [{ role: "assistant", runId: "run:t:ordinal:11", text: "Updating the PR screenshots while the tests run." }],
    };
    now += 4 * 60_000;
    await sup.submitFollowUp(store.get(row.id)!, { id: "U1", name: "Priya" }, ["How much time?"]);
    expect(t3.sent).toEqual([]);
    expect(slack.last()).toBe("Still on it, 4 min in. Updating the PR screenshots while the tests run.");

    await sup.submitFollowUp(store.get(row.id)!, { id: "U1", name: "Priya" }, ["also make the button blue"]);
    expect(t3.sent).toHaveLength(1);
    expect(slack.last()).toContain("4 min in. Updating the PR screenshots");
    expect(slack.last()).toContain("Noted, I'll fold that in after the current step.");
  });

  it("follows up once on a draft that wasn't finalized", async () => {
    const row = await sup.submitNew(input({ tier: "code" }));
    t3.finish("run:1", "Made the button pulse gently, screenshots attached." + result({ status: "done", draft: true, repo: "retirement tool", branch: "cookie/cta-pulse" }));
    await sup.tick();
    expect(store.get(row.id)!.draftAt).toBe(now);
    expect(slack.posts.some((p) => p.text.includes("ready for review"))).toBe(false);

    now += 3 * 3600_000;
    await sup.tick();
    expect(slack.posts.some((p) => p.text.includes("still waiting"))).toBe(false);
    now += 3600_000;
    await sup.tick();
    expect(slack.last()).toBe("<@U1> the draft change (retirement tool · cookie/cta-pulse) is still waiting here. Want me to finalize it (full checks, then a PR), or keep iterating?");
    now += 5 * 3600_000;
    await sup.tick();
    expect(slack.posts.filter((p) => p.text.includes("still waiting"))).toHaveLength(1);
  });

  it("doesn't follow up on a draft once it became a PR", async () => {
    const row = await sup.submitNew(input({ tier: "code" }));
    t3.finish("run:1", "Draft ready." + result({ status: "done", draft: true }));
    await sup.tick();
    await sup.submitFollowUp(store.get(row.id)!, { id: "U1", name: "Priya" }, ["ship it"]);
    t3.finish("run:2", "PR is up." + result({ status: "done", prUrl: "https://github.com/o/r/pull/12" }));
    await sup.tick();
    expect(store.get(row.id)!.draftAt).toBeNull();
    now += 5 * 3600_000;
    await sup.tick();
    expect(slack.posts.some((p) => p.text.includes("still waiting"))).toBe(false);
  });

  it("asks a fast model whether a message that tags someone else is for Cookie", async () => {
    const row = await sup.submitNew(input({ tier: "code", messages: ["review/discuss/plan on one line"] }));
    t3.deskReply = "FOR_COOKIE: no";
    expect(await sup.isForMe(store.get(row.id)!, { id: "U1", name: "Priya" }, ["<@U9> is this good?"], { U9: "Bhanu" })).toBe(false);
    const asked = t3.asked.at(-1)!;
    expect(asked.model).toBe("claude-haiku-5-5");
    expect(asked.prompt).toContain("> @Bhanu is this good?");
    t3.deskReply = "FOR_COOKIE: yes";
    expect(await sup.isForMe(store.get(row.id)!, { id: "U1", name: "Priya" }, ["<@U9> have a look; push it when tests pass"], {})).toBe(true);
    t3.deskReply = null; // the check failing keeps today's behaviour: act on it
    expect(await sup.isForMe(store.get(row.id)!, { id: "U1", name: "Priya" }, ["<@U9> ok?"], {})).toBe(true);
  });

  it("answers mid-run messages with a fast model that sees progress and past durations", async () => {
    const row = await sup.submitNew(input({ tier: "code", messages: ["animate the CTA button"] }));
    store.recordTurn({ requestId: "older", turn: 1, tier: "code", durationMs: 21 * 60_000, status: "done" });
    t3.view = {
      ...t3.view,
      status: "running",
      latestRunId: "run:t:ordinal:3",
      activeRunId: "run:t:ordinal:3",
      messages: [{ role: "assistant", runId: "run:t:ordinal:3", text: "Fix committed. Re-running the full checks." }],
    };
    now += 36 * 60_000;
    t3.deskReply = "If this run passes, about 8 more minutes: the full checks took about 21 min last time.\nFORWARD: no";
    await sup.submitFollowUp(store.get(row.id)!, { id: "U1", name: "Priya" }, ["Judging by previous runs, how much time?"]);

    const asked = t3.asked.at(-1)!;
    expect(asked.model).toBe("claude-haiku-5-5");
    expect(asked.prompt).toContain("- Fix committed. Re-running the full checks.");
    expect(asked.prompt).toContain("running for 36 min");
    expect(asked.prompt).toContain("21 min");
    expect(slack.last()).toBe("If this run passes, about 8 more minutes: the full checks took about 21 min last time.");
    expect(t3.sent).toEqual([]); // a question, not passed on

    t3.deskReply = "Got it, I'll make it a softer pulse once these checks finish.\nFORWARD: yes";
    await sup.submitFollowUp(store.get(row.id)!, { id: "U1", name: "Priya" }, ["actually make it a softer pulse"]);
    expect(t3.sent).toHaveLength(1);
    expect(slack.last()).toBe("Got it, I'll make it a softer pulse once these checks finish.");
  });

  it("records a metrics row per turn with model, tier reason and tokens", async () => {
    usage = { inputTokens: 120, cacheReadTokens: 5000, cacheWriteTokens: 300, outputTokens: 80, reasoningTokens: 0, source: "claude-log" };
    const row = await sup.submitNew(input({ tier: "answer", tierReason: "classifier: default question" }));
    now += 4_000;
    t3.finish("run:1", "ok" + result({ status: "answered" }));
    await sup.tick();
    expect(store.turnMetrics(row.id)).toMatchObject([
      {
        turn: 1,
        tier: "answer",
        tierReason: "classifier: default question",
        model: "claude-opus-5-5",
        provider: "claudeAgent",
        inputTokens: 120,
        cacheReadTokens: 5000,
        cacheWriteTokens: 300,
        outputTokens: 80,
        usageSource: "claude-log",
        durationMs: 4000,
      },
    ]);
  });

  it("remembers and forgets facts by Slack ID, and shows them only to that person", async () => {
    await sup.submitNew(input({ requester: { id: "U1", name: "Priya" } }));
    t3.finish("run:1", "ok" + result({ status: "answered", remember: ["Owns the campaign site", "Prefers tables"] }));
    await sup.tick();
    expect(store.memoriesFor("U1").map((m) => m.fact)).toEqual(["Owns the campaign site", "Prefers tables"]);

    // Another Priya (different Slack ID) gets none of it.
    await sup.submitNew(input({ threadTs: "8.8", requester: { id: "U9", name: "Priya" } }));
    expect(t3.started.at(-1)!.prompt).not.toContain("Prefers tables");

    await sup.submitNew(input({ threadTs: "9.9", requester: { id: "U1", name: "Priya" } }));
    const prompt = t3.started.at(-1)!.prompt;
    expect(prompt).toContain("- Prefers tables");
    expect(prompt).toContain("(Slack ID U1)");
    t3.finish("run:1", "ok" + result({ status: "answered", forget: ["tables"] }));
    await sup.tick();
    expect(store.memoriesFor("U1").map((m) => m.fact)).toEqual(["Owns the campaign site"]);
  });

  it("passes attachments to the agent", async () => {
    await sup.submitNew(input({ tier: "agentic", attachments: ["/w/inbox/x/F1-screenshot.png"] }));
    const prompt = t3.started.at(-1)!.prompt;
    expect(prompt).toContain("## Attached files");
    expect(prompt).toContain("- /w/inbox/x/F1-screenshot.png");
  });

  it("gives code work a per-person folder and the PR skill", async () => {
    await sup.submitNew(input({ tier: "code", requester: { id: "U1", name: "Priya Sharma" } }));
    const prompt = t3.started.at(-1)!.prompt;
    expect(prompt).toContain(path.join(workspace, "users", "U1-priya"));
    expect(prompt).toContain("Watch CI with gh pr checks.");
    expect(prompt).not.toContain("name: cookie-pr"); // frontmatter stripped
    await sup.submitNew(input({ threadTs: "2.2", tier: "chat" }));
    expect(t3.started.at(-1)!.prompt).not.toContain("## Pull requests");
  });

  it("lets the model choose inline bubbles or a thread in DMs", async () => {
    await sup.submitNew(input({ channel: "D1", channelKind: "dm", threadTs: "1.1", tier: "answer", topLevel: true }));
    t3.finish("run:1", "Sure!\n---\nThe hero is the Tax Relax banner." + result({ status: "answered", delivery: "inline" }));
    await sup.tick();
    expect(slack.posts.map((p) => [p.threadTs, p.text, !!p.footer])).toEqual([
      [null, "Sure!", false],
      [null, "The hero is the Tax Relax banner.", true],
    ]);

    await sup.submitNew(input({ channel: "D1", channelKind: "dm", threadTs: "2.2", tier: "chat", topLevel: true }));
    t3.finish("run:1", "A detailed answer." + result({ status: "answered", delivery: "thread" }));
    await sup.tick();
    expect(slack.posts.at(-1)).toMatchObject({ threadTs: "2.2", text: "A detailed answer." });
  });

  it("follows up in the thread when the PR is merged", async () => {
    const row = await sup.submitNew(input({ tier: "code" }));
    t3.finish("run:1", "PR is up." + result({ status: "done", prUrl: "https://github.com/o/r/pull/3" }));
    await sup.tick();
    expect(store.get(row.id)).toMatchObject({ prUrl: "https://github.com/o/r/pull/3", prState: "OPEN" });

    prState = "MERGED";
    await sup.tick(); // too soon: not checked yet
    expect(slack.posts.some((p) => p.text.includes("was merged"))).toBe(false);
    now += 5 * 60_000;
    await sup.tick();
    expect(slack.posts.at(-1)!.text).toContain("<@U1> your change was merged");
    now += 5 * 60_000;
    await sup.tick(); // only once
    expect(slack.posts.filter((p) => p.text.includes("was merged"))).toHaveLength(1);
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
    expect(slack.last()).toContain("restart");
  });
});

describe("splitBubbles", () => {
  it("splits on --- lines into at most three messages", () => {
    expect(splitBubbles("a\n---\nb")).toEqual(["a", "b"]);
    expect(splitBubbles("a\n---\nb\n---\nc\n---\nd")).toEqual(["a", "b", "c\n\nd"]);
    expect(splitBubbles("just one")).toEqual(["just one"]);
  });
});

describe("isStatusQuestion", () => {
  it.each(["how are we doing?", "Cookie, any update?", "status?", "how's it going", "ETA?", "still working on it?", "is it done yet?", "Where we at?", "where are we at", "what's the status?", "any luck?", "how much longer?", "How much time?", "nearly there?"])(
    "status: %s",
    (t) => expect(isStatusQuestion([t])).toBe(true),
  );
  it.each(["how are we doing on the signup numbers this week?", "make it lighter", "update the footer text to say hello"])(
    "not status: %s",
    (t) => expect(isStatusQuestion([t])).toBe(false),
  );
});
