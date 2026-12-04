# Backlog

Known work that is deliberately not done yet, collected from PRs #44 to #46 and `RELAY.md`
(2026-11-27). Remove an item when it ships, and say which PR shipped it.

## Features not built

From #45's "Not in this PR". These are ideas from [Switch](https://github.com/sandbox-quantum/switch);
any of them would be re-implemented, not ported, because of its licence.

- **Edit or withdraw a request** before it's sent to the agent.
- **Per-request workspace or model**, instead of the one set in `~/.cookiebot/.env`.
- **Daily digest.** Jira and GitHub should share one summary, not have one each (see `JIRA.md`,
  "Not in this version").
- **Soft limits.** Not specified yet; Switch has them.
- **Masking text files** that come in as attachments, not only message text.
- **Pairing confirmation.** Not specified yet; Switch has it.
- **T3 approvals and interrupt** from Slack. These are blocked until the `t3` CLI supports them.

From v0.30.0 (Jira on every `jira` CLI profile):

- **Link prompts on every site.** The relay keeps one Jira site per person (`relay.watchLinks`), so
  a pasted ticket link prompts only for the first profile's site. Several sites need a relay change.
- **`take BUG-1` when two sites have `BUG`.** Cookie asks you to hand it over on the ticket instead.
  A way to name the site in Slack (say, a pasted link) would settle it.

From `RELAY.md`, "Build order":

- **Onboard a second person.** Only the admin's worker is paired so far.

From the install work (v0.37.0), on the back burner:

- **The installer's default relay is the owner's own domain** (`DEFAULT_RELAY_URL` in
  `scripts/install.mjs`, and `DEFAULT_SCRIPT_BASE` for invites). That arguably breaks the "no
  owner-specific names" rule. Kept for now. One way out: a placeholder default, with invites
  always carrying `--relay` (set `RELAY_PUBLIC_URL`).
- **Automatic updates** (of the app; the team skills update themselves daily since v0.43.0,
  `src/worker/skills-update.ts`). Releases exist now (`v0.36.0` on). What's missing is an updater the
  restart doesn't kill: on Linux `systemctl restart` ends every process in the worker's cgroup, so
  it needs its own unit (`systemd-run --user`), and an equivalent on macOS and Windows.

## Known gaps (low severity)

These are left until one of them causes a real problem.

**Possible double handling** (#44). The design favours handling a request twice over losing it.

- A crash part-way through a follow-up, `stop` or `retry` can handle it twice.
- A relay call cut off mid-flight may already have posted, and gets retried.
- Two worker processes on the same key can both handle a request.
- **Jira:** if the worker dies after Jira accepts a comment but before the reply comes back, a
  resend posts the comment again.
- **After a restart:** a failed or `needs_input` GitHub turn can tag the owner again during that
  window.

**Turn state** (#46):

- The record of which end-of-turn steps already ran is kept in memory. After a restart, the end of
  a turn re-runs in full.
- A `/cook` that stalls into `needs_input`, or is closed as "answered in one run", stays unmarked
  and can run again.
- When two `test` requests race on one Jira ticket, the second one's note is dropped.

**GitHub own-PR enrolment** (#46). If the worker stops during the hand-over of a `/cook` on your
own PR, the PR isn't enrolled for watching. The fix is to enrol before the origin is saved, but that
changes when every own-PR `/cook` enrols.

**Relay read window and budget**:

- Channels shared with another organisation are refused for requests and reads, not for posts or
  files: a worker can still post, react, upload, or download a file shared there, in one its owner
  is in.
- The "another Slack team" check compares the sender's team with the relay's own, so on Enterprise
  Grid it may refuse colleagues from a sibling workspace (`RELAY_ALLOW_EXTERNAL=on` lifts it).
- Budgets and read grants live in memory: a relay restart fills buckets and forgets grants, so a worker
  picking up a request across the restart gets an "unavailable" transcript for it.

**Long replies split across messages** (#46):

- A split can land inside a Markdown table. Code blocks are safe since #45.
- In standalone mode (no relay), a table in any part but the last shows as raw `|` text.

## Rejected

- **SM-5b:** tagging the owner again for a second approval in the same turn. The tests say once per
  turn, on purpose.
