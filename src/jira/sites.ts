// Jira on several `jira` CLI profiles (sites) at once: one JiraBridge per profile, each polling on its
// own timer with its own login, cursor and state, and this hands each the work that's its own. A
// ticket key can exist on two sites, so a job always belongs to the profile on its row
// (`jiraProfile`). See docs/JIRA.md, "Scope".
import type { RequestRow, Store } from "../store/db.ts";
import type { Requester, SupervisorHooks } from "../runs/supervisor.ts";
import type { PromptContext } from "../agent/prompt.ts";
import type { Widget, WidgetEvent } from "../slack/widgets.ts";
import { jiraLines } from "../copy/jira.ts";
import { takeCommand, type HomeBoard, type JiraBridge, type JiraSlack, type Settled } from "./bridge.ts";
import { homeSpec } from "./widgets.ts";

export interface JiraSitesDeps {
  /** The profiles to watch, in order: the first one gets pasted-link prompts (the relay keeps one site per owner). */
  profiles: string[];
  /** Makes the bridge for one profile, sharing the Home tab. */
  make: (profile: string, opts: { links: boolean; home: HomeBoard }) => JiraBridge;
  store: Store;
  slack: Pick<JiraSlack, "post" | "publishHome">;
  widgets?: () => boolean;
  otherWork?: () =>
    | { waiting: Array<{ text: string; widget?: Widget }>; running: Array<{ text: string; widget?: Widget }>; recent: Array<{ text: string; widget?: Widget }> }
    | undefined;
  log?: (msg: string, extra?: unknown) => void;
}

export class JiraSites {
  /** One bridge per profile, in the order given. */
  readonly bridges: JiraBridge[];
  readonly #d: JiraSitesDeps;
  readonly #home: HomeBoard;

  constructor(deps: JiraSitesDeps) {
    this.#d = deps;
    this.#home = { seen: false, publish: (idle) => this.#publishHome(idle) };
    this.bridges = deps.profiles.map((profile, i) => deps.make(profile, { links: i === 0, home: this.#home }));
  }

  /** The bridge a job belongs to; none for a job from before v0.30 that no profile has yet. */
  #of(row: Pick<RequestRow, "jiraProfile">): JiraBridge | undefined {
    return this.bridges.find((b) => b.profile === row.jiraProfile);
  }

  hooks(): SupervisorHooks {
    return {
      notes: (row) => (row.jiraKey ? this.#of(row)?.hooks().notes?.(row) : undefined),
      afterReply: async (row, info) => this.#of(row)?.hooks().afterReply?.(row, info),
      prChanged: async (row, state) => this.#of(row)?.hooks().prChanged?.(row, state),
    };
  }

  /** `linked`: what the owner linked or forwarded with it, passed on for the agent (see JiraBridge.slackCommand). */
  async slackCommand(row: RequestRow, text: string, linked: readonly string[] = []): Promise<"done" | "refused" | false> {
    return (await this.#of(row)?.slackCommand(row, text, linked)) ?? false;
  }

  async fromSlack(row: RequestRow, requester: Requester, texts: string[]): Promise<((ctx: PromptContext) => string) | "held" | undefined> {
    return this.#of(row)?.fromSlack(row, requester, texts);
  }

  /**
   * `take BUG-123` / `test BUG-123` in Slack: handled by the one profile that has the project. With
   * none it's an ordinary request; with several it asks rather than guess which site was meant.
   * `linked`: what the owner linked or forwarded with it, for the agent only (see JiraBridge.startFromSlack).
   */
  async startFromSlack(text: string, origin: { channel: string; threadTs: string }, linked: string[] = []): Promise<boolean> {
    const m = takeCommand(text);
    if (!m) return false;
    const project = m[2]!.split("-")[0]!;
    const owners: JiraBridge[] = [];
    for (const b of this.bridges) if (await b.watches(project)) owners.push(b);
    if (owners.length === 1) return owners[0]!.startFromSlack(text, origin, linked);
    if (!owners.length) return false;
    await this.#d.slack.post(
      origin.channel,
      origin.threadTs,
      jiraLines.whichSite(
        m[2]!,
        owners.map((b) => b.profile),
      ),
    );
    return true;
  }

  /** A button, menu or form: the job's own profile; a pasted-link prompt goes to the profile that asked for them. */
  async onAction(ev: WidgetEvent): Promise<void> {
    // Start anyway goes to the profile that held the job back; a link prompt's button to the first.
    if (ev.action === "jira_take" && ev.ref.startsWith("anyway:")) return this.bridges.find((b) => b.ownsAnyway(ev.ref))?.onAction(ev);
    if (ev.action === "jira_take") return this.bridges[0]?.onAction(ev);
    const row = this.#d.store.get(ev.ref.split(":")[0]!);
    if (row) return this.#of(row)?.onAction(ev);
    // A ticket key, on a button from before v0.30: only when exactly one profile has that ticket.
    const owners = this.bridges.filter((b) => b.hasJob(ev.ref));
    if (owners.length === 1) return owners[0]!.onAction(ev);
    this.#d.log?.(`${ev.action} on ${ev.ref}: ${owners.length ? "more than one Jira profile has" : "no Jira profile has"} that ticket, so nothing was done`);
  }

  async homeOpened(): Promise<void> {
    if (!(this.#d.widgets?.() ?? false)) return;
    for (const b of this.bridges) await b.homeOpened(false);
    await this.#publishHome();
  }

  /** Every profile's tickets on one Home tab (each bridge publishing its own would overwrite the others). */
  async #publishHome(idle?: Settled): Promise<void> {
    const parts = this.bridges.map((b) => b.homeItems(idle));
    const otherRunning = this.#d.store.listByStatus("running").filter((r) => !r.jiraKey).length;
    const other = this.#d.otherWork?.();
    await this.#d.slack
      .publishHome(
        homeSpec({
          waiting: parts.flatMap((p) => p.waiting),
          running: parts.flatMap((p) => p.running),
          recent: parts.flatMap((p) => p.recent).slice(0, 10),
          otherRunning,
          ...(other ? { other } : {}),
        }),
      )
      .catch((err) => this.#d.log?.("couldn't publish the Home tab", err));
  }
}

/**
 * Before v0.30 Jira had one profile (JIRA_PROFILE) and its jobs and state carried none. They go to
 * the profile configured then: JIRA_PROFILE when it names one, else the CLI's only profile. With
 * several and none named, they're left as they are (never guessed) and the log says how to keep them.
 */
export function migrateOldJobs(store: Store, wanted: string[], found: string[], log: (msg: string) => void): void {
  const left = store.jiraUnmigrated();
  if (!left.jobs && !left.state) return;
  const target = wanted.length === 1 ? wanted[0] : !wanted.length && found.length === 1 ? found[0] : undefined;
  if (!target) {
    log(
      `jira: ${left.jobs} job(s) from before several sites were supported aren't tied to a profile yet. Set JIRA_PROFILE to the one profile you used then, restart once, and they're kept.`,
    );
    return;
  }
  const moved = store.migrateJira(target);
  log(`jira: earlier Jira jobs (${moved}) and state now belong to the ${target} profile`);
}
