// Masks personal details in Slack text before it reaches a worker (and so the agent and its model
// provider), and in what a worker posts back. Always on in relay mode; there is no switch.
// See docs/RELAY.md, "Personal details (PII)".
//
// What it masks: email addresses, phone numbers, payment card numbers (Luhn-checked), Aadhaar
// numbers (Verhoeff-checked) and PAN numbers. Files are not redacted: they pass through as they are.
// A real value the agent needs goes from the owner to their own machine with T3's request_secret
// card, never through Slack or the relay.

export const MASK = {
  email: "[email]",
  phone: "[phone]",
  card: "[card]",
  aadhaar: "[aadhaar]",
  pan: "[pan]",
} as const;

// Slack writes links as <target|label>; a mailto or tel link is masked whole.
const MAILTO_LINK = /<mailto:[^>|]*(?:\|[^>]*)?>/gi;
const TEL_LINK = /<tel:[^>|]*(?:\|[^>]*)?>/gi;
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
// PAN: five letters (the fourth is the holder type), four digits, one letter.
const PAN = /\b[A-Z]{3}[ABCFGHJLPT][A-Z]\d{4}[A-Z]\b/g;
// A run of 10 to 19 digits, optionally with a leading + and single spaces or dashes between them.
// Not touching letters, dots, slashes or colons, so IDs, Slack timestamps and URL paths are left alone.
const DIGITS = /(?<![\w.:/@+-])\+?\d(?:[ -]?\d){9,18}(?![\w.]|[ -]?\d)/g;

/** Masks personal details in one piece of text. */
export function redactText(text: string): string {
  return text
    .replace(MAILTO_LINK, MASK.email)
    .replace(TEL_LINK, MASK.phone)
    .replace(EMAIL, MASK.email)
    .replace(PAN, MASK.pan)
    .replace(DIGITS, (match) => classifyDigits(match) ?? match);
}

/** What a run of digits is, by length and checksum, or null for an ordinary number. */
function classifyDigits(match: string): string | null {
  const d = match.replace(/\D/g, "");
  if (d.length >= 13 && d.length <= 19 && luhnValid(d)) return MASK.card;
  if (d.length === 12 && verhoeffValid(d)) return MASK.aadhaar;
  if (match.startsWith("+") && d.length >= 10 && d.length <= 15) return MASK.phone;
  // Indian mobile numbers: 10 digits from 6 to 9, or with a leading 0 or 91.
  if (/^(?:0|91)?[6-9]\d{9}$/.test(d)) return MASK.phone;
  return null;
}

function luhnValid(d: string): boolean {
  let sum = 0;
  for (let i = 0; i < d.length; i++) {
    let n = Number(d[d.length - 1 - i]);
    if (i % 2 === 1) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
  }
  return sum % 10 === 0;
}

// Verhoeff checksum tables (used by Aadhaar).
const V_D = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 2, 3, 4, 0, 6, 7, 8, 9, 5],
  [2, 3, 4, 0, 1, 7, 8, 9, 5, 6],
  [3, 4, 0, 1, 2, 8, 9, 5, 6, 7],
  [4, 0, 1, 2, 3, 9, 5, 6, 7, 8],
  [5, 9, 8, 7, 6, 0, 4, 3, 2, 1],
  [6, 5, 9, 8, 7, 1, 0, 4, 3, 2],
  [7, 6, 5, 9, 8, 2, 1, 0, 4, 3],
  [8, 7, 6, 5, 9, 3, 2, 1, 0, 4],
  [9, 8, 7, 6, 5, 4, 3, 2, 1, 0],
];
const V_P = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 5, 7, 6, 2, 8, 3, 0, 9, 4],
  [5, 8, 0, 3, 7, 9, 6, 1, 4, 2],
  [8, 9, 1, 6, 0, 4, 3, 5, 2, 7],
  [9, 4, 5, 3, 1, 2, 6, 8, 7, 0],
  [4, 2, 8, 6, 5, 7, 3, 9, 0, 1],
  [2, 7, 9, 3, 8, 0, 6, 4, 1, 5],
  [7, 0, 4, 6, 9, 1, 3, 2, 5, 8],
];

function verhoeffValid(d: string): boolean {
  // Aadhaar numbers never start with 0 or 1.
  if (!/^[2-9]/.test(d)) return false;
  let c = 0;
  for (let i = 0; i < d.length; i++) c = V_D[c]![V_P[i % 8]![Number(d[d.length - 1 - i])]!]!;
  return c === 0;
}

// Keys in Slack message objects that hold words people wrote (message text, rich-text elements,
// forwarded-message attachments, channel topic and purpose). IDs, timestamps and URLs are left alone.
const TEXT_KEYS = new Set(["text", "fallback", "pretext", "title", "value", "author_name"]);

/** Masks personal details in every text field of a Slack object (a message, an API result). */
export function redactDeep<T>(value: T): T {
  if (Array.isArray(value)) return value.map((v) => redactDeep(v)) as T;
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = typeof v === "string" && TEXT_KEYS.has(k) ? redactText(v) : redactDeep(v);
  }
  return out as T;
}

/**
 * users.info for a worker: only what it uses (name, bot or not). Profiles carry email addresses
 * and phone numbers, which never leave the relay.
 */
export function slimUser(res: any): unknown {
  const u = res?.user;
  if (!u) return res;
  return {
    ok: res.ok,
    user: {
      id: u.id,
      name: u.name,
      is_bot: u.is_bot,
      deleted: u.deleted,
      profile: { display_name: u.profile?.display_name, real_name: u.profile?.real_name },
    },
  };
}
