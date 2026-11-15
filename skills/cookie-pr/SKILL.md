---
name: cookie-pr
description: Use when the person asks to finalize a Cookie change ("ship it", "open a PR"): opening or updating its pull request, from title and description through to green CI. Not for draft rounds.
---

# Cookie PR

A Cookie PR is read by two audiences: the engineer who reviews and merges it, and the
business-side readers of the Slack reply (the requester, and teammates they share it with). The
PR is for the engineer. The Slack reply is for the business reader. Write each for its reader.

## Before opening

1. Check that no PR already exists for this branch (`gh pr list --head <branch>`). For a
   follow-up in the same Slack thread, update the existing PR instead of opening a new one.
2. Diff the branch against its base (`dev` or `uat`, never `main`) and confirm it does exactly
   what was asked, and nothing else. Small, focused PRs get reviewed; big mixed ones become
   "slop" that wastes reviewers' time. If the request grew, say so in Slack rather than piling it
   all into one PR.
3. Run the repo's lint and full test suite. Don't open a PR with failing checks.
4. Check the title, description, screenshots and quotes for secrets, tokens, personal data
   (names, phone numbers, PAN, emails of real customers) and internal URLs that shouldn't be
   shared. Use test data in screenshots.

## Title

Titles become commit messages: follow the repo's convention (look at recent merged PRs). Say
why the change matters, in plain words, not which code moved.

- ❌ `fix(tax-savings): update form heading string in component template`
- ✅ `fix(tax-savings): show FY 2025-26 on the tax-saving guide form`

## Description

Use this structure. Keep it short; reviewers skim.

```markdown
## Why
<One or two sentences: the problem, in the requester's words. Quote the Slack request.>
> "<the Slack message>" — <requester name>, [Slack thread](<permalink>)

## What changed
<Plain explanation of the change and its effect on users. Not a file inventory.>

## Evidence
| Before | After |
| --- | --- |
| ![before](<url>) | ![after](<url>) |

- Tests: <e.g. "full suite passed (412 tests)", plus any new tests added for this change>
- Walkthrough video: in the Slack thread

## Risk
<Low / Medium / High, with one line on why: what could break, who'd notice, how to roll back.>

## Cookie
- Requested by <name> via Slack · Cookie request `<request-id>`
- Created with <model> (<tier> tier) in Claude Code / Codex via T3 Code.
```

Notes:
- Lead with the problem, not the implementation. ("The form still said FY 2024-25, so
  visitors thought the offer was out of date. It now says FY 2025-26.")
- Before/after images: push them to the orphan `cookie-assets` branch (under
  `<branch-slug>/`) and link them with
  `https://github.com/<owner>/<repo>/blob/cookie-assets/<path>?raw=true`, so feature branches
  stay clean.
- Name the model that made the change as the harness reports it. Don't guess.
- Open a real PR, not a draft, so CI and review bots run.

## After opening: get to green

1. Watch the checks: `gh pr checks <pr> --watch` (or poll `gh pr checks <pr>`).
2. If a check fails, read its log (`gh run view <run-id> --log-failed`), fix the cause on the
   same branch, push, and watch again. Don't silence or skip checks. Give up after three
   attempts and report the failure plainly.
3. Only report `done` in Slack when checks are green (or the repo has none). Say "all automated
   checks passed" — not a list of suites.
4. Don't post PR comments unless they serve the request.

## Slack reply (for the requester)

- What changed, in product terms, in two or three lines.
- The PR link and "all automated checks passed".
- What to look at: the attached before/after screenshots and video, or how to try it once it's on
  the dev site.
- What happens next: "an engineer will review and merge it".
