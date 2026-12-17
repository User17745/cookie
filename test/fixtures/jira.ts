// Fakes for the Jira tests: Jira (one site each), Slack and T3 Code, all in memory.
import { adfToText, toAdf, type AdfDoc } from "../../src/jira/adf.ts";
import type { JiraComment, JiraIssue, JiraPort, JiraTransition, JiraUser } from "../../src/jira/cli.ts";
import type { SlackPort } from "../../src/runs/supervisor.ts";
import type { StartOptions, T3Port, ThreadView } from "../../src/agent/t3.ts";
import type { HomeSpec, Widget } from "../../src/slack/widgets.ts";

export const OWNER: JiraUser = { accountId: "acc-owner", displayName: "Abhishek" };
export const REPORTER: JiraUser = { accountId: "acc-rep", displayName: "Priya" };
export const OTHER: JiraUser = { accountId: "acc-other", displayName: "Ravi" };
export const T0 = Date.parse("2026-11-26T10:00:00Z");
export const iso = (ms: number) => new Date(ms).toISOString();

// ---- Fakes ---------------------------------------------------------------------------------

export class FakeJira implements JiraPort {
  issues = new Map<string, JiraIssue>();
  commentsBy = new Map<string, JiraComment[]>();
  posted: Array<{ key: string; body: AdfDoc; id: string; parentId?: string }> = [];
  moves: Array<{ key: string; to: string }> = [];
  uploads: Array<{ key: string; files: string[] }> = [];
  transitionsList: JiraTransition[] = [
    { id: "21", name: "In Progress", to: "In Progress" },
    { id: "2", name: "Development Done", to: "Development Done" },
    { id: "4", name: "Ready for  QA", to: "Ready for QA" },
    { id: "31", name: "Tested and Closed", to: "Tested and Closed" },
    { id: "11", name: "To Do-Bugs and Development", to: "To Do-Bugs and Development" },
  ];
  down: Error | null = null;
  failComments = new Set<string>();
  failTransition = false;
  #n = 1000;
  now: () => number;
  /** The signed-in account on this site (the worker's owner there), and the site. */
  owner: JiraUser;
  site: string;
  constructor(now: () => number, owner: JiraUser = OWNER, site = "https://example.atlassian.net") {
    this.now = now;
    this.owner = owner;
    this.site = site;
  }

  add(key: string, over: Partial<JiraIssue> = {}): JiraIssue {
    const issue: JiraIssue = {
      key,
      summary: "Login button does nothing",
      status: "To Do-Bugs and Development",
      statusCategory: "new",
      issueType: "Bug",
      labels: [],
      reporter: REPORTER,
      description: toAdf("Steps: tap Login. Expected: home screen. Actual: nothing."),
      attachments: [],
      histories: [],
      ...over,
    };
    this.issues.set(key, issue);
    this.commentsBy.set(key, this.commentsBy.get(key) ?? []);
    return issue;
  }
  label(key: string, by: JiraUser, add = true) {
    const i = this.issues.get(key)!;
    i.histories.push({
      id: String(++this.#n),
      author: by,
      created: iso(this.now()),
      items: [{ field: "labels", from: add ? "" : "cookie", to: add ? "cookie" : "" }],
    });
  }
  move(key: string, to: string, by: JiraUser, category = "indeterminate") {
    const i = this.issues.get(key)!;
    i.histories.push({ id: String(++this.#n), author: by, created: iso(this.now()), items: [{ field: "status", from: i.status, to }] });
    i.status = to;
    i.statusCategory = category;
  }
  say(key: string, by: JiraUser, text: string, restricted = false, parentId?: string): string {
    const id = String(++this.#n);
    this.commentsBy
      .get(key)!
      .push({ id, author: by, created: iso(this.now()), body: toAdf(text), ...(restricted ? { restricted: true } : {}), ...(parentId ? { parentId } : {}) });
    return id;
  }
  text(i = -1): string {
    return adfToText(this.posted.at(i)!.body);
  }

  async me() {
    if (this.down) throw this.down;
    return { ...this.owner, site: this.site };
  }
  async updatedIssues() {
    if (this.down) throw this.down;
    return [...this.issues.values()].map((i) => structuredClone(i));
  }
  async issue(key: string) {
    const i = this.issues.get(key);
    if (!i) throw new Error("Issue does not exist");
    return structuredClone(i);
  }
  async comments(key: string) {
    if (this.failComments.has(key)) throw new Error("500 from Jira");
    return structuredClone(this.commentsBy.get(key) ?? []);
  }
  async transitions() {
    return this.transitionsList;
  }
  async transition(key: string, id: string) {
    if (this.failTransition) throw new Error("transition refused");
    const t = this.transitionsList.find((x) => x.id === id)!;
    this.moves.push({ key, to: t.to });
    this.move(key, t.to, this.owner);
  }
  async comment(key: string, body: AdfDoc, parentId?: string) {
    const id = String(++this.#n);
    this.posted.push({ key, body, id, ...(parentId ? { parentId } : {}) });
    this.commentsBy.get(key)!.push({ id, author: this.owner, created: iso(this.now()), body, ...(parentId ? { parentId } : {}) });
    return id;
  }
  deleted: Array<{ key: string; id: string }> = [];
  failDelete = false;
  async deleteComment(key: string, id: string) {
    if (this.failDelete) throw new Error("delete refused");
    this.deleted.push({ key, id });
    this.commentsBy.set(
      key,
      (this.commentsBy.get(key) ?? []).filter((c) => c.id !== id),
    );
  }
  /** Media ids the fake hands out; set `noMediaId` to stand for Jira not saying one. */
  noMediaId = false;
  async upload(key: string, files: string[]) {
    if (this.down) throw this.down;
    this.uploads.push({ key, files });
    return files.map((f, i) => {
      const filename = f.split("/").at(-1)!;
      const mimeType = /\.(png|jpe?g|gif|webp)$/i.test(filename) ? `image/${filename.split(".").at(-1)!.toLowerCase().replace("jpg", "jpeg")}` : "text/plain";
      return {
        id: `att-${this.uploads.length}-${i}`,
        filename,
        mimeType,
        mediaId: this.noMediaId ? undefined : `00000000-0000-4000-8000-${String(this.uploads.length * 100 + i).padStart(12, "0")}`,
      };
    });
  }
  projectKeys = ["BUG"];
  async projects() {
    if (this.down) throw this.down;
    return this.projectKeys;
  }
}

export interface Post {
  channel: string;
  threadTs: string | null;
  text: string;
  ts: string;
  widget?: Widget;
}

export class FakeSlack implements SlackPort {
  posts: Post[] = [];
  updates: Array<{ channel: string; ts: string; text: string; widget?: Widget }> = [];
  homes: HomeSpec[] = [];
  watched: Array<{ site: string; projects: string[] }> = [];
  #n = 0;
  async post(channel: string, threadTs: string | null, text: string, opts: { broadcast?: boolean; footer?: string; widget?: Widget } = {}) {
    const ts = `${1_700_000_000 + ++this.#n}.000100`;
    this.posts.push({ channel, threadTs, text, ts, ...(opts.widget ? { widget: opts.widget } : {}) });
    return ts;
  }
  async update(channel: string, ts: string, text: string, widget?: Widget) {
    this.updates.push({ channel, ts, text, ...(widget ? { widget } : {}) });
  }
  async publishHome(home: HomeSpec) {
    this.homes.push(home);
  }
  async watchLinks(site: string, projects: string[]) {
    this.watched.push({ site, projects });
  }
  /** The latest post with buttons. */
  withWidget(): Post | undefined {
    return [...this.posts].reverse().find((p) => p.widget);
  }
  /** The latest version of a message (its last edit, or the post). */
  current(ts: string): { text: string; widget?: Widget } | undefined {
    return [...this.updates].reverse().find((u) => u.ts === ts) ?? this.posts.find((p) => p.ts === ts);
  }
  async remove() {}
  async upload() {}
  async openDm() {
    return "D0OWNER1";
  }
  async permalink(_c: string, ts: string) {
    return `https://slack.example/archives/D0OWNER1/p${ts.replace(".", "")}`;
  }
  async userName() {
    return "Abhishek";
  }
  inThread(ts: string): string[] {
    return this.posts.filter((p) => p.threadTs === ts).map((p) => p.text);
  }
  last(): string {
    return this.posts.at(-1)?.text ?? "";
  }
}

export class FakeT3 implements T3Port {
  started: Array<{ prompt: string; threadId: string }> = [];
  sent: Array<{ threadId: string; prompt: string }> = [];
  views = new Map<string, ThreadView>();
  async ensureProject() {}
  async start(_dir: string, prompt: string, _opts: StartOptions = {}) {
    const threadId = `t${this.started.length + 1}`;
    this.started.push({ prompt, threadId });
    this.views.set(threadId, { threadId, status: "running", latestRunId: null, pendingRequestCount: 0, messages: [] });
    return { threadId };
  }
  async send(threadId: string, prompt: string) {
    this.sent.push({ threadId, prompt });
    this.views.get(threadId)!.status = "running";
  }
  async ask() {
    return "QUEUE";
  }
  async show(threadId: string) {
    return structuredClone(this.views.get(threadId)!);
  }
  finish(threadId: string, runId: string, text: string) {
    const v = this.views.get(threadId)!;
    v.status = "completed";
    v.latestRunId = runId;
    v.model = "claude-opus-5-5";
    v.messages = [{ role: "assistant", runId, text }];
  }
}

export const result = (obj: object) => `\n\n\`\`\`json reply-result\n${JSON.stringify(obj)}\n\`\`\``;
