# 0005: A review with line comments is one item on the PR

- **Status:** Accepted, 2026-12-10, shipped in 0.63.0. Changes how [ADR 0003](0003-review-layout-and-line-comments.md)
  posts its line comments; the layout itself is unchanged.
- **Where:** `src/github/watcher.ts` (`#postAnswer`, `#postSummaryReview`, `#dropProgress`),
  `src/github/text.ts` (`ReviewPayload.summary`, `reviewBody`), `src/github/gh.ts` (`deleteComment`),
  [GITHUB.md](../GITHUB.md) item 7.

## Context

Since 0.61.0 a review with line comments was two items on the PR: the summary, edited into the
"working on it" comment, and a comment-only review holding the line comments, whose own body was
just the signature. GitHub only takes line comments inside a review, and the summary was an issue
comment, so they couldn't be one. The owner asked why there were two (cookie#121).

## Decision

When an answer has line comments, the worker posts one comment-only review: the summary (with any
left-out notes above its signature) as the body, the line comments on the diff. Once it's posted,
the "working on it" comment is deleted; if GitHub won't delete it, it's edited to "✅ The review is
posted below."

Unchanged:
- An answer without line comments is the edited "working on it" comment, as before.
- A `/cook` written as a line comment gets its answer as a reply in that thread, with the line
  comments as their own review.
- Lines the diff doesn't show go in one PR comment beside the review. When none fit, or GitHub
  refuses a line (422), the summary goes in the "working on it" comment and the line comments in
  one PR comment, as before.
- Each step is saved as it succeeds (the review, or the summary in the fallback), so a retry
  neither repeats nor drops anything.

## Options considered

| Option | For | Against |
|---|---|---|
| **One review at the end (chosen)** | One block and one notification; summary above its findings. | The "working on it" comment's link stops working once it's deleted. |
| Keep two items, review body points to the summary | Least work. | Still two items. |
| Review only, "working on it" left as a pointer | Nothing deleted. | Still two items, one of them a stub. |

Losing the "working on it" comment costs nothing: it was always overwritten by the answer. The
owner chose the single review on 2026-12-10.

## Consequences

- The answer appears where the run finished, not where the "working on it" comment was: on a busy
  PR it reads in order.
- A link to the "working on it" comment (GitHub's notification for it) no longer jumps to the answer.
- A timeout after GitHub created the review still makes the retry post it again (as in ADR 0003).
