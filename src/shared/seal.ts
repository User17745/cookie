// Seals a private value (typed into Slacko's Slack form) from the relay to one worker, so only
// that worker's machine can read it. Anything in between, such as the Cloudflare tunnel, sees only
// ciphertext. The relay itself sees the value briefly in memory: Slack hands it over as plain text.
//
// X25519 key agreement with a fresh key per value, HKDF-SHA256, then AES-256-GCM. The worker makes a
// new key pair each time it starts and sends the public half to the relay on connect.
import { createCipheriv, createDecipheriv, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, type KeyObject } from "node:crypto";

export interface Sealed {
  /** The sender's one-time public key (SPKI DER, base64). */
  epk: string;
  iv: string;
  ct: string;
  tag: string;
}

const INFO = "slacko secret v1";

export interface SealKeys {
  privateKey: KeyObject;
  /** SPKI DER, base64: what the worker sends to the relay. */
  publicKey: string;
}

export function generateSealKeys(): SealKeys {
  const { privateKey, publicKey } = generateKeyPairSync("x25519");
  return { privateKey, publicKey: publicKey.export({ type: "spki", format: "der" }).toString("base64") };
}

function keyFor(shared: Buffer, epk: string, recipient: string): Buffer {
  return Buffer.from(hkdfSync("sha256", shared, Buffer.from(epk + recipient), INFO, 32));
}

/** Encrypts `value` to `recipientPublicKey`. `aad` binds it to its owner and request. */
export function seal(recipientPublicKey: string, value: string, aad: string): Sealed {
  const recipient = createPublicKey({ key: Buffer.from(recipientPublicKey, "base64"), format: "der", type: "spki" });
  const eph = generateKeyPairSync("x25519");
  const epk = eph.publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const key = keyFor(diffieHellman({ privateKey: eph.privateKey, publicKey: recipient }), epk, recipientPublicKey);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(aad));
  const ct = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return { epk, iv: iv.toString("base64"), ct: ct.toString("base64"), tag: cipher.getAuthTag().toString("base64") };
}

/** Decrypts a sealed value. Throws if it was tampered with or sealed for another key or request. */
export function open(keys: SealKeys, sealed: Sealed, aad: string): string {
  const epk = createPublicKey({ key: Buffer.from(sealed.epk, "base64"), format: "der", type: "spki" });
  const key = keyFor(diffieHellman({ privateKey: keys.privateKey, publicKey: epk }), sealed.epk, keys.publicKey);
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(sealed.iv, "base64"));
  decipher.setAAD(Buffer.from(aad));
  decipher.setAuthTag(Buffer.from(sealed.tag, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(sealed.ct, "base64")), decipher.final()]).toString("utf8");
}

/** What a sealed value is bound to: its owner and the request that asked for it. */
export const sealAad = (owner: string, requestId: string) => `slacko-secret-v1\n${owner}\n${requestId}`;
