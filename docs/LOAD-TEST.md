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
- **One machine.** The relay, fake Slack and every worker share its CPUs. The INVALID guard only
  catches a machine that stops (a sleep): when other work slowed the generator's event loop to a
  p99 of 50–75 ms, the relay's slowed as much, and the run failed on the relay's loop instead. Each
  result records the generator's loop next to the relay's (`generatorEldP99Ms`, `generatorEldMaxMs`)
  so the two can be compared, and `worstLoopWindows` says when the relay's worst stalls happened
  (added for the last churn run, so earlier results don't have it).

## Results (2026-12-07, relay at v0.54.0, 10-CPU Mac, Node 26)

50 workers unless the run says otherwise, busy-hour traffic. Scenarios scale their own length:
`steady` ran 15 minutes, the others 2–8. "Lifted" runs had no limit on `users.info`, to measure what
sits behind it. "Generator loop" is the load generator's own event loop on the same machine: when
it is as slow as the relay's, the machine was busy, not the relay.

| Run | Requests | Lost | Relay loop p99 / max (ms) | Generator loop p99 / max (ms) | Pickup overhead p95 / max | Reply p95 | Slack 429s | Peak `users.info` / `chat.update` a minute | Verdict |
|---|---|---|---|---|---|---|---|---|---|
| steady (15 min) | 134 | 0 | 18 / 63 | 22 / 95 | 5 ms / 11 s | 9.7 s | 0 | 84 of 100 / 46 of 50 | PASS |
| burst | 93 | 0 | 16 / 101 | 15 / 32 | 48 s / 93 s | 9.8 s | 168 (160 `users.info`) | 100 of 100 / 44 of 50 | FAIL |
| restart | 71 | 0 | 13 / 66 | 13 / 36 | 6 ms / 0.4 s | 9.9 s | 0 | 88 of 100 / 46 of 50 | PASS |
| churn | 69 | 0 | 35 / **313** | 24 / 127 | 0.2 s / 1.8 s | 9.7 s | 0 | 97 of 100 / 44 of 50 | FAIL |
| churn, again | 64 | 0 | 36 / 106 | 41 / 106 | 0.2 s / 0.5 s | 9.8 s | 0 | 92 of 100 / 41 of 50 | PASS |
| reads-paused | 45 | 0 | 17 / 89 | 17 / 87 | 4 ms / 0.6 s | 9.3 s | 0 | 70 of 100 / 44 of 50 | PASS |
| runaway | 64 | 0 | 13 / 62 | 13 / 31 | 6 ms / 0.4 s | 9.5 s | 284 (all in the runaway's own DM) | 86 of 100 / 48 of 50 | FAIL |
| ramp-50, lifted | 51 | 0 | **81** / 201 | 64 / 393 | 7 ms / 0.5 s | 9.2 s | 0 | 83 / 44 of 50 | FAIL |
| ramp-100, lifted | 104 | 0 | 24 / 116 | 22 / 93 | 4 ms / 12 s | 9.6 s | 1 (`chat.update`) | 153 / 50 of 50 | FAIL |
| ramp-200, lifted | 199 | 0 | **57** / 213 | 71 / 170 | 12 ms / 21 s | 9.9 s | 224 (`chat.update`) | 327 / 50 of 50 | FAIL |
| burst, lifted | 109 | 0 | 18 / 79 | 18 / 48 | 0.5 s / 8.5 s | 9.6 s | 9 (reactions, channel info) | 280 / 47 of 50 | FAIL |

Not counted: a first churn run that a 115 s stall made INVALID (macOS logged a 117 s lid-closed sleep then), and a churn
and reads-paused pair run while the machine's 5- and 15-minute load averages were 18–33 (both relay and generator loop
p99 52–75 ms). A restarted relay had every worker back in 1.7 s. In the counted runs but the stall control,
`/ready` and `/api/state` p95 stayed at 3–5 ms and 9–20 ms.

The controls both failed, as they must:
- **`control-stall`** on the event loop (worst stall 311 ms).
- **`control-nobudget`** on its own check, by a thin margin: with budgets lifted the runaway got 135
  calls a minute through (limit 130; 104 with budgets). It also hurt everyone else, which the
  budgeted runaway didn't: other people's status edits and reactions drew 90 429s and reply p95 rose
  from 9.5 s to 15.1 s.

### What it says

**The relay process is not the limit.**
- In no run was a request lost or answered twice, up to 200 workers.
- Its health and admin pages answered in milliseconds throughout.
- Memory didn't grow: at most 45 MB over a run's second half (the limit is 60), the stall control
  aside.
- Its event loop stayed within limits up to 100 workers on a quiet machine. Where it didn't
  (ramp-50, ramp-200), the generator's loop was as slow, so the machine was busy. At 200 workers the
  generator itself is a busy process, so the relay's loop can't be judged there on one machine.
- One churn run had a single 313 ms stall the machine doesn't explain. Nobody waited for it, and it
  didn't come back in the re-run. It's noted in the backlog.

**Slack's per-app limits are the limit, in two places:**

1. **`users.info`: name lookups when everyone starts or asks at once.**
   - **Why.** Workers' `users.info` calls go straight through the relay to Slack, and each worker
     caches names only for itself.
   - **Demand.** The 15-minute steady run peaked at 84 of 100 a minute; other 50-person runs at 70–97.
     A 50-person burst hit the limit; with it lifted, burst demand was 280 a minute, and 153 and 327
     at 100 and 200 people.
   - **Effect.** Each 429 pauses all of the relay's reads. In the burst: 160 429s, pickup p95 48 s,
     worst 93 s. With the limit lifted, the same burst's worst pickup was 8.5 s.
2. **`chat.update`: status lines use most of Slack's Tier 3 (50 a minute for the app).**
   - **At 50 people** the peak was 41–48 a minute (the controls aside; without budgets a runaway
     took it to 50 of 50).
   - **At 100** it reached 50 of 50 (one 429); **at 200** it ran out: 224 429s, and some card and
     status edits timed out.

**Verdict for 50 people.**
- **An ordinary busy hour: yes.** Steady, restart, churn and reads-paused passed (one churn run
  aside, above). Nothing was lost, replies came about 10 s after the agent finished, and there were
  no 429s.
- **It runs close to Slack's limits.** `users.info` peaked at 70–97 of 100 and `chat.update` at
  41–48 of 50, so there's little headroom.
- **Everyone asking at once: not yet.** A team-wide burst trips `users.info`, and pickups wait up to
  about a minute and a half.

See [BACKLOG.md](BACKLOG.md), "From the load test", for the fixes.
