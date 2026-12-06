import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { T3Cli, T3CliError, extractThreadId, parseThreadView, spawnRunner, type Runner, type RunOptions } from "../src/agent/t3.ts";
import { classifyFailure } from "../src/copy/failures.ts";

function fakeRunner(responses: Array<{ stdout?: string; stderr?: string; code?: number }>) {
  const calls: Array<{ args: string[]; stdin?: string; opts?: RunOptions }> = [];
  const run: Runner = async (_bin, args, stdin, _env, opts) => {
    calls.push({ args, stdin, opts });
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

  it("gives reads a short time limit and starts, sends and quick asks a long one", async () => {
    const { run, calls } = fakeRunner([
      {},
      { stdout: '{"threadId":"11111111-2222-3333-4444-555555555555"}' },
      {},
      { stdout: '{"thread":{"threadId":"t1"}}' },
      { stdout: '{"reply":"hi"}' },
    ]);
    const t3 = new T3Cli("t3", run);
    await t3.ensureProject("/w");
    await t3.start("/w", "p");
    await t3.send("t1", "p");
    await t3.show("t1");
    await t3.ask("/w", "p");
    const limits = calls.map((c) => [c.args[1], c.opts?.timeoutMs]);
    expect(limits).toEqual([
      ["list", 60_000],
      ["start", 5 * 60_000],
      ["send", 5 * 60_000],
      ["show", 60_000],
      ["start", 15 * 60_000],
    ]);
  });
});

describe("spawnRunner time limit", () => {
  // A real child process: node itself, so the test runs anywhere the suite does.
  const node = process.execPath;

  it("kills a command that runs past its limit and rejects with a timeout error", async () => {
    // Finite (3 s) so that without the limit the run simply finishes and the test fails, not hangs.
    const err = await spawnRunner(node, ["-e", "setTimeout(() => {}, 3000)"], undefined, undefined, { timeoutMs: 300 }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/timed out after/);
    // The supervisor reads this as "timeout": T3 is out of reach for now, so it keeps following the run.
    expect(classifyFailure((err as Error).message)).toBe("timeout");
  });

  // POSIX only: on Windows a process can't catch SIGTERM (kill ends it at once), so there's nothing to follow up.
  it.skipIf(process.platform === "win32")("follows up with SIGKILL when the command ignores SIGTERM", async () => {
    const dir = mkdtempSync(join(tmpdir(), "t3-runner-"));
    const pidFile = join(dir, "pid");
    const termFile = join(dir, "term");
    // Records its pid, then shrugs off SIGTERM (leaving a marker so we know it got one).
    const script = `
      const fs = require("node:fs");
      process.on("SIGTERM", () => fs.writeFileSync(${JSON.stringify(termFile)}, "x"));
      fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
      setTimeout(() => {}, 3000);
    `;
    await expect(spawnRunner(node, ["-e", script], undefined, undefined, { timeoutMs: 1000, killGraceMs: 200 })).rejects.toThrow(/timed out after/);
    await new Promise((r) => setTimeout(r, 600));
    expect(existsSync(termFile)).toBe(true);
    const pid = Number(readFileSync(pidFile, "utf8"));
    expect(() => process.kill(pid, 0)).toThrow();
  });

  it("leaves a command that finishes in time alone", async () => {
    const res = await spawnRunner(node, ["-e", "process.stdout.write('ok')"], undefined, undefined, { timeoutMs: 10_000 });
    expect(res).toEqual({ stdout: "ok", stderr: "", code: 0 });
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
