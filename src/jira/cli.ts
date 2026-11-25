// The only module that calls the `jira` CLI (CLI Toolkit for Jira). Every call runs as the worker's
// owner, through the profile in JIRA_PROFILE, so Cookie can do on Jira exactly what they can.
// Writes are sent once and never retried here: a doubled comment is worse than a missing one, and
// the caller reports failures.
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AdfDoc } from "./adf.ts";

export interface JiraUser {
  accountId: string;
  displayName: string;
}

export interface JiraHistory {
  id: string;
  author?: JiraUser;
  created: string;
  /** One changed field: "to" and "from" are the readable values (Jira's toString / fromString). */
  items: Array<{ field: string; from: string | null; to: string | null }>;
}

export interface JiraComment {
  id: string;
  author?: JiraUser;
  created: string;
  body: unknown;
  /** Set when the comment is restricted to a group or role: its text is never copied out. */
  restricted?: boolean;
}

export interface JiraAttachment {
  id: string;
  filename: string;
  size: number;
  mimeType?: string;
}

export interface JiraIssue {
  key: string;
  summary: string;
  status: string;
  /** Jira's status category: "new", "indeterminate" or "done". */
  statusCategory: string;
  issueType: string;
  labels: string[];
  reporter?: JiraUser;
  assignee?: JiraUser;
  description: unknown;
  attachments: JiraAttachment[];
  histories: JiraHistory[];
}

export interface JiraTransition {
  id: string;
  name: string;
  to: string;
}

/** What the rest of the worker needs from Jira. Tests use a fake. */
export interface JiraPort {
  /** The signed-in account (the worker's owner) and the site's base URL. */
  me(): Promise<JiraUser & { site: string }>;
  /**
   * Issues in these projects updated in the last `minutes` that could hold an event for this
   * worker: they carry the trigger label, a comment mentions the trigger word, or they have a job
   * (`keys`). With their changelog, every page.
   */
  updatedIssues(projects: string[], minutes: number, opts: { words: string[]; label: string; keys: string[] }): Promise<JiraIssue[]>;
  issue(key: string): Promise<JiraIssue>;
  /** The newest comments, oldest first. */
  comments(key: string, max?: number): Promise<JiraComment[]>;
  transitions(key: string): Promise<JiraTransition[]>;
  transition(key: string, transitionId: string): Promise<void>;
  /** Posts a comment and returns its id. */
  comment(key: string, body: AdfDoc): Promise<string>;
  upload(key: string, files: string[]): Promise<void>;
  download(attachmentId: string, dest: string): Promise<boolean>;
}

export class JiraCliError extends Error {}

type Run = (args: string[]) => Promise<string>;

const FIELDS = ["summary", "status", "issuetype", "labels", "reporter", "assignee", "description", "attachment"];

export class JiraCli implements JiraPort {
  readonly #run: Run;

  constructor(opts: { bin: string; profile: string; run?: Run }) {
    this.#run =
      opts.run ??
      ((args) =>
        new Promise((resolve, reject) =>
          execFile(opts.bin, [...args, "--profile", opts.profile, "--no-input"], { timeout: 60_000, maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) => {
            if (err) reject(new JiraCliError(`jira ${args.slice(0, 3).join(" ")} failed: ${(stderr || err.message).trim().slice(0, 500)}`));
            else resolve(stdout);
          }),
        ));
  }

  async #json(args: string[]): Promise<any> {
    const out = await this.#run(args);
    try {
      return out.trim() ? JSON.parse(out) : null;
    } catch {
      throw new JiraCliError(`jira ${args.slice(0, 3).join(" ")} returned something that isn't JSON`);
    }
  }

  /** `jira api` with a JSON body, through a temporary file (never on the command line). */
  async #send(pathname: string, method: string, body: unknown): Promise<any> {
    const dir = mkdtempSync(path.join(os.tmpdir(), "jira-body-"));
    const file = path.join(dir, "body.json");
    try {
      writeFileSync(file, JSON.stringify(body), { mode: 0o600 });
      return await this.#json(["api", pathname, "-X", method, "--data", `@${file}`]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  async me() {
    const s = await this.#json(["auth", "status", "--json"]);
    if (!s?.authenticated || !s.account_id) throw new JiraCliError("the jira CLI isn't signed in for this profile");
    return { accountId: String(s.account_id), displayName: String(s.display_name ?? ""), site: String(s.site ?? "").replace(/\/$/, "") };
  }

  async updatedIssues(projects: string[], minutes: number, opts: { words: string[]; label: string; keys: string[] }): Promise<JiraIssue[]> {
    const q = (s: string) => `"${s.replace(/["\\]/g, "")}"`;
    const which = [
      // Labels stay in the changelog after removal, but a ticket that lost the label only matters if it has a job (keys).
      `labels = ${q(opts.label)}`,
      ...opts.words.map((w) => `comment ~ ${q(w)}`),
      ...(opts.keys.length ? [`key in (${opts.keys.join(", ")})`] : []),
    ];
    const jql = `project in (${projects.map(q).join(", ")}) AND updated >= -${Math.max(1, Math.ceil(minutes))}m AND (${which.join(" OR ")}) ORDER BY updated ASC`;
    const out: JiraIssue[] = [];
    let nextPageToken: string | undefined;
    // Every page, so a busy night isn't cut off at the first 50 (bounded at 1000 tickets).
    for (let page = 0; page < 20; page++) {
      const res = await this.#send("/rest/api/3/search/jql", "POST", { jql, fields: FIELDS, expand: "changelog", maxResults: 50, ...(nextPageToken ? { nextPageToken } : {}) });
      out.push(...((res?.issues ?? []) as unknown[]).map(toIssue));
      nextPageToken = res?.nextPageToken;
      if (!nextPageToken || res?.isLast) break;
    }
    return out;
  }

  async issue(key: string): Promise<JiraIssue> {
    return toIssue(await this.#json(["api", `/rest/api/3/issue/${encodeURIComponent(key)}`, "--query", `fields=${FIELDS.join(",")}`, "--query", "expand=changelog"]));
  }

  async comments(key: string, max = 50): Promise<JiraComment[]> {
    const res = await this.#json(["api", `/rest/api/3/issue/${encodeURIComponent(key)}/comment`, "--query", "orderBy=-created", "--query", `maxResults=${max}`]);
    return ((res?.comments ?? []) as any[])
      .map((c) => ({ id: String(c.id), author: user(c.author), created: String(c.created), body: c.body, ...(c.visibility ? { restricted: true } : {}) }))
      .reverse();
  }

  async transitions(key: string): Promise<JiraTransition[]> {
    const res = await this.#json(["issue", "transitions", key, "--json"]);
    return ((Array.isArray(res) ? res : (res?.transitions ?? [])) as any[]).map((t) => ({ id: String(t.id), name: String(t.name), to: String(t.to?.name ?? t.name) }));
  }

  async transition(key: string, transitionId: string): Promise<void> {
    await this.#run(["issue", "transition", key, "--to", transitionId, "--json"]);
  }

  async comment(key: string, body: AdfDoc): Promise<string> {
    const res = await this.#send(`/rest/api/3/issue/${encodeURIComponent(key)}/comment`, "POST", { body });
    if (!res?.id) throw new JiraCliError("Jira didn't return the new comment's id");
    return String(res.id);
  }

  async upload(key: string, files: string[]): Promise<void> {
    if (files.length) await this.#run(["issue", "attachment", "upload", key, ...files, "--json"]);
  }

  async download(attachmentId: string, dest: string): Promise<boolean> {
    try {
      await this.#run(["issue", "attachment", "download", attachmentId, "--output", dest, "--json"]);
      return true;
    } catch {
      return false;
    }
  }
}

function user(u: any): JiraUser | undefined {
  return u?.accountId ? { accountId: String(u.accountId), displayName: String(u.displayName ?? "") } : undefined;
}

/** A Jira REST issue as the fields the worker uses. */
export function toIssue(i: any): JiraIssue {
  const f = i?.fields ?? {};
  return {
    key: String(i?.key ?? ""),
    summary: String(f.summary ?? ""),
    status: String(f.status?.name ?? ""),
    statusCategory: String(f.status?.statusCategory?.key ?? ""),
    issueType: String(f.issuetype?.name ?? ""),
    labels: Array.isArray(f.labels) ? f.labels.map(String) : [],
    reporter: user(f.reporter),
    assignee: user(f.assignee),
    description: f.description ?? null,
    attachments: Array.isArray(f.attachment)
      ? f.attachment.map((a: any) => ({ id: String(a.id), filename: String(a.filename), size: Number(a.size ?? 0), mimeType: a.mimeType }))
      : [],
    histories: ((i?.changelog?.histories ?? []) as any[]).map((h) => ({
      id: String(h.id),
      author: user(h.author),
      created: String(h.created),
      // "toString" is also every object's method: only take it when Jira sent a string.
      items: (h.items ?? []).map((x: any) => ({ field: String(x.field), from: typeof x.fromString === "string" ? x.fromString : null, to: typeof x.toString === "string" ? x.toString : null })),
    })),
  };
}
