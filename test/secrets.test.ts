// Tokens and keys masked in what goes out (src/shared/secrets.ts).
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { forgetSecrets, holdsOwnSecret, looksSecret, maskSecrets, rememberSecret } from "../src/shared/secrets.ts";

describe("secrets", () => {
  afterEach(() => forgetSecrets());

  it("masks tokens with a known shape", () => {
    for (const token of [
      `ghp_${"a1B2".repeat(9)}`,
      `github_pat_${"a1".repeat(25)}`,
      "xoxb-1234567890-abcdefghij",
      `sk-ant-api03-${"x_Y-".repeat(10)}AA`,
      `sk-proj-${"Ab3_".repeat(10)}`,
      `sk-${"a1B2".repeat(12)}`,
      `AKIA${"Q".repeat(16)}`,
    ]) {
      expect(maskSecrets(`use ${token} here`)).toBe("use [token] here");
      expect(looksSecret(token)).toBe(true);
    }
  });

  it("masks a private key block whole, not only its first line", () => {
    const block = "-----BEGIN RSA PRIVATE KEY-----\nMIIEow\nAAAA\n-----END RSA PRIVATE KEY-----";
    expect(maskSecrets(`key:\n${block}\ndone`)).toBe("key:\n[token]\ndone");
    // Cut off before its end: the header and the base64 lines after it go, and nothing more.
    expect(maskSecrets(`x -----BEGIN PRIVATE KEY-----\n${"MIIEvQIBADANBgkq".repeat(4)}\n${"hkiG9w0BAQEFAASC".repeat(4)}\nThat was it.`)).toBe(
      "x [token]\nThat was it.",
    );
    // A mention of the header alone doesn't take the rest of the text with it.
    expect(maskSecrets("Files that start with -----BEGIN PRIVATE KEY----- are keys. Never post them.")).toBe(
      "Files that start with [token] are keys. Never post them.",
    );
  });

  it("leaves ordinary words alone: branch names, packages and words ending in sk", () => {
    for (const text of [
      "Pushed branch sk-bug-722-fix-login-redirect and opened the PR",
      "https://github.com/org/app/tree/sk-bug-722-fix-login-redirect",
      "an sk-learn-compatible-wrapper",
      "task-1234567890-abcdefghijk and risk-assessment-for-the-quarter",
      "sk-short",
    ]) {
      expect(maskSecrets(text)).toBe(text);
      expect(looksSecret(text)).toBe(false);
    }
  });

  it("masks this machine's relay key, which has no shape to match, once remembered", () => {
    const key = randomBytes(32).toString("base64url");
    // Before: the key went out as it was.
    expect(looksSecret(`RELAY_KEY=${key}`)).toBe(false);
    rememberSecret(`${key}\n`);
    expect(maskSecrets(`my key is ${key}, again ${key}`)).toBe("my key is [token], again [token]");
    expect(looksSecret(`RELAY_KEY=${key}`)).toBe(true);
    expect(holdsOwnSecret(Buffer.from(`k=${key}`))).toBe(true);
    expect(holdsOwnSecret(Buffer.from("nothing here"))).toBe(false);
    forgetSecrets();
    expect(looksSecret(key)).toBe(false);
  });

  it("takes a secret given for one call, and never remembers a short one", () => {
    const key = randomBytes(32).toString("base64url");
    expect(maskSecrets(`k ${key}`, [key])).toBe("k [token]");
    expect(holdsOwnSecret(Buffer.from(key), [key])).toBe(true);
    rememberSecret("short");
    expect(maskSecrets("a short word")).toBe("a short word");
    expect(maskSecrets("a short word", ["short"])).toBe("a short word");
  });
});
