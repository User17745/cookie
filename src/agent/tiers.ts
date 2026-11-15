// Model tiers: route each request to the smallest model that can do it well.
//
//   chat     small talk, greetings, acknowledgements       small model, low reasoning
//   answer   questions answered from context and knowledge  small model, medium/high reasoning
//   agentic  tool use and investigation, but no code changes mid-size model, medium/high reasoning
//   code     changes that end in a pull request             big model, medium/high reasoning
//
// A cheap keyword classifier picks the starting tier (no model call, no latency). When it guesses
// too low, the agent replies with status "escalate" and Cookie restarts the work one tier up, so
// mistakes cost one quick turn rather than a wrong answer.

export const TIERS = ["chat", "answer", "agentic", "code"] as const;
export type Tier = (typeof TIERS)[number];

export interface TierModel {
  provider: string;
  model: string;
  /** Desired reasoning level. Not applied yet: T3's CLI has no reasoning flag, so each model's
   * default is used (Haiku 5.5 medium, Sonnet 5.5 high, Opus 5.5 medium). Never "max". */
  effort?: "low" | "medium" | "high";
}

export const DEFAULT_TIER_MODELS: Record<Tier, TierModel> = {
  chat: { provider: "claudeAgent", model: "claude-haiku-5-5", effort: "low" },
  answer: { provider: "claudeAgent", model: "claude-haiku-5-5", effort: "medium" },
  agentic: { provider: "claudeAgent", model: "claude-sonnet-5-5", effort: "high" },
  code: { provider: "claudeAgent", model: "claude-opus-5-5", effort: "high" },
};

export const TIER_DESCRIPTIONS: Record<Tier, string> = {
  chat: "small talk and quick acknowledgements",
  answer: "questions you can answer from the conversation, the workspace docs and your knowledge, with at most a quick file lookup",
  agentic: "investigations and tool work (reading code, running CLIs, data queries, Jira/Notion/GitHub lookups), but no code changes",
  code: "code changes: quick drafts with screenshots, then a tested pull request when asked",
};

export function tierRank(t: Tier): number {
  return TIERS.indexOf(t);
}

export function higherTier(a: Tier, b: Tier): Tier {
  return tierRank(a) >= tierRank(b) ? a : b;
}

export function isTier(v: unknown): v is Tier {
  return typeof v === "string" && (TIERS as readonly string[]).includes(v);
}

/** Parses "provider/model" or "provider/model/effort" (e.g. "codex/gpt-6-luna/low"). */
export function parseTierModel(raw: string): TierModel {
  const [provider, model, effort] = raw.split("/").map((s) => s.trim());
  if (!provider || !model) throw new Error(`Tier model must look like "provider/model[/effort]", got "${raw}"`);
  if (effort && !["low", "medium", "high"].includes(effort)) {
    throw new Error(`Tier effort must be low, medium or high (no max), got "${effort}" in "${raw}"`);
  }
  return { provider, model, effort: effort as TierModel["effort"] };
}

const CODE_EXPLICIT = /\b((open|raise|create|make|send)\s+(a\s+|the\s+)?(pr|pull request)|commit|deploy|ship it)\b/i;
const CHANGE_VERB =
  /\b(change|changing|update|updating|replace|fix|fixing|add|adding|remove|delete|rename|implement|move|resize|redesign|refactor|tweak|swap|make|bump|revert|hide|show)\b/i;
const CODE_NOUN =
  /\b(page|pages|button|cta|banner|hero|tag ?line|copy|text|title|heading|header|footer|form|font|colou?r|image|logo|icon|layout|section|component|style|css|link|menu|modal|popup|endpoint|api|bug|test|code|branch|site|website|screen|spacing|margin|padding|label|field|placeholder)\b/i;
const AGENTIC =
  /\b(how many|count|number of|stats?|metrics?|funnel|report|analy[sz]e|analysis|investigate|debug|logs?|sentry|new ?relic|query|queries|data|users?|sign ?ups?|conversions?|trend|compare|look into|dig into|search|summari[sz]e|jira|tickets?|notion|status of|what changed|which (file|files|component|repo)|where (is|are|does|do)|what'?s on|what is on|how does|controls?|errors?)\b/i;
const CHAT =
  /^\W*(hi|hey|hello|yo|sup|hiya|howdy|ok(ay)?|k|thanks?|thank you|thx|ty|cool|nice|great|awesome|perfect|got it|noted|good (morning|afternoon|evening|night)|gm|gn|there\??|you there\??|ping|lol|haha|bye|cheers|yes|no|yep|nope|sure)\b/i;
const NICKNAME = /\b(cookieo|cookio|cookie|cook)\b/gi;

/** Picks the starting tier for a request from its text. */
export function classifyTier(text: string, hasAttachments = false): Tier {
  return classifyTierWithReason(text, hasAttachments).tier;
}

/** The starting tier plus a short reason, recorded with each turn's metrics. */
export function classifyTierWithReason(text: string, hasAttachments = false): { tier: Tier; reason: string } {
  const t = text.replace(/<@[A-Z0-9]+>/g, " ").replace(NICKNAME, " ").replace(/\s+/g, " ").trim();
  const match = (re: RegExp) => t.match(re)?.[0]?.toLowerCase();
  const explicit = match(CODE_EXPLICIT);
  if (explicit) return { tier: "code", reason: `classifier: "${explicit}"` };
  const verb = match(CHANGE_VERB);
  const noun = match(CODE_NOUN);
  if (verb && noun) return { tier: "code", reason: `classifier: change "${verb}" + "${noun}"` };
  const agentic = match(AGENTIC);
  if (agentic) return { tier: "agentic", reason: `classifier: "${agentic}"` };
  // Screenshots and files usually come with feedback that needs looking into.
  if (hasAttachments) return { tier: "agentic", reason: "classifier: has attachments" };
  const words = t.split(" ").filter(Boolean).length;
  if (words === 0 || (words <= 6 && CHAT.test(t))) return { tier: "chat", reason: "classifier: short small talk" };
  return { tier: "answer", reason: "classifier: default question" };
}
