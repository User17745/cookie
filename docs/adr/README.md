# Architecture decision records

One file per decision that changes how Cookie behaves or is built, numbered in order:
`NNNN-short-title.md`. Each says what was decided, why, what else was considered, and what follows
from it. A decision that's replaced isn't deleted: its status says which record replaced it.

Each record has these sections: Status, Context, Decision, Options considered, Consequences.

| No. | Decision | Status |
|---|---|---|
| [0001](0001-auto-re-review-on-push.md) | Automatic reviews re-review new commits, after a quiet period, incrementally | Accepted (0.58.0) |
| [0002](0002-worker-db-in-worker-home.md) | The worker's database lives in the worker's home, not the workspace | Accepted (0.60.0) |
| [0003](0003-review-layout-and-line-comments.md) | Reviews open with a verdict and risk line, and put findings on the lines they're about | Accepted (0.61.0) |
| [0004](0004-issue-notes-on-merge.md) | Every issue an agent closes gets a note: from the PR skill, and from Cookie when its PR merges | Accepted (0.62.0) |
| [0005](0005-one-review-item.md) | A review with line comments is one item on the PR: the summary is the review body, the "working on it" comment goes | Accepted (0.64.0) |
| [0006](0006-slack-files-without-a-size-cap.md) | Slack files have no size cap but Slack's own: streamed, downloaded once, and any that don't come through are told to the agent | Accepted (0.66.0) |
| [0007](0007-weekly-newer-version-dm.md) | A worker behind the relay's release gets a "newer version" DM with the one-line update, at most once a week | Accepted (0.67.0) |
| [0008](0008-branch-prefix.md) | The branch prefix is the one place the bot's name reaches the agent | Accepted (0.71.0) |
| [0009](0009-mac-install-without-admin.md) | On a Mac, everything installs into the person's own folders, admin or not | Accepted (0.76.0) |
