// The only module that talks to T3 Code. Everything goes through the public `t3` CLI with --json,
// so a T3 update can break at most this file.
import { spawn } from "node:child_process";

export interface ThreadMessage {
  role: string;
  runId?: string;
  text: string;
}

export interface ThreadView {
  threadId: string;
  status: string;
  latestRunId: string | null;
  /** The run in progress, which can differ from latestRunId when a message is queued behind it. */
  activeRunId?: string | null;
  providerInstanceId?: string;
  model?: string;
  link?: string;
  pendingRequestCount: number;
  messages: ThreadMessage[];
}

export interface StartOptions {
  title?: string;
  provider?: string;
  model?: string;
}

export interface T3Port {
  ensureProject(dir: string): Promise<void>;
  start(projectDir: string, prompt: string, opts?: StartOptions): Promise<{ threadId: string }>;
  send(threadId: string, prompt: string): Promise<void>;
  show(threadId: string, messageCount?: number): Promise<ThreadView>;
  /** Starts a short thread, waits for it to finish and returns the reply (for quick questions). */
  ask(projectDir: string, prompt: string, opts?: StartOptions): Promise<string>;
}

/** Thread statuses observed in T3. Anything else counts as still in progress. */
export const DONE_STATUSES = new Set(["completed", "idle"]);
export const FAILED_STATUSES = new Set(["failed", "error", "errored", "cancelled", "interrupted"]);

export class T3CliError extends Error {
  readonly exitCode: number | null;
  readonly stderr: string;
  constructor(message: string, exitCode: number | null, stderr: string) {
    super(message);
    this.name = "T3CliError";
    this.exitCode = exitCode;
    this.stderr = stderr;
  }
}

/** Runs a command. `env`, when given, replaces the child's environment. */
export type Runner = (bin: string, args: string[], stdin?: string, env?: NodeJS.ProcessEnv) => Promise<{ stdout: string; stderr: string; code: number | null }>;

/**
 * Quotes one argument for cmd.exe. Windows can only start a .cmd file (T3's CLI there is t3.cmd)
 * through the shell, which would otherwise read characters like & | < > in Slack text as
 * commands. Inside double quotes those are literal; ", % and ! can still escape, so they're
 * dropped (prompts go through stdin, so only titles and IDs pass through here).
 */
export function winQuote(arg: string): string {
  return `"${arg.replace(/["%!\r\n]/g, "")}"`;
}

export const spawnRunner: Runner = (bin, args, stdin, env) =>
  new Promise((resolve, reject) => {
    const viaShell = process.platform === "win32" && /\.(cmd|bat)$/i.test(bin);
    const child = viaShell
      ? spawn(winQuote(bin), args.map(winQuote), { stdio: ["pipe", "pipe", "pipe"], shell: true, windowsVerbatimArguments: true, env })
      : spawn(bin, args, { stdio: ["pipe", "pipe", "pipe"], env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("close", (code) => resolve({ stdout, stderr, code }));
    child.stdin.end(stdin ?? "");
  });

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

export class T3Cli implements T3Port {
  readonly #bin: string;
  readonly #run: Runner;

  constructor(bin: string, run: Runner = spawnRunner) {
    this.#bin = bin;
    this.#run = run;
  }

  async #exec(args: string[], stdin?: string): Promise<string> {
    const { stdout, stderr, code } = await this.#run(this.#bin, args, stdin);
    if (code !== 0) {
      const detail = (stderr || stdout).trim().slice(0, 2000);
      throw new T3CliError(`t3 ${args.slice(0, 2).join(" ")} exited with ${code}: ${detail}`, code, stderr);
    }
    return stdout;
  }

  async ensureProject(dir: string): Promise<void> {
    try {
      await this.#exec(["thread", "list", "--project", dir, "--json"]);
    } catch {
      await this.#exec(["project", "add", dir]);
    }
  }

  // Known limitation: `t3 thread start` has no reasoning/effort option, so threads run at the
  // model's default effort. When T3 adds one, pass the tier's effort here (see README).
  async start(projectDir: string, prompt: string, opts: StartOptions = {}): Promise<{ threadId: string }> {
    const args = ["thread", "start", "--json"];
    if (opts.title) args.push("--title", opts.title);
    if (opts.provider) args.push("--provider", opts.provider);
    if (opts.model) args.push("--model", opts.model);
    args.push(projectDir, "-");
    const out = await this.#exec(args, prompt);
    const threadId = extractThreadId(out);
    if (!threadId) throw new T3CliError(`t3 thread start returned no thread id: ${out.slice(0, 500)}`, 0, "");
    return { threadId };
  }

  async ask(projectDir: string, prompt: string, opts: StartOptions = {}): Promise<string> {
    const args = ["thread", "start", "--json", "--wait"];
    if (opts.title) args.push("--title", opts.title);
    if (opts.provider) args.push("--provider", opts.provider);
    if (opts.model) args.push("--model", opts.model);
    args.push(projectDir, "-");
    const out = await this.#exec(args, prompt);
    const j = JSON.parse(out) as { reply?: string; status?: string; error?: string | null };
    if (j.error || typeof j.reply !== "string") throw new T3CliError(`quick ask failed: ${j.error ?? j.status}`, 0, "");
    return j.reply;
  }

  async send(threadId: string, prompt: string): Promise<void> {
    await this.#exec(["thread", "send", "--json", threadId, "-"], prompt);
  }

  async show(threadId: string, messageCount = 20): Promise<ThreadView> {
    const out = await this.#exec(["thread", "show", "--json", "--messages", String(messageCount), threadId]);
    return parseThreadView(JSON.parse(out));
  }
}

export function extractThreadId(stdout: string): string | null {
  try {
    const j = JSON.parse(stdout) as Record<string, unknown>;
    const nested = j.thread as Record<string, unknown> | undefined;
    const id = j.threadId ?? j.id ?? nested?.threadId;
    if (typeof id === "string") return id;
  } catch {
    // Not JSON; fall back to the first UUID in the output.
  }
  return stdout.match(UUID)?.[0] ?? null;
}

export function parseThreadView(j: unknown): ThreadView {
  const root = (j ?? {}) as Record<string, unknown>;
  const t = (root.thread ?? root) as Record<string, unknown>;
  const messages = Array.isArray(root.messages) ? root.messages : [];
  return {
    threadId: String(t.threadId ?? ""),
    status: String(t.status ?? "unknown"),
    latestRunId: typeof t.latestRunId === "string" ? t.latestRunId : null,
    activeRunId: typeof t.activeRunId === "string" ? t.activeRunId : null,
    providerInstanceId: typeof t.providerInstanceId === "string" ? t.providerInstanceId : undefined,
    model: typeof t.model === "string" ? t.model : undefined,
    link: typeof t.link === "string" ? t.link : undefined,
    pendingRequestCount: typeof t.pendingRequestCount === "number" ? t.pendingRequestCount : 0,
    messages: messages
      .filter((m): m is Record<string, unknown> => !!m && typeof m === "object")
      .map((m) => ({
        role: String(m.role ?? ""),
        runId: typeof m.runId === "string" ? m.runId : undefined,
        text: typeof m.text === "string" ? m.text : "",
      })),
  };
}
