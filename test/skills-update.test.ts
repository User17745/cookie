import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { assetVersion, checkSkillsUpdate, installedSkillsVersion, skillsAutoUpdateOn } from "../src/worker/skills-update.ts";

let home: string;
beforeEach(() => {
  home = mkdtempSync(path.join(os.tmpdir(), "skills-update-test-"));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

/** What skill-issue's installer leaves behind: ~/.agents/skill-issue.json with the version it installed. */
function installed(version: string) {
  mkdirSync(path.join(home, ".agents"), { recursive: true });
  writeFileSync(path.join(home, ".agents", "skill-issue.json"), JSON.stringify({ version, skills: ["slack-reply"] }));
}

/** GitHub: the latest release's API answer and its .tar.gz download. `api: false` turns the API away (rate limit). */
function fakeFetch(latest: string, o: { repo?: string; api?: boolean; download?: number; throws?: boolean } = {}) {
  const repo = o.repo ?? "User17745/skill-issue";
  const name = `${repo.split("/")[1]}-${latest}.tar.gz`;
  const calls: string[] = [];
  const fetch = (async (url: string) => {
    calls.push(String(url));
    if (o.throws) throw new Error("getaddrinfo ENOTFOUND api.github.com");
    if (url === `https://api.github.com/repos/${repo}/releases/latest`)
      return o.api === false
        ? new Response("rate limited", { status: 403 })
        : Response.json({ tag_name: `v${latest}`, assets: [{ name, browser_download_url: `https://example.test/${name}` }] });
    if (url === `https://github.com/${repo}/releases/latest`)
      return new Response(null, { status: 302, headers: { location: `https://github.com/${repo}/releases/tag/v${latest}` } });
    if (url.endsWith(name)) return new Response("tarball", { status: o.download ?? 200 });
    return new Response("not found", { status: 404 });
  }) as typeof globalThis.fetch;
  return { fetch, calls };
}

/**
 * The commands installSkills runs: `tar` (makes the release folder with its install.mjs) and the
 * skills installer (writes the new version to the state file, unless `installExit` says it failed).
 */
function fakeRun(writes: string | null, installExit = 0) {
  const calls: Array<{ cmd: string; args: string[] }> = [];
  const run = async (cmd: string, args: string[]) => {
    calls.push({ cmd, args });
    if (cmd === "tar") {
      const dir = path.join(args[args.indexOf("-C") + 1]!, "skill-issue");
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, "install.mjs"), "");
      return { code: 0, stdout: "", stderr: "" };
    }
    if (installExit === 0 && writes) installed(writes);
    return { code: installExit, stdout: "", stderr: "" };
  };
  return { run, calls };
}

function deps(o: { fetch: typeof globalThis.fetch; run: ReturnType<typeof fakeRun>["run"]; repo?: string; notifyFails?: boolean }) {
  const dms: string[] = [];
  const logs: string[] = [];
  return {
    dms,
    logs,
    d: {
      home,
      repo: o.repo,
      nodePath: "/usr/bin/node",
      fetch: o.fetch,
      run: o.run,
      notify: async (text: string) => {
        if (o.notifyFails) throw new Error("channel_not_found");
        dms.push(text);
      },
      log: (m: string) => logs.push(m),
    },
  };
}

describe("the daily skills check", () => {
  test("a newer release is installed unattended, with the installer's flags, and the owner is told once", async () => {
    installed("2.1.0");
    const gh = fakeFetch("2.2.0");
    const runner = fakeRun("2.2.0");
    const { d, dms } = deps({ fetch: gh.fetch, run: runner.run });

    expect(await checkSkillsUpdate(d)).toBe("updated");
    const node = runner.calls.find((c) => c.cmd === "/usr/bin/node")!;
    expect(node.args.slice(1)).toEqual(["--skills-only", "--keep-existing", "--yes"]);
    expect(node.args[0]).toMatch(/skill-issue[\\/]install\.mjs$/);
    expect(dms).toEqual([expect.stringContaining("to 2.2.0 (was 2.1.0)")]);
    expect(dms[0]).toContain("User17745/skill-issue");

    // The next day: nothing new, nothing run, no DM.
    expect(await checkSkillsUpdate(d)).toBe("current");
    expect(runner.calls.filter((c) => c.cmd === "/usr/bin/node")).toHaveLength(1);
    expect(dms).toHaveLength(1);
  });

  test("the same version: nothing is downloaded or run", async () => {
    installed("2.2.0");
    const gh = fakeFetch("2.2.0");
    const runner = fakeRun("2.2.0");
    const { d, dms } = deps({ fetch: gh.fetch, run: runner.run });
    expect(await checkSkillsUpdate(d)).toBe("current");
    expect(runner.calls).toEqual([]);
    expect(gh.calls.some((u) => u.endsWith(".tar.gz"))).toBe(false);
    expect(dms).toEqual([]);
  });

  test("an older 'latest' (a stale cache) never downgrades", async () => {
    installed("2.2.0");
    const gh = fakeFetch("2.1.1");
    const runner = fakeRun("2.1.1");
    const { d } = deps({ fetch: gh.fetch, run: runner.run });
    expect(await checkSkillsUpdate(d)).toBe("current");
    expect(runner.calls).toEqual([]);
  });

  test("skills the installer never installed here (--no-skills) are left alone: no lookup at all", async () => {
    const gh = fakeFetch("2.2.0");
    const runner = fakeRun("2.2.0");
    const { d } = deps({ fetch: gh.fetch, run: runner.run });
    expect(await checkSkillsUpdate(d)).toBe("not-installed");
    expect(gh.calls).toEqual([]);
    expect(runner.calls).toEqual([]);
  });

  test("an unreadable state file counts as not installed", async () => {
    mkdirSync(path.join(home, ".agents"), { recursive: true });
    writeFileSync(path.join(home, ".agents", "skill-issue.json"), "{ not json");
    expect(installedSkillsVersion(home)).toBeNull();
  });

  test("SKILLS_REPO's releases are used instead of skill-issue's", async () => {
    installed("1.0.0");
    const gh = fakeFetch("1.1.0", { repo: "acme/team-skills" });
    const runner = fakeRun("1.1.0");
    const { d, dms } = deps({ fetch: gh.fetch, run: runner.run, repo: "acme/team-skills" });
    expect(await checkSkillsUpdate(d)).toBe("updated");
    expect(gh.calls[0]).toBe("https://api.github.com/repos/acme/team-skills/releases/latest");
    expect(dms[0]).toContain("acme/team-skills");
  });

  test("the API turned away (shared office IP): the release page's redirect still finds the version", async () => {
    installed("2.1.0");
    const gh = fakeFetch("2.2.0", { api: false });
    const runner = fakeRun("2.2.0");
    const { d } = deps({ fetch: gh.fetch, run: runner.run });
    expect(await checkSkillsUpdate(d)).toBe("updated");
  });

  test("no network: logged, nothing run, no DM, and no throw", async () => {
    installed("2.1.0");
    const gh = fakeFetch("2.2.0", { throws: true });
    const runner = fakeRun("2.2.0");
    const { d, dms, logs } = deps({ fetch: gh.fetch, run: runner.run });
    expect(await checkSkillsUpdate(d)).toBe("failed");
    expect(runner.calls).toEqual([]);
    expect(dms).toEqual([]);
    expect(logs.join("\n")).toContain("ENOTFOUND");
  });

  test("the download fails: no DM, and the next check tries again", async () => {
    installed("2.1.0");
    const { d, dms } = deps({ fetch: fakeFetch("2.2.0", { download: 502 }).fetch, run: fakeRun("2.2.0").run });
    expect(await checkSkillsUpdate(d)).toBe("failed");
    expect(dms).toEqual([]);
    const retry = deps({ fetch: fakeFetch("2.2.0").fetch, run: fakeRun("2.2.0").run });
    expect(await checkSkillsUpdate(retry.d)).toBe("updated");
  });

  test("the skills installer exits non-zero: no DM, the installed version is unchanged", async () => {
    installed("2.1.0");
    const { d, dms, logs } = deps({ fetch: fakeFetch("2.2.0").fetch, run: fakeRun("2.2.0", 1).run });
    expect(await checkSkillsUpdate(d)).toBe("failed");
    expect(dms).toEqual([]);
    expect(installedSkillsVersion(home)).toBe("2.1.0");
    expect(logs.join("\n")).toContain("trying again at the next check");
  });

  test("the installer says it worked but the version didn't move: treated as a failure, no DM", async () => {
    installed("2.1.0");
    const { d, dms } = deps({ fetch: fakeFetch("2.2.0").fetch, run: fakeRun(null).run });
    expect(await checkSkillsUpdate(d)).toBe("failed");
    expect(dms).toEqual([]);
  });

  test("the DM fails: the update still counts, and nothing throws", async () => {
    installed("2.1.0");
    const { d, logs } = deps({ fetch: fakeFetch("2.2.0").fetch, run: fakeRun("2.2.0").run, notifyFails: true });
    expect(await checkSkillsUpdate(d)).toBe("updated");
    expect(logs.join("\n")).toContain("couldn't tell the owner");
  });
});

describe("helpers", () => {
  test("assetVersion reads the version from the release file's name", () => {
    expect(assetVersion("skill-issue-2.2.0.tar.gz")).toBe("2.2.0");
    expect(assetVersion("team-skills-10.0.12.tar.gz")).toBe("10.0.12");
    expect(assetVersion("skill-issue.tar.gz")).toBeNull();
    expect(assetVersion("skill-issue-2.2.0.zip")).toBeNull();
  });

  test("SKILLS_AUTO_UPDATE=off (or false, 0, no) turns it off; anything else, or unset, leaves it on", () => {
    for (const v of ["off", "OFF", "false", "0", "no", " off "]) expect(skillsAutoUpdateOn({ SKILLS_AUTO_UPDATE: v })).toBe(false);
    for (const v of [undefined, "", "on", "yes", "1"]) expect(skillsAutoUpdateOn({ SKILLS_AUTO_UPDATE: v })).toBe(true);
  });
});
