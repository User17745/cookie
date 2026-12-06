// Buttons, menus and forms on the bot's messages (docs/RELAY.md, "Widgets").
//
// A worker never sends Slack blocks: it describes a widget from a fixed set (these types), and
// whoever holds the Slack connection (the relay) turns it into
// blocks with `WidgetKit`. Each button carries only a random token. On a click the kit checks the
// token is live and that the person clicking is the widget's owner, opens a form if the button has
// one, and hands the worker a typed event: the action, the worker's own `ref`, and the form's values.
// Nothing in a click is trusted beyond the token lookup.
import { randomUUID } from "node:crypto";

/** What a widget can do. Fixed, so a worker can't make the bot show arbitrary controls. */
export const WIDGET_ACTIONS = [
  "jira_approve",
  "jira_send_back",
  "jira_test",
  "jira_remind",
  "jira_answer",
  "jira_unfollow",
  "jira_move",
  "jira_take",
  // GitHub's PR card and pings (src/github/watcher.ts): the thread commands, and retrying a failed fix.
  "gh_pause",
  "gh_resume",
  "gh_rerun",
  "gh_ready",
  "gh_retry",
  // The ✍️ Answer form for a /cook turn's questions (protocol revision 3; see REVISION.answerForm).
  "gh_answer",
  // The status line of a running request (src/runs/supervisor.ts): the same as replying `stop`.
  "run_stop",
  // A failure message's Retry (src/runs/supervisor.ts): the same as replying `retry`, for that turn only.
  "run_retry",
  // A new team skills release's Install update (src/worker/skills-update.ts; protocol revision 5,
  // see REVISION.skillsButton). Ref `skills:<version>`: only that version is installed.
  "skills_install",
  // A request waiting for its owner (src/runs/supervisor.ts; protocol revision 7, see
  // REVISION.waitButtons): ✍️ Answer opens a form whose values go to the agent, ✅ Done closes it.
  "run_answer",
  "run_done",
  // A follow-up the agent named in its result block: ask the agent to file it (`fu:` ref's last part
  // says where: issue or jira), or dismiss it.
  "run_followup",
  "dismiss",
] as const;
export type WidgetAction = (typeof WIDGET_ACTIONS)[number];

/**
 * Buttons only the relay itself shows (the pairing Confirm / Cancel). Not in WIDGET_ACTIONS, so a
 * worker can't put one on its messages, and a click never reaches a worker: the relay handles it.
 */
export const RELAY_ACTIONS = ["pair_confirm", "pair_cancel"] as const;
export type RelayAction = (typeof RELAY_ACTIONS)[number];
const isRelayAction = (a: string): a is RelayAction => (RELAY_ACTIONS as readonly string[]).includes(a);

/** A form a button opens. Values come back keyed by field id. */
export interface WidgetForm {
  title: string;
  submit: string;
  /** A line above the fields. */
  intro?: string;
  fields: Array<{
    id: string;
    label: string;
    /** Free text (multiline), or one of `choices`. */
    choices?: string[];
    initial?: string;
    optional?: boolean;
  }>;
}

export interface WidgetButton {
  action: WidgetAction;
  label: string;
  /** The worker's own reference (what the button is for); handed back on the click. */
  ref: string;
  style?: "primary" | "danger";
  /** Opens this form first; the event carries its values. */
  form?: WidgetForm;
  /** Asks "are you sure?" before acting. */
  confirm?: { title: string; text: string; yes: string };
}

/** A link button (opens a page; nothing reaches the worker). */
export interface WidgetLink {
  label: string;
  url: string;
}

export interface WidgetMenu {
  action: WidgetAction;
  placeholder: string;
  ref: string;
  options: Array<{ label: string; value: string }>;
  confirm?: { title: string; text: string; yes: string };
}

export interface Widget {
  buttons?: WidgetButton[];
  links?: WidgetLink[];
  menu?: WidgetMenu;
}

/** The Home tab: titled sections of items, each a line of text and its widget. */
export interface HomeSpec {
  title: string;
  sections: Array<{ title: string; empty?: string; items: Array<{ text: string; widget?: Widget }> }>;
  note?: string;
}

/** What reaches the worker when its owner uses a widget. */
export interface WidgetEvent {
  action: WidgetAction;
  ref: string;
  /** The menu choice, or form values by field id. */
  value?: string;
  values?: Record<string, string>;
  /** The message the widget sits on (absent on the Home tab). */
  channel?: string;
  ts?: string;
}

/** What the kit wants done after a click. */
export type ClickOutcome =
  | { kind: "deliver"; owner: string; event: WidgetEvent }
  /** One of the relay's own buttons, clicked by its owner: the relay acts on it itself. */
  | { kind: "relay"; owner: string; action: RelayAction; ref: string }
  | { kind: "form"; view: Record<string, unknown> }
  | { kind: "notice"; text: string };

// Slack's limits (docs.slack.dev, Block Kit reference). Text over a limit is cut, never refused.
export const LIMITS = {
  buttonText: 75,
  buttonValue: 2000,
  url: 3000,
  actionsElements: 25,
  optionText: 75,
  optionValue: 150,
  options: 100,
  placeholder: 150,
  confirmTitle: 100,
  confirmText: 300,
  confirmButton: 30,
  modalTitle: 24,
  modalButton: 24,
  inputLabel: 2000,
  inputValue: 3000,
  sectionText: 3000,
  viewBlocks: 100,
  privateMetadata: 3000,
} as const;

/** Live tokens are dropped after this long; an older click says the button has expired. */
export const TOKEN_TTL_MS = 14 * 24 * 3600_000;
const MAX_TOKENS = 20_000;
const MAX_FIELDS = 10;
const REF = /^[\w.:@/-]{1,200}$/;
const URL_OK = /^https:\/\/[^\s<>|]+$/;
/** Bolt action ids: one pattern routes them all. */
export const WIDGET_ACTION_ID = /^w:(button|menu|link):\d+$/;
export const WIDGET_VIEW = "widget_form";

const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const plain = (text: string, n: number) => ({ type: "plain_text", text: cut(text.replace(/\s+/g, " ").trim() || " ", n), emoji: true });

export interface Token {
  owner: string;
  action: WidgetAction | RelayAction;
  ref: string;
  form?: WidgetForm;
  /** Menu option values, so a forged value can't be sent. */
  values?: string[];
  at: number;
  /** Its message was shown again with new tokens since; it only lives on in a form left open. */
  old?: boolean;
}

/**
 * Checks a widget a worker sent (anything it sends is untrusted) and returns it cleaned, or throws.
 * `mask` runs over every piece of text shown, and every link's URL, as the relay masks message text.
 */
export function cleanWidget(raw: unknown, mask: (s: string) => string = (s) => s): Widget {
  if (!raw || typeof raw !== "object") throw new Error("invalid widget");
  const w = raw as Record<string, unknown>;
  const text = (v: unknown, n: number) => (typeof v === "string" && v.trim() ? cut(mask(v), n) : null);
  const action = (v: unknown) => {
    if (typeof v !== "string" || !(WIDGET_ACTIONS as readonly string[]).includes(v)) throw new Error("invalid widget action");
    return v as WidgetAction;
  };
  const ref = (v: unknown) => {
    if (typeof v !== "string" || !REF.test(v)) throw new Error("invalid widget ref");
    return v;
  };
  const confirm = (v: unknown) => {
    if (!v || typeof v !== "object") return undefined;
    const c = v as Record<string, unknown>;
    const title = text(c.title, LIMITS.confirmTitle);
    const body = text(c.text, LIMITS.confirmText);
    const yes = text(c.yes, LIMITS.confirmButton);
    return title && body && yes ? { title, text: body, yes } : undefined;
  };
  const form = (v: unknown): WidgetForm | undefined => {
    if (!v || typeof v !== "object") return undefined;
    const f = v as Record<string, unknown>;
    const fields = (Array.isArray(f.fields) ? f.fields : [])
      .slice(0, MAX_FIELDS)
      .map((x, i) => {
        const o = (x ?? {}) as Record<string, unknown>;
        const label = text(o.label, LIMITS.inputLabel);
        if (!label) return null;
        const choices = Array.isArray(o.choices)
          ? o.choices
              .map((c) => text(c, LIMITS.optionText))
              .filter((c): c is string => !!c)
              .slice(0, LIMITS.options)
          : [];
        return {
          id: typeof o.id === "string" && /^\w{1,40}$/.test(o.id) ? o.id : `f${i}`,
          label,
          ...(choices.length ? { choices } : {}),
          ...(text(o.initial, LIMITS.inputValue) ? { initial: text(o.initial, LIMITS.inputValue)! } : {}),
          ...(o.optional === true ? { optional: true } : {}),
        };
      })
      .filter((x): x is NonNullable<typeof x> => !!x);
    if (!fields.length) throw new Error("invalid widget form");
    return {
      title: text(f.title, LIMITS.modalTitle) ?? "Reply",
      submit: text(f.submit, LIMITS.modalButton) ?? "Send",
      ...(text(f.intro, LIMITS.sectionText) ? { intro: text(f.intro, LIMITS.sectionText)! } : {}),
      fields,
    };
  };
  const buttons = (Array.isArray(w.buttons) ? w.buttons : []).slice(0, 10).map((b) => {
    const o = (b ?? {}) as Record<string, unknown>;
    return {
      action: action(o.action),
      label: text(o.label, LIMITS.buttonText) ?? "OK",
      ref: ref(o.ref),
      ...(o.style === "primary" || o.style === "danger" ? { style: o.style } : {}),
      ...(form(o.form) ? { form: form(o.form) } : {}),
      ...(confirm(o.confirm) ? { confirm: confirm(o.confirm) } : {}),
    } as WidgetButton;
  });
  const links = (Array.isArray(w.links) ? w.links : [])
    .slice(0, 5)
    .map((l) => {
      const o = (l ?? {}) as Record<string, unknown>;
      // Masked like message text (an address or token in a query string goes too), then checked.
      const masked = typeof o.url === "string" ? mask(o.url) : "";
      const url = URL_OK.test(masked) && masked.length <= LIMITS.url ? masked : null;
      return url ? { label: text(o.label, LIMITS.buttonText) ?? "Open", url } : null;
    })
    .filter((l): l is WidgetLink => !!l);
  let menu: WidgetMenu | undefined;
  if (w.menu && typeof w.menu === "object") {
    const m = w.menu as Record<string, unknown>;
    const options = (Array.isArray(m.options) ? m.options : [])
      .map((x) => {
        const o = (x ?? {}) as Record<string, unknown>;
        const label = text(o.label, LIMITS.optionText);
        const value = typeof o.value === "string" && o.value.length <= LIMITS.optionValue && o.value.trim() ? o.value : null;
        return label && value ? { label, value } : null;
      })
      .filter((o): o is { label: string; value: string } => !!o)
      .slice(0, LIMITS.options);
    if (options.length)
      menu = {
        action: action(m.action),
        placeholder: text(m.placeholder, LIMITS.placeholder) ?? "Choose…",
        ref: ref(m.ref),
        options,
        ...(confirm(m.confirm) ? { confirm: confirm(m.confirm) } : {}),
      };
  }
  return { ...(buttons.length ? { buttons } : {}), ...(links.length ? { links } : {}), ...(menu ? { menu } : {}) };
}

/** Same as cleanWidget for a Home tab spec. */
export function cleanHome(raw: unknown, mask: (s: string) => string = (s) => s): HomeSpec {
  if (!raw || typeof raw !== "object") throw new Error("invalid home");
  const h = raw as Record<string, unknown>;
  const text = (v: unknown, n: number) => (typeof v === "string" && v.trim() ? cut(mask(v), n) : "");
  const sections = (Array.isArray(h.sections) ? h.sections : []).slice(0, 6).map((s) => {
    const o = (s ?? {}) as Record<string, unknown>;
    return {
      title: text(o.title, 150),
      ...(text(o.empty, 300) ? { empty: text(o.empty, 300) } : {}),
      items: (Array.isArray(o.items) ? o.items : []).slice(0, 12).map((it) => {
        const i = (it ?? {}) as Record<string, unknown>;
        return { text: text(i.text, LIMITS.sectionText) || " ", ...(i.widget ? { widget: cleanWidget(i.widget, mask) } : {}) };
      }),
    };
  });
  return { title: text(h.title, 150) || "Home", sections, ...(text(h.note, 1000) ? { note: text(h.note, 1000) } : {}) };
}

/**
 * Where a kit keeps its tokens so buttons outlive a restart (the relay's database: see RelayDb's
 * widget_tokens). The kit still holds them in memory and writes through to the store.
 */
export interface TokenStore {
  /** Every token minted at or after `since`. */
  load(since: number): Iterable<[string, Token]>;
  save(id: string, t: Token): void;
  drop(ids: string[]): void;
}

/**
 * Turns widgets into Slack blocks and clicks back into events. One per Slack connection (the relay).
 * With a `store`, its tokens survive a restart, so a button keeps working until TOKEN_TTL_MS (or
 * until its owner is revoked or unpaired, which empties the store of theirs). Without one, a
 * restart forgets them, and a typed reply (`approve`, `pause`…) still works.
 */
export class WidgetKit {
  readonly #tokens = new Map<string, Token>();
  /** The tokens of each message's (or Home tab's) current render, by where it is (see `shown`). */
  readonly #shown = new Map<string, string[]>();
  readonly #now: () => number;
  readonly #store: TokenStore | undefined;

  constructor(now: () => number = Date.now, store?: TokenStore) {
    this.#now = now;
    this.#store = store;
    if (store) for (const [id, t] of store.load(now() - TOKEN_TTL_MS)) this.#tokens.set(id, t);
  }

  /** Forgets every token of this owner (they were revoked or unpaired): their buttons stop working. */
  forgetOwner(owner: string): void {
    this.#forget([...this.#tokens].filter(([, t]) => t.owner === owner).map(([id]) => id));
  }

  /** Forgets these tokens, here and in the store. */
  #forget(ids: string[]): void {
    for (const id of ids) this.#tokens.delete(id);
    if (ids.length) this.#store?.drop(ids);
  }

  #token(t: Omit<Token, "at">): string {
    if (this.#tokens.size >= MAX_TOKENS) this.sweep(true);
    const id = randomUUID();
    const token = { ...t, at: this.#now() };
    this.#tokens.set(id, token);
    this.#store?.save(id, token);
    return id;
  }

  /**
   * Slack now shows `blocks` at `where` (`channel:ts`, or the Home tab), replacing what was there.
   * The previous render's tokens stay live (a form opened from it can still be sent), but they're
   * the first to go when the map is full, before any token still on screen.
   */
  shown(where: string, blocks: unknown[]): void {
    const ids = tokenIds(blocks);
    const live = new Set(ids);
    for (const id of this.#shown.get(where) ?? []) {
      const t = this.#tokens.get(id);
      if (t && !live.has(id)) t.old = true;
    }
    if (ids.length) this.#shown.set(where, ids);
    else this.#shown.delete(where);
  }

  /**
   * Forgets expired tokens. `force` (the map is full) first drops tokens from older renders; only if
   * that frees too little does it drop the oldest tokens, down to half the map.
   */
  sweep(force = false): void {
    const now = this.#now();
    this.#forget([...this.#tokens].filter(([, t]) => now - t.at > TOKEN_TTL_MS).map(([id]) => id));
    for (const [where, ids] of this.#shown) {
      const kept = ids.filter((id) => this.#tokens.has(id));
      if (kept.length) this.#shown.set(where, kept);
      else this.#shown.delete(where);
    }
    if (!force || this.#tokens.size < MAX_TOKENS) return;
    this.#forget([...this.#tokens].filter(([, t]) => t.old).map(([id]) => id));
    // Freeing a quarter keeps sweeps rare; otherwise make room as before, oldest first.
    if (this.#tokens.size > (MAX_TOKENS * 3) / 4) this.#forget([...this.#tokens.keys()].slice(0, this.#tokens.size - MAX_TOKENS / 2));
  }

  /** An actions block for this owner's widget (empty when there's nothing to show). */
  blocks(owner: string, w: Widget): unknown[] {
    const elements: unknown[] = [];
    let n = 0;
    for (const b of w.buttons ?? []) {
      const value = this.#token({ owner, action: b.action, ref: b.ref, form: b.form });
      elements.push({
        type: "button",
        action_id: `w:button:${n++}`,
        text: plain(b.label, LIMITS.buttonText),
        value,
        ...(b.style ? { style: b.style } : {}),
        ...(b.confirm ? { confirm: confirmObject(b.confirm) } : {}),
      });
    }
    if (w.menu?.options.length) {
      const value = this.#token({ owner, action: w.menu.action, ref: w.menu.ref, values: w.menu.options.map((o) => o.value) });
      elements.push({
        type: "static_select",
        action_id: `w:menu:${n++}`,
        placeholder: plain(w.menu.placeholder, LIMITS.placeholder),
        // The token rides in each option's value; Slack sends back the chosen one.
        options: w.menu.options.map((o, i) => ({ text: plain(o.label, LIMITS.optionText), value: `${value}|${i}` })),
        ...(w.menu.confirm ? { confirm: confirmObject(w.menu.confirm) } : {}),
      });
    }
    for (const l of w.links ?? []) elements.push({ type: "button", action_id: `w:link:${n++}`, text: plain(l.label, LIMITS.buttonText), url: l.url });
    return elements.length ? [{ type: "actions", elements: elements.slice(0, LIMITS.actionsElements) }] : [];
  }

  /**
   * An actions block of the relay's own buttons (RELAY_ACTIONS), usable only by `owner`. Same
   * tokens and routing as a worker's buttons; a click comes back from `click` as `kind: "relay"`.
   */
  relayButtons(owner: string, buttons: Array<{ action: RelayAction; label: string; ref: string; style?: "primary" | "danger" }>): unknown[] {
    const elements = buttons.map((b, n) => ({
      type: "button",
      action_id: `w:button:${n}`,
      text: plain(b.label, LIMITS.buttonText),
      value: this.#token({ owner, action: b.action, ref: b.ref }),
      ...(b.style ? { style: b.style } : {}),
    }));
    return elements.length ? [{ type: "actions", elements }] : [];
  }

  /**
   * A click on a widget button or menu. `value` is the element's value (a button's token, or a menu
   * option's `token|index`); link buttons have none and need nothing done.
   */
  click(c: { actionId: string; value?: string; userId: string; channel?: string; ts?: string }): ClickOutcome | null {
    if (/^w:link:/.test(c.actionId) || !c.value) return null;
    const [id, index] = c.value.split("|");
    const t = this.#live(id!);
    if (typeof t === "string") return { kind: "notice", text: t };
    if (t.owner !== c.userId) return { kind: "notice", text: WIDGET_NOT_YOURS };
    const action = t.action;
    if (isRelayAction(action)) return { kind: "relay", owner: t.owner, action, ref: t.ref };
    const where = { ...(c.channel ? { channel: c.channel } : {}), ...(c.ts ? { ts: c.ts } : {}) };
    if (t.values) {
      const value = t.values[Number(index)];
      if (value === undefined) return { kind: "notice", text: WIDGET_EXPIRED };
      return { kind: "deliver", owner: t.owner, event: { action, ref: t.ref, value, ...where } };
    }
    if (t.form) return { kind: "form", view: this.#formView(id!, t.form, where) };
    return { kind: "deliver", owner: t.owner, event: { action, ref: t.ref, ...where } };
  }

  /** A widget form was submitted. Returns the event to deliver, or field errors to show. */
  submit(s: {
    privateMetadata: string;
    userId: string;
    state: Record<string, Record<string, { value?: string | null; selected_option?: { value?: string } | null }>>;
  }): { kind: "deliver"; owner: string; event: WidgetEvent } | { kind: "errors"; errors: Record<string, string> } {
    let meta: { id?: string; channel?: string; ts?: string } = {};
    try {
      meta = JSON.parse(s.privateMetadata) as typeof meta;
    } catch {
      // fall through: an unknown form
    }
    const t = this.#live(String(meta.id ?? ""));
    // Errors show on a field of the form that was open.
    const first = Object.keys(s.state)[0] ?? "f0";
    if (typeof t === "string") return { kind: "errors", errors: { [first]: t } };
    const action = t.action;
    // The relay's own buttons never open a form.
    if (t.owner !== s.userId || !t.form || isRelayAction(action)) return { kind: "errors", errors: { [first]: WIDGET_NOT_YOURS } };
    const values: Record<string, string> = {};
    for (const f of t.form.fields) {
      const cell = s.state[f.id]?.v;
      const v = f.choices ? (f.choices[Number(cell?.selected_option?.value)] ?? "") : (cell?.value ?? "");
      if (v.trim()) values[f.id] = v.slice(0, LIMITS.inputValue);
    }
    // The token stays live: if delivery fails the owner can send the form again, and the worker
    // refuses a second sign-off or answer for the same round itself.
    return {
      kind: "deliver",
      owner: t.owner,
      event: { action, ref: t.ref, values, ...(meta.channel ? { channel: meta.channel } : {}), ...(meta.ts ? { ts: meta.ts } : {}) },
    };
  }

  /** The Home tab view. */
  homeView(owner: string, h: HomeSpec): Record<string, unknown> {
    const blocks: unknown[] = [{ type: "header", text: plain(h.title, 150) }];
    for (const s of h.sections) {
      if (blocks.length > LIMITS.viewBlocks - 6) break;
      blocks.push({ type: "divider" }, { type: "section", text: { type: "mrkdwn", text: `*${cut(s.title, 150)}*` } });
      if (!s.items.length && s.empty) blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: cut(s.empty, 300) }] });
      for (const it of s.items) {
        if (blocks.length > LIMITS.viewBlocks - 3) break;
        blocks.push({ type: "section", text: { type: "mrkdwn", text: cut(it.text, LIMITS.sectionText) } });
        if (it.widget) blocks.push(...this.blocks(owner, it.widget));
      }
    }
    if (h.note) blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: cut(h.note, 1000) }] });
    return { type: "home", blocks: blocks.slice(0, LIMITS.viewBlocks) };
  }

  #live(id: string): Token | string {
    const t = this.#tokens.get(id);
    if (!t || this.#now() - t.at > TOKEN_TTL_MS) return WIDGET_EXPIRED;
    return t;
  }

  #formView(id: string, f: WidgetForm, where: { channel?: string; ts?: string }): Record<string, unknown> {
    return {
      type: "modal",
      callback_id: WIDGET_VIEW,
      // Only the token and where the message is: never anything typed.
      private_metadata: JSON.stringify({ id, ...where }).slice(0, LIMITS.privateMetadata),
      title: plain(f.title, LIMITS.modalTitle),
      submit: plain(f.submit, LIMITS.modalButton),
      close: plain("Cancel", LIMITS.modalButton),
      blocks: [
        ...(f.intro ? [{ type: "section", text: { type: "mrkdwn", text: cut(f.intro, LIMITS.sectionText) } }] : []),
        ...f.fields.map((x) => ({
          type: "input",
          block_id: x.id,
          optional: !!x.optional,
          label: plain(x.label, LIMITS.inputLabel),
          element: x.choices
            ? {
                type: "static_select",
                action_id: "v",
                placeholder: plain("Choose…", LIMITS.placeholder),
                options: x.choices.map((c, i) => ({ text: plain(c, LIMITS.optionText), value: String(i) })),
              }
            : { type: "plain_text_input", action_id: "v", multiline: true, max_length: LIMITS.inputValue, ...(x.initial ? { initial_value: x.initial } : {}) },
        })),
      ].slice(0, LIMITS.viewBlocks),
    };
  }
}

/** The tokens in rendered blocks: each button's value, and each menu's (`token|index` options). */
function tokenIds(blocks: unknown[]): string[] {
  const ids: string[] = [];
  for (const b of blocks as Array<{ type?: string; elements?: Array<{ value?: string; options?: Array<{ value?: string }> }> }>) {
    if (b?.type !== "actions") continue;
    for (const e of b.elements ?? []) {
      const v = e.value ?? e.options?.[0]?.value;
      if (v) ids.push(v.split("|")[0]!);
    }
  }
  return ids;
}

function confirmObject(c: { title: string; text: string; yes: string }) {
  return {
    title: plain(c.title, LIMITS.confirmTitle),
    text: plain(c.text, LIMITS.confirmText),
    confirm: plain(c.yes, LIMITS.confirmButton),
    deny: plain("Cancel", LIMITS.confirmButton),
  };
}

/**
 * The ✍️ Answer form for one round of the agent's questions, shared by Jira and GitHub: a field per
 * question (a pick list when the agent gave `options` for it), plus "Anything else". Only an answer
 * sent with this form is copied to the ticket, issue or PR; a plain Slack reply stays in Slack.
 * `action` says whose form it is, `ref` names the round, `intro` says where the answer goes.
 */
export function answerWidget(
  action: "jira_answer" | "gh_answer" | "run_answer",
  ref: string,
  intro: string,
  questions: string[],
  options: string[][] = [],
): Widget {
  const qs = questions.length ? questions.slice(0, 9) : ["Your answer"];
  return {
    buttons: [
      {
        action,
        label: "Answer",
        ref,
        style: "primary",
        form: {
          title: "Answer",
          submit: "Send answer",
          intro,
          fields: [
            ...qs.map((q, i) => ({ id: `q${i}`, label: q, ...(options[i]?.length ? { choices: options[i] } : {}) })),
            ...(questions.length ? [{ id: "more", label: "Anything else (optional)", optional: true }] : []),
          ],
        },
      },
    ],
  };
}

/** The answer form's values as one answer, question by question, the way it's copied to the other side. */
export function answerText(questions: string[], values: Record<string, string>): string {
  const parts = (questions.length ? questions.slice(0, 9) : [""]).map((q, i) => {
    const a = values[`q${i}`]?.trim();
    if (!a) return null;
    return q ? `${q}\n→ ${a}` : a;
  });
  const more = values.more?.trim();
  return [...parts.filter((p): p is string => !!p), ...(more ? [more] : [])].join("\n\n");
}

/**
 * Jira ticket keys linked in a message (`https://<site>/browse/KEY-1`), for the projects a worker
 * watches. Only links: a bare "BUG-1" in chat is too common to prompt about.
 */
export function linkedTickets(text: string, site: string, projects: string[]): string[] {
  const host = site
    .replace(/^https?:\/\//, "")
    .replace(/\/.*$/, "")
    .toLowerCase();
  const keys = new Set<string>();
  for (const m of text.matchAll(/https?:\/\/([\w.-]+)\/browse\/([A-Z][A-Z0-9_]+-\d+)/g)) {
    if (m[1]!.toLowerCase() === host && projects.includes(m[2]!.split("-")[0]!)) keys.add(m[2]!);
  }
  return [...keys];
}

/**
 * An old button's click. It's said for every kind of card, so it names no card's own words: a
 * button stops working after TOKEN_TTL_MS, or when its owner is unpaired or revoked.
 */
export const WIDGET_EXPIRED = "This button no longer works: it's over 14 days old. Reply in the thread instead and say what you wanted.";
export const WIDGET_NOT_YOURS = "This button is for the person whose agent posted it.";
export const WIDGET_OFFLINE = "Your agent's machine is offline, so nothing happened. Try again once it's back.";

/**
 * Checks rendered blocks against Slack's limits (for tests: every block the kit makes must pass).
 * Returns the problems found.
 */
export function blockProblems(blocks: unknown, path = "blocks"): string[] {
  const out: string[] = [];
  const walk = (v: unknown, p: string, parent?: Record<string, unknown>) => {
    if (Array.isArray(v)) return v.forEach((x, i) => walk(x, `${p}[${i}]`, parent));
    if (!v || typeof v !== "object") return;
    const o = v as Record<string, unknown>;
    const len = (x: unknown) => (typeof x === "object" && x && typeof (x as { text?: unknown }).text === "string" ? (x as { text: string }).text.length : 0);
    if (o.type === "actions" && Array.isArray(o.elements) && o.elements.length > LIMITS.actionsElements) out.push(`${p}: too many elements`);
    if (o.type === "button") {
      if (len(o.text) > LIMITS.buttonText) out.push(`${p}: button text`);
      if (typeof o.value === "string" && o.value.length > LIMITS.buttonValue) out.push(`${p}: button value`);
    }
    if (o.type === "static_select" && Array.isArray(o.options)) {
      if (o.options.length > LIMITS.options) out.push(`${p}: too many options`);
      for (const opt of o.options as Array<Record<string, unknown>>) {
        if (len(opt.text) > LIMITS.optionText) out.push(`${p}: option text`);
        if (typeof opt.value === "string" && opt.value.length > LIMITS.optionValue) out.push(`${p}: option value`);
      }
    }
    if (o.type === "modal") {
      if (len(o.title) > LIMITS.modalTitle || len(o.submit) > LIMITS.modalButton || len(o.close) > LIMITS.modalButton) out.push(`${p}: modal title/buttons`);
      if (typeof o.private_metadata === "string" && o.private_metadata.length > LIMITS.privateMetadata) out.push(`${p}: private_metadata`);
    }
    if ((o.type === "modal" || o.type === "home") && Array.isArray(o.blocks) && o.blocks.length > LIMITS.viewBlocks) out.push(`${p}: too many blocks`);
    if (o.type === "section" && len(o.text) > LIMITS.sectionText) out.push(`${p}: section text`);
    if (o.confirm && typeof o.confirm === "object") {
      const c = o.confirm as Record<string, unknown>;
      if (len(c.title) > LIMITS.confirmTitle || len(c.text) > LIMITS.confirmText || len(c.confirm) > LIMITS.confirmButton || len(c.deny) > LIMITS.confirmButton)
        out.push(`${p}: confirm`);
    }
    for (const [k, x] of Object.entries(o)) if (x && typeof x === "object") walk(x, `${p}.${k}`, o);
  };
  walk(blocks, path);
  return out;
}
