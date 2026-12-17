// `node src/index.ts --cleanup`: old files this worker made on disk, previewed first, removed on
// `--yes`. Only the worker's own folders, in its data folder inside the workspace (`workspaceData`): `inbox/` (Slack files downloaded for the
// agent, unmasked) and `runs/<request>/` (each request's outputs folder). Nothing in Slack, Jira,
// GitHub or T3 is touched, and a request that's still queued or running keeps its folder.
import { readdirSync, rmSync, statSync } from "node:fs";
import { lstat, readdir, rm } from "node:fs/promises";
import path from "node:path";
import { workspaceData } from "../brand.ts";
import type { Store } from "../store/db.ts";

export const DEFAULT_RETENTION_DAYS = 14;

export interface CleanupItem {
  path: string;
  kind: "inbox" | "outputs";
  bytes: number;
  /** Last change, ms. */
  at: number;
}

/** Bytes in a file or folder (folders summed; unreadable entries count as 0). */
function sizeOf(p: string): number {
  try {
    const s = statSync(p);
    if (!s.isDirectory()) return s.size;
    return readdirSync(p).reduce((n, f) => n + sizeOf(path.join(p, f)), 0);
  } catch {
    return 0;
  }
}

/** The newest change anywhere in a folder (a folder's own mtime misses edits deeper down). */
function newest(p: string): number {
  try {
    const s = statSync(p);
    if (!s.isDirectory()) return s.mtimeMs;
    return readdirSync(p).reduce((m, f) => Math.max(m, newest(path.join(p, f))), s.mtimeMs);
  } catch {
    return Date.now();
  }
}

/** What a cleanup would remove: entries older than `days`, never an active request's folder. */
export function planCleanup(workspace: string, store: Pick<Store, "get">, days: number, now = Date.now()): CleanupItem[] {
  const cutoff = now - days * 24 * 3600_000;
  const items: CleanupItem[] = [];
  const scan = (dir: string, kind: CleanupItem["kind"]) => {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      const p = path.join(dir, name);
      if (kind === "outputs") {
        const status = store.get(name)?.status;
        if (status === "running" || status === "queued") continue;
      }
      const at = newest(p);
      if (at < cutoff) items.push({ path: p, kind, bytes: sizeOf(p), at });
    }
  };
  scan(path.join(workspaceData(workspace), "inbox"), "inbox");
  scan(path.join(workspaceData(workspace), "runs"), "outputs");
  return items.sort((a, b) => a.at - b.at);
}

/** Removes what planCleanup listed. Returns how many entries went. */
export function applyCleanup(items: CleanupItem[]): number {
  let n = 0;
  for (const it of items) {
    try {
      rmSync(it.path, { recursive: true, force: true });
      n++;
    } catch {
      // Left for next time.
    }
  }
  return n;
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(0)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

/** The preview: how much of each kind would go, and how to go ahead. */
export function formatPlan(items: CleanupItem[], days: number, applied?: number): string {
  if (!items.length) return `Nothing older than ${days} days in the inbox or outputs folders.`;
  const line = (kind: CleanupItem["kind"], label: string) => {
    const of = items.filter((i) => i.kind === kind);
    return of.length ? [`- ${label}: ${of.length} (${formatBytes(of.reduce((n, i) => n + i.bytes, 0))})`] : [];
  };
  return [
    applied === undefined ? `Older than ${days} days, would be removed:` : `Removed ${applied} of ${items.length}, older than ${days} days:`,
    ...line("inbox", "downloaded Slack files (inbox)"),
    ...line("outputs", "request outputs folders (runs)"),
    ...(applied === undefined ? ["", "Nothing in Slack, Jira, GitHub or T3 is touched. Run again with --yes to remove them."] : []),
  ].join("\n");
}

// ---- Automatic: the heavy parts of quiet requests' outputs folders ---------------------------

/**
 * How long after a request was last active its outputs folder keeps its heavy parts. Agents clone
 * repos and install packages there (a review's `security-review` clone, node_modules), up to a few
 * GB a request; after this, a follow-up clones again. Small files (reports, logs) are kept.
 */
export const HEAVY_KEEP_DAYS = 2;
/** A folder in an outputs folder bigger than this counts as heavy. */
export const HEAVY_MIN_BYTES = 50 * 1024 ** 2;

/**
 * True once the files under `p` add up to more than `limit` bytes. It stops counting there, and
 * reads the disk asynchronously, so a clone with node_modules doesn't hold up the worker. Symlinks
 * aren't followed.
 */
export async function biggerThan(p: string, limit: number): Promise<boolean> {
  let total = 0;
  const walk = async (q: string): Promise<boolean> => {
    let s: Awaited<ReturnType<typeof lstat>>;
    try {
      s = await lstat(q);
    } catch {
      return false;
    }
    if (!s.isDirectory()) return (total += s.size) > limit;
    let names: string[];
    try {
      names = await readdir(q);
    } catch {
      return false;
    }
    for (const n of names) if (await walk(path.join(q, n))) return true;
    return false;
  };
  return walk(p);
}

/**
 * Removes the heavy folders (over `minBytes`, HEAVY_MIN_BYTES) directly inside each request's outputs
 * folder once the request has been quiet (its last update) for `days` (HEAVY_KEEP_DAYS). Never a
 * request that's queued, running, waiting on an answer or an open draft, and never a folder in
 * runs/ the database has no request for. Returns the folders removed.
 */
export async function pruneHeavy(
  workspace: string,
  store: Pick<Store, "get">,
  now = Date.now(),
  opts: { days: number; minBytes: number } = { days: HEAVY_KEEP_DAYS, minBytes: HEAVY_MIN_BYTES },
): Promise<string[]> {
  const runs = path.join(workspaceData(workspace), "runs");
  const cutoff = now - opts.days * 24 * 3600_000;
  const removed: string[] = [];
  let ids: string[];
  try {
    ids = await readdir(runs);
  } catch {
    return removed;
  }
  for (const id of ids) {
    const dir = path.join(runs, id);
    const row = store.get(id);
    // Only a request's own folder: anything else in runs/ (a clone or worktree an agent put there
    // directly) is left whole, for `--cleanup`.
    if (!row) continue;
    if (row.status === "running" || row.status === "queued" || row.status === "needs_input") continue;
    // An open draft (committed locally, not pushed yet, no PR): its clone may hold the only copy.
    if (row.draftAt && !row.prUrl) continue;
    if (row.updatedAt >= cutoff) continue;
    let entries: string[];
    try {
      entries = await readdir(dir);
    } catch {
      continue;
    }
    for (const e of entries) {
      const p = path.join(dir, e);
      try {
        if (!(await lstat(p)).isDirectory() || !(await biggerThan(p, opts.minBytes))) continue;
        await rm(p, { recursive: true, force: true });
        removed.push(p);
      } catch {
        // Left for the next run.
      }
    }
  }
  return removed;
}
