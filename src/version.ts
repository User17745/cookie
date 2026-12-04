// This checkout's release version, from package.json. Shown by `doctor`, sent to the relay when a
// worker connects (so the admin's roster shows who runs what), and compared on update.
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

function read(): string {
  try {
    const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../package.json");
    const v = (JSON.parse(readFileSync(file, "utf8")) as { version?: unknown }).version;
    return typeof v === "string" ? v : "unknown";
  } catch {
    return "unknown";
  }
}

export const VERSION = read();

/**
 * The git commit a checkout is on (its first 12 characters), read from `<root>/.git` without
 * running git, so the relay can show exactly what's live. The installer's app folder is a clone
 * at a release tag, so it has one too. Undefined for a folder with no .git (a copied tarball), a
 * git worktree (where .git is a file) or anything unreadable. Read once, at startup.
 */
export function gitCommit(root: string): string | undefined {
  const sha = /^[0-9a-f]{40}$/;
  try {
    const dir = path.join(root, ".git");
    if (!statSync(dir).isDirectory()) return undefined;
    const head = readFileSync(path.join(dir, "HEAD"), "utf8").trim();
    if (sha.test(head)) return head.slice(0, 12);
    const ref = /^ref: (refs\/[\w./-]+)$/.exec(head)?.[1];
    if (!ref || ref.includes("..")) return undefined;
    const loose = path.join(dir, ref);
    if (existsSync(loose)) {
      const v = readFileSync(loose, "utf8").trim();
      return sha.test(v) ? v.slice(0, 12) : undefined;
    }
    // Refs git has packed: "<sha> <ref>" lines in packed-refs.
    const packed = existsSync(path.join(dir, "packed-refs")) ? readFileSync(path.join(dir, "packed-refs"), "utf8") : "";
    const line = packed.split("\n").find((l) => l.endsWith(` ${ref}`));
    const v = line?.split(" ")[0] ?? "";
    return sha.test(v) ? v.slice(0, 12) : undefined;
  } catch {
    return undefined;
  }
}

/** -1, 0 or 1 for two "x.y.z" versions; anything unparseable counts as 0.0.0. */
export function compareVersions(a: string, b: string): number {
  const parts = (v: string) => (/^(\d+)\.(\d+)\.(\d+)/.exec(v.trim().replace(/^v/, "")) ?? [undefined, "0", "0", "0"]).slice(1).map(Number);
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < 3; i++) if (x[i]! !== y[i]!) return x[i]! < y[i]! ? -1 : 1;
  return 0;
}
