# 0001: Automatic reviews re-review new commits

- **Status:** Accepted, 2026-12-09, shipped in 0.58.0.
- **Where:** `src/github/watcher.ts` (`#scanRereviews`, `#rereview`), `src/github/store.ts`
  (`gh_rereview`), `src/github/text.ts` (`rereviewPrompt`), [GITHUB.md](../GITHUB.md) item 7.

## Context

With `GITHUB_AUTO_REVIEW=on`, the owner's agent reviews a teammate's PR when a person asks the owner
for a review by name. Until 0.58.0 each PR was reviewed once. When the author pushed fixes, nothing
happened until the owner wrote `/cook`, so the review on the PR went stale and the author had no
answer on whether their fixes landed.

## Decision

1. **Trigger: every push, after a quiet period.** After an automatic review, the worker reads the
   PR's head commit (one REST call, at most every 3 minutes per PR). A new head that stays put for 10
   minutes starts a re-review. A newer push restarts the wait. A head reset back to the reviewed
   commit starts nothing.
2. **Scope: incremental, in the same conversation.** The conversation that wrote the review
   continues. The prompt names the commit range (`<reviewed>..<new>`) and asks for a review of what
   changed and which earlier findings are fixed or still open. The agent already has the earlier
   review in its thread, so it doesn't repeat it.
3. **Same posting rules as the first review:** a "working on it" comment with the automatic-review
   notice, edited into the answer; a question or an owner who joined in Slack keeps it off the PR.
4. **Limits:** it waits while the conversation is working or waiting for the owner; it stops for
   good when the PR closes or merges, when the owner writes in the review's Slack thread (they've
   taken it over, and GITHUB.md promises nothing more goes on the PR then), when the Slack thread is
   gone, or after 10 re-reviews. A re-review that can't start is reported, not retried: retrying
   would repeat its Slack line every check.
5. **Behaviour lives in the skill.** The prompt carries only the ask and the commit range. How to
   re-review (report fixed and still-open findings, cope with a force-push) is in the
   `github-pr-support` skill in agent-skills.

The trust rule is unchanged: the first review still needs a person to ask the owner by name, the
author to be an owner, member or collaborator, and the repo to be private (or allowed). Re-reviews
only follow a PR that passed that gate.

## Options considered

| Trigger | For | Against |
|---|---|---|
| **Every push, debounced (chosen)** | Nobody has to ask; the review keeps up with the PR. | Spends the owner's seat on pushes nobody asked about; more PR comments. Bounded by the quiet period and the cap. |
| Re-request only | A person asks each time; least noise. | Authors often push without re-requesting, so reviews go stale (the reason for this change). |
| Re-request, plus pushes for chosen repos | Most control. | Most to build, test and explain. |

| Scope | For | Against |
|---|---|---|
| **Incremental, same conversation (chosen)** | Short, cheaper, says what was fixed. | Relies on the thread's memory; a force-push can drop the reviewed commit (the prompt says to compare as best it can). |
| Full fresh review | Simple; no dependence on history. | Repeats findings; a full run each time. |

The owner chose "every push, debounced" and "incremental" on 2026-12-09.

## Consequences

- **Cost:** up to 10 extra agent turns per reviewed PR on the owner's seat, plus one GitHub call per
  followed PR every 3 minutes until it closes.
- **Noise:** each re-review is a new PR comment carrying the notice.
- **State:** followed PRs live in the worker's `gh_rereview` table, so a restart carries on. A review
  started before 0.58.0 isn't followed.
- **Accepted overlaps (from Cookie's review of #116):** the reviewed commit is read before the first
  review starts, so a push during that review is covered again by the first re-review. A push the
  agent itself makes (after a later `/cook` in that conversation asked for fixes) is re-reviewed too.
  Both are bounded by the cap.
- **Trust checked once:** the author's role and the repo's visibility are checked at the first
  review only. If they change while the PR is open, re-reviews carry on (at most 10).
- **Not covered:** no setting turns re-reviews off on their own (they come with
  `GITHUB_AUTO_REVIEW`); the 10-minute wait and the cap of 10 are constants. Revisit if teammates
  want them tunable.
