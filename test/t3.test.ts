import { describe, expect, it } from "vitest";
import { T3Cli, T3CliError, extractThreadId, parseThreadView, type Runner } from "../src/agent/t3.ts";

function fakeRunner(responses: Array<{ stdout?: string; stderr?: string; code?: number }>) {
  const calls: Array<{ args: string[]; stdin?: string }> = [];
  const run: Runner = async (_bin, args, stdin) => {
    calls.push({ args, stdin });
    const r = responses.shift() ?? {};
    return { stdout: r.stdout ?? "", stderr: r.stderr ?? "", code: r.code ?? 0 };
  };
  return { run, calls };
}

describe("T3Cli", () => {
  it("starts a thread with the prompt on stdin and options as flags", async () => {
    const { run, calls } = fakeRunner([{ stdout: '{"threadId":"11111111-2222-3333-4444-555555555555"}' }]);
    const t3 = new T3Cli("t3", run);
    const res = await t3.start("/w", "do it", { title: "T", model: "m" });
    expect(res.threadId).toBe("11111111-2222-3333-4444-555555555555");
    expect(calls[0]!.args).toEqual(["thread", "start", "--json", "--title", "T", "--model", "m", "/w", "-"]);
    expect(calls[0]!.stdin).toBe("do it");
  });

  it("throws T3CliError with stderr on a non-zero exit", async () => {
    const { run } = fakeRunner([{ code: 1, stderr: "server not running" }]);
    await expect(new T3Cli("t3", run).send("id", "x")).rejects.toThrow(T3CliError);
  });

  it("adds the workspace as a project when it isn't one", async () => {
    const { run, calls } = fakeRunner([{ code: 1, stderr: "no project" }, {}]);
    await new T3Cli("t3", run).ensureProject("/w");
    expect(calls[1]!.args).toEqual(["project", "add", "/w"]);
  });
});

describe("parsing", () => {
  it("extracts thread ids from JSON or plain text", () => {
    expect(extractThreadId('{"thread":{"threadId":"abc"}}')).toBe("abc");
    expect(extractThreadId("Started 11111111-2222-3333-4444-555555555555")).toBe("11111111-2222-3333-4444-555555555555");
    expect(extractThreadId("nothing")).toBeNull();
  });

  it("parses `t3 thread show --json` output", () => {
    const v = parseThreadView({
      thread: {
        threadId: "t1",
        status: "completed",
        latestRunId: "run:2",
        providerInstanceId: "claudeAgent",
        model: "claude-opus-5-5",
        link: "https://app.t3.codes/x",
        pendingRequestCount: 0,
      },
      messages: [{ role: "assistant", runId: "run:2", text: "hi" }],
    });
    expect(v).toMatchObject({ threadId: "t1", status: "completed", latestRunId: "run:2", model: "claude-opus-5-5" });
    expect(v.messages).toEqual([{ role: "assistant", runId: "run:2", text: "hi" }]);
  });
});
