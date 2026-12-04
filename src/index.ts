// Starts a worker: one person's bot, running on its owner's machine with their own T3 Code and logins.
//
//   node src/index.ts          run (relay mode when RELAY_URL is set, otherwise standalone)
//   node src/index.ts --pair   relay mode only: pair this machine, then exit (the installer uses this;
//                              with WORKER_INVITE set to an invite token, no code is needed)
//   node src/index.ts --doctor check this machine's worker (read only) and say what to fix
//   node src/index.ts --cleanup [--days N] [--yes]   preview (then remove) old inbox and outputs files
//
// Settings come from WORKER_ENV_FILE (default .env in the worker's home, see brand.ts), which wins over
// the shell, then the repo's .env for anything still unset.
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import bolt from "@slack/bolt";
import { loadConfig, loadSettings, type Config } from "./config.ts";
import { brand, workerHome } from "./brand.ts";
import { T3Cli, winQuote } from "./agent/t3.ts";
import { T3Activity } from "./agent/t3-activity.ts";
import { Store } from "./store/db.ts";
import { Supervisor } from "./runs/supervisor.ts";
import { SlackAdapter } from "./slack/adapter.ts";
import { BoltTransport, logRateLimits } from "./slack/transport.ts";
import { Worker, repeat } from "./worker/worker.ts";
import { GithubWatcher } from "./github/watcher.ts";
import { GhCli } from "./github/gh.ts";
import { GithubApp } from "./github/app.ts";
import { GithubStore } from "./github/store.ts";
import { combineHooks } from "./runs/supervisor.ts";
import { RelayClient, loadOrCreateKey } from "./worker/relay-client.ts";
import { Batcher, decide, mentionAddedByEdit, SeenEvents } from "./shared/router.ts";
import { PROTOCOL, REVISION, pickMessage } from "./shared/protocol.ts";
import { SIGNATURE_REACTION, pickOpening, reactionDelayMs } from "./copy/lines.ts";
import { stripMention } from "./shared/router.ts";
import { JiraBridge } from "./jira/bridge.ts";
import { JiraCli, jiraProfiles } from "./jira/cli.ts";
import { JiraSites, migrateOldJobs } from "./jira/sites.ts";
import { formatDoctor, runDoctor, type DoctorExec } from "./worker/doctor.ts";
import { otherWork, plainHome } from "./worker/home.ts";
import { SKILLS_CHECK_MS, checkSkillsUpdate, skillsAutoUpdateOn } from "./worker/skills-update.ts";
import { DEFAULT_RETENTION_DAYS, applyCleanup, formatPlan, planCleanup } from "./worker/retention.ts";
import { REFUSED_EXIT_CODE, clearRefusal, formatWait, pendingWait, readRefusal, recordRefusal, refusalWaitMs } from "./worker/refusal.ts";
import { VERSION } from "./version.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
loadSettings(process.env.WORKER_ENV_FILE || path.join(workerHome(), ".env"), path.join(root, ".env"));

const pairOnly = process.argv.includes("--pair");
if (pairOnly && !process.env.RELAY_URL?.trim()) {
  console.error(`--pair needs RELAY_URL (relay mode), e.g. in ${path.join(workerHome(), ".env")}.`);
  process.exit(1);
}
let config: Config;
try {
  config = loadConfig();
} catch (err) {
  console.error(`${brand.tag} ${(err as Error).message}`);
  process.exit(1);
}
const log = (msg: string, extra?: unknown) => console.log(`${brand.tag} ${msg}`, extra ?? "");

/** Warns once at startup if the slack-reply skill (which tells the agent how to reply) is missing. */
function checkSkill(): void {
  const places = [".agents", ".claude"].map((d) => path.join(os.homedir(), d, "skills", "slack-reply", "SKILL.md"));
  if (!places.some(existsSync)) log("warning: the slack-reply skill isn't installed; run the installer (it installs the team skills)");
}

// gh may live outside the service's PATH; used to tell the owner when their PR is merged.
const ghBin = process.env.GH_BIN || [path.join(os.homedir(), ".local/bin/gh"), "/opt/homebrew/bin/gh", "/usr/local/bin/gh"].find((p) => existsSync(p)) || "gh";
/** A PR's state ("MERGED", …) through `gh`, as the GITHUB_ACCOUNT login when one is set. */
const prStateVia = (gh: GhCli) => async (prUrl: string) => {
  const env = await gh.env().catch(() => undefined);
  return new Promise<string | null>((resolve) =>
    execFile(ghBin, ["pr", "view", prUrl, "--json", "state", "-q", ".state"], { timeout: 30_000, env }, (err, out) => resolve(err ? null : out.trim() || null)),
  );
};

/**
 * Cookie's GitHub App (GITHUB_APP_ID + GITHUB_APP_KEY_FILE), so its posts show as the App. A missing
 * or unreadable key is said once at startup, and posts go out as the owner.
 */
function githubApp(cfg: Config): GithubApp | undefined {
  const app = cfg.github.app;
  if (!app) return undefined;
  try {
    const made = new GithubApp(app.id, readFileSync(app.keyFile, "utf8"));
    log(`GitHub: posting as GitHub App ${app.id} where it's installed`);
    return made;
  } catch (err) {
    log(`GitHub App ${app.id}: can't use the key in ${app.keyFile}; posting as you instead`, err instanceof Error ? err.message : err);
    return undefined;
  }
}

/** Wires the parts that are the same in both modes. */
/**
 * The `jira` CLI profiles Jira watches (none: Jira is off), worked out once at start: every profile
 * the CLI has, or those in JIRA_PROFILE. A missing CLI, or one with no profiles, leaves Jira off
 * with one log line.
 */
async function watchedJiraProfiles(cfg: Config): Promise<{ profiles: string[]; found: string[] }> {
  if (!cfg.jira) return { profiles: [], found: [] };
  const { profiles, all, note } = await jiraProfiles(cfg.jira.bin, cfg.jira.profiles);
  if (note) log(`jira: ${note}`);
  return { profiles: profiles.map((p) => p.name), found: all.map((p) => p.name) };
}

function buildWorker(
  cfg: Config,
  transport: ConstructorParameters<typeof SlackAdapter>[0],
  identity: () => { botUserId: string; ownerId: string },
  jiraOn: { profiles: string[]; found: string[] },
  secretForm = false,
  widgets = false,
  relayProtocol: number = PROTOCOL.speaks,
) {
  const retry = relayProtocol >= REVISION.retryButton;
  const store = new Store(cfg.dbPath);
  const gh = new GhCli(ghBin, undefined, cfg.github.account, githubApp(cfg), (msg, err) => log(msg, err));
  const prState = prStateVia(gh);
  const slack = new SlackAdapter(transport, { signatureEmoji: cfg.signatureEmoji, reactionDelayMs: () => reactionDelayMs() });
  // Reads T3's activity log (read-only token next to the relay key) to show when a long thread is compacting.
  const activity = new T3Activity({ t3Bin: cfg.t3Bin, tokenFile: path.join(path.dirname(cfg.keyFile), "t3-read.json") });
  // GitHub support (docs/GITHUB.md): its own tables in the same database, polled on its own timer.
  let github: GithubWatcher | null = null;
  let jira: JiraSites | null = null;
  // Each integration's hooks (GitHub's, then Jira's), so both see every turn.
  const hooks = combineHooks(
    {
      isQuiet: (id) => github?.isQuiet(id) ?? false,
      isAuto: (id) => github?.isAuto(id) ?? false,
      slackReplacement: (id, failed) => github?.slackReplacement(id, failed),
      ownerJoined: (id, said) => github?.ownerJoined(id, said),
      afterReply: async (row, info) => github?.afterReply(row, info),
      progress: async (row, info) => github?.progress(row, info),
      ended: async (row, how) => github?.ended(row, how),
      announcePr: async (row, url) => (github ? github.announcePr(row, url) : false),
    },
    {
      notes: (row) => jira?.hooks().notes?.(row),
      afterReply: async (row, info) => jira?.hooks().afterReply?.(row, info),
      prChanged: async (row, state) => jira?.hooks().prChanged?.(row, state),
    },
  );
  const supervisor = new Supervisor({
    config: cfg,
    store,
    t3: new T3Cli(cfg.t3Bin),
    slack,
    prState,
    compacting: (id) => activity.compacting(id),
    waitingSecret: (id) => activity.waitingSecret(id),
    secretForm: () => secretForm,
    widgets: () => widgets,
    retryButton: () => retry,
    hooks,
  });
  const gstore = cfg.github.enabled ? new GithubStore(cfg.dbPath) : null;
  if (cfg.github.enabled) {
    github = new GithubWatcher({
      gh,
      gstore: gstore!,
      store,
      runs: supervisor,
      slack,
      settings: cfg.github,
      ownerId: () => identity().ownerId,
      widgets: () => widgets,
      // The ✍️ Answer form needs a relay that knows its action (an older one refuses the whole post).
      answerForm: () => widgets && relayProtocol >= REVISION.answerForm,
    });
  }
  // Jira (docs/JIRA.md): on by default, one bridge per `jira` CLI profile (site), unless JIRA=off.
  if (cfg.jira) migrateOldJobs(store, cfg.jira.profiles, jiraOn.found, (m) => log(m));
  if (cfg.jira && jiraOn.profiles.length) {
    const jcfg = cfg.jira;
    jira = new JiraSites({
      profiles: jiraOn.profiles,
      store,
      slack,
      widgets: () => widgets,
      otherWork: () => otherWork(store, Date.now(), widgets, retry),
      log: (m, e) => log(m, e),
      make: (profile, opts) =>
        new JiraBridge({
          config: jcfg,
          profile,
          jira: new JiraCli({ bin: jcfg.bin, profile }),
          store,
          supervisor,
          slack,
          ownerId: () => identity().ownerId,
          redact: !!cfg.relayUrl,
          widgets: () => widgets,
          otherWork: () => otherWork(store, Date.now(), widgets, retry),
          // The GitHub card's CI and review line (its second line), shown on the Jira card too.
          prLine: (id) => gstore?.watch(id)?.cardText?.split("\n")[1],
          ...opts,
        }),
    });
  }
  const worker = new Worker({
    slack,
    supervisor,
    store,
    workspace: cfg.workspace,
    botName: cfg.botName,
    identity,
    dmSessionMs: cfg.dmSessionMs,
    command: async (row, text) => (github ? github.command(row, text) : null),
    onStop: (row) => github?.pause(row.id),
    jira,
  });
  return { store, slack, supervisor, worker, github, jira };
}

/**
 * Every poll on a timer (requests, GitHub, Jira, the private-value cleanup). Shutdown stops them all
 * and waits for the ones in progress, which may be posting a reply or have just taken on work.
 */
const polls: Array<ReturnType<typeof repeat>> = [];

/** Polls GitHub on its own timer, so slow `gh` calls never hold up Slack replies. */
function startGithub(cfg: Config, github: GithubWatcher | null): void {
  if (!github) return;
  void github.viewer().then((login) => log(login ? `GitHub: watching as ${login}` : "GitHub: gh isn't signed in; GitHub support is idle"));
  if (process.env.GITHUB_REPOS?.trim()) log("GITHUB_REPOS is no longer used: /cook works in every repo your gh login can see. You can remove it.");
  polls.push(repeat(() => github.poll(), cfg.github.pollMs, { onError: (err) => log("GitHub poll failed", err) }));
}

/**
 * Polls Jira on its own timer, one per profile, so a slow Jira never holds up Slack replies and one
 * site that fails never stops the others.
 */
function startJira(jira: JiraSites | null, cfg: Config): void {
  if (!cfg.jira) return log("jira off (JIRA=off)");
  if (!jira) return;
  for (const b of jira.bridges)
    polls.push(repeat(() => b.poll(), cfg.jira.pollMs, { now: true, onError: (err) => log(`Jira poll (${b.profile}) failed`, err) }));
  const projects = cfg.jira.projects.size ? [...cfg.jira.projects.keys()].join(", ") : "all projects";
  log(`jira on for profiles ${jira.bridges.map((b) => b.profile).join(", ")} (${projects})`);
}

/**
 * Once a day (and at start), installs a newer release of the team skills when there is one, and DMs the
 * owner which version went in (src/worker/skills-update.ts). SKILLS_AUTO_UPDATE=off turns it off.
 */
function startSkillsUpdate(slack: SlackAdapter, ownerId: () => string): void {
  if (!skillsAutoUpdateOn(process.env)) return log("skills auto-update off (SKILLS_AUTO_UPDATE=off)");
  const notify = async (text: string) => {
    const dm = await slack.openDm(ownerId());
    if (dm) await slack.post(dm, null, text);
  };
  polls.push(
    repeat(() => checkSkillsUpdate({ repo: process.env.SKILLS_REPO, notify, log: (m, e) => log(m, e) }), SKILLS_CHECK_MS, {
      now: true,
      onError: (err) => log("skills update failed", err),
    }),
  );
}

let shutdownHooks: Array<() => Promise<void> | void> = [];
/** Finished requests are reported to the relay (protocol revision 4) for a day after they last changed. */
const RUN_REPORT_WINDOW_MS = 24 * 3600_000;

/** The supervisor's poll, and the hourly cleanup of private values older than a day. */
function startPolling(supervisor: Supervisor, worker: Worker, ms: number): void {
  polls.push(repeat(() => supervisor.tick(), ms));
  polls.push(repeat(() => worker.sweepSecrets(), 3600_000, { now: true, onError: (err) => log("cleaning up private values failed", err) }));
}

async function runRelayMode(cfg: Config): Promise<void> {
  const key = loadOrCreateKey(cfg.keyFile);
  // The last time the relay refused this worker (src/worker/refusal.ts). The service restarts a
  // refused worker within a minute, so a run started soon after waits before connecting again.
  const refusedFile = path.join(path.dirname(cfg.keyFile), "refused.json");
  const wait = pairOnly ? null : pendingWait(refusedFile, VERSION);
  if (wait) {
    log(
      `waiting ${formatWait(wait.ms)} before connecting: the relay refused this worker ${formatWait(Date.now() - wait.refusal.at)} ago (${wait.refusal.reason}).${refusedFix(wait.refusal.pairAgain)}`,
    );
    await new Promise((r) => setTimeout(r, wait.ms));
  }
  const jiraOn = pairOnly ? { profiles: [], found: [] } : await watchedJiraProfiles(cfg);
  let identity = { botUserId: "", ownerId: "" };
  let parts: ReturnType<typeof buildWorker> | null = null;
  let started = false;
  let widgetsOn = false;
  let relayProtocol = 1;
  /** The run reports last sent, so an unchanged set isn't sent again. Cleared on each hello. */
  let reported = "";
  const reportRuns = () => {
    if (!parts || relayProtocol < REVISION.runReports) return;
    const runs = parts.store.runReports(Date.now() - RUN_REPORT_WINDOW_MS);
    const json = JSON.stringify(runs);
    if (json !== reported && client.report(runs)) reported = json;
  };

  /**
   * The relay won't take this worker. Says why and what to do, then stops like any shutdown. A
   * service run also saves the refusal and exits with REFUSED_EXIT_CODE, so the service starts it
   * again and that run waits first; `--pair` exits with 1 and saves nothing.
   */
  const refused = (why: string, pairAgain: boolean) => {
    if (stopping) return;
    if (pairOnly) {
      console.error(`${brand.tag} stopping: ${why}.${refusedFix(pairAgain)}`);
      return void shutdown("relay closed the connection", 1);
    }
    let next = "";
    try {
      next = ` When the service starts it again, it waits ${formatWait(refusalWaitMs(recordRefusal(refusedFile, why, pairAgain, VERSION).count))} before reconnecting.`;
    } catch (err) {
      log(`couldn't save the refusal in ${refusedFile}`, (err as Error).message);
    }
    console.error(`${brand.tag} stopping: ${why}.${refusedFix(pairAgain)} Exiting with code ${REFUSED_EXIT_CODE}.${next}`);
    // Like any shutdown: polls stop, and requests already acknowledged finish being picked up
    // (saved) before the process ends.
    void shutdown("relay closed the connection", REFUSED_EXIT_CODE);
  };

  const client = new RelayClient({
    url: cfg.relayUrl!,
    key,
    // The installer passes the token from an invite DM (--invite) for `--pair` only; it isn't saved.
    invite: pairOnly ? process.env.WORKER_INVITE?.trim() || undefined : undefined,
    // The owner's Slack id, saved next to the key at the first hello: a later hello naming someone
    // else is refused. Pairing on purpose (`--pair`) replaces it.
    ownerFile: path.join(path.dirname(cfg.keyFile), "owner"),
    repinOwner: pairOnly,
    onPairCode: (code, expiresAt, botHandle) => {
      // A service run whose key was unpaired or revoked: a code in its log helps nobody, and waiting
      // for it would keep asking the relay for new ones. Pairing on purpose is `--pair`.
      if (!pairOnly && readRefusal(refusedFile)?.pairAgain) {
        client.stop();
        return refused("this machine isn't paired any more (the relay offered a new pairing code)", true);
      }
      const mins = Math.max(1, Math.round((expiresAt - Date.now()) / 60_000));
      // The relay knows the app's real handle; BOT_HANDLE here still wins.
      if (botHandle && !process.env.BOT_HANDLE) process.env.BOT_HANDLE = botHandle;
      console.log(`\nDM @${brand.handle}: pair ${code}\n(the code works once and expires in ${mins} min)\n`);
    },
    onHello: async (hello) => {
      identity = { botUserId: hello.botUserId, ownerId: hello.owner.id };
      // Messages tell people to tag the bot by its real Slack handle (BOT_HANDLE overrides).
      if (hello.botHandle && !process.env.BOT_HANDLE) process.env.BOT_HANDLE = hello.botHandle;
      log(`paired with ${hello.owner.name} (${hello.owner.id})`);
      if (pairOnly) {
        // Paired again: an earlier refusal no longer applies, so the service connects at once.
        clearRefusal(refusedFile);
        client.stop();
        process.exit(0);
      }
      // Every hello, not only the first: the relay may have been updated while the worker ran.
      relayProtocol = hello.protocol;
      reported = "";
      if (started) {
        // The relay may have put a status line on hold while this worker was away: write them again.
        parts?.store.forgetStatusText();
        return reportRuns();
      }
      started = true;
      widgetsOn = !!hello.features.widgets;
      if (relayProtocol < PROTOCOL.speaks)
        log(`the relay speaks protocol ${relayProtocol} (this worker ${PROTOCOL.speaks}): newer buttons are left off until it's updated`);
      parts = buildWorker(cfg, client, () => identity, jiraOn, !!hello.features.secretForm, widgetsOn, relayProtocol);
      await parts.supervisor.recover();
      startPolling(parts.supervisor, parts.worker, cfg.pollIntervalMs);
      startGithub(cfg, parts.github);
      startJira(parts.jira, cfg);
      startSkillsUpdate(parts.slack, () => identity.ownerId);
      parts.store.forgetStatusText();
      polls.push(repeat(reportRuns, cfg.pollIntervalMs, { now: true, onError: (err) => log("reporting runs to the relay failed", err) }));
      log(`${brand.name} is up · relay ${cfg.relayUrl} · workspace ${cfg.workspace} · model ${cfg.agent.model}`);
    },
    onSecret: async (secret, keys) => (parts ? parts.worker.receiveSecret(secret, keys) : false),
    // Buttons: GitHub's (the PR card and pings) and Jira's; the Home tab is Jira's.
    onAction: (event) =>
      void (event.action === "run_stop" || event.action === "run_retry"
        ? parts?.worker.onTurnButton(event)
        : GithubWatcher.handles(event.action)
          ? parts?.github?.onAction(event)
          : parts?.jira?.onAction(event)),
    onHomeOpened: () =>
      void (parts?.jira
        ? parts.jira.homeOpened()
        : parts?.slack.publishHome(plainHome(otherWork(parts.store, Date.now(), widgetsOn, relayProtocol >= REVISION.retryButton))).catch(() => {})),
    onRequest: (req, saved) => {
      // The relay only sends requests after hello, and hello sets up `parts` synchronously.
      if (!parts) return log("request arrived before hello; ignored");
      // Acknowledged once saved, so a crash while picking it up doesn't lose it (the relay resends).
      return parts.worker.handle(req, saved);
    },
    onFatal: refused,
    log: (m) => log(m),
  });
  client.start();
  shutdownHooks.push(async () => {
    // New requests are left unacknowledged (the relay resends them to the next run) while the ones
    // already taken finish being picked up.
    client.drain();
    await parts?.worker.settle(75_000);
    // A last report, so the relay's admin page doesn't show runs this worker no longer follows.
    reportRuns();
    client.stop();
    parts?.store.close();
  });
}

async function runStandalone(cfg: Config): Promise<void> {
  const app = new bolt.App({ token: cfg.slackBotToken, appToken: cfg.slackAppToken, socketMode: true, logLevel: bolt.LogLevel.INFO });
  logRateLimits(app.client, (m) => log(m));
  const transport = new BoltTransport(app.client, { username: cfg.displayName, iconUrl: cfg.iconUrl });
  const auth = await app.client.auth.test();
  const identity = { botUserId: auth.user_id ?? "", ownerId: cfg.ownerSlackId! };
  if (auth.user && !process.env.BOT_HANDLE) process.env.BOT_HANDLE = auth.user;
  // Buttons, forms and the Home tab come from the relay; a standalone worker uses typed replies.
  const { store, slack, supervisor, worker, github, jira } = buildWorker(cfg, transport, () => identity, await watchedJiraProfiles(cfg));

  // Channels where the owner is the only human count as DMs (re-checked every 10 minutes).
  const solo = new Map<string, { value: boolean; at: number }>();
  const isSolo = async (channel: string) => {
    const hit = solo.get(channel);
    if (hit && Date.now() - hit.at < 10 * 60_000) return hit.value;
    const value = (await slack.humanMemberCount(channel)) === 1;
    solo.set(channel, { value, at: Date.now() });
    return value;
  };
  let n = 0;
  const batcher = new Batcher(cfg.burstQuietMs, (_owner, trigger, messages) => void worker.handle({ id: `local-${++n}`, trigger, messages }));

  const events = new SeenEvents();
  app.event("message", async ({ event, body }) => {
    // Slack can deliver one event twice (a retry, a reconnect); a repeat is dropped.
    if (!events.first((body as { event_id?: string }).event_id)) return;
    const raw = event as unknown as Record<string, unknown>;
    // A tag added by editing counts as sent now (see the relay for the same rule).
    const edited = mentionAddedByEdit(raw, identity.botUserId);
    const m = edited ?? pickMessage(raw);
    // Standalone serves its owner only; everyone else is ignored.
    if (m.user !== identity.ownerId) return;
    if (edited && (m.channel_type === "im" || (await isSolo(m.channel)))) return;
    const d = await decide(m, { botUserId: identity.botUserId, hasOpenBatch: (k) => batcher.has(k), isSolo });
    if (d.kind === "ignore") return;
    if (d.kind === "thanks") return void slack.react(m.channel, m.ts, SIGNATURE_REACTION);
    const count = batcher.add(d.key, d.trigger, m);
    await slack.react(m.channel, m.ts, count === 1 ? pickOpening(stripMention(m.text ?? "", identity.botUserId)).reaction : "eyes");
  });

  await app.start();
  await supervisor.recover();
  startPolling(supervisor, worker, cfg.pollIntervalMs);
  startGithub(cfg, github);
  startJira(jira, cfg);
  startSkillsUpdate(slack, () => identity.ownerId);
  log(`${brand.name} is up (standalone) as <@${identity.botUserId}> for ${identity.ownerId} · workspace ${cfg.workspace} · model ${cfg.agent.model}`);
  shutdownHooks.push(async () => {
    batcher.flushAll();
    if (worker.inFlight.size) await Promise.race([Promise.allSettled([...worker.inFlight]), new Promise((r) => setTimeout(r, 75_000))]);
    await app.stop();
    store.close();
  });
}

/** What to do after the relay refused this worker, when pairing again is the fix. */
const refusedFix = (pairAgain: boolean): string => (pairAgain ? " Run `node src/index.ts --pair` (or the install command again) to pair again." : "");

/** Set once shutdown starts: a signal while the relay's "closed for good" shutdown runs is ignored. */
let stopping = false;
async function shutdown(signal: string, code = 0): Promise<void> {
  if (stopping) return;
  stopping = true;
  log(`${signal}: finishing what's being picked up, then stopping`);
  // No new polls (requests, GitHub, Jira); ones in progress (they may be posting a reply, or have
  // just taken on work) get up to 15 s to finish before the database is closed.
  await Promise.all(polls.splice(0).map((p) => p.stop(15_000)));
  for (const hook of shutdownHooks) await hook();
  shutdownHooks = [];
  process.exit(code);
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));

/** `--doctor`: a read-only check of this worker; exits 1 when something needs fixing. */
async function doctor(cfg: Config): Promise<void> {
  // Windows starts a .cmd (T3's CLI there is t3.cmd) only through the shell, as the worker does.
  const viaShell = (bin: string) => process.platform === "win32" && /\.(cmd|bat)$/i.test(bin);
  const exec: DoctorExec = (bin, args) =>
    new Promise((resolve) =>
      execFile(
        viaShell(bin) ? winQuote(bin) : bin,
        viaShell(bin) ? args.map(winQuote) : args,
        { timeout: 20_000, shell: viaShell(bin), windowsVerbatimArguments: viaShell(bin) },
        (err, stdout, stderr) =>
          resolve({
            code: err ? ((err as { code?: number }).code ?? 1) : 0,
            stdout: String(stdout),
            stderr: String(stderr || (err && !stdout ? err.message : "")),
          }),
      ),
    );
  // Read, never created: the doctor changes nothing.
  const key = cfg.relayUrl && existsSync(cfg.keyFile) ? readFileSync(cfg.keyFile, "utf8").trim() || undefined : undefined;
  const checks = await runDoctor({ config: cfg, exec, key, ghBin, fetch: (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(10_000) }) });
  console.log(formatDoctor(checks));
  process.exit(checks.some((c) => c.status === "fail") ? 1 : 0);
}

/** `--cleanup`: previews old inbox and outputs files; `--yes` removes them. */
function cleanup(cfg: Config): void {
  const i = process.argv.indexOf("--days");
  const days = i > 0 ? Number(process.argv[i + 1]) : DEFAULT_RETENTION_DAYS;
  if (!Number.isFinite(days) || days < 1) {
    console.error("--days needs a whole number of days, 1 or more");
    process.exit(1);
  }
  const store = new Store(cfg.dbPath);
  const items = planCleanup(cfg.workspace, store, days);
  const yes = process.argv.includes("--yes");
  console.log(formatPlan(items, days, yes ? applyCleanup(items) : undefined));
  store.close();
}

if (process.argv.includes("--doctor")) {
  void doctor(config);
} else if (process.argv.includes("--cleanup")) {
  cleanup(config);
} else {
  if (!pairOnly) checkSkill();
  (config.relayUrl ? runRelayMode(config) : runStandalone(config)).catch((err) => {
    console.error(`${brand.tag} failed to start`, err);
    process.exit(1);
  });
}
