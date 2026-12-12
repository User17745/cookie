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
import { ADMIN, adminFixture, DESIGN, NEWCOMER, OTHER, PERSON, type Scenario } from "./fixtures/admin-state.ts";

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
const lanes = () => [...$("lanes").querySelectorAll("article.lane")];
const queueItems = () => [...$("queue").querySelectorAll(":scope > li")];
/** The request IDs on a person's lane, in order. */
const laneIds = (user: string) => [...$(`person-${user}`).querySelectorAll(".req .idlink")].map((b) => b.textContent);
/** The lane sheet (a person's whole lane, opened from their lane's foot). */
const sheet = () => $("lane-sheet") as HTMLDialogElement;
/** The request IDs in the open lane sheet, in order. */
const sheetIds = () => [...$("lane-sheet-body").querySelectorAll(".req .idlink")].map((b) => b.textContent);
/** What an action said: in the lane sheet while it's open (the page's own spot is behind it), else on the page. */
const said = () => (sheet().open ? $("lane-sheet-status") : $("status")).textContent;
/** Opens a person's lane sheet, as the button at their lane's foot does. */
async function openLane(user: string): Promise<void> {
  button(`lane:${user}`).click();
  await vi.waitFor(() => expect(sheet().open).toBe(true));
  await vi.waitFor(() => expect($("lane-sheet-body").children.length).toBeGreaterThan(0));
}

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
    expect(lanes().map((l) => l.querySelector("h3 .lane-name")!.textContent)).toEqual(["Robin", "Priya", "Sam", "Alex"]);
    expect($("lanes").querySelector(`#person-U0ADMIN01 .tag`)!.textContent).toBe("Relay admin");
    // A shut lane shows what's live: Priya's running request, not the ones done.
    expect(laneIds(PERSON)).toEqual(["r-run-1"]);
    expect(laneIds(OTHER)).toEqual([]);
    // Unpair and Revoke for a paired person are one click deeper, in the open lane.
    expect(button(`revoke:${PERSON}`)).toBeNull();
    await openLane(PERSON);
    expect(button(`revoke:${PERSON}`).getAttribute("aria-label")).toBe("Revoke Priya");
    expect(sheetIds()).toEqual(["r-run-1", "r-done-1"]);
    // Every ID is on the page once: the sheet's rows have their own.
    expect(document.querySelectorAll(`[id="run-${PERSON}-r-run-1"]`)).toHaveLength(1);
    sheet().close();
    await openLane("U0ADMIN01");
    expect(button("revoke:U0ADMIN01")).toBeNull();
    expect($("in-effect-list").textContent).toContain("release freeze");
    expect($("queue").hidden).toBe(true);
    expect($("verdict").textContent).toBe("Nothing needs you1 pause is on");
    expect(document.title).toBe("Relay admin");
    expect($("relay-list").textContent).toContain("Connected");
    expect($("log").textContent).toContain("request r-run-1");
  });

  it("Nothing needs you says what it rests on, and names a pause without counting it", async () => {
    await open({ ...states.healthy, pauses: [] });
    expect($("verdict").textContent).toBe("Nothing needs you");
    expect($("verdict").classList.contains("calm")).toBe(true);
    expect($("verdict-sub").textContent).toMatch(/^Slack is connected, the database is answering and all 3 paired workers are online\. 1 request is live\./);
    await open(states.healthy);
    expect($("verdict").querySelector(".aside")!.textContent).toBe("1 pause is on");
    expect(document.title).toBe("Relay admin");
    // The pause ends: it goes from the heading at the next read.
    serving.state = { ...states.healthy, pauses: [] };
    await nextPoll();
    await vi.waitFor(() => expect($("verdict").querySelector(".aside")).toBeNull());
  });

  it("counts what needs the admin, most urgent first, each with its fix, evidence or link; smaller things are marked where they belong", async () => {
    await open(states.degraded);
    const items = queueItems();
    expect(items.map((li) => li.querySelector("h3")!.textContent)).toEqual([
      "Slack is disconnected",
      "A setting needs fixing",
      "U0GONE001's worker is still connected",
      "Backups are failing",
      "Sam's worker is offline",
      "Robin's request in #launch-plan needs input",
      "Invites only work on this machine",
    ]);
    expect($("verdict").textContent).toBe("7 things need you");
    expect(document.title).toBe("(7) Relay admin");
    expect(items[0]!.className).toBe("item bad");
    // Severity as an icon, in words for screen readers only.
    expect(items[0]!.querySelector(".level")!.textContent).toBe("Urgent: ");
    expect(items[0]!.querySelector(".level svg")!.getAttribute("aria-hidden")).toBe("true");
    expect(items.at(-1)!.querySelector(".level")!.textContent).toBe("Warning: ");
    // Each link lands on a row the page draws.
    for (const a of $("queue").querySelectorAll<HTMLAnchorElement>("a[href^='#']"))
      expect(document.getElementById(a.getAttribute("href")!.slice(1)), a.href).not.toBeNull();
    expect(items[4]!.querySelector("a")!.getAttribute("href")).toBe(`#person-${OTHER}`);
    expect(items[4]!.textContent).toContain("2 requests waiting for it, and 2 more on hold on its machine");
    // Close it now revokes the worker that's still connected.
    expect(button("close:U0GONE001").textContent).toBe("Close it now");
    // Evidence opens in place: the log's tail, the settings a warning names.
    const showLog = button("toggle-evidence:slack");
    expect(showLog.getAttribute("aria-expanded")).toBe("false");
    showLog.click();
    expect(button("toggle-evidence:slack").getAttribute("aria-expanded")).toBe("true");
    expect(queueItems()[0]!.querySelector(".evidence pre")!.textContent).toContain("connection lost (code 1006), try 150");
    button("toggle-evidence:setting:0").click();
    expect(queueItems()[1]!.querySelector(".evidence")!.textContent).toContain("RELAY_ADMIN_HOSTS");
    // Not counted: marked on the person, or in the rail's facts about the relay.
    expect($(`person-${PERSON}`).textContent).toContain("2 requests not acknowledged, the oldest sent 7 min ago");
    expect($(`person-${PERSON}`).textContent).toContain("Machine changed");
    expect($("relay-list").textContent).toContain("conversations.history made 45 of about 50 calls");
    expect($("verdict-sub").textContent).toMatch(/^4 urgent, 3 warnings\. \d+ smaller things aren't counted: marked on the relay, Priya and Sam\.$/);
  });

  it("an empty relay says so instead of drawing nothing", async () => {
    await open(states.empty);
    expect($("lanes").textContent).toBe("Nobody is allowed yet.");
    expect($("in-effect-list").textContent).toBe("Nothing is paused and no invite is open.");
    expect($("verdict").textContent).toBe("Nothing needs you");
    expect($("verdict-sub").textContent).toContain("no worker is paired yet");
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

  it("after Drop, focus goes to the next Drop, not the section's heading", async () => {
    await open(states.degraded);
    const pressed = button(`drop:${OTHER}:q-1`);
    pressed.focus();
    serving.action = () => {
      serving.state = { ...states.degraded, held: states.degraded.held.filter((h) => h.id !== "q-1") };
      return json({ ok: true, told: true });
    };
    pressed.click();
    // A browser moves focus to the page when the focused button is turned off (setBusy); happy-dom
    // doesn't (nor does it blur a disabled button), so it's moved there by hand.
    pressed.disabled = false;
    pressed.blur();
    expect(document.activeElement).toBe(document.body);
    await vi.waitFor(() => expect($("status").textContent).toBe("Dropped."));
    await vi.waitFor(() => expect(button(`drop:${OTHER}:q-1`)).toBeNull());
    await vi.waitFor(() => expect((document.activeElement as HTMLElement).dataset.key).toBe(`drop:${OTHER}:q-2`));
  });

  it("the lane sheet: details on the left, requests on the right; a click anywhere on a row opens it; Unpair and Revoke are icons", async () => {
    await open(states.degraded);
    await openLane(OTHER);
    const body = $("lane-sheet-body");
    expect(body.querySelector(".sheet-side .lane-detail")).not.toBeNull();
    expect(body.querySelector(".sheet-list .reqs")).not.toBeNull();
    expect(body.querySelector(".sheet-list .lane-detail")).toBeNull();
    // A click on the row's text (not its ID) opens the request's panel.
    const row = body.querySelector<HTMLElement>(".sheet-list .req")!;
    row.querySelector<HTMLElement>(".where")!.click();
    const panel = $("panel") as HTMLDialogElement;
    await vi.waitFor(() => expect(panel.open).toBe(true));
    panel.close();
    // A click that ends selecting the row's text only selects.
    const where = row.querySelector<HTMLElement>(".where")!;
    window.getSelection()!.selectAllChildren(where);
    where.click();
    expect(panel.open).toBe(false);
    window.getSelection()!.removeAllRanges();
    // A click on the row's Drop is Drop's, not the row's.
    serving.action = () => json({ ok: true, told: true });
    row.querySelector<HTMLButtonElement>('[data-key^="drop:"]')!.click();
    await vi.waitFor(() => expect(said()).toBe("Dropped."));
    expect(panel.open).toBe(false);
    // On the page's lane a click on a row's text is just a click: only its ID opens it.
    sheet().close();
    $(`person-${OTHER}`).querySelector<HTMLElement>(".req .where")!.click();
    expect(panel.open).toBe(false);
    await openLane(OTHER);
    const unpair = button(`unpair:${OTHER}`);
    expect(unpair.classList.contains("icon-only")).toBe(true);
    expect(unpair.getAttribute("aria-label")).toMatch(/^Unpair .+'s machine$/);
    expect(unpair.dataset.tip).toBe("Unpair");
  });

  it("the lane sheet's details are open on a computer; on a phone they're under More, shut, and stay as left across a poll", async () => {
    // A screen whose width can change: a phone at first, turned sideways later.
    let phoneWide = false;
    const changes: Array<() => void> = [];
    const media = vi.spyOn(window, "matchMedia").mockImplementation(
      (q: string) =>
        ({
          get matches() {
            return q.includes("max-width: 640px") && !phoneWide;
          },
          media: q,
          addEventListener: (_: string, f: () => void) => changes.push(f),
          removeEventListener() {},
        }) as unknown as MediaQueryList,
    );
    await open(states.degraded);
    await openLane(OTHER);
    const more = () => $("lane-sheet-body").querySelector<HTMLDetailsElement>(".sheet-more")!;
    expect(more().open).toBe(false);
    // Under More, the buttons come first.
    expect(more().querySelector(".lane-detail .lane-acts")).not.toBeNull();
    more().open = true;
    more().dispatchEvent(new Event("toggle"));
    // A poll that changes what the sheet says draws it again, with More still open.
    serving.state = { ...states.degraded, held: states.degraded.held.filter((h) => h.id !== "q-2") };
    await nextPoll();
    await vi.waitFor(() => expect($("lane-sheet-body").textContent).not.toContain("q-2"));
    expect(more().open).toBe(true);
    // Opened again, it starts shut; turned sideways past the phone width, it opens (More is hidden there).
    sheet().close();
    await openLane(OTHER);
    expect(more().open).toBe(false);
    phoneWide = true;
    for (const f of changes) f();
    expect(more().open).toBe(true);
    // A computer opens it open.
    sheet().close();
    await openLane(OTHER);
    expect(more().open).toBe(true);
    media.mockRestore();
  });

  it("a Drop in the request panel opened from the lane sheet is answered in the sheet, not behind it", async () => {
    await open(states.degraded);
    await openLane(OTHER);
    $("lane-sheet-body").querySelector<HTMLButtonElement>(`[data-key="route:sheet-held-${OTHER}-q-1"], .req .idlink`)!.click();
    const panel = $("panel") as HTMLDialogElement;
    await vi.waitFor(() => expect(panel.open).toBe(true));
    serving.action = () => json({ ok: true, told: true });
    panel.querySelector<HTMLButtonElement>(`[data-key^="drop:"]`)!.click();
    await vi.waitFor(() => expect($("lane-sheet-status").textContent).toBe("Dropped."));
    expect($("status").textContent).toBe("");
  });

  it("drops a request the worker hasn't acknowledged, saying it may already have reached the worker; one acknowledged meanwhile is a 404 and goes", async () => {
    await open(states.degraded);
    // Priya's worker has had s-1 for 7 min: both its unacknowledged requests are listed, each with Drop.
    expect(laneIds(PERSON)).toEqual(expect.arrayContaining(["s-1", "s-2"]));
    expect(button(`drop:${PERSON}:s-1`).getAttribute("aria-label")).toBe("Drop Priya's unacknowledged request");
    const without = (ids: string[]) => ({
      ...states.degraded,
      people: states.degraded.people.map((p) => {
        if (p.user !== PERSON) return p;
        const unackedRequests = p.unackedRequests.filter((r) => !ids.includes(r.id));
        return { ...p, unackedRequests, unacked: unackedRequests.length, oldestUnackedAt: unackedRequests[0]?.sentAt ?? null };
      }),
    });
    serving.action = () => {
      serving.state = without(["s-1"]);
      return json({ ok: true, told: true });
    };
    button(`drop:${PERSON}:s-1`).click();
    await vi.waitFor(() => expect($("status").textContent).toBe("Dropped."));
    expect(confirm).toHaveBeenCalledWith(
      "Drop this request to Priya's worker? It was sent and not acknowledged, so it may already have reached the worker. Its sender is told it may not have been delivered.",
    );
    expect(requests.find((r) => r.path === "/api/drop")!.body).toEqual({ owner: PERSON, id: "s-1" });
    // s-2 was sent a minute ago, under the 5 min mark: with s-1 gone, nothing is stuck, so neither is listed.
    await vi.waitFor(() => expect(button(`drop:${PERSON}:s-1`)).toBeNull());
    expect(laneIds(PERSON)).not.toContain("s-2");
  });

  it("a Drop for a request acknowledged between the read and the click: the relay's 404 is shown, and the refresh takes the row away", async () => {
    await open(states.degraded);
    const without = (ids: string[]) => ({
      ...states.degraded,
      people: states.degraded.people.map((p) => {
        if (p.user !== PERSON) return p;
        const unackedRequests = p.unackedRequests.filter((r) => !ids.includes(r.id));
        return { ...p, unackedRequests, unacked: unackedRequests.length, oldestUnackedAt: unackedRequests[0]?.sentAt ?? null };
      }),
    });
    serving.action = () => {
      serving.state = without(["s-1", "s-2"]);
      return json({ error: "it isn't waiting any more" }, 404);
    };
    button(`drop:${PERSON}:s-2`).click();
    await vi.waitFor(() => expect($("action-error").textContent).toBe("Couldn't drop Priya's request: it isn't waiting any more."));
    await vi.waitFor(() => expect(button(`drop:${PERSON}:s-2`)).toBeNull());
  });

  it("after Unpair, focus stays in that person's lane (its first button now: Send new invite)", async () => {
    await open(states.healthy);
    await openLane(PERSON);
    const pressed = button(`unpair:${PERSON}`);
    pressed.focus();
    serving.action = () => {
      serving.state = { ...states.healthy, people: states.healthy.people.map((p) => (p.user === PERSON ? { ...p, paired: false, connected: false } : p)) };
      return json({ ok: true, told: true });
    };
    pressed.click();
    pressed.disabled = false;
    pressed.blur();
    expect(document.activeElement).toBe(document.body);
    await vi.waitFor(() => expect(button(`unpair:${PERSON}`)).toBeNull());
    await vi.waitFor(() => expect((document.activeElement as HTMLElement).dataset.key).toBe(`invite:${PERSON}`));
  });

  it("a link to a run the page's lane leaves out opens that person's sheet, so its row is there to land on", async () => {
    await open(states.healthy);
    const id = `run-${PERSON}-r-done-1`;
    expect(document.getElementById(id)).toBeNull();
    const link = document.createElement("a");
    link.href = `#${id}`;
    document.body.append(link);
    link.click();
    expect(sheet().open).toBe(true);
    expect($("lane-sheet-title").textContent).toBe("Priya");
    expect(document.getElementById(`sheet-${id}`)).not.toBeNull();
    // A link to no run at all opens nothing.
    sheet().close();
    window.location.hash = "#run-nobody-x";
    window.dispatchEvent(new Event("hashchange"));
    expect(sheet().open).toBe(false);
  });

  it("when the last queue item goes while its button has focus, focus goes to the verdict", async () => {
    await open({ ...states.healthy, settingsWarnings: ["RELAY_ADMIN_HOSTS lists relay.example"] });
    expect(queueItems()).toHaveLength(1);
    button("toggle-evidence:setting:0").focus();
    serving.state = states.healthy;
    await nextPoll();
    await vi.waitFor(() => expect($("queue").hidden).toBe(true));
    expect(document.activeElement).toBe($("verdict"));
  });

  it("revoke asks first, then sends the change as the page does and says it's done", async () => {
    await open(states.healthy);
    await openLane(PERSON);
    button(`revoke:${PERSON}`).click();
    await vi.waitFor(() => expect(said()).toBe("Revoked Priya."));
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining(`Revoke Priya (${PERSON})?`));
    const post = requests.find((r) => r.method === "POST")!;
    expect(post).toEqual({
      path: "/api/revoke",
      method: "POST",
      headers: { "content-type": "application/json", "x-relay-admin": "1" },
      body: { user: PERSON },
    });
  });

  it("an action's message goes when it's clicked (on a phone it covers the bottom of the screen)", async () => {
    await open(states.healthy);
    await openLane(PERSON);
    button(`revoke:${PERSON}`).click();
    await vi.waitFor(() => expect(said()).toBe("Revoked Priya."));
    $("lane-sheet-status").click();
    expect(said()).toBe("");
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
    await openLane(PERSON);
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

  it("counts machines showing a pairing code, not confirmations", async () => {
    await open(states.degraded);
    expect($("relay-list").textContent).toContain("1 machine showing a pairing code");
    expect($("pairing-line").textContent).toBe("1 machine is showing a pairing code and isn't anyone's yet.");
    expect(document.body.textContent).not.toContain("waiting for Confirm");
  });

  it("an empty Activity list says nothing is recorded yet (not since the relay started)", async () => {
    await open(states.empty);
    expect(rows("history-table").map((r) => r.textContent)).toEqual(["Nothing recorded yet."]);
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
    expect(button("backup:line").textContent).toBe("Back up now");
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
    expect((document.activeElement as HTMLElement).dataset.key).toBe("backup:line");
  });

  it("a healthy backup line has no next step, and never the text null in its place", async () => {
    await open(states.healthy);
    expect($("backup-line").textContent).toContain("backups kept");
    expect($("backup-line").textContent).not.toContain("null");
    expect($("backup-line").querySelectorAll("p.hint")).toHaveLength(1);
  });

  it("a relay without Back up now shows no button, and the next step names the command", async () => {
    await open({ ...states.degraded, canBackUp: false });
    expect(button("backup:attention")).toBeNull();
    expect(button("backup:line")).toBeNull();
    expect($("backup-line").textContent).toContain("Run the relay's backup command on its host.");
  });

  it("while the data is stale, its buttons are off, and a change finishing then doesn't turn its button back on", async () => {
    await open(states.healthy);
    await openLane(PERSON);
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
    expect(button(`unpair:${PERSON}`).disabled).toBe(true);
    expect(submit().disabled).toBe(true);
    expect(button("backup:line").disabled).toBe(true);
    // Buttons that only open or shut something still work.
    expect(button(`lane:${OTHER}`).disabled).toBe(false);
    // The bar's chip says it too.
    expect($("conn-chip").hidden).toBe(false);
    expect($("conn-chip").textContent).toMatch(/^Offline \d+ s$/);
    // The input stays usable; the logout button too.
    expect((document.getElementById("allow-user") as HTMLInputElement).disabled).toBe(false);
    expect(($("logout") as HTMLButtonElement).disabled).toBe(false);
    answer(json({ ok: true }));
    await vi.waitFor(() => expect(button(`revoke:${PERSON}`).textContent).toBe("Revoke"));
    expect($("conn-chip").hidden).toBe(false);
    expect(button(`revoke:${PERSON}`).disabled).toBe(true);
    // Back again: every button works.
    serving.state = states.healthy;
    await nextPoll();
    await vi.waitFor(() => expect(document.body.classList.contains("stale")).toBe(false));
    expect(button(`revoke:${PERSON}`).disabled).toBe(false);
    expect(button(`unpair:${PERSON}`).disabled).toBe(false);
    expect(button("backup:line").disabled).toBe(false);
    expect(submit().disabled).toBe(false);
  });

  it("when the relay stops answering: keeps the last data, says the verdict in the past and why, once", async () => {
    await open(states.degraded);
    serving.state = () => {
      throw new TypeError("network error");
    };
    await nextPoll();
    await vi.waitFor(() => expect(document.body.classList.contains("stale")).toBe(true));
    expect($("error").textContent).toBe("Can't reach the relay: network error. Is it running?");
    expect($("verdict").textContent).toMatch(/^7 things needed you at /);
    // The tab's title doesn't keep a count it can't vouch for.
    expect(document.title).toBe("Relay admin");
    expect($("stale").hidden).toBe(false);
    expect($("stale").textContent).toMatch(/^Showing data from /);
    // The data drawn before is still there.
    expect(lanes()).toHaveLength(5);
    // Back again: the banners go and the verdict is in the present.
    serving.state = states.degraded;
    await nextPoll();
    await vi.waitFor(() => expect(document.body.classList.contains("stale")).toBe(false));
    expect($("verdict").textContent).toBe("7 things need you");
    expect($("error").textContent).toBe("");
    expect($("stale").hidden).toBe(true);
    expect($("conn-chip").hidden).toBe(true);
  });

  it("a relay that never answered says so instead of Loading…", async () => {
    serving.state = () => {
      throw new TypeError("network error");
    };
    document.body.innerHTML = body;
    await import(/* @vite-ignore */ `${script}?load=${++loads}`);
    await vi.waitFor(() => expect($("verdict").textContent).toBe("Can't reach the relay yet"));
    expect($("error").textContent).toBe("Can't reach the relay: network error. Is it running?");
    expect($("conn-chip").textContent).toBe("Offline");
  });

  it("the page is one scroll in four parts, each with its nav link", async () => {
    await open(states.healthy);
    const nav = [...document.querySelectorAll("nav.tabs a")].map((a) => a.getAttribute("href"));
    expect(nav).toEqual(["#now", "#people", "#history", "#relay"]);
    expect($("queue").closest("section#now")).not.toBeNull();
    for (const id of ["backup", "quota", "settings", "log-section"]) expect($(id).closest("section#relay"), id).not.toBeNull();
    // Quota, settings and the log start folded; a link into one opens it.
    const fold = $("settings").querySelector("details")!;
    expect(fold.open).toBe(false);
    const link = document.createElement("a");
    link.href = "#settings";
    document.body.append(link);
    link.click();
    expect(fold.open).toBe(true);
    // The bar marks the part the link went to.
    const current = () => [...document.querySelectorAll("nav.tabs a[aria-current]")].map((x) => x.getAttribute("href"));
    expect(current()).toEqual(["#relay"]);
    link.href = `#person-${PERSON}`;
    link.click();
    expect(current()).toEqual(["#people"]);
    // The scroll a link causes leaves its part marked, whatever else that scroll brings into view.
    const frame = () => new Promise((r) => requestAnimationFrame(r));
    window.dispatchEvent(new Event("scroll"));
    await frame();
    expect(current()).toEqual(["#people"]);
    // Scrolling yourself marks the part in view: here (happy-dom lays nothing out) the last one.
    // (happy-dom sends the link's hashchange on a timer; a browser sends it right after the click.)
    await vi.advanceTimersByTimeAsync(0);
    window.dispatchEvent(new Event("wheel"));
    window.dispatchEvent(new Event("scroll"));
    await frame();
    expect(current()).toEqual(["#relay"]);
  });

  it("while the tab is hidden it reads the state once a minute, not every few seconds", async () => {
    await open(states.healthy);
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    document.dispatchEvent(new Event("visibilitychange"));
    const before = requests.length;
    await vi.advanceTimersByTimeAsync(states.healthy.limits.refreshHintMs * 2);
    expect(requests.length).toBe(before);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(requests.length).toBe(before + 1);
    hidden.mockRestore();
  });

  it("People: a lane per person with their stages; open, it says when each was reached and holds their buttons", async () => {
    await open(states.healthy);
    const stages = (user: string) => [...$(`person-${user}`).querySelectorAll(".track .stop")].map((x) => `${x.className}|${x.textContent}`);
    expect(stages(PERSON)).toEqual(["stop done|Allowed", "stop done|Invited", "stop done|Paired", "stop ok|Online"]);
    await openLane(PERSON);
    const sheetStages = () => [...$("lane-sheet-body").querySelectorAll(".track .stop")].map((x) => `${x.className}|${x.textContent}`);
    expect(sheetStages()).toEqual(["stop done|Allowed29 days ago", "stop done|Invited", "stop done|Paired29 days ago", "stop ok|Onlinefor 3 h"]);
    expect($("lane-sheet-body").querySelector(".track")!.getAttribute("aria-label")).toBe("Priya's stages");
    expect(button(`unpair:${PERSON}`).getAttribute("aria-label")).toBe("Unpair Priya's machine");
    expect(button(`invite:${PERSON}`)).toBeNull();
    expect($("lane-sheet-body").textContent).toContain("Take Priya off");
    sheet().close();
    // Alex was invited and hasn't paired: the invite is open, with a new-invite and a cancel button on the shut lane.
    expect(stages(NEWCOMER)[1]).toBe("stop open|Invited");
    expect($(`person-${NEWCOMER}`).textContent).toContain("Their invite isn't used yet. It expires in");
    expect(button(`invite:${NEWCOMER}`).textContent).toBe("Send new invite");
    expect(button(`cancel:${NEWCOMER}`).textContent).toBe("Cancel invite");
    expect(button(`unpair:${NEWCOMER}`)).toBeNull();
    // The open invite is in effect too, with its own Cancel.
    expect($("in-effect-list").textContent).toContain("Alex's invite is open");
    expect(button(`cancel-open:${NEWCOMER}`)).not.toBeNull();
    // The relay's admin can unpair but not be revoked.
    await openLane("U0ADMIN01");
    expect(button("unpair:U0ADMIN01")).not.toBeNull();
    expect($("lane-sheet-body").textContent).toContain("can't be revoked here");
  });

  it("Send new invite on a row sends the same invite as the form, and asks first while invites only work here", async () => {
    await open(states.healthy);
    serving.action = () => json({ ok: true, sent: true, alreadyAllowed: true, paired: false });
    button(`invite:${NEWCOMER}`).click();
    await vi.waitFor(() => expect($("status").textContent).toBe("Invite sent to Alex."));
    expect(requests.find((r) => r.method === "POST")).toMatchObject({ path: "/api/allow", body: { user: NEWCOMER } });
    expect(confirm).not.toHaveBeenCalled();
    await open({ ...states.healthy, invitesLocalOnly: true });
    confirm.mockReturnValue(false);
    const posts = requests.filter((r) => r.method === "POST").length;
    button(`invite:${NEWCOMER}`).click();
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining("Send anyway?"));
    await vi.advanceTimersByTimeAsync(0);
    expect(requests.filter((r) => r.method === "POST").length).toBe(posts);
  });

  it("Unpair and Cancel invite ask first, send their action and say what happened", async () => {
    await open(states.healthy);
    await openLane(PERSON);
    serving.action = (name) => (name === "unpair" ? json({ ok: true, told: false }) : json({ ok: true, cancelled: 2 }));
    button(`unpair:${PERSON}`).click();
    await vi.waitFor(() => expect(said()).toBe("Unpaired Priya's machine, but they couldn't be told: Slack refused the DM."));
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining("They stay on the list"));
    expect(requests.find((r) => r.path === "/api/unpair")).toMatchObject({ method: "POST", body: { user: PERSON } });
    sheet().close();
    button(`cancel:${NEWCOMER}`).click();
    await vi.waitFor(() => expect($("status").textContent).toBe("Cancelled 2 open invites for Alex."));
    expect(requests.find((r) => r.path === "/api/cancel_invites")).toMatchObject({ body: { user: NEWCOMER } });
  });

  it.each([
    [true, "Revoked Priya; they were told in a DM."],
    [null, "Revoked Priya. They had no machine paired, so no DM was sent."],
  ])("revoke says whether they were told (told: %s)", async (told, text) => {
    await open(states.healthy);
    await openLane(PERSON);
    serving.action = () => json({ ok: true, told });
    button(`revoke:${PERSON}`).click();
    await vi.waitFor(() => expect(said()).toBe(text));
  });

  it("a wrong member ID or channel shows on its field, not in a toast, until it's edited", async () => {
    await open(states.healthy);
    const input = document.getElementById("allow-user") as HTMLInputElement;
    input.value = "#general";
    ($("allow-form") as HTMLFormElement).requestSubmit();
    await vi.waitFor(() => expect($("allow-error").textContent).toMatch(/U0123ABCD/));
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(input.getAttribute("aria-describedby")).toContain("allow-error");
    expect(document.activeElement).toBe(input);
    expect($("action-error").textContent).toBe("");
    expect(requests.some((r) => r.method === "POST")).toBe(false);
    input.value = "U0";
    input.dispatchEvent(new Event("input"));
    expect($("allow-error").textContent).toBe("");
    expect(input.hasAttribute("aria-invalid")).toBe(false);
    const scope = document.getElementById("pause-scope") as HTMLInputElement;
    scope.value = "general";
    ($("pause-form") as HTMLFormElement).requestSubmit();
    await vi.waitFor(() => expect($("pause-error").textContent).toMatch(/not its name/));
    expect(scope.getAttribute("aria-invalid")).toBe("true");
  });

  it("a timed pause sends whole minutes and says how long; one until resumed sends none", async () => {
    await open(states.healthy);
    serving.action = () => json({ ok: true, replaced: false, until: states.healthy.now + 3600_000 });
    (document.getElementById("pause-scope") as HTMLInputElement).value = "C0NEW0001";
    (document.getElementById("pause-for") as HTMLSelectElement).value = "60";
    ($("pause-form") as HTMLFormElement).requestSubmit();
    await vi.waitFor(() => expect($("status").textContent).toBe("Paused in C0NEW0001 for 1 h."));
    expect(requests.find((r) => r.path === "/api/pause")!.body).toEqual({ scope: "C0NEW0001", reason: "", minutes: 60 });
    expect(confirm).toHaveBeenCalledWith(expect.stringMatching(/^Pause new requests in C0NEW0001 for 1 h\?/));
    expect((document.getElementById("pause-for") as HTMLSelectElement).value).toBe("");
    (document.getElementById("pause-scope") as HTMLInputElement).value = "all";
    ($("pause-form") as HTMLFormElement).requestSubmit();
    await vi.waitFor(() => expect(requests.filter((r) => r.path === "/api/pause")).toHaveLength(2));
    expect(requests.filter((r) => r.path === "/api/pause")[1]!.body).toEqual({ scope: "all", reason: "" });
  });

  it('a pause for 1 day asks and says "for 1 day", not 24 h', async () => {
    await open(states.healthy);
    serving.action = () => json({ ok: true, replaced: false, until: states.healthy.now + 1440 * 60_000 });
    (document.getElementById("pause-scope") as HTMLInputElement).value = "C0NEW0001";
    (document.getElementById("pause-for") as HTMLSelectElement).value = "1440";
    ($("pause-form") as HTMLFormElement).requestSubmit();
    await vi.waitFor(() => expect($("status").textContent).toBe("Paused in C0NEW0001 for 1 day."));
    expect(confirm).toHaveBeenCalledWith(expect.stringMatching(/^Pause new requests in C0NEW0001 for 1 day\?/));
  });

  it("In effect: pauses (Slack only), when each ends, and a channel's row says the pause everywhere covers it too", async () => {
    await open(states.degraded);
    expect($("pause-hint").textContent).toContain("New Slack requests in the channel (or everywhere) aren't passed on");
    const rowsText = [...$("in-effect-list").querySelectorAll("li")].map((r) => r.textContent!);
    expect(rowsText[0]).toMatch(/^Paused everywhere/);
    expect(rowsText.find((t) => t.includes(DESIGN))).toContain("The pause everywhere covers it too");
    expect(rowsText.every((t) => !t.startsWith("Paused") || t.includes("until resumed"))).toBe(true);
    await open({ ...states.healthy, pauses: [{ scope: DESIGN, reason: null, at: states.healthy.now, until: states.healthy.now + 42 * 60_000 }] });
    const row = $("in-effect-list").querySelector("li")!.textContent!;
    expect(row).toContain("ends in 42 min");
    expect(row).not.toContain("covers it too");
    // The pause form opens in its dialog from its button, focus on its first field; Close shuts it
    // and focus goes back to the button.
    const dialog = $("pause-dialog") as HTMLDialogElement;
    expect(dialog.open).toBe(false);
    $("pause-toggle").click();
    expect(dialog.open).toBe(true);
    expect(document.activeElement).toBe($("pause-scope"));
    dialog.querySelector<HTMLButtonElement>("[data-close]")!.click();
    expect(dialog.open).toBe(false);
    expect(document.activeElement).toBe($("pause-toggle"));
  });

  it("Activity: one list with a filter per kind, how far back each goes, and the relay's own events in words", async () => {
    await open(states.degraded);
    const text = () => rows("history-table").map((r) => r.textContent!);
    expect(text().some((t) => t.includes("Relay started") && t.includes("v0.47.0"))).toBe(true);
    expect(text().some((t) => t.includes("Slack socket dropped"))).toBe(true);
    expect(text().some((t) => t.includes("Slack 429"))).toBe(true);
    expect(text().some((t) => t.includes("Invites cancelled"))).toBe(true);
    expect($("history-since").textContent).toMatch(/^Requests since .+ · admin changes since .+ · security and limits since .+$/);
    // The quota no longer keeps its own list of 429s.
    expect(document.getElementById("quota-limits")).toBeNull();
    // The filter opens a menu of the groups; unticking one hides it, and the button says so.
    const filter = $("history-filter");
    expect($("history-filter-count").hidden).toBe(true);
    filter.click();
    const panel = $("panel") as HTMLDialogElement;
    expect(panel.open).toBe(true);
    expect($("panel-title").textContent).toBe("Show in Activity");
    const admin = panel.querySelector<HTMLInputElement>('[data-key="filter:admin"]')!;
    expect(admin.checked).toBe(true);
    admin.click();
    expect(text().some((t) => t.includes("Invites cancelled"))).toBe(false);
    expect($("history-since").textContent).not.toContain("admin changes");
    expect($("history-filter-count").textContent).toBe("2");
    expect(filter.classList.contains("active")).toBe(true);
    expect(filter.getAttribute("aria-label")).toBe("Filter Activity: showing Requests, Security and limits");
    // It isn't a row button: going stale doesn't turn it off.
    expect(filter.hasAttribute("data-show") || !filter.hasAttribute("disabled")).toBe(true);
    panel.close();
    expect(document.activeElement).toBe(filter);
  });

  it("a request's ID opens its steps in the panel, the run the worker named links to its row, and it keeps up while open", async () => {
    await open(states.degraded);
    const panel = $("panel") as HTMLDialogElement;
    const body = () => $("panel-body");
    const idButton = (id: string) => [...$("history-table").querySelectorAll<HTMLButtonElement>("button.idlink")].find((x) => x.textContent === id)!;
    idButton("q-acc").click();
    expect(panel.open).toBe(true);
    expect($("panel-title").textContent).toBe("Request q-acc");
    expect(body().textContent).toContain("Delivered");
    expect(body().textContent).toContain("Accepted by the worker");
    const run = body().querySelector("a")!;
    expect(run.getAttribute("href")).toBe(`#run-${ADMIN}-r-input-1`);
    expect(document.getElementById(`run-${ADMIN}-r-input-1`)).not.toBeNull();
    // A link out of the panel shuts it.
    run.click();
    expect(panel.open).toBe(false);
    // The run's own row on its lane opens its route: message, relay, worker, run, and the same steps.
    button(`route:run-${ADMIN}-r-input-1`).click();
    expect([...body().querySelectorAll(".stop-label")].map((x) => x.textContent)).toEqual(["Message", "Relay", "Worker", "Run"]);
    expect(body().textContent).toContain("Accepted by the worker");
    // A run its worker named no delivery for draws only the worker's part, and says why.
    button(`route:run-${PERSON}-r-long-1`).click();
    expect([...body().querySelectorAll(".stop-label")].map((x) => x.textContent)).toEqual(["Worker", "Run"]);
    expect(body().textContent).toContain("The worker named no delivery for this run");
    // A request no worker named a run for opens its steps only.
    idButton("q-0").click();
    expect(body().textContent).toContain("Dropped: no worker in time");
    expect(body().textContent).not.toContain("Worker run");
    // Open across a redraw, it stays open and is drawn again from the new state.
    button(`route:run-${ADMIN}-r-input-1`).click();
    serving.state = { ...states.degraded, runs: states.degraded.runs.filter((r) => r.id !== "r-input-1") };
    await nextPoll();
    await vi.waitFor(() => expect(body().textContent).toContain("This request is no longer reported."));
    expect(panel.open).toBe(true);
  });

  it("names a DM channel by whose DM it is", async () => {
    await open(states.degraded);
    expect($(`run-${PERSON}-r-long-1`).textContent).toContain("DM with Priya");
  });

  it("flags a worker behind the relay's release and a person who paired a new machine, without showing its address", async () => {
    await open({ ...states.degraded, relay: { ...states.degraded.relay, version: "0.48.0" } });
    const priya = $(`person-${PERSON}`).textContent!;
    expect(priya).toContain("Behind (relay v0.48.0)");
    expect(priya).toContain("Machine changed");
    expect(priya).not.toMatch(/address|203\.0/);
    await open(states.healthy);
    expect($(`person-${PERSON}`).textContent).not.toContain("Behind");
    expect($(`person-${PERSON}`).textContent).not.toContain("Machine changed");
  });

  it("Machine changed goes after a week on a page left open, though nothing else in People changed", async () => {
    await open(states.degraded);
    expect($(`person-${PERSON}`).textContent).toContain("Machine changed");
    // The same state a week and a minute later: only the relay's clock moved.
    serving.state = { ...states.degraded, now: states.degraded.now + 7 * 24 * 3600_000 + 60_000 };
    await nextPoll();
    await vi.waitFor(() => expect($(`person-${PERSON}`).textContent).not.toContain("Machine changed"));
  });

  it("Settings: where each value comes from, its problem, warnings and the restart command", async () => {
    await open(states.degraded);
    const settings = rows("settings-table").map((r) => r.textContent!);
    expect(settings.find((t) => t.startsWith("RELAY_PORT"))).toContain("Default");
    expect(settings.find((t) => t.startsWith("SLACK_BOT_TOKEN"))).toContain(".env");
    expect(settings.find((t) => t.startsWith("RELAY_QUIET_MS"))).toContain("isn't a number");
    expect($("settings-warnings").textContent).toContain("RELAY_ADMIN_HOSTS lists relay.example");
    expect($("restart-line").hidden).toBe(false);
    expect($("restart-line").querySelector("code")!.textContent).toBe(states.degraded.restartCommand);
    expect($("restart-line").textContent).toContain("If you run it under a service of your own, restart that instead.");
    await open(states.empty);
    expect($("restart-line").hidden).toBe(true);
  });

  it("Slack quota: each column's window, and each top caller's budget left", async () => {
    await open(states.degraded);
    const head = [...$("quota-owners").querySelectorAll("th")].map((th) => th.textContent);
    expect(head).toEqual(["Person", "Calls (last 10 min)", "Refused (last 1 h)", "Budget left"]);
    expect(rows("quota-owners")[0]!.textContent).toContain("2 of 40 read");
    await open(states.healthy);
    expect(rows("quota-owners")[0]!.textContent).toContain("Full");
  });

  it("with other sessions signed in, offers to sign them out and says how many went", async () => {
    await open(states.healthy);
    expect($("logout-others").hidden).toBe(true);
    await open({ ...states.healthy, sessions: 3 });
    expect($("sessions").textContent).toBe("3 sessions signed in");
    serving.action = () => json({ ok: true, signedOut: 2 });
    serving.state = { ...states.healthy, sessions: 1 };
    $("logout-others").focus();
    $("logout-others").click();
    await vi.waitFor(() => expect($("status").textContent).toBe("Signed out 2 other sessions."));
    expect(requests.find((r) => r.method === "POST")).toMatchObject({ path: "/api/logout_others", body: {} });
    await vi.waitFor(() => expect($("logout-others").hidden).toBe(true));
    // The button it was on is gone: focus goes to Sign out, next to it, not the page itself.
    await vi.waitFor(() => expect(document.activeElement).toBe($("logout")));
  });

  it("a request needing input links straight to its Slack thread, opened as a thread", async () => {
    const link = "https://example.slack.com/archives/C0123ABCD/p1700000000000100";
    const thread = `${link}?thread_ts=1700000000.000100&cid=C0123ABCD`;
    await open({ ...states.degraded, runs: states.degraded.runs.map((r) => (r.status === "needs_input" ? { ...r, link } : r)) });
    const a = [...$("queue").querySelectorAll("a")].find((x) => x.getAttribute("href") === thread)!;
    expect(a.textContent).toBe("Open in Slack");
    expect(a.getAttribute("rel")).toBe("noopener noreferrer");
    expect(a.querySelector("svg.icon")).not.toBeNull();
    // Its lane's row links to the thread too, named by its channel.
    const row = [...$(`run-${ADMIN}-r-input-1`).querySelectorAll("a")].find((x) => x.getAttribute("href") === thread);
    expect(row?.textContent).toBe("#launch-plan");
  });

  it("the theme button goes System, Light, Dark and back, and is remembered", async () => {
    localStorage.removeItem("relay-admin-theme");
    await open(states.healthy);
    const theme = $("theme");
    const html = document.documentElement;
    expect(html.dataset.theme).toBeUndefined();
    expect(theme.getAttribute("aria-label")).toBe("Theme: System. Switch to Light");
    expect(theme.querySelector("svg.icon")).not.toBeNull();
    theme.click();
    expect(html.dataset.theme).toBe("light");
    expect(localStorage.getItem("relay-admin-theme")).toBe("light");
    expect(theme.querySelector(".label")!.textContent).toBe("Light");
    theme.click();
    expect(html.dataset.theme).toBe("dark");
    expect(theme.dataset.tip).toBe("Theme: Dark. Switch to System");
    theme.click();
    expect(html.dataset.theme).toBeUndefined();
    expect(localStorage.getItem("relay-admin-theme")).toBeNull();
    // A choice made in another tab shows here too.
    localStorage.setItem("relay-admin-theme", "dark");
    window.dispatchEvent(new StorageEvent("storage", { key: "relay-admin-theme" }));
    expect(html.dataset.theme).toBe("dark");
    localStorage.removeItem("relay-admin-theme");
    window.dispatchEvent(new StorageEvent("storage", { key: "relay-admin-theme" }));
    expect(html.dataset.theme).toBeUndefined();
    // A choice made earlier is shown as soon as the page opens.
    localStorage.setItem("relay-admin-theme", "dark");
    await open(states.healthy);
    expect(html.dataset.theme).toBe("dark");
    localStorage.removeItem("relay-admin-theme");
    delete html.dataset.theme;
  });

  it("a shut lane labels only its stage that matters; opening it labels them all", async () => {
    await open(states.healthy);
    const shown = (lane: Element) => [...lane.querySelectorAll(".stop-label:not(.vh)")].map((x) => x.textContent);
    const robin = lanes()[0]!;
    expect(shown(robin)).toEqual(["Online"]);
    // The rest are still there for screen readers, and as a tooltip.
    expect([...robin.querySelectorAll(".stop-label")].map((x) => x.textContent)).toEqual(["Allowed", "Invited", "Paired", "Online"]);
    expect(robin.querySelector(".stop")!.getAttribute("title")).toBe("Allowed");
    robin.querySelector<HTMLButtonElement>(".lane-more")!.click();
    expect(shown($("lane-sheet-body"))).toEqual(["Allowed", "Invited", "Paired", "Online"]);
  });

  it("a lane's foot opens its sheet, which says what it adds, keeps its head and keeps up with each poll", async () => {
    await open(states.degraded);
    const foot = (id: string) => $(`person-${id}`).querySelector<HTMLButtonElement>(".lane-more")!;
    // Sam's lane shows some requests and leaves the finished ones out.
    expect(foot(PERSON).textContent).toMatch(/^Show (\d+ more and details|details)$/);
    expect(foot(PERSON).getAttribute("aria-haspopup")).toBe("dialog");
    foot(PERSON).click();
    expect(sheet().open).toBe(true);
    expect($("lane-sheet-title").textContent).toBe(states.degraded.names[PERSON] ?? PERSON);
    expect($("lane-sheet-body").querySelector(".lane-detail")).not.toBeNull();
    // The page's lane is unchanged behind it: no details of its own.
    expect($(`person-${PERSON}`).querySelector(".lane-detail")).toBeNull();
    // A poll that changes nothing leaves the sheet as it was, focus included.
    const unpair = button(`unpair:${PERSON}`);
    unpair.focus();
    await nextPoll();
    expect(document.activeElement).toBe(unpair);
    // Closing it puts focus back on the button that opened it.
    sheet().close();
    expect(document.activeElement).toBe(foot(PERSON));
  });

  it("an icon-only button's word is its name and its tooltip; a ? pins its explanation open", async () => {
    await open(states.degraded);
    const backup = button("backup:line");
    expect(backup.classList.contains("icon-only")).toBe(true);
    expect(backup.getAttribute("aria-label")).toBe("Back up now");
    expect(backup.dataset.tip).toBe("Back up now");
    const tip = document.getElementById("tip")!;
    backup.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" }));
    expect(tip.hidden).toBe(false);
    expect(tip.textContent).toBe("Back up now");
    backup.dispatchEvent(new PointerEvent("pointerout", { bubbles: true, pointerType: "mouse" }));
    expect(tip.hidden).toBe(true);
    // People's ? shows the explanation the Slack member ID field is described by.
    const help = document.querySelector<HTMLButtonElement>("#people .title button.help")!;
    help.click();
    expect(tip.hidden).toBe(false);
    expect(tip.textContent).toBe($("allow-hint").textContent);
    expect($("allow-user").getAttribute("aria-describedby")).toContain("allow-hint");
    help.click();
    expect(tip.hidden).toBe(true);
  });

  it("an icon-only button shows it's working with aria-busy, and its word comes back after", async () => {
    let finish: (r: Response) => void = () => {};
    serving.action = (() => new Promise<Response>((resolve) => (finish = resolve))) as unknown as typeof serving.action;
    await open(states.degraded);
    button("backup:line").click();
    await vi.waitFor(() => expect(button("backup:line").getAttribute("aria-busy")).toBe("true"));
    finish(json({ ok: true, file: "x.db" }));
    await vi.waitFor(() => expect(button("backup:line").hasAttribute("aria-busy")).toBe(false));
    expect(button("backup:line").querySelector(".label")!.textContent).toBe("Back up now");
  });

  it("each ? has a name and is described by its explanation, beside its heading rather than in it", async () => {
    await open(states.healthy);
    for (const id of ["in-effect", "people", "history"]) {
      const help = document.querySelector<HTMLButtonElement>(`#${id} .title button.help`)!;
      expect(help.getAttribute("aria-label"), id).toBeTruthy();
      const described = document.getElementById(help.getAttribute("aria-describedby")!)!;
      expect(described.textContent!.length, id).toBeGreaterThan(40);
      expect($(`${id}-title`).querySelector("button"), id).toBeNull();
    }
  });

  it("the filter says when its menu is open, and Drop is busy everywhere it's drawn", async () => {
    await open(states.degraded);
    const filter = $("history-filter");
    expect(filter.getAttribute("aria-expanded")).toBe("false");
    filter.click();
    expect(filter.getAttribute("aria-expanded")).toBe("true");
    filter.click();
    expect(($("panel") as HTMLDialogElement).open).toBe(false);
    expect(filter.getAttribute("aria-expanded")).toBe("false");
    let finish: (r: Response) => void = () => {};
    serving.action = (() => new Promise<Response>((resolve) => (finish = resolve))) as unknown as typeof serving.action;
    button(`route:held-${OTHER}-q-1`).click();
    $("panel-body").querySelector<HTMLButtonElement>("button[data-key^='drop:']")!.click();
    await vi.waitFor(() => {
      for (const b of document.querySelectorAll<HTMLButtonElement>(`button[data-key="drop:${OTHER}:q-1"]`)) expect(b.disabled).toBe(true);
    });
    finish(json({ ok: true, told: true }));
  });

  it("has a tick per section beside the page, each with a preview card, and the Relay part opens with the quota and ends with backups", async () => {
    await open(states.healthy);
    const ticks = [...document.querySelectorAll<HTMLAnchorElement>("#ticks a")];
    expect(ticks.map((a) => a.getAttribute("href"))).toEqual(["#now", "#people", "#history", "#quota", "#settings", "#log-section", "#backup"]);
    for (const a of ticks) expect(document.getElementById(a.getAttribute("href")!.slice(1)), a.href).not.toBeNull();
    // Hovering a tick shows its card: its name and what's in its section now (the relay's state too).
    const card = document.getElementById("tick-card")!;
    ticks[3]!.dispatchEvent(new PointerEvent("pointerenter"));
    expect(card.hidden).toBe(false);
    expect(document.getElementById("tick-card-title")!.textContent).toBe("Slack quota");
    expect(document.getElementById("tick-card-lines")!.textContent).toContain("Not throttled");
    ticks[0]!.dispatchEvent(new PointerEvent("pointerenter"));
    expect(document.getElementById("tick-card-lines")!.textContent).toMatch(/Slack: connected/);
    ticks[6]!.dispatchEvent(new PointerEvent("pointerenter"));
    expect(document.getElementById("tick-card-title")!.textContent).toBe("Backups");
    document.getElementById("ticks")!.dispatchEvent(new PointerEvent("pointerleave"));
    expect(card.hidden).toBe(true);
    // Screen readers get what each card says, kept up to date, from each tick's description.
    const desc = (href: string) => document.getElementById(document.querySelector(`#ticks a[href="${href}"]`)!.getAttribute("aria-describedby")!)!.textContent;
    expect(desc("#quota")).toContain("Not throttled");
    expect(desc("#backup")).toBeTruthy();
    for (const href of ["#now", "#people", "#history"]) expect(desc(href), href).toBeTruthy();
    expect(desc("#now")).toContain("Slack:");
    // Only the ticks point at them: the header's tabs don't.
    expect(document.querySelectorAll("nav.tabs a[aria-describedby]")).toHaveLength(0);
    // Keyboard: focus shows the card, blur hides it; Esc and scrolling hide it too.
    ticks[1]!.focus();
    expect(card.hidden).toBe(false);
    expect(document.getElementById("tick-card-title")!.textContent).toBe("People");
    ticks[1]!.blur();
    expect(card.hidden).toBe(true);
    ticks[2]!.dispatchEvent(new PointerEvent("pointerenter"));
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(card.hidden).toBe(true);
    ticks[2]!.dispatchEvent(new PointerEvent("pointerenter"));
    window.dispatchEvent(new Event("scroll"));
    expect(card.hidden).toBe(true);
    expect([...document.querySelectorAll("#relay .part")].map((x) => x.id)).toEqual(["quota", "settings", "log-section", "backup"]);
  });

  it("an open tick card keeps up with a new state", async () => {
    await open(states.healthy);
    const quota = document.querySelector<HTMLAnchorElement>('#ticks a[href="#quota"]')!;
    quota.dispatchEvent(new PointerEvent("pointerenter"));
    expect(document.getElementById("tick-card-lines")!.textContent).toContain("Not throttled");
    serving.state = { ...states.healthy, quota: { ...states.healthy.quota, paused: [{ client: "posts", until: states.healthy.now + 30_000 }] } };
    await nextPoll();
    await vi.waitFor(() => expect(document.getElementById("tick-card-lines")!.textContent).toContain("Throttled"));
    expect(document.getElementById("tick-card")!.hidden).toBe(false);
  });
  it("shows the avatar beside the page's name, as decoration", async () => {
    await open(states.healthy);
    const mark = document.querySelector<HTMLImageElement>(".brand .brand-mark")!;
    expect(mark.getAttribute("src")).toBe("/favicon.png");
    expect(mark.getAttribute("alt")).toBe("");
  });

  it("buttons keep their icon when their word changes (Working…), and the bar's buttons keep a label", async () => {
    await open(states.degraded);
    const close = button("close:U0GONE001");
    expect(close.querySelector("svg.icon")).not.toBeNull();
    expect(close.querySelector(".label")!.textContent).toBe("Close it now");
    for (const id of ["logout", "logout-others"]) {
      expect($(id).querySelector("svg.icon"), id).not.toBeNull();
      expect($(id).getAttribute("aria-label"), id).toBeTruthy();
    }
    // A form's submit keeps its icon too, and its word is what's restored after Working….
    const submit = $("allow-form").querySelector<HTMLButtonElement>("button[type=submit]")!;
    expect(submit.querySelector("svg.icon")).not.toBeNull();
    expect(submit.dataset.text).toBe("Allow and invite");
  });
});
