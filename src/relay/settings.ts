// The relay's settings from its .env, read in one place: the values `pnpm relay start` and the
// other commands use, and the rows the admin page shows. Each row is the value actually in effect,
// where it came from (the .env, or the default), and what's wrong with what was set, if anything.
// A bad value never stops the relay here: it falls back to the default and says so (the few that
// must stop it, like a missing token, are checked where they're used, in main.ts).
//
// Paths in the home folder are shown with ~, and secrets only as "set" or "missing".
import path from "node:path";
import { expandHome } from "../config.ts";
import { DEFAULT_EMOJI, SCRIPT_BASE, SLUG, brand, docUrl } from "../brand.ts";
import { adminHostOverlap, adminPortFrom, homePath, parseAdminHosts } from "./admin.ts";
import { backupSettings } from "./backup.ts";

/** The relay's port for workers unless RELAY_PORT says otherwise. */
export const DEFAULT_RELAY_PORT = 8787;
/** How long a burst of messages waits for a pause before it's sent (BURST_QUIET_MS). */
export const DEFAULT_QUIET_MS = 15_000;

/** One setting as the admin page shows it. */
export interface SettingRow {
  key: string;
  /** The value in effect (secrets: "set" or "missing"; paths with ~). */
  value: string;
  /** "env": set in the .env (or the environment); "default": not set, so the default is used. Absent for rows that aren't settings (the .env file itself). */
  source?: "env" | "default";
  /** What's wrong with the value that was set, and what's used instead. */
  problem?: string;
}

/** The settings as the relay uses them. */
export interface RelaySettingValues {
  port: number;
  /** The admin page's port (0: off), or undefined when RELAY_ADMIN_PORT is bad (the page is off then too). */
  adminPort: number | undefined;
  adminHosts: string[];
  dbPath: string;
  backups: { daily: boolean; dir: string; keep: number };
  quietMs: number;
  allowExternal: boolean;
  guideUrl: string;
  displayName: string;
  iconUrl: string | undefined;
  signatureEmoji: string;
  scriptBase: string;
  skills: string | undefined;
}

/** Where things are, for the defaults and for showing paths with ~. */
export interface SettingsPlaces {
  /** The .env file the relay loaded. */
  envFile: string;
  /** The home folder (paths under it are shown with ~). */
  home: string;
  /** The relay's own folder (brand.ts relayHome): the default for relay.db and the backups. */
  relayHome: string;
  /** The bot's handle as Slack's auth.test gave it, used when BOT_HANDLE isn't set. */
  slackHandle?: string;
}

/**
 * Reads the relay's settings from `env`: the values in effect, the rows the admin page shows, and
 * `warnings`, the problems worth the admin's attention now (RELAY_ADMIN_HOSTS naming the public
 * address). Pure: reads nothing but its arguments.
 */
export function relaySettings(env: NodeJS.ProcessEnv, places: SettingsPlaces): { values: RelaySettingValues; rows: SettingRow[]; warnings: string[] } {
  const raw = (k: string) => env[k]?.trim() ?? "";
  const rows: SettingRow[] = [];
  const row = (key: string, value: string, problem?: string) =>
    rows.push({ key, value, source: raw(key) ? "env" : "default", ...(problem ? { problem } : {}) });
  const secret = (key: string) => rows.push({ key, value: raw(key) ? "set" : "missing", source: raw(key) ? "env" : "default" });
  const shown = (p: string) => homePath(p, places.home);

  // Kept exactly as the relay always read them: a bad value falls back, now with a problem.
  const portRaw = raw("RELAY_PORT");
  const port = Number(portRaw) || DEFAULT_RELAY_PORT;
  const portOk = !portRaw || (/^\d{1,5}$/.test(portRaw) && Number(portRaw) >= 1 && Number(portRaw) <= 65535);
  const adminPortSetting = adminPortFrom(env.RELAY_ADMIN_PORT);
  const adminPort = "port" in adminPortSetting ? adminPortSetting.port : undefined;
  const quietRaw = raw("BURST_QUIET_MS");
  const quietMs = Number(quietRaw) || DEFAULT_QUIET_MS;
  const quietOk = !quietRaw || (Number.isFinite(Number(quietRaw)) && Number(quietRaw) > 0);
  const backups = backupSettings(env, places.relayHome);
  const keepRaw = raw("RELAY_BACKUP_KEEP");
  const keepOk = !keepRaw || Math.floor(Number(keepRaw)) >= 1;
  const dbPath = path.resolve(expandHome(raw("RELAY_DB") || path.join(places.relayHome, "relay.db")));
  const adminHosts = parseAdminHosts(env.RELAY_ADMIN_HOSTS);
  const publicUrl = raw("RELAY_PUBLIC_URL").replace(/\/+$/, "");
  const skillsRaw = raw("RELAY_SKILLS");
  const skillsOk = !skillsRaw || /^[\w.-]+\/[\w.-]+$/.test(skillsRaw);
  const emoji = raw("BOT_EMOJI").replace(/^:|:$/g, "") || DEFAULT_EMOJI;
  const values: RelaySettingValues = {
    port,
    adminPort,
    adminHosts,
    dbPath,
    backups,
    quietMs,
    allowExternal: /^(on|true|1|yes)$/i.test(raw("RELAY_ALLOW_EXTERNAL")),
    guideUrl: raw("RELAY_GUIDE_URL") || docUrl("docs/INSTALL.md"),
    displayName: raw("BOT_DISPLAY_NAME") || brand.name,
    iconUrl: raw("BOT_ICON_URL") || undefined,
    signatureEmoji: emoji,
    scriptBase: raw("RELAY_SCRIPT_BASE") || SCRIPT_BASE,
    skills: skillsRaw || undefined,
  };
  const overlap = adminHostOverlap(adminHosts, publicUrl);
  const warnings = overlap.map(
    (h) =>
      `RELAY_ADMIN_HOSTS lists ${h}, which is also RELAY_PUBLIC_URL's address: the admin page answers wherever that address reaches, the internet included. Take it out of RELAY_ADMIN_HOSTS and restart.`,
  );

  rows.push({ key: "Settings file", value: shown(places.envFile) });
  secret("SLACK_BOT_TOKEN");
  secret("SLACK_APP_TOKEN");
  row("RELAY_ADMIN_SLACK_ID", raw("RELAY_ADMIN_SLACK_ID") || "missing");
  secret("RELAY_ADMIN_PASSWORD");
  row("RELAY_ADMIN_HOSTS", adminHosts.join(", ") || "none", warnings[0]);
  row("RELAY_PUBLIC_URL", publicUrl || "missing");
  row("RELAY_PORT", String(port), portOk ? undefined : `"${portRaw}" isn't a port (1-65535); using ${port}`);
  row(
    "RELAY_ADMIN_PORT",
    adminPort === undefined ? "off" : adminPort === 0 ? "0 (page off)" : String(adminPort),
    "problem" in adminPortSetting ? adminPortSetting.problem : undefined,
  );
  row("RELAY_DB", shown(dbPath));
  row("RELAY_GUIDE_URL", values.guideUrl);
  row("RELAY_SCRIPT_BASE", values.scriptBase);
  row("RELAY_SKILLS", skillsRaw || "the default skills repo", skillsOk ? undefined : `"${skillsRaw}" isn't a GitHub repo as owner/name`);
  if (places.slackHandle && !raw("BOT_HANDLE")) rows.push({ key: "BOT_HANDLE", value: `${places.slackHandle} (from Slack)`, source: "default" });
  else row("BOT_HANDLE", raw("BOT_HANDLE") || "from Slack");
  row("BOT_DISPLAY_NAME", values.displayName);
  row("BOT_ICON_URL", values.iconUrl ?? "none");
  row("BOT_EMOJI", emoji);
  row("BURST_QUIET_MS", String(quietMs), quietOk ? undefined : `"${quietRaw}" isn't a positive number of milliseconds; using ${quietMs}`);
  row("RELAY_ALLOW_EXTERNAL", values.allowExternal ? "on" : "off");
  row("RELAY_BACKUP", backups.daily ? "daily" : "off");
  row("RELAY_BACKUP_DIR", shown(backups.dir));
  row("RELAY_BACKUP_KEEP", String(backups.keep), keepOk ? undefined : `"${keepRaw}" isn't a whole number of 1 or more; keeping ${backups.keep}`);
  return { values, rows, warnings };
}

/** The relay's installer-made services (scripts/install.mjs RELAY_SERVICE_LABEL, RELAY_UNIT, RELAY_TASK_NAME; a test keeps them the same). */
export const RELAY_SERVICES = {
  launchd: `com.${SLUG}.relay`,
  systemd: `${SLUG}-relay.service`,
  task: `${SLUG}-relay`,
} as const;

/**
 * How to restart the relay so a changed .env takes effect: the service command for an
 * installer-made relay (`installed`: RELAY_ENV_FILE is set), else the start command in a checkout
 * (after stopping the one running). No paths, so it can be shown on the page as is. A relay run by
 * hand with RELAY_ENV_FILE under a service of its own (docs/HOSTING.md) gets the installer's
 * command too: the page says to restart that service instead.
 */
export function restartCommand(o: { installed: boolean; platform: NodeJS.Platform }): string {
  if (!o.installed) return "pnpm relay start (after stopping the relay that's running)";
  if (o.platform === "darwin") return `launchctl kickstart -k gui/$(id -u)/${RELAY_SERVICES.launchd}`;
  if (o.platform === "win32") return `schtasks /End /TN ${RELAY_SERVICES.task}; schtasks /Run /TN ${RELAY_SERVICES.task}`;
  return `systemctl --user restart ${RELAY_SERVICES.systemd}`;
}
