// Building file paths from ids the worker didn't make (Slack file ids and private-value ids, which
// come from the relay). The worker doesn't trust the relay with its disk: an id is checked against
// the format its source really uses, and the finished path must stay inside its folder.
import path from "node:path";

/** A Slack file id, as Slack makes them (e.g. F07ABC123). */
export const SLACK_FILE_ID = /^F[A-Z0-9]+$/;

/** A private value's id: the relay makes it with randomUUID() (8-4-4-4-12 lowercase hex). */
export const SECRET_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * `dir` joined with `name`, or null when the result would land outside `dir` (a `..`, an absolute
 * path, or `dir` itself). A last check after the id's own format check.
 */
export function fileInside(dir: string, name: string): string | null {
  const base = path.resolve(dir);
  const file = path.resolve(base, name);
  const rel = path.relative(base, file);
  if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null;
  return file;
}

/** An id from outside, made safe to put in a log line: printable characters only, at most 40. */
export function logSafe(id: unknown): string {
  return JSON.stringify(
    String(id)
      .replace(/[^\x20-\x7e]/g, "?")
      .slice(0, 40),
  );
}
