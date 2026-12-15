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

For a "PR comment sweep" schedule. It prints one line for each unresolved review thread on your open PRs whose last comment isn't yours. A new reply changes the line (new comment id and time), so dedupe lets it through. Threads you answered last, or resolved, drop out. It uses the machine's `gh` login (`gh auth status`), and `author:@me` means that login.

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
    } }
  }
}' --jq '.data.search.nodes[] | .url as $u | .reviewThreads.nodes[]
  | select(.isResolved | not) | .comments.nodes[0] as $c
  | select(($c.author.login // "") != "'"$me"'")
  | "\($u) thread \(.id) last comment \($c.id) at \($c.updatedAt) by \($c.author.login // "ghost")"')
printf '%s\n' "$out" | sort
```

A line looks like:

```
https://github.com/acme/app/pull/12 thread PRRT_kw… last comment PRRC_kw… at 2026-12-14T16:02:11Z by reviewer
```

The schedule's body then tells the agent what to do with them, for example: *"For each review thread listed under Pre-check findings, read the thread, then fix the code or reply. Don't resolve threads you didn't fix. Ask me if a comment needs a decision."*

Limits: it reads the first 100 review threads of each PR, and it doesn't see plain PR conversation comments or reviews with no inline comment. Widen it if those matter.

Tested (2026-12-15) against `gh` 2.x: on a public repo's open PRs (91 unresolved threads, paged 10 at a time, the same sorted output on a second run), on the test machine's own open PRs (none unresolved: it printed nothing), and with a bad token (exit 1, `Bad credentials`).

## Slack

A Slack rule (messages that mention you or are waiting on your reply) needs a Slack token on the machine. That is a follow-up.
