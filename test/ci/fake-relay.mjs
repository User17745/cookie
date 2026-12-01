// A relay that says yes: this key is paired, a worker is connected, Slack is up. Lets CI's install
// job run the real installer (which skips pairing for a paired key) and a green `doctor`.
// Usage: node test/ci/fake-relay.mjs [port]   (default 8799; runs until killed)
import http from "node:http";

const port = Number(process.argv[2] ?? 8799);
const answers = {
  "/health": "ok",
  "/ready": { ready: true, checks: { slack: true, db: true } },
  "/me": { paired: true, online: true, owner: "UCI0000000" },
};
http
  .createServer((req, res) => {
    const body = answers[new URL(req.url ?? "/", "http://x").pathname];
    if (body === undefined) return void res.writeHead(404).end();
    res.writeHead(200, { "content-type": typeof body === "string" ? "text/plain" : "application/json" });
    res.end(typeof body === "string" ? body : JSON.stringify(body));
  })
  .listen(port, "127.0.0.1", () => console.log(`fake relay on http://127.0.0.1:${port}`));
