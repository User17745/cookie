// CI's stand-in for what a person does by hand before installing: sign in to Claude, open T3 Code
// and get allowed on the relay. Used only by the "Install" job in .github/workflows/ci.yml, which
// then runs the real one-line installer.
//
//   node test/ci/fake-machine.mjs stubs <bin dir>   writes signed-in `claude` and `t3` stubs, and a key
//   node test/ci/fake-relay.mjs                      (see that file)
//
// The stubs answer the few commands the installer and `doctor` run: `claude auth status`, and
// `t3 thread list|start` / `t3 project add`. Nothing reaches Anthropic or a real relay.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const [mode, binDir] = process.argv.slice(2);
if (mode !== "stubs" || !binDir) {
  console.error("usage: node test/ci/fake-machine.mjs stubs <bin dir>");
  process.exit(2);
}

// Read from src/brand.ts as text: this runs on whatever Node the CI machine has, before the
// installer puts Node 24 in place, and older Node can't import .ts files.
const brandFile = fs.readFileSync(new URL("../../src/brand.ts", import.meta.url), "utf8");
const SLUG = /export const SLUG = "([^"]+)"/.exec(brandFile)?.[1];
if (!SLUG) throw new Error("SLUG not found in src/brand.ts");

const home = os.homedir();
const win = process.platform === "win32";
const REPLY = '{"status":"completed","reply":"pong","error":null}';

/** Writes an executable script: a .cmd on Windows, a shell script elsewhere. */
function script(file, unix, cmd) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(win ? `${file}.cmd` : file, win ? cmd.replace(/\n/g, "\r\n") : unix, { mode: 0o755 });
  console.log(`wrote ${win ? `${file}.cmd` : file}`);
}

// Claude Code, signed in.
script(path.join(binDir, "claude"), `#!/bin/sh\necho '{"loggedIn":true}'\n`, `@echo off\necho {"loggedIn":true}\n`);

// T3 Code's CLI, where the desktop app puts it (~/.t3/bin), running and answering every turn.
script(
  path.join(home, ".t3", "bin", "t3"),
  `#!/bin/sh\ncase "$1 $2" in\n  "thread start") echo '${REPLY}' ;;\n  "thread list") echo '[]' ;;\nesac\nexit 0\n`,
  // %~1 drops the quotes the installer puts around each argument on Windows.
  `@echo off\nif "%~1 %~2"=="thread start" (echo ${REPLY}& exit /b 0)\nif "%~1 %~2"=="thread list" (echo []& exit /b 0)\nexit /b 0\n`,
);

// A key, so the installer asks the (fake) relay whether it's paired instead of pairing.
const keyFile = path.join(home, `.${SLUG}`, "key");
fs.mkdirSync(path.dirname(keyFile), { recursive: true });
fs.writeFileSync(keyFile, "ci-".padEnd(43, "k"), { mode: 0o600 });
console.log(`wrote ${keyFile}`);
