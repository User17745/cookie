# Architecture decision records

One file per decision that changes how Cookie behaves or is built, numbered in order:
`NNNN-short-title.md`. Each says what was decided, why, what else was considered, and what follows
from it. A decision that's replaced isn't deleted: its status says which record replaced it.

Each record has these sections: Status, Context, Decision, Options considered, Consequences.

| No. | Decision | Status |
|---|---|---|
| [0001](0001-auto-re-review-on-push.md) | Automatic reviews re-review new commits, after a quiet period, incrementally | Accepted (0.58.0) |
| [0002](0002-worker-db-in-worker-home.md) | The worker's database lives in the worker's home, not the workspace | Accepted (0.60.0) |
