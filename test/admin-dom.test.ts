// @vitest-environment happy-dom
//
// The admin page itself (admin.html + admin.js) running in happy-dom: what it draws from a state,
// where keyboard focus goes across a redraw, an action's request and answer, and what it shows when
// the relay stops answering. The states come from the preview's fixture (test/fixtures/admin-state.ts),
// and fetch is stubbed, so nothing here starts a server. Pure helpers and source checks are in
// admin-page.test.ts.
//
// admin.js starts itself wherever there's a document, as in a browser, so each test loads a fresh
// copy of it (a new query string) into a fresh copy of admin.html's body.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type AdminState, state } from "../src/relay/admin.ts";
import { adminFixture, OTHER, PERSON, type Scenario } from "./fixtures/admin-state.ts";

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "relay", "admin");
const body = /<body>([\s\S]*)<\/body>/.exec(readFileSync(path.join(dir, "admin.html"), "utf8"))![1]!;
const script = pathToFileURL(path.join(dir, "admin.js")).href;

/** Each scenario's /api/state answer, as JSON (what the page gets). */
const states = {} as Record<Scenario, AdminState>;
beforeAll(async () => {
  for (const scenario of ["empty", "healthy", "degraded"] as const)
    states[scenario] = JSON.parse(JSON.stringify(await state({ ...adminFixture(scenario).options, password: "unused" })));
});

const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

/** What the stubbed relay answers: the state for GET /api/state, and `action` for any POST. */
let serving: { state: AdminState | (() => never); action: (name: string, body: unknown) => Response };
/** Every request the page made: path, method, headers and parsed body. */
let requests: Array<{ path: string; method: string; headers: Record<string, string>; body: unknown }>;
let loads = 0;
let confirm: ReturnType<typeof vi.fn>;
/** Listeners a loaded copy put on `document` (it outlives the test), taken off after each test. */
let listeners: Array<[string, EventListenerOrEventListenerObject]>;

const $ = (id: string) => document.getElementById(id)!;
const rows = (table: string) => [...$(table).querySelectorAll("tbody tr")];
const button = (key: string) => document.querySelector<HTMLButtonElement>(`button[data-key="${key}"]`)!;

/** Loads the page with `s` as the relay's state and waits until it's drawn. */
async function open(s: AdminState): Promise<void> {
  serving.state = s;
  document.body.innerHTML = body;
  document.body.className = "";
  await import(/* @vite-ignore */ `${script}?load=${++loads}`);
  await vi.waitFor(() => expect($("updated").textContent).toMatch(/^Updated/));
}

/** The next poll: the page reads /api/state again after the refresh interval. */
async function nextPoll(): Promise<void> {
  const before = requests.length;
  await vi.advanceTimersByTimeAsync(states.healthy.limits.refreshHintMs);
  await vi.waitFor(() => expect(requests.length).toBeGreaterThan(before));
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  requests = [];
  serving = { state: states.healthy, action: () => json({ ok: true }) };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const p = new URL(url, "http://admin.test").pathname;
      const headers = Object.fromEntries(Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)]));
      const parsed = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
      requests.push({ path: p, method: init.method ?? "GET", headers, body: parsed });
      if (p === "/api/state") return typeof serving.state === "function" ? serving.state() : json(serving.state);
      return serving.action(p.slice("/api/".length), parsed);
    }),
  );
  // happy-dom has no dialogs: every confirm is answered yes.
  confirm = vi.fn(() => true);
  vi.stubGlobal("confirm", confirm);
  listeners = [];
  const add = document.addEventListener.bind(document);
  vi.spyOn(document, "addEventListener").mockImplementation(
    (type: string, fn: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => {
      listeners.push([type, fn]);
      add(type, fn, options);
    },
  );
});

afterEach(() => {
  // Stops the loaded copy's polls, clocks and document listeners, so nothing carries into the next test.
  for (const [type, fn] of listeners) document.removeEventListener(type, fn);
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the admin page in a browser", () => {
  it("starts on its own and draws every section from the state", async () => {
    await open(states.healthy);
    expect(requests[0]).toMatchObject({ path: "/api/state", method: "GET" });
    expect(rows("people-table").map((r) => r.querySelector("td")!.textContent)).toEqual([
      "RobinRelay adminU0ADMIN01",
      "PriyaU0123ABCD",
      "SamU0SAM0001",
      "AlexU0ALEX001",
    ]);
    // The relay's admin has no Revoke; everyone else has one that says whose it is.
    expect(button("revoke:U0ADMIN01")).toBeNull();
    expect(button(`revoke:${PERSON}`).getAttribute("aria-label")).toBe("Revoke Priya");
    expect(rows("runs-table").length).toBe(states.healthy.runs.length);
    expect(rows("pauses-table").map((r) => r.textContent)).toEqual([expect.stringContaining("release freeze")]);
    expect($("attention").hidden).toBe(true);
    expect($("health").textContent).toContain("Slack connected");
    expect($("log").textContent).toContain("request r-run-1");
  });

  it("lists what needs attention, each with a Show link to its section", async () => {
    await open(states.degraded);
    expect($("attention").hidden).toBe(false);
    const items = [...$("attention-list").querySelectorAll("li")];
    expect(items.length).toBeGreaterThan(8);
    for (const li of items) {
      const href = li.querySelector("a")!.getAttribute("href")!;
      expect(document.querySelector(`section${href}`), href).not.toBeNull();
    }
    expect(items[0]!.className).toBe("bad");
  });

  it("an empty relay says so in each table instead of drawing nothing", async () => {
    await open(states.empty);
    expect(rows("people-table").map((r) => r.textContent)).toEqual(["Nobody is allowed yet."]);
    expect(rows("held-table").map((r) => r.textContent)).toEqual(["Nothing is waiting for a worker."]);
  });

  it("keeps keyboard focus on the next Drop when the focused row goes in a redraw", async () => {
    await open(states.degraded);
    button(`drop:${OTHER}:q-1`).focus();
    expect(document.activeElement).toBe(button(`drop:${OTHER}:q-1`));
    serving.state = { ...states.degraded, held: states.degraded.held.filter((h) => h.id !== "q-1") };
    await nextPoll();
    await vi.waitFor(() => expect(button(`drop:${OTHER}:q-1`)).toBeNull());
    expect((document.activeElement as HTMLElement).dataset.key).toBe(`drop:${OTHER}:q-2`);
  });

  it("revoke asks first, then sends the change as the page does and says it's done", async () => {
    await open(states.healthy);
    button(`revoke:${PERSON}`).click();
    await vi.waitFor(() => expect($("status").textContent).toBe("Revoked Priya."));
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining(`Revoke Priya (${PERSON})?`));
    const post = requests.find((r) => r.method === "POST")!;
    expect(post).toEqual({
      path: "/api/revoke",
      method: "POST",
      headers: { "content-type": "application/json", "x-relay-admin": "1" },
      body: { user: PERSON },
    });
  });

  it("an invite that didn't go: says why and shows the message to send by hand, with focus on it", async () => {
    await open(states.healthy);
    serving.action = () =>
      json({ ok: true, sent: false, error: "user_not_found", text: "Here's your invite (placeholder)", alreadyAllowed: false, paired: false });
    (document.getElementById("allow-user") as HTMLInputElement).value = "<@u0new0001>";
    ($("allow-form") as HTMLFormElement).requestSubmit();
    await vi.waitFor(() => expect($("invite-box").hidden).toBe(false));
    expect(requests.find((r) => r.method === "POST")).toMatchObject({ path: "/api/allow", body: { user: "U0NEW0001" } });
    expect($("invite-box").textContent).toContain("didn't go through (Slack said: user_not_found)");
    const text = document.getElementById("invite-text") as HTMLTextAreaElement;
    expect(text.value).toBe("Here's your invite (placeholder)");
    expect(document.activeElement).toBe(text);
    expect($("status").textContent).toBe("U0NEW0001 is allowed, but the invite wasn't sent.");
  });

  it("a session that ended during a change goes back to sign-in, saying the change wasn't made", async () => {
    await open(states.healthy);
    const replace = vi.spyOn(window.location, "replace").mockImplementation(() => {});
    serving.action = () => json({ error: "signed out" }, 401);
    button(`revoke:${PERSON}`).click();
    await vi.waitFor(() => expect(replace).toHaveBeenCalledWith("/?expired=change"));
  });

  it("only the page loaded in this test is running: coming back to the tab reads the state once", async () => {
    await open(states.healthy);
    const before = requests.length;
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.waitFor(() => expect(requests.length).toBe(before + 1));
    await vi.advanceTimersByTimeAsync(0);
    expect(requests.slice(before).map((r) => r.path)).toEqual(["/api/state"]);
  });

  it("the health pills count machines showing a pairing code, not confirmations", async () => {
    await open(states.degraded);
    expect($("health").textContent).toContain("1 machine showing a pairing code");
    expect($("health").textContent).not.toContain("waiting for Confirm");
  });

  it("with no request in the latest events, says just that (not since the relay started)", async () => {
    await open(states.empty);
    expect(rows("outcomes-table").map((r) => r.textContent)).toEqual(["No requests in the latest events."]);
  });

  it("while invites point at this machine only, the Allow form warns and asks before sending", async () => {
    await open(states.degraded);
    expect($("allow-local").hidden).toBe(false);
    expect($("allow-local").textContent).toContain("Invites point at this machine only (RELAY_PUBLIC_URL)");
    confirm.mockReturnValue(false);
    (document.getElementById("allow-user") as HTMLInputElement).value = "U0NEW0001";
    ($("allow-form") as HTMLFormElement).requestSubmit();
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledWith(expect.stringContaining("a teammate's install won't reach the relay. Send anyway?")));
    await vi.advanceTimersByTimeAsync(0);
    expect(requests.some((r) => r.method === "POST")).toBe(false);
    // A relay with a public address: no warning, no extra question.
    await open(states.healthy);
    expect($("allow-local").hidden).toBe(true);
  });

  it("pausing asks with the same words the sender's notice uses", async () => {
    await open(states.healthy);
    (document.getElementById("pause-scope") as HTMLInputElement).value = "all";
    ($("pause-form") as HTMLFormElement).requestSubmit();
    await vi.waitFor(() => expect(requests.find((r) => r.method === "POST")).toMatchObject({ path: "/api/pause", body: { scope: "all" } }));
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining("the sender is told it wasn't passed on and to try again later"));
  });

  it("Back up now, from the failing-backups item: posts, says which file, and the item goes", async () => {
    await open(states.degraded);
    expect(button("backup:attention").textContent).toBe("Back up now");
    expect(button("backup:settings").textContent).toBe("Back up now");
    const line = $("backup-line").textContent!;
    expect(line).toContain("Backup failing");
    expect(line).toContain("Press Back up now, or run the relay's backup command on its host.");
    expect(line).toContain("same disk as relay.db");
    expect($("backup-line").querySelector("a")!.getAttribute("href")).toBe(states.degraded.restoreDocsUrl);
    serving.action = (name) => (name === "backup" ? json({ ok: true, file: "relay-2026-12-01T10-00-00Z.db", kept: 4 }) : json({ error: "no" }, 400));
    const fresh = { ...states.degraded.backup!, lastOkAt: states.degraded.now, lastError: null, lastErrorAt: null, kept: 4 };
    serving.state = { ...states.degraded, backup: fresh };
    button("backup:attention").click();
    await vi.waitFor(() => expect($("status").textContent).toBe("Backed up to relay-2026-12-01T10-00-00Z.db. 4 backups kept."));
    expect(requests.find((r) => r.method === "POST")).toMatchObject({ path: "/api/backup", body: {} });
    await vi.waitFor(() => expect(button("backup:attention")).toBeNull());
    expect($("backup-line").textContent).not.toContain("Press Back up now");
    // Focus moves to the backup line's own button, not the page.
    expect((document.activeElement as HTMLElement).dataset.key).toBe("backup:settings");
  });

  it("a relay without Back up now shows no button, and the next step names the command", async () => {
    await open({ ...states.degraded, canBackUp: false });
    expect(button("backup:attention")).toBeNull();
    expect(button("backup:settings")).toBeNull();
    expect($("backup-line").textContent).toContain("Run the relay's backup command on its host.");
  });

  it("while the data is stale, its buttons are off, and a change finishing then doesn't turn its button back on", async () => {
    await open(states.healthy);
    const submit = () => $("allow-form").querySelector<HTMLButtonElement>("button[type=submit]")!;
    let answer!: (r: Response) => void;
    serving.action = () => new Promise<Response>((r) => (answer = r)) as unknown as Response;
    button(`revoke:${PERSON}`).click();
    await vi.waitFor(() => expect(button(`revoke:${PERSON}`).textContent).toBe("Working…"));
    serving.state = () => {
      throw new TypeError("network error");
    };
    await nextPoll();
    await vi.waitFor(() => expect(document.body.classList.contains("stale")).toBe(true));
    expect(button(`revoke:${OTHER}`).disabled).toBe(true);
    expect(submit().disabled).toBe(true);
    expect(button("backup:settings").disabled).toBe(true);
    // The input stays usable; the logout button too.
    expect((document.getElementById("allow-user") as HTMLInputElement).disabled).toBe(false);
    expect(($("logout") as HTMLButtonElement).disabled).toBe(false);
    answer(json({ ok: true }));
    await vi.waitFor(() => expect(button(`revoke:${PERSON}`).textContent).toBe("Revoke"));
    expect(button(`revoke:${PERSON}`).disabled).toBe(true);
    // Back again: every button works.
    serving.state = states.healthy;
    await nextPoll();
    await vi.waitFor(() => expect(document.body.classList.contains("stale")).toBe(false));
    expect(button(`revoke:${PERSON}`).disabled).toBe(false);
    expect(button(`revoke:${OTHER}`).disabled).toBe(false);
    expect(submit().disabled).toBe(false);
  });

  it("when the relay stops answering: keeps the last data, marks it stale and says why, once", async () => {
    await open(states.healthy);
    serving.state = () => {
      throw new TypeError("network error");
    };
    await nextPoll();
    await vi.waitFor(() => expect(document.body.classList.contains("stale")).toBe(true));
    expect($("error").textContent).toBe("Can't reach the relay: network error. Is it running?");
    expect($("stale").hidden).toBe(false);
    expect($("stale").textContent).toMatch(/^Showing data from /);
    // The data drawn before is still there.
    expect(rows("people-table")).toHaveLength(4);
    // Back again: the banners go.
    serving.state = states.healthy;
    await nextPoll();
    await vi.waitFor(() => expect(document.body.classList.contains("stale")).toBe(false));
    expect($("error").textContent).toBe("");
    expect($("stale").hidden).toBe(true);
  });
});
