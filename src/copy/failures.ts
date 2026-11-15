import { pick, type Rand } from "./lines.ts";

export type FailureKind = "quota" | "auth" | "network" | "timeout" | "restart" | "agent" | "unknown";

// Checked in order; the first match wins. Network comes before timeout so ETIMEDOUT reads as network.
const RULES: Array<[RegExp, FailureKind]> = [
  [/rate.?limit|quota|usage limit|limit (reached|exceeded)|credit|billing|\b429\b|overloaded|out of (tokens|usage)/i, "quota"],
  [/unauthori[sz]ed|\b401\b|\b403\b|not logged in|log ?in required|authentication|invalid (api )?key|token (expired|revoked)/i, "auth"],
  [/ECONNREFUSED|ENOTFOUND|ETIMEDOUT|ECONNRESET|EAI_AGAIN|ENOENT|socket hang up|fetch failed|network|could not connect|server (is )?not running/i, "network"],
  [/timed? ?out|timeout/i, "timeout"],
];

export function classifyFailure(detail: string): FailureKind {
  for (const [re, kind] of RULES) if (re.test(detail)) return kind;
  return "unknown";
}

const MESSAGES: Record<FailureKind, string[]> = {
  quota: [
    "Out of flour 😵 The coding service hit its usage limit. {admin} has been pinged. Reply `retry` in a while.",
    "The pantry's empty 🫙 (usage limit reached). {admin} knows. Reply `retry` later.",
  ],
  auth: [
    "Someone locked the kitchen 🔐 The coding service rejected my login. {admin} has been pinged.",
    "My oven mitts don't fit anymore 🧤 (login problem with the coding service). {admin} is on it.",
  ],
  network: [
    "The oven won't turn on 🔌 I couldn't reach the coding service. Reply `retry` in a bit.",
    "Power cut in the kitchen ⚡ (couldn't reach the coding service). {admin} has been pinged. Reply `retry` soon.",
  ],
  timeout: [
    "This batch burned 🔥 It took too long. {admin} has been pinged. Reply `retry` to try again.",
    "Left it in the oven too long 🔥🍪 (timed out). Reply `retry` and I'll start over.",
  ],
  restart: [
    "Sorry, I dropped the tray while restarting 🫠 Reply `retry` to bake it again.",
    "Kitchen reboot ate this batch 🫠 Reply `retry` and I'll start fresh.",
  ],
  agent: [
    "The recipe didn't work out this time 😞 Details above. {admin} has been pinged. Reply `retry` or tell me what to change.",
  ],
  unknown: [
    "The cookie crumbled 🍪💥 Something went wrong on my side. {admin} has been pinged. Reply `retry` to try again.",
    "Oops, flour everywhere 🌫️🍪 Something broke. {admin} has been pinged.",
  ],
};

/**
 * A cookie-themed failure line. Pass `adminMention: null` when the admin isn't being alerted
 * (e.g. it's their own request): sentences claiming they were pinged are then left out.
 */
export function failureMessage(kind: FailureKind, adminMention: string | null, rand: Rand = Math.random): string {
  const text = pick(MESSAGES[kind], rand);
  if (adminMention) return text.replaceAll("{admin}", adminMention);
  return text
    .replace(/(?:^|\s)[^.!?]*\{admin\}[^.!?]*[.!?]/g, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}
