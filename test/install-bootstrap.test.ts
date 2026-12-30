import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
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

/** Real tools install.sh needs, linked into the fake PATH (sha256sum is faked on macOS below). */
const REAL_TOOLS = ["dirname", "mkdir", "mktemp", "curl", "grep", "head", "tar", "rm", "mv", "cat", "gzip", "chmod"];

/**
 * Runs install.sh with a PATH that holds only the given fake programs plus REAL_TOOLS, as a Linux
 * x64 machine (uname is faked), and returns exit code and output.
 */
function runSh(fakes: Record<string, string>, opts: { args?: string[]; env?: Record<string, string> } = {}): { code: number; out: string; home: string } {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "bootstrap-test-"));
  temps.push(home);
  const bin = path.join(home, "bin");
  fs.mkdirSync(bin);
  const sha = fs.existsSync("/usr/bin/sha256sum") ? '/usr/bin/sha256sum "$@"' : '/usr/bin/shasum -a 256 "$@"';
  const all = { uname: 'case "$1" in -s) echo Linux;; -m) echo x86_64;; esac', sha256sum: sha, sleep: "exit 0", ...fakes };
  for (const [name, body] of Object.entries(all)) fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  for (const tool of REAL_TOOLS) {
    const real = execFileSync("/bin/sh", ["-c", `command -v ${tool}`])
      .toString()
      .trim();
    if (!fs.existsSync(path.join(bin, tool))) fs.symlinkSync(real, path.join(bin, tool));
  }
  try {
    const out = execFileSync("/bin/sh", [path.join(root, "install.sh"), ...(opts.args ?? ["--yes"])], {
      // No test looks up GitHub's latest release unless it says where (RELEASES_URL).
      env: { PATH: bin, HOME: home, RELEASES_URL: "file:///nonexistent-releases", ...opts.env },
      stdio: ["ignore", "pipe", "pipe"],
    }).toString();
    return { code: 0, out, home };
  } catch (e) {
    const err = e as { status: number; stdout: Buffer; stderr: Buffer };
    return { code: err.status, out: `${err.stdout}${err.stderr}`, home };
  }
}

/** A fake nodejs.org folder with one Node 24 build whose `node` reports 24, and its SHA-256 list. */
function fakeNodeDist(opts: { badSum?: boolean } = {}): string {
  const dist = fs.mkdtempSync(path.join(os.tmpdir(), "bootstrap-dist-"));
  temps.push(dist);
  const name = "node-v24.9.0-linux-x64";
  fs.mkdirSync(path.join(dist, name, "bin"), { recursive: true });
  fs.writeFileSync(path.join(dist, name, "bin", "node"), '#!/bin/sh\ncase "$1" in -p) echo 24;; *) echo "node $*";; esac\n', { mode: 0o755 });
  execFileSync("tar", ["-czf", `${name}.tar.gz`, name], { cwd: dist });
  const sum = createHash("sha256")
    .update(fs.readFileSync(path.join(dist, `${name}.tar.gz`)))
    .digest("hex");
  fs.writeFileSync(
    path.join(dist, "SHASUMS256.txt"),
    `${opts.badSum ? "0".repeat(64) : sum}  ${name}.tar.gz\n${"1".repeat(64)}  node-v24.9.0-darwin-arm64.tar.gz\n`,
  );
  return `file://${dist}`;
}

/** A fake dugite-native release whose git needs GIT_EXEC_PATH, like the real one. Returns install.sh's settings for it. */
function fakeMacGit(opts: { badSum?: boolean } = {}): Record<string, string> {
  const dist = fs.mkdtempSync(path.join(os.tmpdir(), "bootstrap-git-"));
  temps.push(dist);
  fs.mkdirSync(path.join(dist, "bin"));
  fs.writeFileSync(
    path.join(dist, "bin", "git"),
    '#!/bin/sh\n[ -n "$GIT_EXEC_PATH" ] || exit 1\necho "standalone git $*"\n[ "$1" = clone ] && mkdir -p "$6/scripts"\nexit 0\n',
    { mode: 0o755 },
  );
  const build = /MAC_GIT_BUILD="(.*)"/.exec(sh)![1];
  const file = path.join(dist, `dugite-native-${build}-macOS-arm64.tar.gz`);
  execFileSync("tar", ["-czf", file, "bin"], { cwd: dist });
  const sum = createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  return { GIT_DIST: `file://${dist}`, GIT_SHA256: opts.badSum ? "0".repeat(64) : sum };
}

/** An Apple silicon Mac with Node 24; `clt`: the Command Line Tools are installed. */
const macFakes = (clt: boolean) => ({
  uname: 'case "$1" in -s) echo Darwin;; -m) echo arm64;; esac',
  "xcode-select": `exit ${clt ? 0 : 2}`,
  node: 'case "$1" in -p) echo 24;; *) echo "node $*";; esac',
});

const GIT_CLONE = 'echo "git $*"; [ "$1" = clone ] && mkdir -p "$6/scripts"; exit 0';

/** Tests that run install.sh: Windows has no /bin/sh (install.ps1 is its installer). */
const itSh = it.skipIf(process.platform === "win32");

describe("one-line installers", () => {
  it("install into the worker folder named by SLUG", () => {
    expect(sh).toContain(`HOME_DIR="$HOME/.${SLUG}"`);
    expect(ps1).toContain(`".${SLUG}\\app"`);
  });

  // No PowerShell in CI: this only checks the Windows script asks winget for the right packages
  // and re-reads PATH before looking for them again.
  it("Windows: INSTALL_ARGS with a single option stays a list (PowerShell would pass a lone string a character at a time)", () => {
    expect(ps1).toContain("$installArgs = @(if ($env:INSTALL_ARGS) { $env:INSTALL_ARGS.Trim() -split '\\s+' })");
  });

  it("Windows: installs missing git and Node with winget, then re-reads PATH", () => {
    expect(ps1).toContain('Install-WithWinget "Git.Git" "git"');
    expect(ps1).toContain('Install-WithWinget "OpenJS.NodeJS.LTS"');
    expect(ps1).toContain("--accept-package-agreements --accept-source-agreements");
    expect(ps1.indexOf("Update-Path\n}")).toBeGreaterThan(ps1.indexOf("winget install --id $id"));
  });

  itSh("stop with a clear message when git is missing and there's no package manager to install it", () => {
    const r = runSh({ node: "echo 24" });
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/git is missing. Install it with your package manager/);
  });

  itSh("macOS without git: installs a standalone one in the person's folders and clones with it", () => {
    const r = runSh(macFakes(false), { env: fakeMacGit() });
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/installing one just for you, in .*\/\.cookiebot\/git \(no admin rights needed\)/);
    expect(r.out).toMatch(/standalone git clone --quiet --branch main/);
    expect(fs.readFileSync(path.join(r.home, ".local", "bin", "git"), "utf8")).toContain(`GIT_EXEC_PATH="${r.home}/.cookiebot/git/libexec/git-core"`);
  });

  // /usr/bin/git is there on every Mac (and on CI's Linux, which stands in for one here).
  itSh("macOS without the Command Line Tools: doesn't take Apple's stand-in for a git", () => {
    const env = fakeMacGit();
    const bare = runSh(macFakes(false), { env });
    for (const dir of [".local", ".cookiebot"]) fs.rmSync(path.join(bare.home, dir), { recursive: true });
    const out = execFileSync("/bin/sh", [path.join(root, "install.sh")], {
      env: { PATH: `${path.join(bare.home, "bin")}:/usr/bin:/bin`, HOME: bare.home, RELEASES_URL: "file:///nonexistent-releases", ...env },
      stdio: ["ignore", "pipe", "pipe"],
    }).toString();
    expect(out).toContain("standalone git clone");
  });

  itSh("macOS with a git that works: leaves it alone", () => {
    const r = runSh({ ...macFakes(true), git: GIT_CLONE }, { env: { GIT_DIST: "file:///nonexistent" } });
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/^git clone/m);
    expect(fs.existsSync(path.join(r.home, ".local"))).toBe(false);
  });

  itSh("macOS: a git download that doesn't match its checksum installs nothing", () => {
    const r = runSh(macFakes(false), { env: fakeMacGit({ badSum: true }) });
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/git download didn't match its checksum; nothing was installed/);
    expect(fs.existsSync(path.join(r.home, ".cookiebot"))).toBe(false);
    expect(fs.existsSync(path.join(r.home, ".local"))).toBe(false);
  });

  itSh(
    "macOS: an update keeps the git it installed, and replaces it when the script names a newer one",
    () => {
      const env = fakeMacGit();
      const r = runSh(macFakes(false), { env });
      const again = () =>
        execFileSync("/bin/sh", [path.join(root, "install.sh"), "--yes"], {
          env: { PATH: path.join(r.home, "bin"), HOME: r.home, RELEASES_URL: "file:///nonexistent-releases", ...env },
        }).toString();
      expect(again()).not.toMatch(/Downloading dugite/);
      fs.writeFileSync(path.join(r.home, ".cookiebot", "git", "VERSION"), "v1.0.0\n");
      expect(again()).toMatch(/Updating the git in[\s\S]*Downloading dugite/);
      expect(again()).not.toMatch(/Downloading dugite/);
    },
    20_000,
  ); // three installs in a row

  itSh("macOS: a broken git of the person's own in ~/.local/bin is never overwritten", () => {
    const first = runSh(macFakes(false), { env: fakeMacGit() });
    const git = path.join(first.home, ".local", "bin", "git");
    fs.writeFileSync(git, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    expect(() =>
      execFileSync("/bin/sh", [path.join(root, "install.sh")], { env: { PATH: path.join(first.home, "bin"), HOME: first.home }, stdio: "pipe" }),
    ).toThrow(/is there but doesn't work/);
    expect(fs.readFileSync(git, "utf8")).toBe("#!/bin/sh\nexit 1\n");
    // Nor written through, when it's a link to something that's gone.
    const gone = path.join(first.home, "gone");
    fs.rmSync(git);
    fs.symlinkSync(gone, git);
    expect(() =>
      execFileSync("/bin/sh", [path.join(root, "install.sh")], { env: { PATH: path.join(first.home, "bin"), HOME: first.home }, stdio: "pipe" }),
    ).toThrow(/is there but doesn't work/);
    expect(fs.existsSync(gone)).toBe(false);
  });

  itSh("install Node 24 into the worker folder when it's missing, checked against the SHA-256 list", () => {
    const r = runSh({ git: GIT_CLONE }, { env: { NODE_DIST: fakeNodeDist() } });
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/Node 24 isn't installed: installing Node 24 just for this app, in .*\/\.cookiebot\/node/);
    expect(r.out).toContain("Downloading node-v24.9.0-linux-x64.tar.gz");
    expect(fs.existsSync(path.join(r.home, ".cookiebot", "node", "bin", "node"))).toBe(true);
    // The installer then runs on the Node it just installed.
    expect(r.out).toMatch(/node .*\/\.cookiebot\/app\/scripts\/install\.mjs --yes/);
  });

  itSh("replace a Node older than 24 the same way", () => {
    const r = runSh({ git: GIT_CLONE, node: 'case "$1" in -p) echo 22;; *) echo v22.1.0;; esac' }, { env: { NODE_DIST: fakeNodeDist() } });
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/Node v22\.1\.0 is too old/);
  });

  itSh("install nothing when the download doesn't match its checksum", () => {
    const r = runSh({ git: GIT_CLONE }, { env: { NODE_DIST: fakeNodeDist({ badSum: true }) } });
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/didn't match its checksum; nothing was installed/);
    expect(fs.existsSync(path.join(r.home, ".cookiebot", "node"))).toBe(false);
  });

  itSh("say where to get Node when it can't be downloaded", () => {
    const r = runSh({ git: GIT_CLONE }, { env: { NODE_DIST: "file:///nonexistent-node-dist" } });
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/Couldn't reach .* to download Node/);
  });

  itSh("install the latest release when GitHub names one", () => {
    // Where GitHub's releases/latest redirect ends up (curl reports a file URL as where it ended).
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "releases-"));
    temps.push(dir);
    const page = path.join(dir, "releases", "tag", "v1.2.3");
    fs.mkdirSync(path.dirname(page), { recursive: true });
    fs.writeFileSync(page, "release page");
    const r = runSh({ git: GIT_CLONE, node: 'case "$1" in -p) echo 24;; *) echo "node $*";; esac' }, { env: { RELEASES_URL: `file://${page}` } });
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/git clone --quiet --branch v1\.2\.3 https:\/\/github\.com/);
  });

  itSh("update an existing install to exactly the commit asked for, branch or tag", () => {
    const r1 = runSh({ git: GIT_CLONE, node: 'case "$1" in -p) echo 24;; *) echo "node $*";; esac' }, { env: { INSTALL_REF: "v9.9.9" } });
    expect(r1.code).toBe(0);
    const home = r1.home;
    fs.mkdirSync(path.join(home, ".cookiebot", "app", ".git"), { recursive: true });
    const out = execFileSync("/bin/sh", [path.join(root, "install.sh"), "--yes"], {
      env: { PATH: path.join(home, "bin"), HOME: home, INSTALL_REF: "v9.9.10" },
    }).toString();
    expect(out).toMatch(/git -C .*app fetch --quiet origin v9\.9\.10/);
    expect(out).toMatch(/git -C .*app checkout --quiet --detach FETCH_HEAD/);
  });

  itSh("clone main when no release can be found, then run the installer with the options given", () => {
    const r = runSh({ git: GIT_CLONE, node: 'case "$1" in -p) echo 24;; *) echo "node $*";; esac' });
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/git clone --quiet --branch main https:\/\/github\.com\/User17745\/cookie\.git .*\/\.cookiebot\/app/);
    expect(r.out).toMatch(/node .*\/\.cookiebot\/app\/scripts\/install\.mjs --yes/);
  });

  // Fails the first `drops` downloads the way a dropped connection does (or with `code`), then works.
  const flakyCurl = (drops: number, code = 35) =>
    `n=$(cat "$HOME/tries" 2>/dev/null || echo 0); n=$((n + 1)); echo $n >"$HOME/tries"; [ $n -le ${drops} ] && exit ${code}; exec /usr/bin/curl "$@"`;

  itSh("try a download again when the connection drops", () => {
    const r = runSh({ git: GIT_CLONE, curl: flakyCurl(2) }, { env: { NODE_DIST: fakeNodeDist() } });
    expect(r.code).toBe(0);
  });

  itSh("give up after three dropped connections, saying what to do", () => {
    const r = runSh({ git: GIT_CLONE, curl: flakyCurl(99) }, { env: { NODE_DIST: fakeNodeDist() } });
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/Couldn't reach .* to download Node/);
    expect(fs.readFileSync(path.join(r.home, "tries"), "utf8").trim()).toBe("3");
  });

  itSh("don't try again when the server answered with an error", () => {
    const r = runSh({ git: GIT_CLONE, curl: flakyCurl(99, 22) }, { env: { NODE_DIST: fakeNodeDist() } });
    expect(r.code).toBe(1);
    expect(fs.readFileSync(path.join(r.home, "tries"), "utf8").trim()).toBe("1");
  });
});
