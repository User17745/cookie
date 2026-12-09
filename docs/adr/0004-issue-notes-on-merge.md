# 0004: Every issue an agent closes gets a note

- **Status:** Accepted, 2026-12-09, shipped in 0.62.0 (Cookie) and pyar-e 2.3.0 (skill-issue 2.8.0).
- **Where:** `src/github/watcher.ts` (`#issueMergedNotes`), `src/github/store.ts` (`linkedTo`),
  [GITHUB.md](../GITHUB.md) item 5; `skills/pyar-e/SKILL.md` in agent-skills, "Issues the PR closes".

## Context

Cookie #111, #112 and #113 were closed with no comment on them. They weren't taken up by Cookie:
another agent session fixed them in PR #118, whose description said `Fixes #111, fixes #112, fixes
#113`, and GitHub closed them on merge. That session commented only on the issues it closed by
hand. Issues Cookie takes up already get its reply, but that reply says "opened a draft PR", and
nothing on the issue says when the PR merges.

## Decision

Both of the following:

1. **In the PR skill (pyar-e):** when a PR fixes or answers issues, the agent comments on each one
   with its verdict, what the PR does and the PR link. Under a relay, where the agent doesn't write
   to GitHub itself, the notes go in its reply.
2. **In Cookie:** when a PR a conversation watches is merged, each issue linked to that
   conversation (the issue its `/cook` came from) gets "✅ #N, the PR for this issue, is merged".
   It's posted once per issue and PR, through the outbox so a GitHub error doesn't lose it. A PR
   closed without merging, or already merged when it was first seen, gets no note.

## Options considered

| Option | For | Against |
|---|---|---|
| **Both (chosen)** | Covers any agent's PR and Cookie's own merge follow-up. | Two places to keep in step. |
| Skill only | Fixes the gap that was seen (#111–#113). | Cookie's issues still end on "draft PR". |
| Cookie only | Automatic, no reliance on the agent. | Misses issues closed by other sessions, like #111–#113. |

The owner chose "both" on 2026-12-09.

## Consequences

- One more comment per issue when its PR merges. People watching the issue are notified.
- Only issues linked to the conversation get the note. Other issues the PR closes (say, one named
  only in its description) rely on the skill's notes.
