import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { hashKey, RelayDb } from "../src/relay/db.ts";
import { type PolicyContext, type ReadGrant, vetCall } from "../src/relay/policy.ts";

const PERSON = "U0PERSON1";
const CHAN = "C0CHANNEL1";
const THREAD = "1700000000.000100";

describe("pairing is one transaction", () => {
  let file: string;
  let db: RelayDb;
  // A second connection to the same file: it adds the failing trigger and looks at the rows directly.
  let raw: DatabaseSync;

  beforeEach(() => {
    file = path.join(mkdtempSync(path.join(os.tmpdir(), "relay-pair-")), "relay.db");
    db = new RelayDb(file);
    raw = new DatabaseSync(file);
    db.allow(PERSON, "admin");
    // The person already has a machine paired.
    expect(db.redeem(db.createCode(hashKey("old key")).code, PERSON).ok).toBe(true);
  });

  afterEach(() => {
    raw.close();
    db.close();
  });

  /** Makes every new key fail to save, as a crash between dropping the old key and adding the new one would. */
  const breakInserts = () => raw.exec(`CREATE TRIGGER no_keys BEFORE INSERT ON keys BEGIN SELECT RAISE(ABORT, 'boom'); END;`);
  const fixInserts = () => raw.exec(`DROP TRIGGER no_keys`);
  const keyOf = (user: string) => (raw.prepare(`SELECT keyHash FROM keys WHERE user = ?`).get(user) as { keyHash: string } | undefined)?.keyHash;

  it("a code pairs and replaces the old key", () => {
    const { code } = db.createCode(hashKey("new key"));
    expect(db.redeem(code, PERSON)).toMatchObject({ ok: true, keyHash: hashKey("new key"), replaced: true });
    expect(keyOf(PERSON)).toBe(hashKey("new key"));
    expect(db.peekCode(code)).toEqual({ ok: false, reason: "used" });
  });

  it("a code that fails to pair is still usable, and the old key stays", () => {
    const { code } = db.createCode(hashKey("new key"));
    const { token } = db.createInvite(PERSON, "admin");
    breakInserts();
    expect(() => db.redeem(code, PERSON)).toThrow("boom");
    // Before: the code was burned and the old key deleted, so the person had no key at all.
    expect(keyOf(PERSON)).toBe(hashKey("old key"));
    expect(db.peekCode(code).ok).toBe(true);
    expect(raw.prepare(`SELECT used FROM invites WHERE tokenHash = ?`).get(hashKey(token))).toEqual({ used: 0 });
    fixInserts();
    // Nothing was left half done (or a transaction left open): the same code now works.
    expect(db.redeem(code, PERSON)).toMatchObject({ ok: true, replaced: true });
    expect(keyOf(PERSON)).toBe(hashKey("new key"));
  });

  it("an invite pairs and replaces the old key", () => {
    const { token } = db.createInvite(PERSON, "admin");
    expect(db.redeemInvite(token, hashKey("new key"))).toEqual({ ok: true, user: PERSON, actor: "admin", replaced: true });
    expect(keyOf(PERSON)).toBe(hashKey("new key"));
    expect(db.redeemInvite(token, hashKey("new key"))).toEqual({ ok: false, reason: "used" });
  });

  it("an invite that fails to pair is still usable, and the old key and other invites stay", () => {
    const { token } = db.createInvite(PERSON, "admin");
    const other = db.createInvite(PERSON, "admin");
    breakInserts();
    expect(() => db.redeemInvite(token, hashKey("new key"))).toThrow("boom");
    expect(keyOf(PERSON)).toBe(hashKey("old key"));
    expect(raw.prepare(`SELECT used FROM invites WHERE tokenHash = ?`).get(hashKey(token))).toEqual({ used: 0 });
    expect(raw.prepare(`SELECT used FROM invites WHERE tokenHash = ?`).get(hashKey(other.token))).toEqual({ used: 0 });
    fixInserts();
    expect(db.redeemInvite(token, hashKey("new key"))).toMatchObject({ ok: true, user: PERSON, replaced: true });
    expect(keyOf(PERSON)).toBe(hashKey("new key"));
  });

  it("an error that rolls SQLite back itself reaches the caller, not a ROLLBACK error", () => {
    const { code } = db.createCode(hashKey("new key"));
    raw.exec(`CREATE TRIGGER no_keys BEFORE INSERT ON keys BEGIN SELECT RAISE(ROLLBACK, 'boom'); END;`);
    expect(() => db.redeem(code, PERSON)).toThrow("boom");
    expect(keyOf(PERSON)).toBe(hashKey("old key"));
  });

  /**
   * Stands in for `revoke` run from the command line (another process) at the worst moment: right
   * after one of pairing's checks. Returns what that revoke ran into: undefined when it went
   * through, else its error message.
   */
  const revokeFromElsewhere = (): string | undefined => {
    try {
      raw.exec(`BEGIN`);
      raw.exec(`DELETE FROM allowed WHERE user = '${PERSON}'`);
      raw.exec(`DELETE FROM invites WHERE user = '${PERSON}'`);
      raw.exec(`DELETE FROM keys WHERE user = '${PERSON}'`);
      raw.exec(`COMMIT`);
      return undefined;
    } catch (err) {
      if (raw.isTransaction) raw.exec(`ROLLBACK`);
      return (err as Error).message;
    }
  };
  const allowed = () => !!raw.prepare(`SELECT 1 FROM allowed WHERE user = ?`).get(PERSON);

  it("a revoke from another process can't land between an invite's checks and its pairing", () => {
    const { token } = db.createInvite(PERSON, "admin");
    let revoke: string | undefined = "not run";
    const check = db.isAllowed.bind(db);
    db.isAllowed = (user: string) => {
      const ok = check(user);
      revoke = revokeFromElsewhere();
      return ok;
    };
    const r = db.redeemInvite(token, hashKey("new key"));
    // Before: the revoke went through and the person was paired anyway: revoked, with a key.
    // Now pairing holds the write lock through its checks, so the revoke is turned away (in real
    // use it waits, then finds a paired person and revokes them, key and all).
    expect({ ok: r.ok, key: keyOf(PERSON), allowed: allowed() }).toEqual({ ok: true, key: hashKey("new key"), allowed: true });
    expect(revoke).toMatch(/locked/);
  });

  it("a revoke from another process can't land between a code's checks and its pairing", () => {
    const { code } = db.createCode(hashKey("new key"));
    let revoke: string | undefined = "not run";
    const peek = db.peekCode.bind(db);
    db.peekCode = (c: string) => {
      const result = peek(c);
      revoke = revokeFromElsewhere();
      return result;
    };
    const r = db.redeem(code, PERSON);
    expect({ ok: r.ok, key: keyOf(PERSON), allowed: allowed() }).toEqual({ ok: true, key: hashKey("new key"), allowed: true });
    expect(revoke).toMatch(/locked/);
  });

  it("a code isn't paired for someone already revoked", () => {
    const { code } = db.createCode(hashKey("new key"));
    db.revoke(PERSON, "admin");
    expect(db.redeem(code, PERSON)).toEqual({ ok: false, reason: "not allowed" });
    expect(keyOf(PERSON)).toBeUndefined();
    expect(db.peekCode(code).ok).toBe(true);
  });
});

describe("a read grant can't exceed its cap", () => {
  const grant = (kind: ReadGrant["kind"], served: number, cap: number, more: Partial<ReadGrant> = {}): ReadGrant => ({
    kind,
    ts: THREAD,
    served,
    cap,
    ...more,
  });
  const ctxFor = (grants: ReadGrant[]): PolicyContext => ({
    owner: { id: PERSON, name: "Person" },
    isMember: async () => true,
    postOwner: () => undefined,
    reads: () => grants,
    isExternal: async () => false,
  });
  const refusal = (p: Promise<unknown>) =>
    p.then(
      () => "ok",
      (err: Error) => err.message,
    );

  it("a thread read near the cap asks Slack only for what's left", async () => {
    const g = grant("thread", 2300, 2400, { paging: true });
    const ctx = ctxFor([g]);
    const vetted = await vetCall("conversations.replies", { channel: CHAN, ts: THREAD }, ctx);
    // Before: it asked for (and reserved) a full page of 200, reaching 2,500 of 2,400.
    expect(vetted.args.limit).toBe(100);
    expect(vetted.reserved).toBe(100);
    expect(g.served).toBe(2400);
    expect(await refusal(vetCall("conversations.replies", { channel: CHAN, ts: THREAD }, ctx))).toBe("read_limit");
  });

  it("a thread read with room asks for the full page", async () => {
    const g = grant("thread", 0, 2400, { paging: true });
    const vetted = await vetCall("conversations.replies", { channel: CHAN, ts: THREAD }, ctxFor([g]));
    expect(vetted.args.limit).toBe(200);
    expect(g.served).toBe(200);
  });

  it("a channel read near the cap asks only for what's left", async () => {
    const g = grant("history", 140, 150, { from: THREAD });
    const vetted = await vetCall("conversations.history", { channel: CHAN, latest: THREAD }, ctxFor([g]));
    expect(vetted.args.limit).toBe(10);
    expect(vetted.reserved).toBe(10);
    expect(g.served).toBe(150);
  });

  it("a linked message is read one at a time, and refused once its grant is spent", async () => {
    const g = grant("message", 119, 120);
    const ctx = ctxFor([g]);
    const vetted = await vetCall("conversations.history", { channel: CHAN, latest: THREAD }, ctx);
    expect(vetted.args).toMatchObject({ latest: THREAD, oldest: THREAD, limit: 1 });
    expect(g.served).toBe(120);
    expect(await refusal(vetCall("conversations.history", { channel: CHAN, latest: THREAD }, ctx))).toBe("read_limit");
  });

  it("a linked message's replies near the cap ask only for what's left", async () => {
    const g = grant("message", 100, 120);
    const vetted = await vetCall("conversations.replies", { channel: CHAN, ts: THREAD }, ctxFor([g]));
    expect(vetted.args.limit).toBe(20);
    expect(g.served).toBe(120);
  });

  it("reads sent all at once never reserve past the cap", async () => {
    const g = grant("thread", 0, 450, { paging: true });
    const ctx = ctxFor([g]);
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        vetCall("conversations.replies", { channel: CHAN, ts: THREAD }, ctx).then(
          (v) => v.args.limit,
          (err: Error) => err.message,
        ),
      ),
    );
    expect(results).toEqual([200, 200, 50, "read_limit", "read_limit"]);
    expect(g.served).toBe(450);
  });
});
