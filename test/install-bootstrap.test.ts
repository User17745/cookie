import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SLUG } from "../src/brand.ts";

// The one-line installers (install.sh, install.ps1) can't import brand.ts, so they spell the
// worker folder out. These tests keep them in step with SLUG and check install.sh's own checks.
const root = path.resolve(import.meta.dirname, "..");
const sh = fs.readFileSync(path.join(root, "install.sh"), "utf8");
const ps1 = fs.readFileSync(path.join(root, "install.ps1"), "utf8");

const temps: string[] = [];
afterEach(() => {
  for (const d of temps.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

/** Runs install.sh with a PATH that holds only the given fake programs, and returns exit code and output. */
function runSh(fakes: Record<string, string>): { code: number; out: string } {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "bootstrap-test-"));
  temps.push(bin);
  for (const [name, body] of Object.entries(fakes)) {
    fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  }
  // dirname and mkdir are needed by the script itself; link the real ones in.
  for (const tool of ["dirname", "mkdir"]) {
    const real = execFileSync("/bin/sh", ["-c", `command -v ${tool}`]).toString().trim();
    fs.symlinkSync(real, path.join(bin, tool));
  }
  try {
    const out = execFileSync("/bin/sh", [path.join(root, "install.sh")], {
      env: { PATH: bin, HOME: bin },
      stdio: ["ignore", "pipe", "pipe"],
    }).toString();
    return { code: 0, out };
  } catch (e) {
    const err = e as { status: number; stdout: Buffer; stderr: Buffer };
    return { code: err.status, out: `${err.stdout}${err.stderr}` };
  }
}

describe("one-line installers", () => {
  it("install into the worker folder named by SLUG", () => {
    expect(sh).toContain(`APP_DIR="$HOME/.${SLUG}/app"`);
    expect(ps1).toContain(`".${SLUG}\\app"`);
  });

  it("stop with a clear message when git is missing", () => {
    const r = runSh({ node: 'echo 24' });
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/git is missing/);
  });

  it("stop with a clear message when node is missing", () => {
    const r = runSh({ git: "exit 0" });
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/Node 24 or newer is missing/);
  });

  it("stop when node is older than 24", () => {
    const r = runSh({ git: "exit 0", node: 'case "$1" in -p) echo 22;; *) echo v22.1.0;; esac' });
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/Node v22\.1\.0 is too old/);
  });

  it("clone main by default, then run the installer with the options given", () => {
    const r = runSh({
      git: 'echo "git $*"; [ "$1" = clone ] && mkdir -p "$6/scripts"; exit 0',
      node: 'case "$1" in -p) echo 24;; *) echo "node $*";; esac',
    });
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/git clone --quiet --branch main https:\/\/github\.com\/User17745\/cookie\.git .*\/\.cookiebot\/app/);
    expect(r.out).toMatch(/node .*\/\.cookiebot\/app\/scripts\/install\.mjs/);
  });
});
