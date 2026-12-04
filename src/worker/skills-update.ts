// Keeps the owner told about new team skills, and installs one only when they ask.
//
// Once a day the worker looks for a newer release of the skills repo (skill-issue, or SKILLS_REPO).
// It installs nothing on its own: it DMs the owner once per new version, with the release notes and
// an Install update button (or, on a relay too old for that button, the command to run). Pressing
// the button installs exactly the version the DM named, the same way the installer's step 3 does,
// and the result is posted in that DM's thread.
//
// Only on machines where the installer installed the skills (~/.agents/skill-issue.json exists), so
// an install with --no-skills stays without them. SKILLS_AUTO_UPDATE=off turns the daily check off.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
// The installer is plain JavaScript with no type declarations (tsconfig has no allowJs), so the
// helpers this file reuses from it are typed by hand just below.
// @ts-expect-error TS7016: typed by `Installer`.
import * as installerJs from "../../scripts/install.mjs";
import { lines } from "../copy/lines.ts";
import type { Widget } from "../slack/widgets.ts";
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
    asset?: Asset;
  }): Promise<boolean>;
}
const { DEFAULT_SKILLS_REPO, installSkills, latestSkillsAsset, realRun } = installerJs as Installer;

/** How often to look for a newer release. */
export const SKILLS_CHECK_MS = 24 * 3600_000;

/** The Install update button's ref: `skills:<version>`, the version the DM named. */
const REF = /^skills:(\d+\.\d+\.\d+)$/;

/** Where a message goes: a thread (the DM the button sits on), or a new DM when absent. */
export interface SkillsThread {
  channel: string;
  ts: string;
}

export interface SkillsUpdateDeps {
  /** Where `.agents/skill-issue.json` lives (the home folder). */
  home?: string;
  /** owner/name of the skills repo (SKILLS_REPO, else skill-issue). */
  repo?: string;
  /** The JSON file that remembers which version the owner was last told about (in the worker's home). */
  stateFile: string;
  /** The Node that runs the skills installer. */
  nodePath?: string;
  fetch?: typeof globalThis.fetch;
  run?: Runner;
  /** True when the relay can show the Install update button (widgets on, protocol revision 5 or later). */
  canOfferButton: () => boolean;
  /** What the owner runs to install by hand, when there's no button (re-running the installer). */
  installCommand: string;
  /** Tells the owner, in `thread` when given, else in a new DM. A failure here is logged, never thrown. */
  post: (text: string, o?: { widget?: Widget; thread?: SkillsThread }) => Promise<void>;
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

/** A release's page on GitHub (its notes). */
export const releaseNotesUrl = (repo: string, version: string): string => `https://github.com/${repo}/releases/tag/v${version}`;

/**
 * One version's release file, named the way skill-issue releases are (`<repo name>-X.Y.Z.tar.gz`
 * under tag vX.Y.Z), as the installer's own fallback lookup assumes.
 */
export function releaseAsset(repo: string, version: string): Asset {
  const name = `${repo.split("/")[1]}-${version}.tar.gz`;
  return { name, browser_download_url: `https://github.com/${repo}/releases/download/v${version}/${name}` };
}

/** Whether the daily check is on. SKILLS_AUTO_UPDATE=off (or false, 0, no) turns it off; anything else, or unset, leaves it on. */
export function skillsAutoUpdateOn(env: NodeJS.ProcessEnv): boolean {
  return !/^(off|false|0|no)$/i.test(env.SKILLS_AUTO_UPDATE?.trim() ?? "");
}

/** The daily check (`check`) and the Install update button (`install`). */
export class SkillsUpdater {
  readonly #d: SkillsUpdateDeps;
  readonly #home: string;
  readonly #repo: string;
  /** An install in progress: a second press while it runs doesn't start another. */
  #installing = false;

  constructor(d: SkillsUpdateDeps) {
    this.#d = d;
    this.#home = d.home ?? os.homedir();
    this.#repo = d.repo?.trim() || DEFAULT_SKILLS_REPO;
  }

  /**
   * One check: when the latest release is newer than the installed one and the owner hasn't been told
   * about it yet, DM them. Downloads and runs nothing. Returns what happened, for the log and the tests.
   */
  async check(): Promise<"not-installed" | "current" | "notified" | "already-notified" | "failed"> {
    const installed = installedSkillsVersion(this.#home);
    if (!installed) return "not-installed";
    const found = await latestSkillsAsset(this.#repo, this.#d.fetch ?? globalThis.fetch);
    const latest = found.asset ? assetVersion(found.asset.name) : null;
    if (!latest) {
      this.#d.log(`skills update: couldn't find ${this.#repo}'s latest release${found.why ? ` (${found.why})` : ""}`);
      return "failed";
    }
    // Strictly newer only: a cached "latest" that is older than what's installed isn't offered.
    if (compareVersions(latest, installed) <= 0) return "current";
    if (this.#state().notified === latest) return "already-notified";
    const notes = releaseNotesUrl(this.#repo, latest);
    const button = this.#d.canOfferButton();
    const text = button
      ? lines.skillsAvailable(installed, latest, this.#repo, notes, this.#d.installCommand)
      : lines.skillsAvailableRun(installed, latest, this.#repo, notes, this.#d.installCommand);
    const widget: Widget | undefined = button
      ? { buttons: [{ action: "skills_install", label: lines.skillsInstallButton, ref: `skills:${latest}`, style: "primary" }] }
      : undefined;
    try {
      await this.#d.post(text, widget ? { widget } : {});
    } catch (err) {
      // Not remembered, so the next check tells them again.
      this.#d.log("skills update: couldn't tell the owner about the new release", err);
      return "failed";
    }
    this.#remember(latest, found.asset!);
    this.#d.log(`skills update: told the owner ${this.#repo} ${latest} is out (installed ${installed})`);
    return "notified";
  }

  /**
   * The owner pressed Install update: installs the version on the button (never a later one they
   * haven't seen), and says how it went in `thread`. Returns what happened, for the tests.
   */
  async install(ref: string, thread?: SkillsThread): Promise<"invalid" | "busy" | "current" | "updated" | "failed"> {
    const version = REF.exec(ref)?.[1];
    if (!version) {
      this.#d.log(`skills update: ignored a button with ref ${JSON.stringify(ref)}`);
      return "invalid";
    }
    if (this.#installing) {
      await this.#say(lines.skillsInstallBusy, thread);
      return "busy";
    }
    const installed = installedSkillsVersion(this.#home);
    // Already there (a second press after it went in): nothing to do.
    if (installed && compareVersions(version, installed) <= 0) {
      await this.#say(lines.skillsAlreadyInstalled(installed), thread);
      return "current";
    }
    this.#installing = true;
    try {
      await this.#say(lines.skillsInstalling(version), thread);
      // The file the daily check found for this version, or (an older DM) the usual name for it.
      const saved = this.#state();
      const asset = saved.notified === version && saved.asset ? saved.asset : releaseAsset(this.#repo, version);
      this.#d.log(`skills update: the owner asked for ${this.#repo} ${installed ?? "(none)"} → ${version}`);
      const ok = await installSkills({
        repo: this.#repo,
        dry: false,
        act: this.#d.run ?? realRun,
        log: (line: string) => this.#d.log(`skills update:${line}`),
        yes: true,
        nodePath: this.#d.nodePath ?? process.execPath,
        fetch: this.#d.fetch ?? globalThis.fetch,
        asset,
      });
      const now = installedSkillsVersion(this.#home);
      if (!ok || now !== version) {
        this.#d.log(`skills update: installing ${version} didn't finish (installed: ${now ?? "none"})`);
        await this.#say(lines.skillsInstallFailed(version), thread);
        return "failed";
      }
      await this.#say(lines.skillsUpdated(installed ?? "none", now, this.#repo), thread);
      return "updated";
    } catch (err) {
      // Nothing else catches a press (it isn't a poll), so a throw ends here: logged and said.
      this.#d.log(`skills update: installing ${version} failed`, err);
      await this.#say(lines.skillsInstallFailed(version), thread);
      return "failed";
    } finally {
      this.#installing = false;
    }
  }

  /** Posts a line about an install; a failed post is only logged. */
  async #say(text: string, thread?: SkillsThread): Promise<void> {
    await this.#d.post(text, thread ? { thread } : {}).catch((err) => this.#d.log("skills update: couldn't tell the owner", err));
  }

  /**
   * What the state file remembers: the version the owner was last told about, and the release file
   * the check found for it (installed on the press, so a repo naming its file differently still works).
   */
  #state(): { notified?: string; asset?: Asset } {
    try {
      const state = JSON.parse(readFileSync(this.#d.stateFile, "utf8")) as { notified?: unknown; asset?: Partial<Asset> | null };
      if (typeof state.notified !== "string") return {};
      const a = state.asset;
      const asset =
        a &&
        typeof a.name === "string" &&
        typeof a.browser_download_url === "string" &&
        a.browser_download_url.startsWith("https://") &&
        assetVersion(a.name) === state.notified
          ? { name: a.name, browser_download_url: a.browser_download_url }
          : undefined;
      return { notified: state.notified, ...(asset ? { asset } : {}) };
    } catch {
      return {};
    }
  }

  /** Remembers the version the owner was told about (so a restart doesn't tell them again) and its file. */
  #remember(version: string, asset: Asset): void {
    try {
      mkdirSync(path.dirname(this.#d.stateFile), { recursive: true });
      writeFileSync(this.#d.stateFile, `${JSON.stringify({ notified: version, asset })}\n`);
    } catch (err) {
      this.#d.log("skills update: couldn't save which version the owner was told about", err);
    }
  }
}
