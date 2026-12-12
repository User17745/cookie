# 0006: Slack files have no size cap but Slack's own

- **Status:** Accepted, 2026-12-10, shipped in 0.66.0.
- **Where:** `src/relay/relay.ts` (`#download`), `src/relay/main.ts` (`fetchFile`),
  `src/worker/relay-client.ts` (`download`), `src/slack/adapter.ts` (`downloadFiles`, `reuse`),
  `src/worker/worker.ts` (`contextFiles`), `src/agent/prompt.ts` (`PromptFile.missed`),
  [RELAY.md](../RELAY.md) "Attachment receipts".

## Context

Someone posted two phone videos in a channel (49.8 MB and 8.9 MB) and the owner tagged the bot
underneath. The agent answered "I couldn't watch the first video because only the second one
reached me". Files from the conversation (not the tagging message) had a 20 MB cap, checked before
the download, so the first video was dropped and nothing said why: not to the owner, not to the
agent. Files on the tagging message had a 50 MB cap, and the relay refused anything over 50 MB.

The caps were there because the relay read each file whole into memory before passing it on, and
every request downloads the conversation's newest 10 files again. Slack itself takes files up to
about 1 GB.

## Decision

- **No size cap on files that aren't text.** The relay streams them from Slack to the worker as
  they arrive, never holding one whole, and the worker writes them straight to disk (through a
  `.part` file, renamed once the whole file is there). One transfer may take up to 30 minutes
  (`FILE_TRANSFER_MS`); the relay stops fetching from Slack when the worker hangs up.
- **Text files keep a 50 MB cap.** The relay masks personal details in them, which needs the whole
  file. A text file over the cap is refused (413), and the worker reports it as "a text file over
  50 MB".
- **A file is downloaded once.** A file already in an earlier batch folder (same Slack id and name,
  and the size Slack gives) is hard-linked into the new one instead of fetched again (copied where
  linking fails). Without a size from Slack there's nothing to check it against, so it's fetched.
- **The agent hears about every file it doesn't get.** A conversation file that doesn't come
  through goes into the prompt as "Files from the messages above that didn't come through: `x`
  (why) from <who>". The owner gets no Slack note for these (they didn't attach them); their own
  attachments are reported as before.
- **Still capped:** the newest 10 files per batch, and uploads from the agent (50 MB, read whole).

## Options considered

1. **Raise the conversation cap from 20 MB to 50 MB, and report skipped files.** Smallest change.
   Still drops real phone videos (a few minutes is often over 50 MB) for no reason the owner sees.
2. **No cap, buffered as before.** Simple, but one big video holds hundreds of MB in the relay's
   memory, and the relay is shared by every teammate (and is meant to move to a small cloud
   machine). Rejected.
3. **Stream, cap only text, download once (chosen).** Big files cost disk and time, not memory, and
   only once per file.

## Consequences

- A request with a big file waits for its download before the agent starts: minutes for a large
  video over a slow network.
- A short or broken transfer is never kept under the real name; the file counts as failed and the
  agent is told.
- Inbox folders can grow faster; `--cleanup` and the doctor's inbox warning still cover them, and a
  hard link keeps a reused file even after its first folder is cleaned up.
