// Jira on by default, on every `jira` CLI profile (site) and project, narrowed only by settings; and
// several sites at once, where one ticket key can be on two of them. See docs/JIRA.md, "Scope".
import { mkdtempSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { JiraBridge } from "../src/jira/bridge.ts";
import { JiraCli, jiraProfiles, type JiraUser } from "../src/jira/cli.ts";
import { JiraSites, migrateOldJobs } from "../src/jira/sites.ts";
import { loadConfig, type JiraConfig } from "../src/config.ts";
import { Supervisor } from "../src/runs/supervisor.ts";
import { Store } from "../src/store/db.ts";
import { jiraLines } from "../src/copy/jira.ts";
import { FakeJira, FakeSlack, FakeT3, OTHER, T0, result } from "./fixtures/jira.ts";

/** The owner has a different account on each site. */
const OWNER_A: JiraUser = { accountId: "acc-owner-a", displayName: "Owner" };
const OWNER_B: JiraUser = { accountId: "acc-owner-b", displayName: "Owner" };

/** What `jira profile list --json` prints for two generic profiles on two sites. */
const PROFILE_LIST = JSON.stringify({
  active_profile: "site-b",
  profiles: [
    { name: "site-a", site: "https://a.example.atlassian.net", project: "BUG" },
    { name: "site-b", site: "https://b.example.atlassian.net/", project: "OPS" },
  ],
});

/** A FakeJira that remembers the project list each search was given. */
class SearchingJira extends FakeJira {
  searched: string[][] = [];
  override async updatedIssues(projects: string[] = []) {
    this.searched.push(projects);
    return super.updatedIssues();
  }
}

function jiraConfig(over: Partial<JiraConfig> = {}): JiraConfig {
  return {
    profiles: [],
    bin: "jira",
    projects: new Map(),
    trigger: "cookie",
    qaStatuses: ["Ready for QA"],
    moves: {},
    pollMs: 60_000,
    ...over,
  };
}

describe("Jira settings: on by default, narrowed by settings", () => {
  it("no settings: Jira is on, for every profile and every project", async () => {
    const c = loadConfig({ RELAY_URL: "r" }).jira!;
    expect(c.profiles).toEqual([]);
    expect(c.projects.size).toBe(0);
    const found = await jiraProfiles("jira", c.profiles, async () => PROFILE_LIST);
    expect(found.profiles).toEqual([
      { name: "site-a", site: "https://a.example.atlassian.net" },
      { name: "site-b", site: "https://b.example.atlassian.net" },
    ]);
    expect(found.note).toBeUndefined();
  });

  it("JIRA_PROFILE narrows to one or several profiles, in its order; a name the CLI lacks is said", async () => {
    expect(loadConfig({ RELAY_URL: "r", JIRA_PROFILE: "site-b, site-a, site-b" }).jira!.profiles).toEqual(["site-b", "site-a"]);
    const one = await jiraProfiles("jira", ["site-b"], async () => PROFILE_LIST);
    expect(one.profiles.map((p) => p.name)).toEqual(["site-b"]);
    expect(one.all.map((p) => p.name)).toEqual(["site-a", "site-b"]);
    const typo = await jiraProfiles("jira", ["site-a", "nope"], async () => PROFILE_LIST);
    expect(typo.profiles.map((p) => p.name)).toEqual(["site-a"]);
    expect(typo.note).toContain("nope");
    const none = await jiraProfiles("jira", ["nope"], async () => PROFILE_LIST);
    expect(none.profiles).toEqual([]);
    expect(none.note).toMatch(/Jira is off/);
  });

  it("JIRA_PROJECTS narrows to several projects, each keeping its repository and QA URL", () => {
    const c = loadConfig({ RELAY_URL: "r", JIRA_PROJECTS: "BUG=org/app@https://staging.example.com, RD, OPS=org/ops" }).jira!;
    expect([...c.projects.keys()]).toEqual(["BUG", "RD", "OPS"]);
    expect(c.projects.get("BUG")).toEqual({ repo: "org/app", qaUrl: "https://staging.example.com" });
    expect(c.projects.get("OPS")).toEqual({ repo: "org/ops" });
  });

  it("JIRA=off turns it off, whatever else is set", () => {
    expect(loadConfig({ RELAY_URL: "r", JIRA: "off", JIRA_PROFILE: "site-a", JIRA_PROJECTS: "BUG" }).jira).toBeUndefined();
    expect(loadConfig({ RELAY_URL: "r", JIRA: "false" }).jira).toBeUndefined();
    expect(loadConfig({ RELAY_URL: "r", JIRA: "on" }).jira).toBeDefined();
  });

  it("no jira CLI, or one with no profiles: Jira stays off, with a note for the log", async () => {
    const missing = await jiraProfiles(path.join(os.tmpdir(), "no-such-dir", "jira"), []);
    expect(missing.profiles).toEqual([]);
    expect(missing.note).toMatch(/no jira CLI.*off/);
    const empty = await jiraProfiles("jira", [], async () => JSON.stringify({ active_profile: null, profiles: [] }));
    expect(empty.profiles).toEqual([]);
    expect(empty.note).toMatch(/no profiles/);
  });

  it("all projects: the search has no project clause, but keeps the trigger filter and time window", async () => {
    const calls: any[] = [];
    const run = async (args: string[]) => {
      const file = args[args.indexOf("--data") + 1]?.slice(1);
      calls.push(file ? JSON.parse(readFileSync(file, "utf8")) : null);
      return JSON.stringify({ issues: [], isLast: true });
    };
    const cli = new JiraCli({ bin: "jira", profile: "site-a", run });
    await cli.updatedIssues([], 5, { words: ["cookie", "cook"], label: "cookie", keys: [] });
    expect(calls[0].jql).toBe('updated >= -5m AND (labels = "cookie" OR comment ~ "cookie" OR comment ~ "cook") ORDER BY updated ASC');
    await cli.updatedIssues(["BUG", "RD"], 5, { words: ["cookie"], label: "cookie", keys: ["BUG-3"] });
    expect(calls[1].jql).toBe(
      'project in ("BUG", "RD") AND updated >= -5m AND (labels = "cookie" OR comment ~ "cookie" OR key in (BUG-3)) ORDER BY updated ASC',
    );
  });

  it("lists the projects a login can see, for `take KEY` and link prompts", async () => {
    const cli = new JiraCli({ bin: "jira", profile: "site-a", run: async () => JSON.stringify([{ key: "BUG" }, { key: "RD" }, { key: "" }]) });
    expect(await cli.projects()).toEqual(["BUG", "RD"]);
  });
});

describe("several Jira sites", () => {
  let now: number;
  let slack: FakeSlack;
  let t3: FakeT3;
  let store: Store;
  let sup: Supervisor;
  let sites: JiraSites;
  let fakes: Record<string, SearchingJira>;
  let logs: string[];
  const owner = { id: "U0OWNER1", name: "Owner" };

  const make = (config: JiraConfig, profiles = ["site-a", "site-b"]) => {
    const hooks = {};
    sup = new Supervisor({
      config: {
        botName: "Cookie",
        workspace: mkdtempSync(path.join(os.tmpdir(), "jira-sites-ws-")),
        agent: { provider: "claudeAgent", model: "claude-opus-5-5" },
        maxConcurrentRuns: 5,
        heartbeatMs: 180_000,
        longRunNoticeMs: 45 * 60_000,
        statusDelayMs: 20_000,
        draftFollowUpMs: 4 * 3600_000,
      },
      store,
      t3,
      slack,
      now: () => now,
      usage: () => null,
      prState: async () => null,
      sleep: async () => {},
      hooks,
      log: () => {},
    });
    sites = new JiraSites({
      profiles,
      store,
      slack,
      widgets: () => true,
      log: (m) => logs.push(m),
      make: (profile, opts) =>
        new JiraBridge({
          config,
          profile,
          jira: fakes[profile]!,
          store,
          supervisor: sup,
          slack,
          ownerId: () => owner.id,
          redact: false,
          now: () => now,
          log: (m) => logs.push(`${profile}: ${m}`),
          widgets: () => true,
          ...opts,
        }),
    });
    Object.assign(hooks, sites.hooks());
  };
  /** One poll of every site, each on its own (as each has its own timer). */
  const pollAll = async () => {
    for (const b of sites.bridges) await b.poll();
  };
  const jobs = (key: string) => store.listByStatus("running").filter((r) => r.jiraKey === key);

  beforeEach(async () => {
    now = T0;
    logs = [];
    slack = new FakeSlack();
    t3 = new FakeT3();
    store = new Store(":memory:", () => now);
    fakes = {
      "site-a": new SearchingJira(() => now, OWNER_A, "https://a.example.atlassian.net"),
      "site-b": new SearchingJira(() => now, OWNER_B, "https://b.example.atlassian.net"),
    };
    fakes["site-a"]!.projectKeys = ["BUG", "RD"];
    fakes["site-b"]!.projectKeys = ["BUG", "OPS"];
    fakes["site-a"]!.add("BUG-1");
    fakes["site-b"]!.add("BUG-1");
    fakes["site-b"]!.add("OPS-7");
    make(jiraConfig());
    await pollAll(); // first poll on each site: records the start, no backfill
    now += 60_000;
  });

  it("with no settings, every profile is polled across all its projects", async () => {
    await pollAll();
    expect(fakes["site-a"]!.searched.at(-1)).toEqual([]);
    expect(fakes["site-b"]!.searched.at(-1)).toEqual([]);
  });

  it("JIRA_PROJECTS narrows every site's search, and `take` to the listed projects", async () => {
    make(
      jiraConfig({
        projects: new Map([
          ["OPS", {}],
          ["RD", { repo: "org/rd" }],
        ]),
      }),
    );
    await pollAll();
    expect(fakes["site-a"]!.searched.at(-1)).toEqual(["OPS", "RD"]);
    // BUG exists on both sites but isn't listed: an ordinary request, not a Jira job.
    expect(await sites.startFromSlack("take BUG-1", { channel: "C0TEAM01", threadTs: "1.1" })).toBe(false);
    expect(await sites.startFromSlack("take OPS-7", { channel: "C0TEAM01", threadTs: "1.2" })).toBe(true);
    expect(t3.started[0]!.prompt).toContain("(jira profile: site-b)");
  });

  it("the same key on two sites is two jobs: each prompt, comment and move goes to its own site", async () => {
    fakes["site-a"]!.label("BUG-1", OWNER_A);
    fakes["site-b"]!.label("BUG-1", OWNER_B);
    await pollAll();
    const a = store.jira("site-a").findByJira("BUG-1")!;
    const b = store.jira("site-b").findByJira("BUG-1")!;
    expect(a.id).not.toBe(b.id);
    expect([a.jiraProfile, b.jiraProfile]).toEqual(["site-a", "site-b"]);
    expect(t3.started.map((s) => s.prompt.split("\n")[0])).toEqual([
      "Can you please check the Jira ticket BUG-1 from the BUG project? (jira profile: site-a)",
      "Can you please check the Jira ticket BUG-1 from the BUG project? (jira profile: site-b)",
    ]);
    expect(t3.started[0]!.prompt).toContain("https://a.example.atlassian.net/browse/BUG-1");
    expect(t3.started[1]!.prompt).toContain("https://b.example.atlassian.net/browse/BUG-1");
    // Each receipt on its own site.
    expect(fakes["site-a"]!.posted).toHaveLength(1);
    expect(fakes["site-b"]!.posted).toHaveLength(1);

    // The site-b job's reply goes on site-b's BUG-1 only.
    t3.finish("t2", "run:1", `Done.${result({ status: "done", job: "build" })}`);
    now += 30_000;
    await sup.tick();
    expect(fakes["site-b"]!.posted).toHaveLength(2);
    expect(fakes["site-a"]!.posted).toHaveLength(1);

    // A comment on site-a's BUG-1 reaches site-a's job only.
    now += 60_000;
    fakes["site-a"]!.say("BUG-1", OWNER_A, "@cookie also check the footer");
    await pollAll();
    expect(t3.sent.map((s) => s.threadId)).toEqual(["t1"]);

    // Stop following site-b's job (a button, by its job): site-a's BUG-1 is still followed.
    await sites.onAction({ action: "jira_unfollow", ref: b.id });
    expect(store.jira("site-b").jiraState("unwatched:BUG-1")).toBe("1");
    expect(store.jira("site-a").jiraState("unwatched:BUG-1")).not.toBe("1");

    // One Home tab with both sites' tickets.
    await sites.homeOpened();
    const home = slack.homes.at(-1)!;
    const lines = home.sections.flatMap((s) => s.items.map((i) => i.text));
    expect(lines.some((l) => l.includes("https://a.example.atlassian.net/browse/BUG-1"))).toBe(true);
    expect(lines.some((l) => l.includes("https://b.example.atlassian.net/browse/BUG-1"))).toBe(true);
  });

  it("`take` picks the one site with the project, and asks rather than guess when two have it", async () => {
    expect(await sites.startFromSlack("take OPS-7 please", { channel: "C0TEAM01", threadTs: "1.1" })).toBe(true);
    expect(store.jira("site-b").findByJira("OPS-7")).toBeDefined();
    expect(store.jira("site-a").findByJira("OPS-7")).toBeUndefined();
    expect(await sites.startFromSlack("take BUG-1", { channel: "C0TEAM01", threadTs: "1.2" })).toBe(true);
    expect(slack.last()).toContain("more than one of your Jira sites (jira profiles site-a, site-b)");
    expect(store.jira("site-a").findByJira("BUG-1")).toBeUndefined();
    expect(store.jira("site-b").findByJira("BUG-1")).toBeUndefined();
    expect(await sites.startFromSlack("take SHA-256 out of the hasher", { channel: "C0TEAM01", threadTs: "1.3" })).toBe(false);
  });

  it("passes what the owner forwarded with `take` or a thread command on to the site's job", async () => {
    const fwd = ["Forwarded message from Bhanu (U0000002):\n> the save button still crashes on iOS"];
    // Before: dropped here, so the job never saw it.
    expect(await sites.startFromSlack("take OPS-7", { channel: "C0TEAM01", threadTs: "1.1" }, fwd)).toBe(true);
    expect(t3.started[0]!.prompt).toContain(fwd[0]);
    const row = store.jira("site-b").findByJira("OPS-7")!;
    // `approve` with a forward isn't a command: the site's bridge must see the forward to say so.
    expect(await sites.slackCommand(row, "approve", fwd)).toBe(false);
  });

  it("`take` still finds the site while Jira can't list projects, from the last list it gave", async () => {
    expect(await sites.startFromSlack("take SHA-256 out", { channel: "C0TEAM01", threadTs: "1.0" })).toBe(false); // lists each site's projects
    now += 2 * 3600_000; // the list is due again, and Jira can't give it
    fakes["site-b"]!.projects = async () => {
      throw new Error("503 from Jira");
    };
    expect(await sites.startFromSlack("take OPS-7", { channel: "C0TEAM01", threadTs: "1.1" })).toBe(true);
    expect(store.jira("site-b").findByJira("OPS-7")).toBeDefined();
  });

  it("pasted-link prompts are for the first site only (the relay keeps one per owner), and its buttons start jobs there", async () => {
    await pollAll();
    expect(slack.watched).toEqual([{ site: "https://a.example.atlassian.net", projects: ["BUG", "RD"] }]);
    await sites.onAction({ action: "jira_take", ref: "build:BUG-1:C0TEAM01:1700000000.000009" });
    expect(store.jira("site-a").findByJira("BUG-1")).toBeDefined();
    expect(store.jira("site-b").findByJira("BUG-1")).toBeUndefined();
  });

  it("Start anyway goes to the site that held the job back, not the first site", async () => {
    // A teammate's worker picked up site-b's BUG-1; site-a's BUG-1 is free.
    fakes["site-b"]!.say("BUG-1", OTHER, `${jiraLines.receipt("build")}\n\n---\n${jiraLines.footer(OTHER.displayName)}`);
    now += 1_000;
    fakes["site-b"]!.label("BUG-1", OWNER_B);
    await pollAll();
    expect(store.jira("site-b").findByJira("BUG-1")).toBeUndefined();
    const ref = slack.withWidget()!.widget!.buttons![0]!.ref;
    expect(ref).toBe("anyway:BUG-1:1");
    await sites.onAction({ action: "jira_take", ref });
    expect(store.jira("site-b").findByJira("BUG-1")).toBeDefined();
    expect(store.jira("site-a").findByJira("BUG-1")).toBeUndefined();
  });

  it("one site failing doesn't stop the other, and the owner is told which site", async () => {
    fakes["site-a"]!.down = new Error("401 Unauthorized");
    fakes["site-b"]!.label("OPS-7", OWNER_B);
    // The owner hears of it once it has failed for 5 minutes.
    for (let i = 0; i < 6; i++) {
      await pollAll();
      now += 60_000;
    }
    expect(store.jira("site-b").findByJira("OPS-7")).toBeDefined();
    expect(slack.posts.filter((p) => p.text.includes("can't reach Jira"))).toHaveLength(1);
    expect(slack.posts.find((p) => p.text.includes("can't reach Jira"))!.text).toContain("`site-a`");
    // site-a comes back and picks up what happened while it was down.
    fakes["site-a"]!.down = null;
    fakes["site-a"]!.label("BUG-1", OWNER_A);
    now += 60_000;
    await pollAll();
    expect(store.jira("site-a").findByJira("BUG-1")).toBeDefined();
    expect(slack.posts.some((p) => p.text.includes("reachable again through the `site-a`"))).toBe(true);
  });

  it("only the owner's own label or comment counts, on every site", async () => {
    for (const [profile, other] of [
      ["site-a", OWNER_B],
      ["site-b", OWNER_A],
    ] as const) {
      const f = fakes[profile]!;
      // Someone else, and the owner's account from the other site (another person on this one).
      for (const who of [OTHER, other]) {
        f.label("BUG-1", who);
        f.say("BUG-1", who, "@cookie please fix this");
        f.say("BUG-1", who, "/cook fix it");
        f.say("BUG-1", who, "cookie: fix it");
      }
    }
    await pollAll();
    now += 60_000;
    await pollAll();
    expect(t3.started).toEqual([]);
    expect(store.jira("site-a").jiraRequests()).toEqual([]);
    expect(store.jira("site-b").jiraRequests()).toEqual([]);
    // The owner's own comment on each site does start one, on that site.
    fakes["site-a"]!.say("BUG-1", OWNER_A, "@cookie please fix this");
    fakes["site-b"]!.say("BUG-1", OWNER_B, "@cookie please fix this");
    now += 60_000;
    await pollAll();
    expect(store.jira("site-a").jiraRequests()).toHaveLength(1);
    expect(store.jira("site-b").jiraRequests()).toHaveLength(1);
  });

  it("with no repository or QA URL set, the prompt passes none, so the agent asks rather than Cookie guessing", async () => {
    fakes["site-b"]!.label("OPS-7", OWNER_B);
    await pollAll();
    const prompt = t3.started[0]!.prompt;
    expect(prompt).not.toContain("Repository:");
    expect(prompt).not.toContain("QA URL:");
    expect(prompt).toContain("Use the 'jira-build-support' or 'jira-test-support' skill");
  });

  it("each site's jobs and state stay its own after a restart", async () => {
    fakes["site-a"]!.label("BUG-1", OWNER_A);
    await pollAll();
    make(jiraConfig()); // a restart: new bridges, the same database
    now += 60_000;
    await pollAll();
    expect(t3.started).toHaveLength(1);
    expect(jobs("BUG-1").map((r) => r.jiraProfile)).toEqual(["site-a"]);
  });
});

describe("jobs from before several sites", () => {
  /** A database as an older version left it: a job with no profile, and the old shared tables. */
  const oldDatabase = (): { file: string; jobId: string } => {
    const file = path.join(mkdtempSync(path.join(os.tmpdir(), "jira-old-")), "worker.db");
    const store = new Store(file, () => T0);
    const row = store.create({
      id: "old-1",
      channel: "D0OWNER1",
      threadTs: "1700000000.000001",
      requesterId: "U0OWNER1",
      requesterName: "Owner",
      channelKind: "dm",
      channelName: null,
      permalink: null,
      jiraKey: "BUG-1",
      jiraMode: "build",
      status: "done",
    });
    store.close();
    const db = new DatabaseSync(file);
    db.exec(`CREATE TABLE jira_seen (id TEXT PRIMARY KEY, at INTEGER NOT NULL);`);
    db.exec(`CREATE TABLE jira_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);`);
    db.prepare(`INSERT INTO jira_seen (id, at) VALUES (?, ?)`).run("comment:55", T0);
    for (const [k, v] of [
      ["startedAt", String(T0 - 3600_000)],
      ["lastPoll", String(T0 - 120_000)],
      ["unwatched:BUG-2", "1"],
      [`summary:${row.id}`, "Login button"],
    ]) {
      db.prepare(`INSERT INTO jira_state (key, value) VALUES (?, ?)`).run(k, v);
    }
    db.close();
    return { file, jobId: row.id };
  };

  it("are given to the profile configured then, and nothing is lost or handled twice", () => {
    const { file, jobId } = oldDatabase();
    const store = new Store(file, () => T0);
    const logs: string[] = [];
    expect(store.jiraUnmigrated()).toEqual({ jobs: 1, state: 5 });
    migrateOldJobs(store, ["site-a"], ["site-a", "site-b"], (m) => logs.push(m));
    expect(store.get(jobId)!.jiraProfile).toBe("site-a");
    const a = store.jira("site-a");
    expect(a.findByJira("BUG-1")!.id).toBe(jobId);
    expect(a.jiraSeen("comment:55")).toBe(true);
    expect(a.jiraState("lastPoll")).toBe(String(T0 - 120_000));
    expect(a.jiraState("unwatched:BUG-2")).toBe("1");
    expect(a.jiraState(`summary:${jobId}`)).toBe("Login button");
    // Not the other site's.
    expect(store.jira("site-b").findByJira("BUG-1")).toBeUndefined();
    expect(store.jira("site-b").jiraState("lastPoll")).toBeUndefined();
    expect(store.jiraUnmigrated()).toEqual({ jobs: 0, state: 0 });
    expect(logs[0]).toContain("site-a");
    // Again, after a restart: nothing more to do.
    store.close();
    const again = new Store(file, () => T0);
    migrateOldJobs(again, ["site-a"], ["site-a", "site-b"], (m) => logs.push(m));
    expect(logs).toHaveLength(1);
    expect(again.jira("site-a").findByJira("BUG-1")!.id).toBe(jobId);
  });

  it("with no JIRA_PROFILE they go to the only profile; with several, they're kept as they are, and the log says how", () => {
    const one = oldDatabase();
    const s1 = new Store(one.file, () => T0);
    migrateOldJobs(s1, [], ["site-a"], () => {});
    expect(s1.get(one.jobId)!.jiraProfile).toBe("site-a");

    const two = oldDatabase();
    const s2 = new Store(two.file, () => T0);
    const logs: string[] = [];
    migrateOldJobs(s2, [], ["site-a", "site-b"], (m) => logs.push(m));
    expect(s2.get(two.jobId)!.jiraProfile).toBeNull();
    expect(s2.jiraUnmigrated()).toEqual({ jobs: 1, state: 5 });
    expect(logs[0]).toMatch(/JIRA_PROFILE/);
  });

  it("a migrated job's old buttons (a ticket key, not a job) still work", async () => {
    const { file, jobId } = oldDatabase();
    const store = new Store(file, () => T0);
    migrateOldJobs(store, ["site-a"], ["site-a", "site-b"], () => {});
    const slack = new FakeSlack();
    const fake = new FakeJira(() => T0, OWNER_A, "https://a.example.atlassian.net");
    fake.add("BUG-1");
    const sup = new Supervisor({
      config: {
        botName: "Cookie",
        workspace: mkdtempSync(path.join(os.tmpdir(), "jira-old-ws-")),
        agent: { provider: "claudeAgent", model: "m" },
        maxConcurrentRuns: 1,
        heartbeatMs: 1,
        longRunNoticeMs: 1,
        statusDelayMs: 1,
        draftFollowUpMs: 1,
      },
      store,
      t3: new FakeT3(),
      slack,
      now: () => T0,
      usage: () => null,
      prState: async () => null,
      sleep: async () => {},
      hooks: {},
      log: () => {},
    });
    const sites = new JiraSites({
      profiles: ["site-a", "site-b"],
      store,
      slack,
      make: (profile, opts) =>
        new JiraBridge({
          config: jiraConfig(),
          profile,
          jira: profile === "site-a" ? fake : new FakeJira(() => T0, OWNER_B),
          store,
          supervisor: sup,
          slack,
          ownerId: () => "U0OWNER1",
          redact: false,
          now: () => T0,
          log: () => {},
          ...opts,
        }),
    });
    await sites.onAction({ action: "jira_unfollow", ref: "BUG-1" });
    expect(store.jira("site-a").jiraState("unwatched:BUG-1")).toBe("1");
    expect(slack.inThread(store.get(jobId)!.threadTs).some((t) => t.includes("BUG-1"))).toBe(true);
  });
});
