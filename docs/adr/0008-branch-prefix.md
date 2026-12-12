# 0008: The branch prefix is the one place the bot's name reaches the agent

- **Status:** Accepted, 2026-12-10, shipped in 0.71.0. A narrow exception to AGENTS.md rule 2 ("No identity").
- **Where:** `src/brand.ts` (`brand.branchPrefix`), `src/agent/prompt.ts` (`branchPrefixLine`, `footerLines`),
  `src/github/text.ts` (`footer`), `test/brand.test.ts`.

## Context

Prompts are written as the owner would type them: no bot name, persona or identity
(`test/brand.test.ts` checks this). Branches the agent opens in relayed runs looked like any other
branch, so nobody could tell from a branch that it came through the bot. The skills in agent-skills
name new branches `<prefix>/<type>/<ticket>-<slug>` when a prompt gives a prefix.

## Decision

Every prompt that can start work on code (Slack initial and follow-up, every Jira prompt, every
GitHub prompt) ends its pointer lines with exactly:

    Branch prefix: <prefix>/

`<prefix>` is `BRANCH_PREFIX` (trimmed, slashes at either end dropped) when set, else the bot's
name (`BOT_NAME`, default in `src/brand.ts`) in lower case, spaces as dashes, only `[a-z0-9-]` kept.
It's read when used, like the other brand getters. The btw side agent's prompt doesn't add a line of
its own: it answers questions and doesn't create branches (the main agent's earlier prompts it
quotes as history may still show theirs).

This is the owner's choice, for traceability: a branch shows it came through the bot. It's the only
line allowed to carry the name; the identity test strips that one line and checks everything else
as before, and a separate test checks the line is there once, with the right value.

## Options considered

- **No prefix line; skills pick a fixed folder.** Keeps rule 2 absolute, but every team would get
  the same folder whatever their bot is called, and the skills would hardcode a product name.
- **A neutral fixed prefix (e.g. `agent/`).** No name in the prompt, but the owner wants branches to
  say which bot made them.
- **The name, overridable (chosen).** Traceable by default; `BRANCH_PREFIX` lets a team that wants no
  name (or another folder) set its own.

## Consequences

- The label `Branch prefix:` is a contract with the skills: renaming it breaks them.
- The worker writes the prompts, so `BRANCH_PREFIX` is a worker setting (`.env.example`, docs/RELAY.md).
- Agent threads opened before 0.66.0 get the line from their next turn on.
