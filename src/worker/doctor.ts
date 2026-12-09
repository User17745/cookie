// `node src/index.ts --doctor`: a read-only check of this machine's worker, for the person running
// it. Each check says what it found and, when something's off, the one thing to do next. It changes
// nothing: no pairing, no T3 project added, no service started, no files written.
import { accessSync, constants, existsSync, readdirSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { noRelayMessage, type Config } from "../config.ts";
import { SLUG, brand, workspaceData } from "../brand.ts";
import { VERSION } from "../version.ts";
import { relayAddresses } from "./relay-client.ts";
import { jiraProfiles } from "../jira/cli.ts";
// The installer is plain JavaScript with no type declarations (tsconfig has no allowJs).
// @ts-expect-error TS7016: typed where it's used (SkillTool).
import * as installerJs from "../../scripts/install.mjs";

/** A tool a team skill needs (scripts/install.mjs, SKILL_TOOLS), shared so installer and doctor agree. */
interface SkillTool {
  name: string;
  skills: string[];
  hint: string;
}
const SKILL_TOOLS = (installerJs as { SKILL_TOOLS: SkillTool[] }).SKILL_TOOLS;

export type CheckStatus = "ok" | "warn" | "fail";

export interface Check {
  name: string;
  status: CheckStatus;
  /** What was found. */
  detail: string;
  /** What to do about it, when it isn't ok. */
  fix?: string;
}

/** Runs a command and returns what it printed (never throws). */
export type DoctorExec = (bin: string, args: string[]) => Promise<{ code: number | null; stdout: string; stderr: string }>;

export interface DoctorDeps {
  config: Config;
  exec: DoctorExec;
  fetch: (
    url: string,
    init?: { headers?: Record<string, string> },
  ) => Promise<{ ok: boolean; status: number; json(): Promise<unknown>; text(): Promise<string> }>;
  platform?: NodeJS.Platform;
  home?: string;
  uid?: number;
  /** The key, in relay mode (read by the caller; never printed). */
  key?: string;
  ghBin?: string;
  /** Whether a command is on PATH (default: looks through PATH). */
  onPath?: (name: string) => boolean;
  /** Waits (tests pass one that returns at once). */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * A worker that has just (re)started takes a few seconds to reconnect to the relay. While the
 * service is running but the relay doesn't see it yet, the Pairing check asks again, every
 * PAIRING_RETRY_MS, for up to PAIRING_WAIT_MS before it fails.
 */
export const PAIRING_WAIT_MS = 15_000;
const PAIRING_RETRY_MS = 3_000;

/**
 * The skills Cookie's prompts name: always slack-reply, plus Jira's and GitHub's when they're on.
 * `jiraOn`: Jira is watching at least one profile (it's off without a jira CLI, even when not set off).
 */
export function requiredSkills(config: Pick<Config, "jira" | "github">, jiraOn = !!config.jira): string[] {
  return [
    "slack-reply",
    ...(config.jira && jiraOn ? ["jira-build-support", "jira-test-support"] : []),
    ...(config.github.enabled ? ["github-issue-support", "github-pr-support"] : []),
  ];
}

export async function runDoctor(d: DoctorDeps): Promise<Check[]> {
  const { config, exec } = d;
  const home = d.home ?? os.homedir();
  const platform = d.platform ?? process.platform;
  const checks: Check[] = [];
  const add = (c: Check) => void checks.push(c);
  const sleep = d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  // Asked first (shown in its usual place below): Pairing waits for a worker that's running but
  // hasn't reconnected yet.
  const service = await serviceCheck(exec, platform, d.uid ?? process.getuid?.() ?? 0);

  add({ name: "Version", status: "ok", detail: `${brand.name} ${VERSION} · Node ${process.versions.node}` });

  // Workspace: where the agent works and where inbox, runs and secrets go.
  try {
    accessSync(config.workspace, constants.W_OK);
    add({ name: "Workspace", status: "ok", detail: config.workspace });
  } catch {
    add({
      name: "Workspace",
      status: "fail",
      detail: `${config.workspace} is missing or not writable`,
      fix: `Create it, or set WORKER_WORKSPACE in ${path.join(home, `.${SLUG}`, ".env")}`,
    });
  }

  // The key, the relay, and this key's pairing.
  if (config.relayUrl) {
    if (!d.key) {
      add({ name: "Key", status: "fail", detail: `no key at ${config.keyFile}`, fix: "Run `node src/index.ts --pair` to make one and pair it" });
    } else {
      const mode = existsSync(config.keyFile) && platform !== "win32" && process.platform !== "win32" ? statSync(config.keyFile).mode & 0o777 : 0o600;
      add(
        mode & 0o077
          ? {
              name: "Key",
              status: "warn",
              detail: `${config.keyFile} can be read by other users (mode ${mode.toString(8)})`,
              fix: `chmod 600 "${config.keyFile}"`,
            }
          : { name: "Key", status: "ok", detail: config.keyFile },
      );
    }
    const { http } = relayAddresses(config.relayUrl);
    try {
      const ready = await d.fetch(`${http}/ready`);
      if (ready.status === 404) {
        // A relay from before /ready: /health says it's up.
        const health = await d.fetch(`${http}/health`);
        add(
          health.ok
            ? { name: "Relay", status: "ok", detail: `${http} is up` }
            : { name: "Relay", status: "fail", detail: `${http}/health answered ${health.status}`, fix: "Tell the person who runs the relay" },
        );
      } else {
        const r = (await ready.json().catch(() => ({}))) as { ready?: boolean; checks?: { slack?: boolean; db?: boolean } };
        add(
          r.ready
            ? { name: "Relay", status: "ok", detail: `${http} is up and connected to Slack` }
            : {
                name: "Relay",
                status: "fail",
                detail: `${http} is up but not ready (${r.checks?.slack === false ? "Slack is disconnected" : "its database can't be read"})`,
                fix: "Tell the person who runs the relay",
              },
        );
      }
    } catch (err) {
      add({ name: "Relay", status: "fail", detail: `can't reach ${http}: ${(err as Error).message}`, fix: "Check your internet connection and RELAY_URL" });
    }
    if (d.key) {
      try {
        const ask = async () => {
          const me = await d.fetch(`${http}/me`, { headers: { Authorization: `Bearer ${d.key}` } });
          return { status: me.status, r: (await me.json().catch(() => ({}))) as { paired?: boolean; online?: boolean } };
        };
        let { status, r } = await ask();
        // Right after a restart (`launchctl kickstart -k`, say) the worker is up but still reconnecting.
        // Only where the Service check sees a running process (on Windows it only sees the task).
        const running = service.status === "ok" && (platform === "darwin" || platform === "linux");
        for (let waited = 0; status !== 404 && r.paired && !r.online && running && waited < PAIRING_WAIT_MS; waited += PAIRING_RETRY_MS) {
          await sleep(PAIRING_RETRY_MS);
          ({ status, r } = await ask());
        }
        if (status === 404) add({ name: "Pairing", status: "warn", detail: "this relay can't say (it's older than the check)" });
        else if (!r.paired)
          add({
            name: "Pairing",
            status: "fail",
            detail: "this machine's key isn't paired (or you were removed from the list)",
            fix: "Run `node src/index.ts --pair`, DM the code it shows, then press Confirm on the bot's reply",
          });
        else if (!r.online)
          add({
            name: "Pairing",
            status: "fail",
            detail: "paired, but no worker is connected with this key right now",
            fix: "Start the background service (see Service below), or run `pnpm start`",
          });
        else add({ name: "Pairing", status: "ok", detail: "paired, and your worker is connected" });
      } catch {
        // The relay check above already said it can't be reached.
      }
    }
  } else {
    add({
      name: "Relay",
      status: "fail",
      detail: "no RELAY_URL: a worker reaches Slack only through a relay",
      fix: noRelayMessage(path.join(home, `.${SLUG}`, ".env")),
    });
  }

  // The background service the installer sets up.
  add(service);
  // macOS: the agent that loads the worker's job again if something unloads it (#110). Not when
  // the worker's job isn't loaded either: the Service line's fix (the installer) sets up both.
  if (platform === "darwin" && service.status !== "warn") {
    const watchdog = `com.${SLUG}.watchdog`;
    const loaded = (await exec("launchctl", ["print", `gui/${d.uid ?? process.getuid?.() ?? 0}/${watchdog}`])).code === 0;
    add(
      loaded
        ? { name: "Watchdog", status: "ok", detail: `${watchdog} is loaded` }
        : {
            name: "Watchdog",
            status: "warn",
            detail: `${watchdog} isn't loaded, so nothing loads the worker again if it's unloaded`,
            fix: "Run the installer again",
          },
    );
  }

  // T3 Code: the CLI, and the workspace as a project (read only: `thread list`, never `project add`).
  if (!existsSync(config.t3Bin) && path.isAbsolute(config.t3Bin)) {
    add({
      name: "T3 Code",
      status: "fail",
      detail: `no T3 CLI at ${config.t3Bin}`,
      fix: "Install T3 Code and open it once (it installs the CLI), or set T3_BIN",
    });
  } else {
    const list = await exec(config.t3Bin, ["thread", "list", "--project", config.workspace, "--json"]);
    if (list.code === 0) {
      add({ name: "T3 Code", status: "ok", detail: `running, and ${config.workspace} is a project` });
      add(agentAccessCheck(list.stdout));
    } else {
      const why = `${list.stderr || list.stdout}`.trim().split("\n")[0]?.slice(0, 160) ?? "";
      const notRunning = /ECONNREFUSED|not running|connect/i.test(why);
      add({
        name: "T3 Code",
        status: notRunning ? "fail" : "warn",
        detail: why || `t3 exited with ${list.code}`,
        fix: notRunning
          ? "Open T3 Code (the desktop app or `t3 serve`)"
          : "The first request adds the workspace as a project; if it keeps failing, add it in T3 Code",
      });
    }
  }

  // Jira: which profiles (sites) and projects it's watching, as the worker works it out at start.
  const jira = config.jira
    ? await jiraProfiles(config.jira.bin, config.jira.profiles, async (args) => {
        const r = await exec(config.jira!.bin, args);
        if (r.code !== 0)
          throw Object.assign(new Error((r.stderr || r.stdout || `exit ${r.code}`).trim()), {
            code: r.code === null || /ENOENT/.test(r.stderr) ? "ENOENT" : undefined,
          });
        return r.stdout;
      })
    : undefined;
  const jiraOn = !!jira?.profiles.length;

  // The skills the prompts name.
  const missing = requiredSkills(config, jiraOn).filter(
    (s) => ![".agents", ".claude"].some((dir) => existsSync(path.join(home, dir, "skills", s, "SKILL.md"))),
  );
  add(
    missing.length
      ? { name: "Skills", status: "fail", detail: `missing: ${missing.join(", ")}`, fix: "Re-run the installer (it installs the team skills)" }
      : { name: "Skills", status: "ok", detail: requiredSkills(config, jiraOn).join(", ") },
  );

  // Logins the agent uses through its own CLIs.
  if (config.github.enabled) add(await githubLoginCheck(exec, d.ghBin ?? "gh", config.github.account, home));
  if (!config.jira || !jira) {
    add({ name: "Jira", status: "ok", detail: "off (JIRA=off)" });
  } else {
    const projects = config.jira.projects.size ? `projects ${[...config.jira.projects.keys()].join(", ")}` : "all projects";
    if (!jira.profiles.length)
      add({
        name: "Jira",
        status: jira.all.length ? "warn" : "ok",
        detail: jira.note ?? "off",
        ...(jira.all.length ? { fix: "Fix JIRA_PROFILE, or remove it to watch every profile" } : {}),
      });
    else {
      add({
        name: "Jira",
        status: jira.note ? "warn" : "ok",
        detail: `watching profiles ${jira.profiles.map((p) => p.name).join(", ")} (${projects})${jira.note ? `; ${jira.note}` : ""}`,
      });
      // The same call the worker makes (JiraCli.me), per profile.
      for (const p of jira.profiles) {
        const r = await exec(config.jira.bin, ["auth", "status", "--json", "--profile", p.name, "--no-input"]);
        const signedIn = r.code === 0 && /"authenticated"\s*:\s*true/.test(r.stdout);
        add(
          signedIn
            ? { name: "Jira login", status: "ok", detail: `profile ${p.name} (${p.site})` }
            : {
                name: "Jira login",
                status: "warn",
                detail: `the jira CLI can't sign in with profile ${p.name}`,
                fix: `Run the jira CLI's login for that profile, or leave it out of JIRA_PROFILE`,
              },
        );
      }
    }
  }

  // Tools the installed skills need (#115): one line, and only for skills that are installed.
  const toolCheck = skillToolsCheck(home, d.onPath ?? ((n) => onPath(n, platform)));
  if (toolCheck) add(toolCheck);

  // Downloaded files pile up in the inbox; `--cleanup` clears old ones.
  const inbox = path.join(workspaceData(config.workspace), "inbox");
  if (existsSync(inbox)) {
    const n = readdirSync(inbox).length;
    add(
      n > 500
        ? { name: "Inbox", status: "warn", detail: `${n} downloaded batches in ${inbox}`, fix: "Run `node src/index.ts --cleanup` to remove old ones" }
        : { name: "Inbox", status: "ok", detail: `${n} downloaded batches` },
    );
  }
  return checks;
}

/**
 * The permissions the agent's threads run with, from the workspace's newest T3 thread (the JSON
 * `t3 thread list` printed). New threads get T3's Settings > Default permissions, or the project's
 * own, and the t3 CLI can't set a mode per thread. (`t3 policy settings` would only show T3's
 * built-in default, not what the person chose.) Full access is warned about, not failed: it's the
 * person's choice (docs/INSTALL.md, "Agent access"). Output that can't be read is said, and isn't a
 * failure either.
 */
export function agentAccessCheck(threadListJson: string): Check {
  const name = "Agent access";
  const fix = 'To approve commands first, set Settings > Default permissions to Supervised in T3 Code. See "Agent access" in docs/INSTALL.md';
  let threads: Array<{ runtimeMode?: unknown; createdAt?: unknown }> = [];
  try {
    const parsed: unknown = JSON.parse(threadListJson);
    if (Array.isArray(parsed)) threads = parsed.filter((t) => t && typeof t === "object");
  } catch {
    return { name, status: "warn", detail: "couldn't read the workspace's T3 threads to check", fix };
  }
  const time = (t: { createdAt?: unknown }) => (typeof t.createdAt === "string" ? Date.parse(t.createdAt) || 0 : 0);
  const newest = threads.filter((t) => typeof t.runtimeMode === "string").sort((a, b) => time(b) - time(a))[0];
  if (!newest) return { name, status: "warn", detail: "no agent threads in the workspace yet, so it can't tell", fix };
  const mode = newest.runtimeMode as string;
  if (mode === "full-access")
    return {
      name,
      status: "warn",
      detail: "your agent's threads run with Full access: it runs commands with your logins without asking, on requests that include other people's text",
      fix,
    };
  return { name, status: "ok", detail: `your agent's newest thread runs as ${mode}` };
}

/**
 * The tools the installed team skills need (SKILL_TOOLS), as one line; undefined when no installed
 * skill needs one. A missing one is a warning: that skill fails the first time an agent uses it.
 */
export function skillToolsCheck(home: string, has: (name: string) => boolean): Check | undefined {
  const needed = SKILL_TOOLS.map((t) => ({
    ...t,
    users: t.skills.filter((s) => [".agents", ".claude"].some((dir) => existsSync(path.join(home, dir, "skills", s, "SKILL.md")))),
  })).filter((t) => t.users.length);
  if (!needed.length) return undefined;
  const missing = needed.filter((t) => !has(t.name));
  if (!missing.length) return { name: "Skill tools", status: "ok", detail: needed.map((t) => t.name).join(", ") };
  return {
    name: "Skill tools",
    status: "warn",
    detail: `missing: ${missing.map((t) => `${t.name} (for ${t.users.join(", ")})`).join("; ")}`,
    fix: missing.map((t) => `${t.name}: ${t.hint}`).join(" · "),
  };
}

/** Whether `name` is an executable on PATH. */
function onPath(name: string, platform: NodeJS.Platform): boolean {
  const exts = platform === "win32" ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";") : [""];
  return (process.env.PATH ?? "").split(path.delimiter).some((dir) =>
    exts.some((ext) => {
      try {
        accessSync(path.join(dir, name + ext), constants.X_OK);
        return true;
      } catch {
        return false;
      }
    }),
  );
}

/**
 * gh's login, and which account the worker watches GitHub as. GITHUB_ACCOUNT is written once, by
 * the installer, and doesn't follow `gh auth switch`: when it differs from gh's active account that
 * may be on purpose (a separate login for the worker), so it's shown, not warned about. A
 * GITHUB_ACCOUNT gh has no login for is a warning: the worker can't use GitHub at all then.
 */
export async function githubLoginCheck(exec: DoctorExec, gh: string, account: string | undefined, home: string): Promise<Check> {
  const name = "GitHub login";
  const envFile = path.join(home, `.${SLUG}`, ".env");
  if ((await exec(gh, ["auth", "status"])).code !== 0)
    return { name, status: "warn", detail: "gh isn't signed in (or isn't installed)", fix: "Run `gh auth login`" };
  // gh prints the status on stdout or stderr depending on its version; older gh has no --active.
  const status = await exec(gh, ["auth", "status", "--active", "--hostname", "github.com"]);
  const active = status.code === 0 ? /account ([A-Za-z0-9-]+)/.exec(`${status.stdout}\n${status.stderr}`)?.[1] : undefined;
  if (!account) return { name, status: "ok", detail: `gh is signed in; watching GitHub as gh's active account${active ? ` (${active})` : ""}` };
  // The same lookup the worker makes for every gh call (src/github/gh.ts). The token isn't kept.
  if ((await exec(gh, ["auth", "token", "--hostname", "github.com", "--user", account])).code !== 0)
    return {
      name,
      status: "warn",
      detail: `GITHUB_ACCOUNT=${account}, but gh has no login for ${account}, so the worker can't use GitHub`,
      fix: `Run \`gh auth login\` as ${account}, or set GITHUB_ACCOUNT in ${envFile} to a login \`gh auth status\` lists, then restart the worker`,
    };
  if (!active || active.toLowerCase() === account.toLowerCase()) return { name, status: "ok", detail: `gh is signed in; watching GitHub as ${account}` };
  return {
    name,
    status: "ok",
    detail: `gh is signed in; watching GitHub as ${account} (GITHUB_ACCOUNT), while gh's active account is ${active}. To watch as ${active}, set GITHUB_ACCOUNT=${active} in ${envFile} and restart the worker`,
  };
}

async function serviceCheck(exec: DoctorExec, platform: NodeJS.Platform, uid: number): Promise<Check> {
  const name = "Service";
  if (platform === "darwin") {
    const label = `com.${SLUG}.worker`;
    const r = await exec("launchctl", ["print", `gui/${uid}/${label}`]);
    if (r.code !== 0) return { name, status: "warn", detail: `${label} isn't loaded`, fix: "Re-run the installer, or run `pnpm start` in a terminal" };
    const running = /state = running/.test(r.stdout);
    return running
      ? { name, status: "ok", detail: `${label} is running` }
      : {
          name,
          status: "fail",
          detail: `${label} is loaded but not running`,
          fix: `launchctl kickstart -k gui/${uid}/${label}, then check ~/Library/Logs/${SLUG}.log`,
        };
  }
  if (platform === "linux") {
    const r = await exec("systemctl", ["--user", "is-active", `${SLUG}.service`]);
    const state = r.stdout.trim() || "unknown";
    return state === "active"
      ? { name, status: "ok", detail: `${SLUG}.service is active` }
      : { name, status: "warn", detail: `${SLUG}.service is ${state}`, fix: `systemctl --user restart ${SLUG}.service; journalctl --user -u ${SLUG}.service` };
  }
  if (platform === "win32") {
    const r = await exec("schtasks", ["/Query", "/TN", SLUG]);
    return r.code === 0
      ? { name, status: "ok", detail: `scheduled task ${SLUG} exists` }
      : { name, status: "warn", detail: `no scheduled task ${SLUG}`, fix: "Re-run the installer" };
  }
  return { name, status: "warn", detail: `no service check for ${platform}` };
}

const ICON: Record<CheckStatus, string> = { ok: "✅", warn: "⚠️ ", fail: "❌" };

/** The report as printed: one line per check, with the fix under anything that isn't ok. */
export function formatDoctor(checks: Check[]): string {
  const out = checks.flatMap((c) => [`${ICON[c.status]} ${c.name}: ${c.detail}`, ...(c.fix && c.status !== "ok" ? [`   → ${c.fix}`] : [])]);
  const fails = checks.filter((c) => c.status === "fail").length;
  const warns = checks.filter((c) => c.status === "warn").length;
  out.push(
    "",
    fails
      ? `${fails} problem${fails === 1 ? "" : "s"} to fix${warns ? `, ${warns} warning${warns === 1 ? "" : "s"}` : ""}.`
      : warns
        ? `Working, with ${warns} warning${warns === 1 ? "" : "s"}.`
        : "All good.",
  );
  return out.join("\n");
}
