// `pnpm admin:preview [empty|healthy|degraded] [--port N]`: the admin page with made-up data, for
// working on the page without a relay. It serves the real page files (edit and reload) from the
// real admin server, backed by test/fixtures/admin-state.ts: an in-memory database, a fake relay,
// placeholder people. It never reads the relay's .env, database or log, and connects to nothing.
//
// It listens on 127.0.0.1 only. Open it at http://localhost:<port>: browsers keep cookies per host
// name, not per port, so a session here can't replace the live page's on 127.0.0.1.
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { adminServer } from "../src/relay/admin.ts";
import { adminFixture, SCENARIOS, type Scenario } from "../test/fixtures/admin-state.ts";

/** Not the live page's default port (8788), so both can run at once. */
const DEFAULT_PORT = 8790;

/** The scenario and port from the command line, or what's wrong with them. */
export function previewArgs(argv: string[]): { scenario: Scenario; port: number } | { problem: string } {
  let scenario: Scenario = "healthy";
  let port = DEFAULT_PORT;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--port") {
      const v = argv[++i] ?? "";
      if (!/^\d{1,5}$/.test(v) || Number(v) > 65535) return { problem: `--port ${v} isn't a port (0-65535)` };
      port = Number(v);
    } else if ((SCENARIOS as readonly string[]).includes(a)) scenario = a as Scenario;
    else return { problem: `unknown argument "${a}"; use one of ${SCENARIOS.join(", ")}, and --port N` };
  }
  return { scenario, port };
}

function main(): void {
  const args = previewArgs(process.argv.slice(2));
  if ("problem" in args) {
    console.error(`admin preview: ${args.problem}`);
    process.exit(2);
  }
  // A fresh throwaway password each run: the preview only ever holds made-up data.
  const password = randomBytes(9).toString("base64url");
  // The fixture's clock is now, so times on the page read as they would live.
  const { options } = adminFixture(args.scenario, Date.now());
  // Errors are printed; sign-in lines (with the address a sign-in came from) aren't.
  const server = adminServer({ ...options, password, log: (l) => l.startsWith("security ") || console.log(l) });
  server.listen(args.port, "127.0.0.1", () => {
    const { port } = server.address() as AddressInfo;
    console.log(`Admin page preview (${args.scenario}, made-up data): http://localhost:${port}`);
    console.log(`Password: ${password}`);
    console.log(`Other scenarios: ${SCENARIOS.join(", ")} (pnpm admin:preview <scenario>). Ctrl+C stops it.`);
  });
}

// Run as a script (not imported by its test). import.meta.main isn't in every Node 24 release.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
