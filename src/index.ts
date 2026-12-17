// Starts a worker: one person's bot, running on its owner's machine with their own T3 Code and logins.
//
//   node src/index.ts          run (needs RELAY_URL: the relay this worker pairs with)
//   node src/index.ts --pair   pair this machine with the relay, then exit (the installer uses this;
//                              with WORKER_INVITE set to an invite token, no code is needed)
//   node src/index.ts --doctor check this machine's worker (read only) and say what to fix
//   node src/index.ts --cleanup [--days N] [--yes]   preview (then remove) old inbox and outputs files
//
// Settings come from WORKER_ENV_FILE (default .env in the worker's home, see brand.ts), which wins over
// the shell, then the repo's .env for anything still unset.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { loadConfig, loadSettings, noRelayMessage, oldDbPath, type Config } from "./config.ts";
import { SLUG, brand, workerHome, workspaceData } from "./brand.ts";
import { T3Cli, winQuote } from "./agent/t3.ts";
import { T3Activity } from "./agent/t3-activity.ts";
import { Store } from "./store/db.ts";
import { moveDb } from "./store/db-move.ts";
import { Supervisor } from "./runs/supervisor.ts";
import { SlackAdapter } from "./slack/adapter.ts";
import { Worker, repeat } from "./worker/worker.ts";
import { GithubWatcher } from "./github/watcher.ts";
import { GhCli } from "./github/gh.ts";
import { GithubApp } from "./github/app.ts";
import { GithubStore } from "./github/store.ts";
import { combineHooks } from "./runs/supervisor.ts";
import { RelayClient, loadOrCreateKey } from "./worker/relay-client.ts";
import { PROTOCOL, REVISION } from "./shared/protocol.ts";
import { reactionDelayMs } from "./copy/lines.ts";
import { JiraBridge } from "./jira/bridge.ts";
import { JiraCli, jiraProfiles } from "./jira/cli.ts";
import { JiraSites, migrateOldJobs } from "./jira/sites.ts";
import { formatDoctor, runDoctor, type DoctorExec } from "./worker/doctor.ts";
import { otherWork, plainHome } from "./worker/home.ts";
import { SKILLS_CHECK_MS, SkillsUpdater, skillsAutoUpdateOn } from "./worker/skills-update.ts";
import { DEFAULT_RETENTION_DAYS, HEAVY_KEEP_DAYS, applyCleanup, formatPlan, planCleanup, pruneHeavy } from "./worker/retention.ts";
import {
  clearPairing,
  clearRefusal,
  formatWait,
  markPairing,
  pairCodeEndsRun,
  refusalExit,
  refusedFix,
  waitOutPairing,
  waitOutRefusal,
} from "./worker/refusal.ts";
import { VERSION } from "./version.ts";
import { rememberSecret } from "./shared/secrets.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
loadSettings(process.env.WORKER_ENV_FILE || path.join(workerHome(), ".env"), path.join(root, ".env"));

const pairOnly = process.argv.includes("--pair");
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
  const waitButtons = relayProtocol >= REVISION.waitButtons;
  const store = new Store(cfg.dbPath);
  const gh = new GhCli(ghBin, undefined, cfg.github.account, githubApp(cfg), (msg, err) => log(msg, err));
  const prState = prStateVia(gh);
  const slack = new SlackAdapter(transport, {
    signatureEmoji: cfg.signatureEmoji,
    reactionDelayMs: () => reactionDelayMs(),
    // Remembered so "my last reply" in a thread is found by what this worker posted (Worker.#handle).
    onPosted: (channel, ts) => store.recordOwnPost(channel, ts),
  });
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
      asksOwn: (row) => github?.asksOwn(row) ?? false,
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
    waitButtons: () => waitButtons,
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
 * Once a day (and at start), looks for a newer release of the team skills and DMs the owner about it
 * once, with an Install update button when the relay can show it (src/worker/skills-update.ts).
 * Nothing is installed until they press it. SKILLS_AUTO_UPDATE=off turns the check off; the button
 * on a DM already sent still works.
 */
function startSkillsUpdate(slack: SlackAdapter, ownerId: () => string, canOfferButton: () => boolean): SkillsUpdater {
  const skills = new SkillsUpdater({
    repo: process.env.SKILLS_REPO,
    stateFile: path.join(workerHome(), "skills-update.json"),
    canOfferButton,
    // Re-running the installer installs the latest skills release, keeping SKILLS_REPO and the other
    // settings (it restarts the worker too). Quoted: a home folder may have a space in it.
    installCommand: `node "${path.join(root, "scripts", "install.mjs")}"`,
    post: async (text, o = {}) => {
      if (o.thread) return void (await slack.post(o.thread.channel, o.thread.ts, text));
      const dm = await slack.openDm(ownerId());
      if (!dm) throw new Error("couldn't open the DM");
      await slack.post(dm, null, text, o.widget ? { widget: o.widget } : {});
    },
    log: (m, e) => log(m, e),
  });
  if (!skillsAutoUpdateOn(process.env)) {
    log("skills: daily check for new releases off (SKILLS_AUTO_UPDATE=off)");
    return skills;
  }
  polls.push(repeat(() => skills.check(), SKILLS_CHECK_MS, { now: true, onError: (err) => log("skills update check failed", err) }));
  return skills;
}

let shutdownHooks: Array<() => Promise<void> | void> = [];
/** Finished requests are reported to the relay (protocol revision 4) for a day after they last changed. */
const RUN_REPORT_WINDOW_MS = 24 * 3600_000;

/**
 * The supervisor's poll, the hourly cleanup of private values older than a day, and every six hours
 * (and at start) the heavy parts of quiet requests' outputs folders (clones, node_modules).
 */
function startPolling(supervisor: Supervisor, worker: Worker, ms: number, workspace: string, store: Store): void {
  polls.push(repeat(() => supervisor.tick(), ms));
  polls.push(repeat(() => worker.sweepSecrets(), 3600_000, { now: true, onError: (err) => log("cleaning up private values failed", err) }));
  polls.push(
    repeat(
      async () => {
        const gone = await pruneHeavy(workspace, store);
        if (gone.length) log(`removed ${gone.length} clone or package folder(s) from outputs quiet for ${HEAVY_KEEP_DAYS}+ days`);
      },
      6 * 3600_000,
      { now: true, onError: (err) => log("cleaning up outputs folders failed", err) },
    ),
  );
}

/**
 * A service start, before anything opens the database (#111): moves a database left in the
 * workspace by an older version to the worker's home; keeps the worker's own folder in the
 * workspace out of git (the workspace is often a repo); and adds the workspace to T3 Code as a
 * project, so a changed WORKER_WORKSPACE shows up there (and in `--doctor`) before the first
 * request. T3 may not be open yet at login: the first request adds it then, as before.
 */
function prepareWorkspace(cfg: Config): void {
  if (!process.env.WORKER_DB?.trim() && cfg.dbPath === oldDbPath(cfg.workspace))
    cfg.dbPath = moveDb(cfg.dbPath, path.join(workerHome(), `${SLUG}.db`), (m) => log(m));
  try {
    const own = workspaceData(cfg.workspace);
    const ignore = path.join(own, ".gitignore");
    if (!existsSync(ignore)) {
      mkdirSync(own, { recursive: true });
      // Everything in it, this file too: inbox downloads, run outputs and secrets.
      writeFileSync(ignore, "*\n");
    }
  } catch (err) {
    log(`couldn't write ${path.join(workspaceData(cfg.workspace), ".gitignore")}`, (err as Error).message);
  }
  new T3Cli(cfg.t3Bin)
    .ensureProject(cfg.workspace)
    .catch((err) => log(`couldn't add ${cfg.workspace} to T3 Code yet (the first request tries again)`, (err as Error).message));
}

async function runRelayMode(cfg: Config): Promise<void> {
  const key = loadOrCreateKey(cfg.keyFile);
  // Masked in anything posted to Jira or GitHub, and refused in uploads (see src/shared/secrets.ts).
  rememberSecret(key);
  // The last time the relay refused this worker (src/worker/refusal.ts). The service restarts a
  // refused worker within a minute, so a run started soon after waits before connecting again.
  const refusedFile = path.join(path.dirname(cfg.keyFile), "refused.json");
  // `--pair` running on this machine (src/worker/refusal.ts): a service start waits for it, so it
  // doesn't connect with the same key and take the pairing over.
  const pairingFile = path.join(path.dirname(cfg.keyFile), "pairing.json");
  if (pairOnly) {
    markPairing(pairingFile);
    // However --pair ends (paired, failed, Ctrl-C), the service stops waiting for it.
    process.on("exit", () => clearPairing(pairingFile));
  } else {
    await waitOutRefusal(refusedFile, VERSION, (w) =>
      log(
        `waiting ${formatWait(w.ms)} before connecting: the relay refused this worker ${formatWait(Date.now() - w.refusal.at)} ago (${w.refusal.reason}).${refusedFix(w.refusal.pairAgain, w.refusal.replaced)}`,
      ),
    );
    await waitOutPairing(pairingFile, () => log("waiting before connecting: `--pair` is running on this machine"));
    prepareWorkspace(cfg);
  }
  const jiraOn = pairOnly ? { profiles: [], found: [] } : await watchedJiraProfiles(cfg);
  let identity = { botUserId: "", ownerId: "" };
  let parts: ReturnType<typeof buildWorker> | null = null;
  let started = false;
  let widgetsOn = false;
  let relayProtocol = 1;
  /** When this run first got a hello (service runs); undefined until then. */
  let connectedAt: number | undefined;
  let skills: SkillsUpdater | null = null;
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
  const refused = (why: string, pairAgain: boolean, replaced = false, codeOffered = false) => {
    if (stopping) return;
    const { code, line } = refusalExit({ file: refusedFile, why, pairAgain, replaced, codeOffered, pairOnly, version: VERSION, connectedAt });
    console.error(`${brand.tag} ${line}`);
    // Like any shutdown: polls stop, and requests already acknowledged finish being picked up
    // (saved) before the process ends.
    void shutdown("relay closed the connection", code);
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
      if (pairCodeEndsRun(refusedFile, pairOnly)) {
        client.stop();
        return refused("this machine isn't paired any more (the relay offered a new pairing code)", true, false, true);
      }
      // Each new code keeps the marker fresh, so a long --pair isn't mistaken for a dead one.
      if (pairOnly) markPairing(pairingFile);
      const mins = Math.max(1, Math.round((expiresAt - Date.now()) / 60_000));
      // The relay knows the app's real handle; BOT_HANDLE here still wins.
      if (botHandle && !process.env.BOT_HANDLE) process.env.BOT_HANDLE = botHandle;
      console.log(`\nDM @${brand.handle}: pair ${code}\n(the code works once and expires in ${mins} min)\n`);
    },
    // `--pair` ends when its code does (expired, or Cancel pressed): the installer says pairing
    // failed, rather than this run showing a new code that anyone could confirm.
    ...(pairOnly ? { onCodeEnded: (why: string) => refused(`the relay ended the pairing (${why})`, true) } : {}),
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
      // When this run first connected: a refusal long after it doesn't count as in a row (refusal.ts).
      connectedAt ??= Date.now();
      // Every hello, not only the first: the relay may have been updated while the worker ran.
      relayProtocol = hello.protocol;
      reported = "";
      // This bot's posts are known as its own from the start, not only once it has posted (revision 6).
      parts?.slack.knowOwnBot(hello.botId);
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
      parts.slack.knowOwnBot(hello.botId);
      await parts.supervisor.recover();
      startPolling(parts.supervisor, parts.worker, cfg.pollIntervalMs, cfg.workspace, parts.store);
      startGithub(cfg, parts.github);
      startJira(parts.jira, cfg);
      // A getter: the relay may be updated (a newer protocol) while this worker runs.
      skills = startSkillsUpdate(
        parts.slack,
        () => identity.ownerId,
        () => widgetsOn && relayProtocol >= REVISION.skillsButton,
      );
      parts.store.forgetStatusText();
      polls.push(repeat(reportRuns, cfg.pollIntervalMs, { now: true, onError: (err) => log("reporting runs to the relay failed", err) }));
      log(`${brand.name} is up · relay ${cfg.relayUrl} · workspace ${cfg.workspace} · model ${cfg.agent.model}`);
    },
    onSecret: async (secret, keys) => (parts ? parts.worker.receiveSecret(secret, keys) : false),
    // Buttons: a request's Stop and Retry, the team skills' Install update, GitHub's (the PR card and
    // pings) and Jira's; the Home tab is Jira's.
    onAction: (event) =>
      void (event.action === "run_stop" || event.action === "run_retry"
        ? parts?.worker.onTurnButton(event)
        : event.action === "run_answer" || event.action === "run_done" || event.action === "run_followup"
          ? parts?.worker.onWaitButton(event)
          : event.action === "skills_install"
            ? skills?.install(event.ref, event.channel && event.ts ? { channel: event.channel, ts: event.ts } : undefined)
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
// A SIGTERM exits 143 (128 + SIGTERM), not 0, so launchd's KeepAlive (SuccessfulExit = false)
// starts the worker again after one that didn't come with a stop: a power event, or someone's
// `launchctl kill` (#110). A deliberate stop (`launchctl bootout`, the installer, uninstalling)
// unloads the job, so nothing restarts it; systemd's unit counts 143 as a clean stop.
process.on("SIGTERM", () => void shutdown("SIGTERM", 143));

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
  if (!config.relayUrl) {
    console.error(`${brand.tag} ${noRelayMessage(path.join(workerHome(), ".env"))}`);
    process.exit(1);
  }
  if (!pairOnly) checkSkill();
  runRelayMode(config).catch((err) => {
    console.error(`${brand.tag} failed to start`, err);
    process.exit(1);
  });
}
