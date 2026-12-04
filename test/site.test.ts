// The landing page repeats a few things from the install guide. These checks keep the copies the same.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = path.join(import.meta.dirname, "..");
const site = fs.readFileSync(path.join(root, "site", "index.html"), "utf8");
const guide = fs.readFileSync(path.join(root, "docs", "INSTALL.md"), "utf8");

/** Undoes the few HTML escapes the page uses inside <code>. */
const unescape = (s: string) =>
  s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&");

describe("landing page", () => {
  it("has the same agent prompt as the install guide", () => {
    const page = site.match(/<div class="term prompt" data-copy><pre><code>([\s\S]*?)<\/code>/)?.[1];
    const doc = guide.match(/Paste this to your agent[^\n]*\n\n```\n([\s\S]*?)\n```/)?.[1];
    expect(page).toBeDefined();
    expect(doc).toBeDefined();
    expect(unescape(page!).trim()).toBe(doc!.trim());
  });

  it("leads with --own-relay, as the guide's own-relay commands do", () => {
    for (const cmd of [
      "curl -fsSL https://raw.githubusercontent.com/User17745/cookie/main/install.sh | sh -s -- --own-relay",
      '$env:INSTALL_ARGS="--own-relay"; irm https://raw.githubusercontent.com/User17745/cookie/main/install.ps1 | iex',
    ]) {
      expect(guide).toContain(cmd);
      expect(unescape(site)).toContain(cmd);
    }
  });
});
