// Cookie's own GitHub identity: a GitHub App the owner created and installed (docs/GITHUB.md,
// "Posting as Cookie"). With it, the worker's comments and 👀 show as the App ("Cookie [bot]") instead
// of the owner. Everything else (reading, commits the agent pushes) stays on the owner's own login.
//
// How it works: the worker signs a short JWT with the App's private key, asks GitHub which
// installation covers a repo, and trades the JWT for an installation token (valid 1 hour), which it
// passes to `gh` as GH_TOKEN. Tokens and "not installed here" answers are cached.
import { sign } from "node:crypto";
import { SLUG } from "../brand.ts";

/** Gives a token to post with in a repo, or null to post as the owner (the App isn't installed there). */
export interface AppTokens {
  token(repo: string): Promise<string | null>;
}

type Fetch = (url: string, init: { method: string; headers: Record<string, string> }) => Promise<{ status: number; json(): Promise<any> }>;

const API = "https://api.github.com";
/** A repo the App isn't installed on is asked about again after this long (it may be installed later). */
const NOT_INSTALLED_TTL_MS = 10 * 60_000;
/** A token is replaced this long before it expires. */
const TOKEN_MARGIN_MS = 5 * 60_000;

export class GithubApp implements AppTokens {
  readonly #appId: string;
  readonly #key: string;
  readonly #fetch: Fetch;
  readonly #now: () => number;
  /** Repo (lower case) → installation id, or null with when that was learned. */
  readonly #installs = new Map<string, { id: number | null; at: number }>();
  /** Installation id → token. */
  readonly #tokens = new Map<number, { token: string; expiresAt: number }>();

  constructor(appId: string, privateKeyPem: string, fetchFn: Fetch = fetch as unknown as Fetch, now: () => number = Date.now) {
    this.#appId = appId;
    this.#key = privateKeyPem;
    this.#fetch = fetchFn;
    this.#now = now;
    // Fails now, at startup, on a key that isn't a usable private key.
    this.#jwt();
  }

  /** The App's own name and slug, from GitHub: checks the key and App ID belong together. */
  async describe(): Promise<{ name: string; slug: string }> {
    const res = await this.#call("GET", "/app");
    if (res.status === 401) throw new Error("GitHub doesn't accept this key for this App ID (HTTP 401)");
    if (res.status !== 200) throw new Error(`GitHub App: can't read the App (HTTP ${res.status})`);
    const body = await res.json();
    return { name: String(body.name ?? ""), slug: String(body.slug ?? "") };
  }

  async token(repo: string): Promise<string | null> {
    const id = await this.#installation(repo);
    if (id === null) return null;
    const cached = this.#tokens.get(id);
    if (cached && cached.expiresAt - TOKEN_MARGIN_MS > this.#now()) return cached.token;
    const res = await this.#call("POST", `/app/installations/${id}/access_tokens`);
    if (res.status !== 201) throw new Error(`GitHub App: no token for installation ${id} (HTTP ${res.status})`);
    const body = await res.json();
    const token = String(body.token ?? "");
    if (!token) throw new Error("GitHub App: empty token");
    this.#tokens.set(id, { token, expiresAt: Date.parse(String(body.expires_at ?? "")) || this.#now() + 3600_000 });
    return token;
  }

  async #installation(repo: string): Promise<number | null> {
    const key = repo.toLowerCase();
    const known = this.#installs.get(key);
    if (known && (known.id !== null || this.#now() - known.at < NOT_INSTALLED_TTL_MS)) return known.id;
    const res = await this.#call("GET", `/repos/${repo}/installation`);
    if (res.status === 404) {
      this.#installs.set(key, { id: null, at: this.#now() });
      return null;
    }
    if (res.status !== 200) throw new Error(`GitHub App: can't look up ${repo} (HTTP ${res.status})`);
    const id = Number((await res.json()).id);
    this.#installs.set(key, { id, at: this.#now() });
    return id;
  }

  #call(method: string, path: string) {
    return this.#fetch(`${API}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.#jwt()}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": `${SLUG}-worker`,
      },
    });
  }

  /** The App's own short-lived credential: a JWT signed with its private key (RS256), valid ~9 minutes. */
  #jwt(): string {
    const now = Math.floor(this.#now() / 1000);
    const part = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
    // iat a minute back allows for clock drift, as GitHub recommends.
    const data = `${part({ alg: "RS256", typ: "JWT" })}.${part({ iat: now - 60, exp: now + 540, iss: this.#appId })}`;
    return `${data}.${sign("sha256", Buffer.from(data), this.#key).toString("base64url")}`;
  }
}
