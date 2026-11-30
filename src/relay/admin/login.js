// The admin page's sign-in: sends the password, then opens the page. Locked after too many tries.
"use strict";

document.addEventListener("DOMContentLoaded", () => {
  const form = document.getElementById("login-form");
  const input = document.getElementById("password");
  const toggle = document.getElementById("toggle");
  const submit = document.getElementById("submit");
  const message = document.getElementById("login-message");
  const caps = document.getElementById("caps");
  let countdown = null;

  const say = (text) => {
    message.textContent = text;
    input.setAttribute("aria-invalid", text ? "true" : "false");
  };

  /** Disables the form until the lock ends, counting down. */
  function lock(ms) {
    clearInterval(countdown);
    const until = Date.now() + ms;
    const tick = () => {
      const left = Math.ceil((until - Date.now()) / 1000);
      if (left <= 0) {
        clearInterval(countdown);
        submit.disabled = false;
        input.disabled = false;
        say("");
        input.focus();
        return;
      }
      say(`Too many wrong tries. Try again in ${left} s.`);
    };
    submit.disabled = true;
    input.disabled = true;
    tick();
    countdown = setInterval(tick, 1000);
  }

  toggle.addEventListener("click", () => {
    const show = input.type === "password";
    input.type = show ? "text" : "password";
    toggle.textContent = show ? "Hide" : "Show";
    toggle.setAttribute("aria-pressed", String(show));
    input.focus();
  });

  for (const ev of ["keydown", "keyup"]) input.addEventListener(ev, (e) => (caps.hidden = !(e.getModifierState && e.getModifierState("CapsLock"))));
  input.addEventListener("input", () => message.textContent && !submit.disabled && say(""));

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
      const data = await res.json().catch(() => ({}));
      if (res.ok) return window.location.replace("/");
      input.value = "";
      if (res.status === 429) return lock(data.retryInMs || 60000);
      say(data.triesLeft ? `Wrong password. ${data.triesLeft} ${data.triesLeft === 1 ? "try" : "tries"} left before a 1-minute lock.` : "Wrong password.");
      input.focus();
    } catch {
      say("Can't reach the relay. Is it running?");
    } finally {
      submit.textContent = "Sign in";
      if (!input.disabled) submit.disabled = false;
    }
  });
});
