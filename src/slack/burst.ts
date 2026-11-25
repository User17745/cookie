/**
 * Collects messages that arrive in quick succession under one key and flushes them together
 * once the sender has been quiet long enough. Slack users often split one request over several
 * short messages; this turns them back into one request.
 *
 * Slack does not tell bots when a user is typing, so the quiet window adapts to how the latest
 * message ends instead (see `quietWindowFor`).
 */
export class BurstCollector<T> {
  readonly #quietMs: (item: T) => number;
  readonly #onFlush: (key: string, items: T[]) => void;
  readonly #open = new Map<string, { items: T[]; timer: NodeJS.Timeout }>();

  constructor(quietMs: number | ((item: T) => number), onFlush: (key: string, items: T[]) => void) {
    this.#quietMs = typeof quietMs === "number" ? () => quietMs : quietMs;
    this.#onFlush = onFlush;
  }

  /** Adds an item and restarts the key's quiet timer. Returns the number of items now collected. */
  add(key: string, item: T): number {
    const existing = this.#open.get(key);
    if (existing) clearTimeout(existing.timer);
    const items = existing ? [...existing.items, item] : [item];
    const wait = this.#quietMs(item);
    const timer = setTimeout(() => this.flush(key), Math.max(0, wait));
    this.#open.set(key, { items, timer });
    return items.length;
  }

  has(key: string): boolean {
    return this.#open.has(key);
  }

  flush(key: string): void {
    const entry = this.#open.get(key);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.#open.delete(key);
    this.#onFlush(key, entry.items);
  }

  flushAll(): void {
    for (const key of [...this.#open.keys()]) this.flush(key);
  }

  /** Drops a key's items without flushing them. */
  discard(key: string): void {
    const entry = this.#open.get(key);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.#open.delete(key);
  }

  discardAll(): void {
    for (const key of [...this.#open.keys()]) this.discard(key);
  }
}

const GO = /^\W*(go|go ahead|that'?s it|that'?s all|done|ship it)\W*$/i;
const UNFINISHED = /([:,;]|\.\.\.|…|\b(and|or|also|plus|then|but)|^\s*[-*•]\s*)$/i;
const FINISHED = /[.?!)]$/;

/** How long to wait for more messages after `text`, given the default window. */
export function quietWindowFor(text: string, defaultMs: number): number {
  const t = text.trim();
  if (GO.test(t)) return 0;
  if (UNFINISHED.test(t)) return defaultMs * 2;
  if (FINISHED.test(t)) return Math.round(defaultMs / 2);
  return defaultMs;
}
