# Cookie: product rules

Cookie copies and pastes between Slack, Jira and GitHub on one side and the user's own T3 Code on
the other. It brings the request in and posts the agent's reply back where the request came from:
the Slack thread, the ticket or the PR. It automates what the user would otherwise do by hand.
Their agent has the same skills, tools and logins it would have if they were working on their own.

## Principles

1. **A relay, not an agent.** Cookie adds no intelligence of its own. It helps people standardise
   their skills and tools so their own setup performs well.
2. **No identity.** The product name lives only in `src/brand.ts`, and `test/brand.test.ts` checks this.
   - Good: a prompt the user could have pasted in themselves.
   - Bad: "handed to you by Abhishek", "Abhishek's note", "From: Abhishek (U0…)", "you are Cookie".
3. **Write prompts as the user would type them:** short, in first person, with a one-line ask, then
   `For you:` and the message that tagged the bot, without the tag. Some examples:
   - Slack: `Here's my slack chat transcript: … | For you: …`
   - Jira: `Can you please check the Jira ticket BUG-123 from the BUG project? | For you: …`
   - GitHub: `Can you please check this GitHub issue/PR <link>? | For you: …`
4. **Pass pointers, not content.** Pass only what Cookie alone knows: the ask, keys and links, the
   request ID, the Slack thread and the outputs folder. The agent can fetch the rest itself.
   - Good: `BUG-722`. The agent reads the ticket with the `jira` CLI.
   - Bad: pasting the ticket's description, comments and attachments into the prompt.
5. **Put behaviour in skills, not prompts.** When an instruction would be repeated in every prompt,
   it belongs in a skill. Use one skill per kind of job, which keeps the context clean: for
   instance `slack-reply`, `jira-build-support`, `jira-test-support`, `github-issue-support` and
   `github-pr-support`.
6. **Let the model decide.** The agent reads the request and picks the right skill. Cookie learns
   what it needs, such as a QA verdict that moves a ticket, from the agent's `reply-result` block.
   - Good: "please re-test, the tab title counts as the heading" leads to a test job.
   - Bad: a parser that only looks for `test` as the first word, and sends that request to a build job.
7. **Ask, don't guess.** When something is missing (which repo, which QA URL), the agent asks. The
   question goes to both sides. An answer given through Slack's ✍️ Answer form, or on the ticket or
   PR, is copied to the other side. A plain Slack reply reaches the agent but stays in Slack.
   - Good: the agent asks which QA URL to use, on the ticket and in Slack, and carries on with the
     first answer that arrives.
   - Bad: guessing the URL from the ticket's title. (A default in Cookie's settings is fine to pass
     on as a pointer.)
8. **Personal details: a known caveat.** Cookie masks Slack text, and any Jira or GitHub text it
   copies over (such as a `/cook` note), before the agent sees it. It doesn't mask text the agent fetches itself through the `jira` or
   `gh` CLI. This is accepted. Keep it documented, and mask anything Cookie posts back.

Follow these rules in new work, and bring any older code into line when you touch it.

## Skills live in agent-skills

The skills Cookie's prompts name live in the private
[agent-skills](https://github.com/User17745/agent-skills) repo
(`~/Projects/Experiments/agent-skills`), not here.

- **Create and update them there**, with its `skill-maker` skill.
- **Teammates only get skills listed in `team.json`.** A skill Cookie relies on needs to be in it.
- **Change a prompt and its skill together.** Agent threads that are already open keep their old copy
  of the skill.

## Test grounds

Use these for live tests, and never real team tickets, repos or channels.
- **GitHub:** the private repo [User17745/cookie-gh-sandbox](https://github.com/User17745/cookie-gh-sandbox).
  - PR #1, "BUG-1: change sum", stays open on purpose, as a PR to `/cook` and review against.
  - CodeRabbit is on there and can rate-limit.
- **Jira:** the `BUG` project, "RTR Bug Tracker", reached with the `jira` CLI's `work` profile. It's
  a mostly abandoned project the owner OK'd for testing.
  - Make your own ticket for each test and close it after.
  - Its code side is the private repo [User17745/cookie-jira-sandbox](https://github.com/User17745/cookie-jira-sandbox).
- **Logins:** both sandbox repos are owned by `User17745`, and the work `gh` login
  (`right-now-bac`) can't see them. Use the personal login there.
- **Unfinished work:** known gaps and features not built yet are in [docs/BACKLOG.md](docs/BACKLOG.md).
