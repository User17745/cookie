# Load test: one relay, a whole team

`scripts/load/` answers "can one relay carry N teammates?" with a measurement instead of a code
reading. It runs the real relay and real workers against a fake Slack, follows every request end to
end, and ends each scenario with PASS or FAIL.

```sh
pnpm load --scenario steady --workers 50 --minutes 15      # one scenario
pnpm load --scenario all                                   # the suite (about 3 hours at 50 workers)
pnpm load --scenario ramp --lift users.info                # see past a known bottleneck
```

Results go to `data/load-test/` (git-ignored): `summary.md`, and for each scenario `result.json`
(checks and facts) and `relay.log`. Nothing touches a live relay, Slack, T3 or `~/.cookiebot`: it
uses temp folders, free ports and fake keys. A run needs a quiet machine. It checks its own event
loop and marks the run INVALID if the generator, rather than the relay, was the busy one.

## What runs

- **The fake Slack** (`fake-slack.ts`). The relay's real Bolt WebClients talk to it over HTTP, so
  their 429 handling, retries and queue pauses behave as they do in production. It enforces
  Slack's documented tiers per method for the whole app (`METHOD_TIER`), and about one
  `chat.postMessage` a second per channel. Over a limit it answers 429 with `Retry-After`. It
  serves long threads in pages, shared files (logs and screenshots of 0.1–5 MB) and uploads, and
  sends the bot's own posts back as message events.
- **The relay** (`relay.ts`), in its own process, so the event-loop delay measured is the relay's
  alone. It's wired like `src/relay/main.ts`: two Slack clients, the rate-limit hooks, production
  settings (15 s quiet window, default budgets), and a file-backed `relay.db` pre-filled to where a
  busy relay sits (50,000 events). Runs aren't seeded: each worker replaces its owner's runs with its
  own report when it connects, as in production. Only Socket Mode is replaced: Slack events
  arrive over IPC.
- **N workers** (`run.ts`), each a real `RelayClient` + `Worker` + `Supervisor` + `SlackAdapter` with
  the features the relay's hello turns on (buttons, the private form). Their agent is a stub that
  works for a log-normal time (median 3 min, capped by `--max-think`), writes a progress note every
  10–60 s (so status lines are posted and edited), then answers. One answer in five is long enough to
  be split, and one in ten attaches a report file of 0.5–5 MB.
- **Traffic per person.** `--rate` requests an hour (default 10, a busy hour):
  - 45 % are DMs, the rest @mentions in their team channel or a 51-person all-hands, half of those in
    a 120-message thread;
  - 20 % carry a file;
  - a third of channel answers get a tagged follow-up in the same thread a few minutes later;
  - message endings vary, which changes the quiet window.
  On top of that, 30 chatter messages an hour and 4 Jira/GitHub-style cards an hour, each edited
  three times.
- **Watchers.** `/ready` is polled every 2 s and the admin page's `/api/state` every 5 s.

Every request carries a token (`LT-n`), followed from the Slack event to the worker, the agent's
prompt and the answer posted back.

## Scenarios

| Scenario | What it does |
|---|---|
| `steady` | The traffic above for `--minutes`. |
| `burst` | Everyone asks at the same second, then steady traffic. |
| `restart` | The relay stops and starts part-way. Slack events during the gap are dropped, not replayed. |
| `churn` | About every 10 s a worker drops off (a laptop sleeping), mostly back within 2 minutes. |
| `runaway` | One extra worker posts, edits and reacts in a tight loop. |
| `reads-paused` | Slack refuses `conversations.history`/`replies` for 60 s. |
| `ramp` | `steady` at 50, 100 and 200 workers. |
| `control-stall`, `control-nobudget` | Negative controls. They must FAIL, or the checks prove nothing. See below. `--scenario control` runs `control-stall`; `--scenario runaway` runs the budgeted runaway and then `control-nobudget`. |

The negative controls:
- **`control-stall`** stalls the relay's event loop 300 ms every 2 s.
- **`control-nobudget`** lifts the per-person budgets under a runaway.

## Checks

Fixed in `LIMITS` (`run.ts`):

| Area | Check | Limit |
|---|---|---|
| Correctness | Requests lost (no worker, no agent, or no reply) | 0 |
| | Answered twice, or outside their own thread | 0 |
| Relay event loop | Worst 5-second p99 | 50 ms |
| | Worst single stall | 250 ms |
| Latency | Pickup overhead (Slack event to worker, beyond the quiet window), p95 | 10 s |
| | Agent done to reply in Slack, p95 | 15 s (includes the worker's 10 s poll) |
| Watchers | `/api/state` p95 | 500 ms |
| | `/ready` p95 | 200 ms |
| Slack | 429s for going over a limit (each one pauses a whole client for everyone) | 0 |
| | Budget refusals for normal people | 0 |
| Health | Error-like log lines | 0 |
| | RSS growth over the second half | 60 MB |
| Restart | Every worker back after a restart | 60 s |
| Runaway | Calls the relay forwards from it | 130 a minute (its budgets' worth) |

The limit values were set before the first run and haven't moved. What some checks *measure* was
corrected after early runs showed the harness was wrong, not the relay. Each correction was checked
against the relay's or worker's documented behaviour:

- **Reply latency leaves out queued turns.** A turn with a follow-up queued behind it waits for that
  turn too, which is agent time, not posting time. These are counted as `followedTurns`.
- **Answers to batched messages.** Messages from one person sent close together are one batch,
  answered under the last of them. In a DM, any answer in that DM counts. In a channel, an answer
  under the same person's message sent within a minute counts (reported as
  `answeredUnderLaterMessage`).
- **Pickup overhead is measured from when the batch could close.** That's its last message plus
  that message's quiet window (`quietWindowFor`), not from each message's arrival.
- **Churn.** Requests whose owner's worker was away longer than the relay holds them (2 min) are
  excused (`requestsExcusedOwnerAway`). Latency while the owner's worker was away isn't the relay's.
- **Restart.** `relay_disconnected` lines while the relay is down are expected, and the first 30 s
  after it comes back are start-up.
- **Harness bugs fixed along the way.** The stub's run IDs now carry `ordinal:N` as T3's do (the
  supervisor orders turns by it), and its answers don't change between polls. Forced 429s are
  counted apart from real ones. The runaway check counts calls the relay forwarded, not posts Slack
  allowed, because Slack's per-channel limit capped both.

## What it can't prove

- **Slack's real limits.** The tiers come from Slack's docs; Slack allows short bursts and can
  change them. `--limits 0.5` halves every limit and `--lift <method>` removes one, to see headroom
  either way. The per-channel post burst (`--post-burst`, default 5) is a guess.
- **`Retry-After` values.** The fake's are short (the time until the oldest call leaves the minute).
  That makes a backlog show up as many quick 429s; Slack may ask for longer waits instead.
- **What isn't in the loop.**
  - Socket Mode delivery, the Cloudflare tunnel and real network latency between workers and the
    relay;
  - Slack holding and replaying events while the app is down;
  - button clicks, private-value forms and the follow-up "Yes/No" asks;
  - Jira and GitHub themselves (only their Slack side is simulated);
  - the daily backup.
- **One machine.** The relay, fake Slack and every worker share its CPUs.

## Results (2026-12-07, v0.54.0, 10-CPU Mac, Node 26)

Busy-hour traffic, 50 workers unless the table says otherwise. Runs marked "users.info lifted" had
no limit on that method, to measure what's behind it.

| Run | Requests | Lost | Loop p99 / max (ms) | Pickup overhead p95 / max | Reply p95 | Slack 429s | Peak `users.info` / `chat.update` a minute | Verdict |
|---|---|---|---|---|---|---|---|---|
| steady, 15 min | 137 | 0 | 18 / 66 | 5 ms / 0.7 s | 9.5 s | 0 | 99 of 100 / 45 of 50 | PASS |
| burst | 104 | 0 | 22 / 57 | 5.5 s / 15 min | 9.7 s | 7,222 (`users.info`) | 100 of 100 / 44 of 50 | FAIL |
| burst, users.info lifted | 102 | 0 | 19 / 57 | 0.3 s / 14 s | 9.8 s | 10 (reactions, edits) | 422 / 50 of 50 | FAIL |
| restart | 62 | 0 | 13 / 64 | 0.1 s / 13 s | 9.9 s | 65 (`users.info`) | 100 of 100 / 47 of 50 | FAIL |
| churn | 66 | 0 | 13 / 21 | 0.4 s / 13 s | 9.1 s | 1 | 100 of 100 / 44 of 50 | FAIL |
| reads-paused | 56 | 0 | 13 / 20 | 5 ms / 7 s | 9.7 s | 1 | 100 of 100 / 46 of 50 | FAIL |
| runaway, users.info lifted | 53 | 0 | 13 / 58 | 5 ms / 64 ms | 10.0 s | 207 (runaway's own DM) | 99 / 49 of 50 | FAIL |
| ramp-50, users.info lifted | 52 | 0 | 13 / 68 | 6 ms / 0.5 s | 9.6 s | 0 | 106 / 41 of 50 | PASS |
| ramp-100, users.info lifted | 106 | 0 | 14 / 73 | 5 ms / 0.6 s | 9.2 s | 0 | 166 / 48 of 50 | PASS |
| ramp-200, users.info lifted | 218 | 0 | 14 / 71 | 5 ms / 10 s | 11.0 s | 322 (`chat.update`) | 362 / 50 of 50 | FAIL |

The controls:
- **`control-stall` failed as it should**, on the event loop (worst stall 313 ms).
- **`control-nobudget` didn't fail on its check.** Slack's own 429s, and the pauses they cause,
  slowed the runaway enough to stay under 130 calls a minute even without budgets. It did hurt
  everyone else, which the budgeted runaway didn't:
  - pickup overhead p95 went from 5 ms to 8.8 s;
  - reply p95 went from 10.0 s to 14.7 s;
  - 46 `chat.update` 429s landed on other people's status lines.

  So the budgets do work, but this check doesn't show it yet.

### What it says

**The relay process is not the limit.** At 200 workers:
- event-loop p99 stays at 13–22 ms and the worst stall under 75 ms;
- memory is 220–280 MB and flat;
- `/ready` and the admin page answer in milliseconds;
- no request was lost or answered twice in any run.

**Slack's per-app limits are the limit, in two places:**

1. **`users.info`: name lookups multiply with team size when caches are cold.**
   - **Why.** Workers' `users.info` calls go straight through the relay to Slack. Each worker
     caches names only for itself. And when it counts who is in a channel, it looks up every member
     it hasn't seen (up to 50 in all-hands).
   - **Demand.** With caches warm (15-minute steady), demand peaked at 90 and 99 of 100 a minute in two runs, with
     no 429s, which is no headroom. Right
     after everyone's worker starts, or when everyone asks at once, it reached 106 a minute at
     50 people, 166 at 100, 362 at 200, and 422 in a 50-person burst.
   - **Effect.** Each 429 pauses all of the relay's reads, and in the 50-person burst the backlog
     took 18 minutes to drain: one pickup waited 15 minutes. After a relay restart, the relay's own
     name cache is empty too (65 429s).
2. **`chat.update`: status lines use most of Slack's Tier 3 (50 a minute for the app).**
   - **At 50 people** the peak was 41–49 a minute.
   - **At 200** the app ran out: 322 429s on edits, and some status updates timed out.
   - **A runaway** within its budget took the app to 49 of 50 on its own.

**Verdict for 50 people.** On an ordinary busy hour, with workers that have been up a while, yes:
nothing lost, replies about 9.5 s after the agent finishes, no 429s. That's
with almost no headroom on `users.info` (99 of 100) or `chat.update` (45 of 50). But not yet when everyone
starts at once: a release that restarts every worker, Monday morning, a team-wide burst, or a relay
restart. Then name lookups trip Slack's limit and pickups can stall for minutes. See
[BACKLOG.md](BACKLOG.md), "From the load test", for the fixes.
