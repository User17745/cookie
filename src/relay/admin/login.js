// The admin page's sign-in: sends the password, then opens the page. Locked after too many tries.
//
// It's an ES module. The message helpers are exported so test/admin-page.test.ts can test them in
// Node; the form is wired up only where there's a document (see the end of the file).

// The theme chosen on the admin page (admin.js THEME_KEY): applied here too, so signing in doesn't
// flash the other one. "system", or nothing stored, leaves it to the OS.
if (typeof document !== "undefined") {
  try {
    const theme = localStorage.getItem("relay-admin-theme");
    if (theme === "light" || theme === "dark") document.documentElement.dataset.theme = theme;
  } catch {
    // No storage: the OS's setting.
  }
}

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

if (typeof document !== "undefined") {
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();
}
