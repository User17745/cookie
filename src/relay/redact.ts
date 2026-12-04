// Masks personal details in Slack text before it reaches a worker (and so the agent and its model
// provider), and in what a worker posts back. Always on in relay mode; there is no switch.
// See docs/RELAY.md, "Personal details (PII)".
//
// What it masks: email addresses, phone numbers, payment card numbers (Luhn-checked), Aadhaar
// numbers (Verhoeff-checked) and PAN numbers. File names and titles are masked, and so are the
// contents of text files (by name, content type or Slack snippet); binary files (images, PDFs,
// videos) and text that isn't UTF-8 pass through as they are.
// A real value the agent needs goes from the owner to their own machine with T3's request_secret
// card, never through Slack or the relay.

import { maskSecrets } from "../shared/secrets.ts";

export const MASK = {
  email: "[email]",
  phone: "[phone]",
  card: "[card]",
  aadhaar: "[aadhaar]",
  pan: "[pan]",
} as const;

// Slack writes links as <target|label>; a mailto or tel link is masked whole. The lengths are
// bounded so an unclosed "<mailto:" in a large file can't make every search scan to its end.
const MAILTO_LINK = /<mailto:[^>|]{0,500}(?:\|[^>]{0,500})?>/gi;
const TEL_LINK = /<tel:[^>|]{0,500}(?:\|[^>]{0,500})?>/gi;
// Starts only where a run of address characters starts, so a long run with no "@" (a hash, a
// minified file) is scanned once rather than once for every character in it.
const EMAIL = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
// PAN: five letters (the fourth is the holder type), four digits, one letter.
const PAN = /\b[A-Z]{3}[ABCFGHJLPT][A-Z]\d{4}[A-Z]\b/g;

// Where a number may start: not touching letters, dots, slashes, colons, "@", "+" or "-", so IDs
// (BUG-4155550100), versions, Slack timestamps and URL paths are left alone. A word with a colon
// right before it is fine ("Phone:9876543210").
const START = String.raw`(?:(?<=[A-Za-z]:)|(?<![\w.:/@+-]))`;
// Where a number may end: not touching letters or more digits. A full stop is fine (the end of a
// sentence, a file extension) unless a digit follows it: a Slack timestamp such as
// 1700000000.000100, a decimal or a version.
const END = String.raw`(?![\w@]|\.\d|[ .-]?\d)`;
// A run of 10 to 19 digits, optionally with a leading + and single spaces or dashes between them.
const DIGITS = new RegExp(String.raw`${START}\+?\d(?:[ -]?\d){9,18}${END}`, "g");
// An international number with a part in brackets: +1 (415) 555-0100, +44 (0)20 7946 0958.
const INTL_BRACKETED = new RegExp(String.raw`${START}\+[1-9]\d{0,2}[ -]?\(\d{1,4}\)(?:[ -]?\d){5,12}${END}`, "g");
// A North American number: (415) 555-0100, 415-555-0100, 415.555.0100, +1 415.555.0100 or
// 1 (415) 555-0100. The area code and exchange start with 2 to 9, as real ones do, so an ID such
// as 123-456-7890 is left alone. Its length is fixed, so a number after a space is something else
// ("415-555-0100 24/7").
const NANP = new RegExp(
  String.raw`${START}(?:\+1[ .-]?|1[ -])?(?:\([2-9]\d{2}\)[ -]?[2-9]\d{2}[ .-]|[2-9]\d{2}-[2-9]\d{2}-|[2-9]\d{2}\.[2-9]\d{2}\.)\d{4}(?![\w@]|[.-]?\d)`,
  "g",
);

/** Masks personal details in one piece of text. */
export function redactText(text: string): string {
  return text
    .replace(MAILTO_LINK, MASK.email)
    .replace(TEL_LINK, MASK.phone)
    .replace(EMAIL, MASK.email)
    .replace(PAN, MASK.pan)
    .replace(INTL_BRACKETED, (match) => (isPhoneLength(match) ? MASK.phone : match))
    .replace(NANP, MASK.phone)
    .replace(DIGITS, (match) => classifyDigits(match) ?? match);
}

/** An international number has 8 to 15 digits in all, country code included. */
function isPhoneLength(match: string): boolean {
  const n = match.replace(/\D/g, "").length;
  return n >= 8 && n <= 15;
}

/** What a run of digits is, by length and checksum, or null for an ordinary number. */
function classifyDigits(match: string): string | null {
  const d = match.replace(/\D/g, "");
  if (d.length >= 13 && d.length <= 19 && !isTimestamp(match) && luhnValid(d)) return MASK.card;
  if (d.length === 12 && verhoeffValid(d)) return MASK.aadhaar;
  if (match.startsWith("+") && d.length >= 10 && d.length <= 15) return MASK.phone;
  // Indian mobile numbers: 10 digits from 6 to 9, or with a leading 0 or 91.
  if (/^(?:0|91)?[6-9]\d{9}$/.test(d)) return MASK.phone;
  return null;
}

/**
 * A timestamp written as one unbroken run of digits, common in logs: epoch milliseconds
 * (1700000000123, 13 digits from 1) or a compact date and time (20261204101530, 14 digits from 19
 * or 20). One in ten passes the card checksum by chance, so these are never cards. Card numbers
 * of those lengths start otherwise (Visa's 13 digits start with 4).
 */
function isTimestamp(match: string): boolean {
  return /^1\d{12}$|^(?:19|20)\d{12}$/.test(match);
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

// Keys in a Slack file object (inside a message's `files`) that hold words people chose: the file's
// name and title, and the text previews Slack keeps of snippets and posts.
const FILE_TEXT_KEYS = new Set(["title", "preview", "preview_highlight", "plain_text"]);

/** Masks personal details in every text field of a Slack object (a message, an API result). */
export function redactDeep<T>(value: T): T {
  if (Array.isArray(value)) return value.map((v) => redactDeep(v)) as T;
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (k === "files" && Array.isArray(v)) out[k] = v.map(redactFileFields);
    else out[k] = typeof v === "string" && TEXT_KEYS.has(k) ? redactText(v) : redactDeep(v);
  }
  return out as T;
}

/** One file in a message: its name (keeping the extension), title and previews are masked. */
function redactFileFields(file: unknown): unknown {
  if (!file || typeof file !== "object" || Array.isArray(file)) return redactDeep(file);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(file as Record<string, unknown>)) {
    if (typeof v === "string" && k === "name") out[k] = redactFileName(v);
    else out[k] = typeof v === "string" && FILE_TEXT_KEYS.has(k) ? redactText(v) : redactDeep(v);
  }
  return out;
}

/**
 * Masks a file name and keeps its extension: "jane@acme.com.pdf" becomes "[email].pdf". The
 * pattern alone would read the whole name as one address and drop the ".pdf".
 */
export function redactFileName(name: string): string {
  const masked = redactText(name);
  if (masked === name) return name;
  // An extension has a letter in it, so the end of a number (".0100") never counts as one.
  const ext = /\.(?=[A-Za-z0-9]{0,7}[A-Za-z])[A-Za-z0-9]{1,8}$/.exec(name)?.[0];
  if (!ext || masked.endsWith(ext)) return masked;
  // Only when the extension wasn't part of what was masked ("jane@acme.com" is an address, and its
  // ".com" isn't an extension): masking the name again then finds nothing new.
  const kept = redactText(name.slice(0, -ext.length)) + ext;
  return redactText(kept) === kept ? kept : masked;
}

// File extensions and content types whose contents are text, masked like message text.
const TEXT_EXTENSIONS = new Set(["txt", "text", "md", "markdown", "csv", "tsv", "json", "log", "yaml", "yml", "xml", "html", "htm"]);
const TEXT_TYPES = new Set(["application/json", "application/xml", "application/yaml", "application/x-yaml", "application/x-ndjson"]);

/** What the relay knows about a file when it decides whether its contents are text. */
export interface FileKind {
  /** The file's name, for its extension. */
  name?: string;
  /** Slack's file mode: "snippet" for a code or text snippet. */
  mode?: string;
  /** A content type, from Slack or from the upload request. */
  mimetype?: string;
}

/**
 * Whether a file's contents are text to mask: a Slack snippet, a known text extension (txt, md,
 * csv, tsv, json, log, yaml, xml, html) or a text content type. Images, PDFs and other binary
 * files are not.
 */
export function isTextFile(file: FileKind): boolean {
  if (file.mode === "snippet") return true;
  const ext = /\.([A-Za-z0-9]+)$/.exec(file.name ?? "")?.[1]?.toLowerCase();
  if (ext && TEXT_EXTENSIONS.has(ext)) return true;
  const type = (file.mimetype ?? "").split(";")[0]!.trim().toLowerCase();
  return type.startsWith("text/") || TEXT_TYPES.has(type);
}

/**
 * Masks a text file's contents. Bytes that aren't valid UTF-8 come back as they are (there is no
 * safe way to edit them), and so does a file with nothing to mask, byte for byte.
 */
export function redactFileBody(body: Buffer, mask: (text: string) => string = redactText): Buffer {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(body);
  } catch {
    return body;
  }
  const masked = mask(text);
  return masked === text ? body : Buffer.from(masked, "utf8");
}

/**
 * Masks an upload's contents when they're text, decided by the bytes alone: valid UTF-8 with no NUL
 * byte. Anything else (an image, a PDF, an archive, text in another encoding) comes back as it is.
 * The name and content type a worker sends aren't used: it always sends octet-stream, and a name
 * like `dump` or `x.sql` would otherwise skip masking.
 */
export function redactUploadBody(body: Buffer): Buffer {
  // Going out, tokens and keys are masked too (see src/shared/secrets.ts).
  return body.includes(0) ? body : redactFileBody(body, (text) => redactText(maskSecrets(text)));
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
