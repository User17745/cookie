// The only module that calls the `jira` CLI (CLI Toolkit for Jira). Every call runs as the worker's
// owner, through one of their CLI profiles (one site each), so Cookie can do on Jira exactly what they can.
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
  /** Who last edited it, and when: Jira gives the author and `created` for a comment never edited. */
  updateAuthor?: JiraUser;
  updated?: string;
  body: unknown;
  /** Set when the comment is restricted to a group or role: its text is never copied out. */
  restricted?: boolean;
  /** The comment it replies to, when it's a reply in a thread (Jira's threads are one level deep). */
  parentId?: string;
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
   * Issues in these projects (an empty list: every project the login can see) updated in the last
   * `minutes` that could hold an event for this worker: they carry the trigger label, a comment
   * mentions the trigger word, or they have a job (`keys`). With their changelog, every page.
   */
  updatedIssues(projects: string[], minutes: number, opts: { words: string[]; label: string; keys: string[] }): Promise<JiraIssue[]>;
  /** The keys of every project the login can see. */
  projects(): Promise<string[]>;
  issue(key: string): Promise<JiraIssue>;
  /** The newest comments, oldest first. */
  comments(key: string, max?: number): Promise<JiraComment[]>;
  transitions(key: string): Promise<JiraTransition[]>;
  transition(key: string, transitionId: string): Promise<void>;
  /**
   * Posts a comment and returns its id. With `parentId`, it's a reply in that comment's thread; when
   * Jira can't find that comment any more (deleted), it goes on the ticket as an ordinary comment.
   */
  comment(key: string, body: AdfDoc, parentId?: string): Promise<string>;
  /** Deletes one of the owner's comments. */
  deleteComment(key: string, id: string): Promise<void>;
  /** Attaches files to the ticket, and says what each became (with its media id, when Jira gave one). */
  upload(key: string, files: string[]): Promise<JiraUploaded[]>;
}

/** A file attached to a ticket. `mediaId` is what a comment needs to show it inline; missing when Jira didn't say. */
export interface JiraUploaded {
  id: string;
  filename: string;
  mimeType?: string;
  mediaId?: string;
}

export class JiraCliError extends Error {}

type Run = (args: string[]) => Promise<string>;

const FIELDS = ["summary", "status", "issuetype", "labels", "reporter", "assignee", "description", "attachment"];

export class JiraCli implements JiraPort {
  readonly #run: Run;
  /**
   * Like #run, but with what the CLI wrote to stderr after stdout (`--include` prints the response's
   * headers there), and never failing on the exit code.
   */
  readonly #runWithHeaders: Run;

  constructor(opts: { bin: string; profile: string; run?: Run }) {
    // The media-id lookup (withStderr) gives up sooner: a miss only means a file isn't shown inline.
    const exec =
      (withStderr: boolean): Run =>
      (args) =>
        new Promise((resolve, reject) =>
          execFile(
            opts.bin,
            [...args, "--profile", opts.profile, "--no-input"],
            { timeout: withStderr ? 15_000 : 60_000, maxBuffer: 32 * 1024 * 1024 },
            (err, stdout, stderr) => {
              // With headers, the answer is read whatever the exit code: the CLI exits non-zero on a
              // redirect, which is the response wanted here.
              if (withStderr) resolve(`${stdout}\n${stderr}`);
              else if (err) reject(new JiraCliError(`jira ${args.slice(0, 3).join(" ")} failed: ${(stderr || err.message).trim().slice(0, 500)}`));
              else resolve(stdout);
            },
          ),
        );
    this.#run = opts.run ?? exec(false);
    this.#runWithHeaders = opts.run ?? exec(true);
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
    // No project list: every project the login can see. The label / comment / key filter and the
    // time window keep the search small either way.
    const scope = projects.length ? `project in (${projects.map(q).join(", ")}) AND ` : "";
    const jql = `${scope}updated >= -${Math.max(1, Math.ceil(minutes))}m AND (${which.join(" OR ")}) ORDER BY updated ASC`;
    const out: JiraIssue[] = [];
    let nextPageToken: string | undefined;
    // Every page, so a busy night isn't cut off at the first 50 (bounded at 1000 tickets).
    for (let page = 0; page < 20; page++) {
      const res = await this.#send("/rest/api/3/search/jql", "POST", {
        jql,
        fields: FIELDS,
        expand: "changelog",
        maxResults: 50,
        ...(nextPageToken ? { nextPageToken } : {}),
      });
      out.push(...((res?.issues ?? []) as unknown[]).map(toIssue));
      nextPageToken = res?.nextPageToken;
      if (!nextPageToken || res?.isLast) break;
    }
    return out;
  }

  async projects(): Promise<string[]> {
    const res = await this.#json(["project", "list", "--all", "--json"]);
    return ((Array.isArray(res) ? res : (res?.values ?? [])) as any[]).map((p) => String(p?.key ?? "")).filter((k) => /^[A-Z][A-Z0-9_]+$/.test(k));
  }

  async issue(key: string): Promise<JiraIssue> {
    return toIssue(
      await this.#json(["api", `/rest/api/3/issue/${encodeURIComponent(key)}`, "--query", `fields=${FIELDS.join(",")}`, "--query", "expand=changelog"]),
    );
  }

  async comments(key: string, max = 50): Promise<JiraComment[]> {
    const res = await this.#json([
      "api",
      `/rest/api/3/issue/${encodeURIComponent(key)}/comment`,
      "--query",
      "orderBy=-created",
      "--query",
      `maxResults=${max}`,
    ]);
    return ((res?.comments ?? []) as any[])
      .map((c) => ({
        id: String(c.id),
        author: user(c.author),
        created: String(c.created),
        ...(c.updateAuthor ? { updateAuthor: user(c.updateAuthor) } : {}),
        ...(c.updated ? { updated: String(c.updated) } : {}),
        body: c.body,
        ...(c.visibility ? { restricted: true } : {}),
        ...(c.parentId != null ? { parentId: String(c.parentId) } : {}),
      }))
      .reverse();
  }

  async transitions(key: string): Promise<JiraTransition[]> {
    const res = await this.#json(["issue", "transitions", key, "--json"]);
    return ((Array.isArray(res) ? res : (res?.transitions ?? [])) as any[]).map((t) => ({
      id: String(t.id),
      name: String(t.name),
      to: String(t.to?.name ?? t.name),
    }));
  }

  async transition(key: string, transitionId: string): Promise<void> {
    await this.#run(["issue", "transition", key, "--to", transitionId, "--json"]);
  }

  async comment(key: string, body: AdfDoc, parentId?: string): Promise<string> {
    const at = `/rest/api/3/issue/${encodeURIComponent(key)}/comment`;
    let res: any;
    try {
      res = await this.#send(at, "POST", parentId ? { body, parentId } : { body });
    } catch (err) {
      // The thread's first comment was deleted: the reply goes on the ticket instead of failing.
      if (!parentId || !/parent comment not found/i.test(String((err as Error)?.message ?? err))) throw err;
      res = await this.#send(at, "POST", { body });
    }
    if (!res?.id) throw new JiraCliError("Jira didn't return the new comment's id");
    return String(res.id);
  }

  async deleteComment(key: string, id: string): Promise<void> {
    await this.#json(["api", `/rest/api/3/issue/${encodeURIComponent(key)}/comment/${encodeURIComponent(id)}`, "-X", "DELETE"]);
  }

  async upload(key: string, files: string[]): Promise<JiraUploaded[]> {
    if (!files.length) return [];
    // A failed upload throws (the caller says so); an answer that can't be read after a good one
    // just means no ids: the files are on the ticket, shown as attached rather than inline.
    const raw = await this.#run(["issue", "attachment", "upload", key, ...files, "--json"]);
    let res: unknown = null;
    try {
      res = raw.trim() ? JSON.parse(raw) : null;
    } catch {}
    const list = (Array.isArray(res) ? res : []) as any[];
    const out: JiraUploaded[] = list.map((a) => ({
      id: String(a.id),
      filename: String(a.filename ?? ""),
      mimeType: a.mimeType ? String(a.mimeType) : undefined,
    }));
    // Independent lookups, side by side, each quick to give up: the comment waits for them.
    const ids = await Promise.all(out.map((a) => this.#mediaId(a.id)));
    out.forEach((a, i) => (a.mediaId = ids[i]));
    return out;
  }

  /**
   * An attachment's id in Atlassian's media store, which a comment's media node names to show the file
   * inline. Jira's API doesn't return it; its content URL redirects to the media store with it in the
   * path. Undefined when that can't be read (the file stays attached to the ticket either way).
   */
  async #mediaId(attachmentId: string): Promise<string | undefined> {
    const dir = mkdtempSync(path.join(os.tmpdir(), "jira-media-"));
    try {
      const out = await this.#runWithHeaders([
        "api",
        `/rest/api/3/attachment/content/${encodeURIComponent(attachmentId)}`,
        "--include",
        "--output",
        path.join(dir, "file"),
      ]);
      // The media host differs by cloud (commercial, government); the path is the same.
      return /^location:\s*https:\/\/[^\s/]+\/file\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\//im.exec(out)?.[1];
    } catch {
      return undefined;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

/** A `jira` CLI profile: a name and the site it signs in to. */
export interface JiraProfile {
  name: string;
  site: string;
}

/**
 * The profiles to watch: every profile `jira profile list` shows (`all`), or only those named in
 * JIRA_PROFILE (`wanted`), in that order. Never throws: a missing CLI, or one with no profiles, gives
 * none, and `note` says why (one log line; Jira then stays off). Reads no secrets.
 */
export async function jiraProfiles(
  bin: string,
  wanted: string[],
  run?: (args: string[]) => Promise<string>,
): Promise<{ profiles: JiraProfile[]; all: JiraProfile[]; note?: string }> {
  const exec =
    run ??
    ((args: string[]) =>
      new Promise<string>((resolve, reject) =>
        execFile(bin, args, { timeout: 20_000 }, (err, stdout, stderr) =>
          err ? reject(new JiraCliError((stderr || err.message).trim().slice(0, 300))) : resolve(stdout),
        ),
      ));
  let all: JiraProfile[];
  try {
    const res = JSON.parse((await exec(["profile", "list", "--json", "--no-input"])) || "{}");
    all = ((res?.profiles ?? []) as any[])
      .map((p) => ({ name: String(p?.name ?? ""), site: String(p?.site ?? "").replace(/\/$/, "") }))
      .filter((p) => /^[\w.-]+$/.test(p.name));
  } catch (err) {
    const missing = (err as NodeJS.ErrnoException)?.code === "ENOENT" || /ENOENT|not found/i.test(String((err as Error)?.message));
    return {
      profiles: [],
      all: [],
      note: missing
        ? `no jira CLI (${bin}), so Jira is off`
        : `couldn't list the jira CLI's profiles, so Jira is off: ${String((err as Error)?.message ?? err).slice(0, 200)}`,
    };
  }
  if (!all.length) return { profiles: [], all, note: "the jira CLI has no profiles, so Jira is off" };
  if (!wanted.length) return { profiles: all, all };
  const profiles = wanted.map((w) => all.find((p) => p.name === w)).filter((p): p is JiraProfile => !!p);
  const unknown = wanted.filter((w) => !all.some((p) => p.name === w));
  const note = unknown.length
    ? `JIRA_PROFILE names ${unknown.join(", ")}, which the jira CLI doesn't have (it has ${all.map((p) => p.name).join(", ")})${profiles.length ? "" : ", so Jira is off"}`
    : undefined;
  return { profiles, all, ...(note ? { note } : {}) };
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
      items: (h.items ?? []).map((x: any) => ({
        field: String(x.field),
        from: typeof x.fromString === "string" ? x.fromString : null,
        to: typeof x.toString === "string" ? x.toString : null,
      })),
    })),
  };
}
