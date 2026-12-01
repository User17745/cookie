// This checkout's release version, from package.json. Shown by `doctor`, sent to the relay when a
// worker connects (so the admin's roster shows who runs what), and compared on update.
import { readFileSync } from "node:fs";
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

/** -1, 0 or 1 for two "x.y.z" versions; anything unparseable counts as 0.0.0. */
export function compareVersions(a: string, b: string): number {
  const parts = (v: string) => (/^(\d+)\.(\d+)\.(\d+)/.exec(v.trim().replace(/^v/, "")) ?? [undefined, "0", "0", "0"]).slice(1).map(Number);
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < 3; i++) if (x[i]! !== y[i]!) return x[i]! < y[i]! ? -1 : 1;
  return 0;
}
