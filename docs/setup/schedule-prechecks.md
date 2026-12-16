# Schedule pre-checks: start an agent only when there is something to do

A schedule can have a **pre-check** ([ADR-0050](../adr/0050-schedule-prechecks.md)). This is a shell command that one of your machines runs before each run, with no model. If it prints nothing, the run is skipped and no agent starts. If it prints something, the run's ticket is made with that output in its body under "Pre-check findings", so the agent starts from exactly what the check found.

Set it in the schedule editor (**Pre-check**), or with MCP `save_schedule`:

```json
{ "id": "<schedule id>", "precheck": { "cmd": "…", "timeout": "60s", "dedupe": true } }
```

`"precheck": null` removes it. `list_schedules` shows it, with `last_precheck_at`, `last_precheck_error` and `precheck_failures`.

## How a run is decided

| The command… | The run |
|---|---|
| exits 0 and prints nothing (or only whitespace) | skipped: *the pre-check found nothing to do* |
| exits 0 and prints something | a ticket, with the output in its body |
| prints exactly what made the last ticket (`dedupe`, on by default) | skipped: *the pre-check found nothing new* |
| exits non-zero, times out, prints over 16 KiB, or can't start | skipped: *the pre-check failed*, with the error |
| finds no machine to run on | skipped: *no machine could run the pre-check* |

**A broken check fails open.** After 3 failures in a row (an expired `gh` login, a missing tool), the run starts anyway, and its ticket says the pre-check was skipped and why. Runs keep starting that way until the pre-check works again. "Run now" always makes a ticket and ignores the pre-check. A run is still skipped while the previous run's ticket is open, and then no pre-check runs.

## Writing a pre-check

- It runs as `sh -c <cmd>` (Git Bash on Windows) on one of the schedule's machines (any machine when it names none). It needs a conductor daemon new enough to advertise `precheck_job`. It runs in an empty temporary directory, so call tools by name or full path, not by a repo-relative path.
- It gets `CONDUCTOR_SCHEDULE_ID`, `CONDUCTOR_SCHEDULED_FOR` and, after the first run, `CONDUCTOR_LAST_RUN_AT` (ISO 8601).
- **Fail loudly.** Exit non-zero when a tool fails. A failure that prints nothing would read as "nothing to do". `set -eu` alone doesn't catch a failure on the left of a pipe, and `pipefail` isn't in every `sh`, so capture the output first (`out=$(…)`), then format it.
- **Print stable lines.** For `dedupe` to work, the same state must print the same text: sort the lines, and include ids and timestamps that change only when something new happens. Leave out times like "3 minutes ago".
- Keep it under the timeout: at most 2 minutes, 60 s by default.

## Draft rule: PR comments waiting on you

This rule is for a "PR comment sweep" schedule. It prints one sorted line for each of these on your open PRs:

- **an unresolved review thread** whose last comment isn't yours;
- **a "changes requested" review**: the reviewer's latest review requests changes;
- **a conversation comment** (the general comments at the bottom of the PR) when the latest one isn't yours. Comments from bots and AI reviewers count too. They aren't filtered out, because some teams rely on their bot comments.

A new comment, or an edit, changes the line (the comment id and its time), so dedupe lets it through. A thread you answered last, or resolved, drops out. A conversation where you commented last drops out too. A "changes requested" review stays listed until the reviewer approves, re-reviews or dismisses it, but dedupe skips it while it is unchanged. The rule uses the machine's `gh` login (check it with `gh auth status`); `author:@me` means that login.

```sh
set -eu
me=$(gh api user --jq .login)
out=$(gh api graphql --paginate -f q='is:pr is:open author:@me archived:false' -f query='
query($q: String!, $endCursor: String) {
  search(query: $q, type: ISSUE, first: 50, after: $endCursor) {
    pageInfo { hasNextPage endCursor }
    nodes { ... on PullRequest {
      url
      reviewThreads(first: 100) { nodes {
        id isResolved
        comments(last: 1) { nodes { id updatedAt author { login } } }
      } }
      latestReviews(first: 50) { nodes { id state submittedAt author { login } } }
      comments(last: 1) { nodes { id updatedAt author { login } } }
    } }
  }
}' --jq '.data.search.nodes[] | .url as $u
  | ( .reviewThreads.nodes[] | select(.isResolved | not) | .comments.nodes[0] as $c
      | select(($c.author.login // "") != "'"$me"'")
      | "\($u) thread \(.id) last comment \($c.id) at \($c.updatedAt) by \($c.author.login // "ghost")" ),
    ( .latestReviews.nodes[] | select(.state == "CHANGES_REQUESTED")
      | "\($u) review \(.id) changes requested at \(.submittedAt) by \(.author.login // "ghost")" ),
    ( .comments.nodes[] | select((.author.login // "") != "'"$me"'")
      | "\($u) comment \(.id) at \(.updatedAt) by \(.author.login // "ghost")" )')
printf '%s\n' "$out" | sort
```

The lines look like this:

```
https://github.com/acme/app/pull/12 comment IC_kw… at 2026-12-14T17:51:53Z by vercel
https://github.com/acme/app/pull/12 review PRR_kw… changes requested at 2026-12-14T16:40:02Z by reviewer
https://github.com/acme/app/pull/12 thread PRRT_kw… last comment PRRC_kw… at 2026-12-14T16:02:11Z by reviewer
```

The schedule's body then tells the agent what to do with them. For example: *"For each item under Pre-check findings, read it, then fix the code or reply. Don't resolve threads you didn't fix. Ask me if a comment needs a decision."*

Limits:

- It reads the first 100 review threads and the latest 50 reviews of each PR.
- A bot that edits one status comment on every push (a preview-deploy bot, for example) makes a new line each time, so each edit starts a run.

Tested on 2026-12-16 with `gh` 2.x:

- On a public repo's open PRs it listed 91 threads, 2 "changes requested" reviews and 19 conversation comments. It paged 10 PRs at a time, and a second run gave the same sorted output.
- On `vercel/next.js` it listed comments by `github-actions`, `vercel` and `chatgpt-codex-connector`, so bots are included.
- On the test machine's own open PRs it listed one bot comment.
- With a bad token it exited 1.

## Slack

A Slack rule (messages that mention you or are waiting on your reply) needs a Slack token on the machine. That is a follow-up.
