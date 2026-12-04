// Keeps the team skills current: once a day the worker looks for a newer release of the skills repo
// (skill-issue, or SKILLS_REPO) and, when there is one, runs the same install the installer's step 3
// does, unattended. The owner gets a one-line DM saying which version went in.
//
// Only on machines where the installer installed the skills (~/.agents/skill-issue.json exists), so
// an install with --no-skills stays without them. SKILLS_AUTO_UPDATE=off turns it off.
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
// The installer is plain JavaScript with no type declarations (tsconfig has no allowJs), so the
// helpers this file reuses from it are typed by hand just below.
// @ts-expect-error TS7016: typed by `Installer`.
import * as installerJs from "../../scripts/install.mjs";
import { lines } from "../copy/lines.ts";
import { compareVersions } from "../version.ts";

type RunResult = { code: number; stdout: string; stderr: string };
type Runner = (cmd: string, args: string[], opts?: { stdio?: "pipe" | "inherit" }) => Promise<RunResult>;
type Asset = { name: string; browser_download_url: string };

/** What this file uses from scripts/install.mjs: the same lookup and install as the installer's step 3. */
interface Installer {
  DEFAULT_SKILLS_REPO: string;
  realRun: Runner;
  latestSkillsAsset(repo: string, fetch: typeof globalThis.fetch): Promise<{ asset?: Asset; why: string }>;
  installSkills(o: {
    repo: string;
    dry: boolean;
    act: Runner;
    log: (line: string) => void;
    yes: boolean;
    nodePath: string;
    fetch: typeof globalThis.fetch;
  }): Promise<boolean>;
}
const { DEFAULT_SKILLS_REPO, installSkills, latestSkillsAsset, realRun } = installerJs as Installer;

/** How often to look for a newer release. */
export const SKILLS_CHECK_MS = 24 * 3600_000;

export interface SkillsUpdateDeps {
  /** Where `.agents/skill-issue.json` lives (the home folder). */
  home?: string;
  /** owner/name of the skills repo (SKILLS_REPO, else skill-issue). */
  repo?: string;
  /** The Node that runs the skills installer. */
  nodePath?: string;
  fetch?: typeof globalThis.fetch;
  run?: Runner;
  /** Tells the owner, e.g. a Slack DM. A failure here is logged, never thrown. */
  notify: (text: string) => Promise<void>;
  log: (msg: string, err?: unknown) => void;
}

/** The version skill-issue's installer last wrote, or null when it never ran here (or the file is unreadable). */
export function installedSkillsVersion(home: string): string | null {
  try {
    const state = JSON.parse(readFileSync(path.join(home, ".agents", "skill-issue.json"), "utf8")) as { version?: unknown };
    return typeof state.version === "string" ? state.version : null;
  } catch {
    return null;
  }
}

/** The version in a release file's name, e.g. "skill-issue-2.2.0.tar.gz" gives "2.2.0". */
export function assetVersion(name: string): string | null {
  return /-(\d+\.\d+\.\d+)\.tar\.gz$/.exec(name)?.[1] ?? null;
}

/**
 * One check: install the skills repo's latest release when it's newer than the installed one.
 * Returns what happened, for the log and the tests.
 */
export async function checkSkillsUpdate(d: SkillsUpdateDeps): Promise<"not-installed" | "current" | "updated" | "failed"> {
  const home = d.home ?? os.homedir();
  const repo = d.repo?.trim() || DEFAULT_SKILLS_REPO;
  const fetch = d.fetch ?? globalThis.fetch;
  const installed = installedSkillsVersion(home);
  if (!installed) return "not-installed";
  const found = await latestSkillsAsset(repo, fetch);
  const latest = found.asset ? assetVersion(found.asset.name) : null;
  if (!latest) {
    d.log(`skills update: couldn't find ${repo}'s latest release${found.why ? ` (${found.why})` : ""}`);
    return "failed";
  }
  // Strictly newer only: a cached "latest" that is older than what's installed must not downgrade.
  if (compareVersions(latest, installed) <= 0) return "current";
  d.log(`skills update: ${repo} ${installed} → ${latest}`);
  const ok = await installSkills({
    repo,
    dry: false,
    act: d.run ?? realRun,
    log: (line: string) => d.log(`skills update:${line}`),
    yes: true,
    nodePath: d.nodePath ?? process.execPath,
    fetch,
  });
  // What actually went in (the release may have moved on between the two lookups).
  const now = installedSkillsVersion(home);
  if (!ok || !now || compareVersions(now, installed) <= 0) {
    d.log(`skills update: the install didn't finish; trying again at the next check`);
    return "failed";
  }
  await d.notify(lines.skillsUpdated(installed, now, repo)).catch((err) => d.log("skills update: couldn't tell the owner", err));
  return "updated";
}

/** Whether the daily check is on (SKILLS_AUTO_UPDATE=off turns it off). */
export function skillsAutoUpdateOn(env: NodeJS.ProcessEnv): boolean {
  return !/^(off|false|0|no)$/i.test(env.SKILLS_AUTO_UPDATE?.trim() ?? "");
}
