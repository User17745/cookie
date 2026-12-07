// The admin page's sign-in: sends the password, then opens the page. Locked after too many tries.
//
// It's an ES module. The message helpers are exported so test/admin-page.test.ts can test them in
// Node; the form is wired up only where there's a document (see the end of the file).

/** Used when a 429 doesn't say how long the lock lasts. */
const DEFAULT_LOCK_MS = 60_000;
const CLI_STILL_WORKS = "The relay's command line still works on its machine.";

/** A lock's length in minutes and seconds: "45 s", "1 min", "2 min 5 s". */
export function duration(ms) {
  const s = Math.max(0, Math.ceil(ms / 1000));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  return s % 60 ? `${m} min ${s % 60} s` : `${m} min`;
}

/**
 * What to tell someone after a sign-in that didn't work, from the answer's status and JSON body:
 * `text` for the message, and `lockMs` when sign-in is locked for a while.
 */
export function signInMessage(status, data = {}) {
  if (status === 401) {
    const left = data.triesLeft;
    if (!left) return { text: "Wrong password." };
    // This address's own tries and next lock: the relay never says how close the lock for everyone is.
    const lock = typeof data.nextLockMs === "number" ? ` for ${duration(data.nextLockMs)}` : "";
    return { text: `Wrong password. ${left} ${left === 1 ? "try" : "tries"} left before sign-in is locked here${lock}.` };
  }
  if (status === 429) {
    const lockMs = data.retryInMs || DEFAULT_LOCK_MS;
    const text =
      data.scope === "everyone"
        ? `Too many wrong passwords from different places, so sign-in is locked for everyone for ${duration(lockMs)}. ${CLI_STILL_WORKS}`
        : `Too many wrong passwords, so sign-in is locked here for ${duration(lockMs)}. ${CLI_STILL_WORKS}`;
    return { text, lockMs };
  }
  return { text: data.error ? `Sign-in failed: ${data.error}.` : `Sign-in failed (${status}).` };
}

/** What the page says when the admin page sent someone back here (?expired=1, or =change during a change). */
export function expiredMessage(expired) {
  if (!expired) return "";
  const ended = "Your session ended (12 h limit or relay restart). Sign in again";
  return expired === "change" ? `${ended}; your last change wasn't made.` : `${ended}.`;
}

function start() {
  watchingAvatar();
  fitToVisibleArea();
  const form = document.getElementById("login-form");
  const input = document.getElementById("password");
  const toggle = document.getElementById("toggle");
  const submit = document.getElementById("submit");
  const message = document.getElementById("login-message");
  const caps = document.getElementById("caps");
  const countdown = document.getElementById("countdown");
  let timer = null;

  /** The message (announced once, as an alert); `invalid` marks the password field. */
  const say = (text, invalid = true) => {
    message.textContent = text;
    input.setAttribute("aria-invalid", text && invalid ? "true" : "false");
  };

  /** The password field's description: the message, and the Caps Lock warning while it shows. */
  const describe = () => input.setAttribute("aria-describedby", caps.hidden ? "login-message" : "caps login-message");

  /**
   * Disables the form until the lock ends. The message is announced once; the countdown under it
   * isn't a live region, so it doesn't speak every second.
   */
  function lock(ms) {
    clearInterval(timer);
    const until = Date.now() + ms;
    const tick = () => {
      const left = until - Date.now();
      if (left <= 0) {
        clearInterval(timer);
        countdown.hidden = true;
        submit.disabled = false;
        input.disabled = false;
        say("");
        input.focus();
        return;
      }
      countdown.textContent = `Try again in ${duration(left)}.`;
    };
    submit.disabled = true;
    input.disabled = true;
    countdown.hidden = false;
    tick();
    timer = setInterval(tick, 1000);
  }

  toggle.addEventListener("click", () => {
    const show = input.type === "password";
    input.type = show ? "text" : "password";
    // The name stays "Show password"; aria-pressed (and its pressed look) says whether it's shown.
    toggle.setAttribute("aria-pressed", String(show));
    input.focus();
  });

  for (const ev of ["keydown", "keyup"])
    input.addEventListener(ev, (e) => {
      const on = Boolean(e.getModifierState?.("CapsLock"));
      if (caps.hidden === !on) return;
      caps.hidden = !on;
      describe();
    });
  input.addEventListener("input", () => message.textContent && !submit.disabled && say(""));

  const expired = expiredMessage(new URLSearchParams(window.location.search).get("expired"));
  if (expired) say(expired, false);

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!input.value) return say("Enter the password.");
    submit.disabled = true;
    submit.textContent = "Signing in…";
    try {
      const res = await fetch("/login", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-relay-admin": "1" },
        body: JSON.stringify({ password: input.value }),
      });
      if (res.ok) return window.location.replace("/");
      const data = await res.json().catch(() => ({}));
      const answer = signInMessage(res.status, data);
      if (res.status === 401 || res.status === 429) input.value = "";
      say(answer.text);
      if (answer.lockMs) return lock(answer.lockMs);
      input.focus();
    } catch {
      say("Can't reach the relay. Is it running?");
    } finally {
      submit.textContent = "Sign in";
      if (!input.disabled) submit.disabled = false;
    }
  });
}

/**
 * The page is exactly the visible area, so nothing scrolls: --vvh (its height) and --vvt (how far
 * the visible area is from the top), which admin.css's .login-page uses. When a phone's keyboard
 * opens, the visible area shrinks: the card stays on the keyboard's top edge with the password and
 * Sign in in view. (iOS doesn't resize the page for its keyboard, so 100dvh alone isn't enough.)
 */
function fitToVisibleArea() {
  const vv = window.visualViewport;
  if (!vv) return;
  const root = document.documentElement;
  const fitPage = () => {
    root.style.setProperty("--vvh", `${Math.round(vv.height)}px`);
    root.style.setProperty("--vvt", `${Math.round(vv.offsetTop)}px`);
  };
  vv.addEventListener("resize", fitPage);
  vv.addEventListener("scroll", fitPage);
  fitPage();
}

/** How far a pupil's middle may be from its eye's, in the picture's units (the eye's white is drawn at r 23.4, the pupil r 17.9: 5.5 apart). */
const PUPIL_REACH = 5;

/**
 * Where a pupil sits, looking from its eye's middle (ex, ey) toward a point (x, y): along that line,
 * at most PUPIL_REACH away, so it never leaves the eye. All in the drawing's units.
 * @param {number} ex
 * @param {number} ey
 * @param {number} x
 * @param {number} y
 */
export function pupilOffset(ex, ey, x, y) {
  const dx = x - ex;
  const dy = y - ey;
  const d = Math.hypot(dx, dy);
  if (!d) return { dx: 0, dy: 0 };
  // Close to the eye it moves less, so the pupil doesn't jump when the pointer is right on it.
  const k = Math.min(PUPIL_REACH, d / 8) / d;
  return { dx: Math.round(dx * k * 10) / 10, dy: Math.round(dy * k * 10) / 10 };
}

/**
 * The avatar's eyes. They look at the pointer (a mouse, or a finger on a phone, which has no
 * pointer to follow between touches); while the password field has focus and nothing points,
 * at the end of what's typed; and they shut while the password is shown. It moves the pupils
 * through SVG attributes (transform), not styles, which the CSP allows. A reduced-motion setting
 * keeps them still and looking ahead.
 */
function watchingAvatar() {
  const svg = /** @type {SVGSVGElement | null} */ (document.getElementById("avatar"));
  const input = /** @type {HTMLInputElement} */ (document.getElementById("password"));
  if (!svg) return;
  // Shown password: eyes shut (the toggle sets the field's type). Not motion, so always.
  new MutationObserver(() => svg.classList.toggle("shut", input.type === "text")).observe(input, { attributes: true, attributeFilter: ["type"] });
  // Following and blinking are motion: a reduced-motion setting keeps the eyes still.
  if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
  // Each eye of the picture (avatar.png, in a 128-unit box): the middle of its white, and where its
  // pupil sits in the picture (a little off-middle: it glances), which the pupil moves from.
  const pupils = [
    { el: document.getElementById("pupil-l"), x: 32.8, y: 50.2, restX: 34.8, restY: 50.6 },
    { el: document.getElementById("pupil-r"), x: 86.2, y: 50.2, restX: 83.5, restY: 50.6 },
  ];
  /** Looks at a point on the screen. */
  const look = (/** @type {number} */ clientX, /** @type {number} */ clientY) => {
    const r = svg.getBoundingClientRect();
    if (!r.width) return;
    // The point in the picture's units (its viewBox is 128 wide).
    const x = ((clientX - r.left) / r.width) * 128;
    const y = ((clientY - r.top) / r.height) * 128;
    for (const p of pupils) {
      const o = pupilOffset(p.x, p.y, x, y);
      const dx = Math.round((p.x + o.dx - p.restX) * 10) / 10;
      const dy = Math.round((p.y + o.dy - p.restY) * 10) / 10;
      p.el?.setAttribute("transform", `translate(${dx} ${dy})`);
    }
  };
  /** Looks at the end of what's typed in the password field (roughly: its text is hidden). */
  const lookAtTyping = () => {
    const r = input.getBoundingClientRect();
    const typed = Math.min(input.value.length, 30) / 30;
    look(r.left + 12 + typed * (r.width - 24), r.top + r.height / 2);
  };
  document.addEventListener("pointermove", (e) => look(e.clientX, e.clientY), { passive: true });
  document.addEventListener("pointerdown", (e) => look(e.clientX, e.clientY), { passive: true });
  input.addEventListener("input", lookAtTyping);
  input.addEventListener("focus", lookAtTyping);
  // A blink now and then.
  setInterval(() => {
    svg.classList.add("blink");
    setTimeout(() => svg.classList.remove("blink"), 160);
  }, 4200);
}

if (typeof document !== "undefined") {
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();
}
