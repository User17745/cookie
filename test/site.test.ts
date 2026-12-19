// The landing page repeats a few things from the install guide. These checks keep the copies the same.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = path.join(import.meta.dirname, "..");
const site = fs.readFileSync(path.join(root, "site", "index.html"), "utf8");
const guide = fs.readFileSync(path.join(root, "docs", "INSTALL.md"), "utf8");

/** Undoes the few HTML escapes the page uses inside <code>. */
const fromHtml = (s: string) =>
  s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&");

describe("video tour", () => {
  const tour = fs.readFileSync(path.join(root, "site", "tour.html"), "utf8");
  const readme = fs.readFileSync(path.join(root, "README.md"), "utf8");

  it("has every clip and poster the tour page points to", () => {
    const files = [...tour.matchAll(/(?:src|poster)="(media\/[^"]+)"/g)].map((m) => m[1]!);
    expect(files.length).toBeGreaterThan(10);
    for (const file of files) expect(fs.existsSync(path.join(root, "site", file)), file).toBe(true);
  });

  it("has every GIF the README shows", () => {
    const gifs = [...readme.matchAll(/\]\((site\/media\/[^)]+\.gif)\)/g)].map((m) => m[1]!);
    expect(gifs.length).toBeGreaterThan(0);
    for (const gif of gifs) expect(fs.existsSync(path.join(root, gif)), gif).toBe(true);
  });

  it("is linked from the landing page, and its section links land", () => {
    expect(site).toContain('href="tour.html"');
    const ids = new Set([...tour.matchAll(/ id="([^"]+)"/g)].map((m) => m[1]));
    for (const [, id] of tour.matchAll(/href="#([^"]+)"/g)) expect(ids.has(id), id).toBe(true);
    for (const [, id] of readme.matchAll(/tour\.html#([\w-]+)/g)) expect(ids.has(id), id).toBe(true);
  });
});

describe("setup guides", () => {
  const setup = fs.readFileSync(path.join(root, "site", "setup.html"), "utf8");

  it("has every image it points to", () => {
    const files = [...setup.matchAll(/src="(media\/[^"]+)"/g)].map((m) => m[1]!);
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) expect(fs.existsSync(path.join(root, "site", file)), file).toBe(true);
  });

  it("is linked from the landing page, and its section links land", () => {
    expect(site).toContain('href="setup.html"');
    const ids = new Set([...setup.matchAll(/ id="([^"]+)"/g)].map((m) => m[1]));
    for (const [, id] of setup.matchAll(/href="#([^"]+)"/g)) expect(ids.has(id), id).toBe(true);
    for (const [, id] of site.matchAll(/href="setup\.html#([\w-]+)"/g)) expect(ids.has(id), id).toBe(true);
  });

  it("gives the same own-relay commands as the install guide", () => {
    for (const cmd of [
      "curl -fsSL https://raw.githubusercontent.com/User17745/cookie/main/install.sh | sh -s -- --own-relay",
      '$env:INSTALL_ARGS="--own-relay"; irm https://raw.githubusercontent.com/User17745/cookie/main/install.ps1 | iex',
    ])
      expect(fromHtml(setup)).toContain(cmd);
  });
});

describe("landing page", () => {
  it("has the same agent prompt as the install guide", () => {
    const page = site.match(/<div class="term prompt" data-copy><pre><code>([\s\S]*?)<\/code>/)?.[1];
    const doc = guide.match(/Paste this to your agent[^\n]*\n\n```\n([\s\S]*?)\n```/)?.[1];
    expect(page).toBeDefined();
    expect(doc).toBeDefined();
    expect(fromHtml(page!).trim()).toBe(doc!.trim());
  });

  it("leads with --own-relay, as the guide's own-relay commands do", () => {
    for (const cmd of [
      "curl -fsSL https://raw.githubusercontent.com/User17745/cookie/main/install.sh | sh -s -- --own-relay",
      '$env:INSTALL_ARGS="--own-relay"; irm https://raw.githubusercontent.com/User17745/cookie/main/install.ps1 | iex',
    ]) {
      expect(guide).toContain(cmd);
      expect(fromHtml(site)).toContain(cmd);
    }
  });
});
