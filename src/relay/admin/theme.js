// The theme chosen with the admin page's theme button, applied before the page is first drawn: a
// plain script (not a module, not deferred) in the <head> of the admin page and the sign-in page,
// so neither shows the other theme first. The CSP allows it (script-src 'self').
//
// The choice is kept in this browser's localStorage under "relay-admin-theme" (admin.js THEME_KEY):
// "light" or "dark". Nothing stored ("system") leaves the colours to the OS (admin.css).
(() => {
  try {
    const theme = localStorage.getItem("relay-admin-theme");
    if (theme === "light" || theme === "dark") document.documentElement.dataset.theme = theme;
  } catch {
    // No storage (a private window, blocked site data): the OS's setting.
  }
})();
