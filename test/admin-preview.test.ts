// `pnpm admin:preview` (scripts/admin-preview.ts) and the fixture it shares with the tests
// (test/fixtures/admin-state.ts): each scenario served by the real admin server, as the page reads it.
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { ADMIN_HEADER, type AdminState, adminServer, state } from "../src/relay/admin.ts";
import { previewArgs } from "../scripts/admin-preview.ts";
import { adminFixture, NAMES, type Scenario } from "./fixtures/admin-state.ts";

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "relay", "admin");
let page: any;
beforeAll(async () => {
  page = await import(pathToFileURL(path.join(dir, "admin.js")).href);
});

describe("the preview's scenarios, through the admin server", () => {
  let server: Server | undefined;
  afterEach(async () => {
    await new Promise((r) => (server ? server.close(r) : r(undefined)));
    server = undefined;
  });

  /** Serves a scenario on a free port, signs in as the page does and reads /api/state. */
  const stateOf = async (scenario: Scenario): Promise<AdminState> => {
    server = adminServer({ ...adminFixture(scenario).options, password: "preview password" });
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const headers = { "content-type": "application/json", [ADMIN_HEADER]: "1" };
    const signIn = await fetch(`${base}/login`, { method: "POST", headers, body: JSON.stringify({ password: "preview password" }) });
    expect(signIn.status).toBe(200);
    const cookie = signIn.headers.get("set-cookie")!.split(";")[0]!;
    const res = await fetch(`${base}/api/state`, { headers: { cookie } });
    expect(res.status).toBe(200);
    return (await res.json()) as AdminState;
  };

  it("empty: nobody, nothing running, nothing logged, nothing needing attention", async () => {
    const s = await stateOf("empty");
    expect(s.people).toEqual([]);
    expect(s.runs).toEqual([]);
    expect(s.log).toEqual([]);
    expect(page.needsYou(s)).toEqual([]);
    expect(page.smallerNotes(s)).toEqual([]);
  });

  it("healthy: people online and invited, requests, a recent backup, and nothing needing attention", async () => {
    const s = await stateOf("healthy");
    expect(s.people.map((p) => s.names[p.user])).toEqual(Object.values(NAMES));
    expect(s.people.filter((p) => p.connected)).toHaveLength(3);
    expect(s.invites).toHaveLength(1);
    expect(s.runs.length).toBeGreaterThan(0);
    expect(page.backupState(s.backup, s.now)).toMatchObject({ kind: "ok" });
    expect(page.needsYou(s)).toEqual([]);
    expect(page.smallerNotes(s)).toEqual([]);
  });

  it("degraded: every kind of thing that needs the admin, and every smaller thing, each with somewhere to go", async () => {
    const s = await stateOf("degraded");
    const items = page.needsYou(s);
    const keys = items.map((i: any) => i.key.split(":")[0]);
    expect(keys).toEqual(["slack", "setting", "revoked", "backup", "offline", "input", "invites"]);
    const notes = page.smallerNotes(s).map((n: any) => n.key.split(":")[0]);
    for (const k of ["quota", "quota-near", "unacked", "changed", "failed"]) expect(notes, k).toContain(k);
    // A link goes to a row the page draws (checked in the DOM tests); evidence names settings the relay has.
    // (or, for a request that needs input, its Slack thread, opened as a thread).
    for (const i of items)
      if (i.show)
        expect(i.show.href).toMatch(
          i.show.external ? /^https:\/\/example\.slack\.com\/archives\/C\w+\/p\d{16}\?thread_ts=\d{10}\.\d{6}&cid=C\w+$/ : /^#(person|run)-[\w-]+$/,
        );
    const settings = new Set(s.settings.map((x) => x.key));
    for (const i of items) if (i.evidence && i.evidence !== "log") for (const k of i.evidence.settings) expect(settings, k).toContain(k);
    expect(s.people.find((p) => p.revokedButConnected)).toBeTruthy();
    expect(s.log.length).toBeGreaterThan(100);
  });

  it.each(["empty", "healthy", "degraded"] as const)("%s: made-up data only (placeholder IDs, no network addresses)", async (scenario) => {
    // Read straight from the fixture: signing in adds the server's own line with its local address.
    const text = JSON.stringify(await state({ ...adminFixture(scenario).options, password: "unused" }));
    expect(text).not.toMatch(/\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/);
    for (const id of text.match(/\b[UWCDG][A-Z0-9]{8}\b/g) ?? []) expect(id, id).toMatch(/^[UWCDG]0/);
  });
});

describe("the preview's command line", () => {
  it("defaults to the healthy scenario on its own port, not the live page's", () => {
    expect(previewArgs([])).toEqual({ scenario: "healthy", port: 8790 });
    expect(previewArgs(["degraded", "--port", "0"])).toEqual({ scenario: "degraded", port: 0 });
  });

  it("refuses an unknown scenario or a bad port", () => {
    expect(previewArgs(["broken"])).toMatchObject({ problem: expect.stringContaining("empty, healthy, degraded") });
    expect(previewArgs(["--port", "99999"])).toMatchObject({ problem: expect.stringContaining("isn't a port") });
    expect(previewArgs(["--port"])).toMatchObject({ problem: expect.stringContaining("isn't a port") });
  });
});
