# yimbot

Watches a Linear kanban and launches a local work session (git worktree +
tmux, via `~/new-session.sh`) when an issue assigned to you moves into
In Progress.

Watcher-only Linear daemon. Polls the Linear GraphQL
API, no webhooks and no public endpoint. Each heartbeat, every In Progress
ticket without a session or worktree gets one. Tickets that already have one
are adopted, so a restart never double-launches. A launch is tried up to 3
times, then logged and dropped.

The daemon also keeps the main codebase fresh: every poll interval it
fast-forwards the default branch in `CODEBASE_PATH` (required; must be set) so
new worktree sessions branch off up-to-date code. The default branch is
`DEFAULT_BRANCH`, else origin/HEAD, else `main`. Pull
failures are logged and never crash the daemon.

## How it works

**Modes.** yimbot starts in supervised mode; press `m` on the board to switch to
autonomous (the choice lives in the `mode` file next to the events log). In
supervised mode, comments and changes-requested reviews from anyone outside
`TRUSTED_REVIEWERS` (defaults to the Copilot reviewers) flag the PR and halt every
fix session on it until you unflag it, the `ready-to-merge` label is never
written, idle nudges are off, and sessions open PRs as drafts. Autonomous mode
turns those on. While owner confirmation (below) is on, gemini PRs for
Linear tickets open as drafts in both modes; the gated ones wait for their
owner to be marked ready, and the others follow the mode as before.

**Master mode.** One machine can be the master: it runs self-improvement and,
when `AUTO_MASTER_MERGE` is on, reviews open PRs on the yimbot repo and
squash-merges each one that passes every gate. A PR qualifies only when its author
is in `MASTER_MERGE_AUTHORS` (defaults to your own GitHub login), CI is green, it
is mergeable, it has no unresolved threads or changes-requested reviews, and a
headless review of its diff (run with `IMPL_MODEL`, with no tools) comes back
clean. Merges only happen for PRs with passing CI checks on the yimbot repo, so
the repo needs CI checks configured before anything merges. Only self-improvement
drafts (`chore/self-improve-*`) are marked ready and merged; any other draft is
skipped as work in progress. Findings are posted as one PR comment and the PR is
left open. Master mode needs a clone of `YiminArava4508/yimbot` and write access
to it; without them, or when a lookup fails, the machine runs as a normal one. *(optional; settings:
`YIMBOT_MASTER`, off by default; `AUTO_MASTER_MERGE`, off by default and read only
on the master; `MASTER_MERGE_AUTHORS`, empty by default; review state is kept in
`master-merge.json` next to the events log)* Needs `gh` installed and authenticated.

The first time you run it, yimbot asks a few setup questions. After that it
quietly checks your Linear board and your open PRs every few minutes (its
**heartbeat**) and can do several things (plus keep your code up to date):

```mermaid
flowchart TD
    A(["Start yimbot"]) --> B{"Is it set up yet?"}
    B -- no --> W["First-time setup:<br/>answer a few questions,<br/>your answers are saved"]
    W --> C["yimbot is running,<br/>watching Linear + your PRs"]
    B -- yes --> C

    C --> P{{"Heartbeat: every few<br/>minutes, check the board"}}

    P --> S["Keep the code<br/>up to date"]

    P --> G1["Start new work"]
    G1 --> T1{"Did you move a card<br/>to 'In Progress'?"}
    T1 -- yes --> L["Open a fresh workspace and<br/>let Claude start building it"]

    P --> G2["Grab the next task"]
    G2 --> PK{"Free to take on more?<br/>under your work-in-progress limit"}
    PK -- yes --> M["Take the top to-do<br/>and start it"]
    M -.->|next check| T1

    P --> G3["Handle review comments"]
    G3 --> T2{"An open PR of yours with<br/>unresolved comments?"}
    T2 -- yes --> R["Add a fix window to that ticket's<br/>session (or open a new one) that fixes<br/>them, pushes, resolves the threads,<br/>and asks for re-review"]

    P --> G6["Fix failing CI"]
    G6 --> T5{"An open PR of yours<br/>with failing CI?"}
    T5 -- yes --> CI["Add a CI-fix window to that ticket's<br/>session (or open a new one) that syncs<br/>main if stale, fixes the build, and pushes"]

    P --> G7["Fix merge conflicts"]
    G7 --> T6{"An open PR of yours<br/>conflicting with main?"}
    T6 -- yes --> CF["Add a conflict-fix window to that ticket's<br/>session (or open a new one) that merges main in,<br/>resolves conflicts preserving the feature, and pushes"]

    P --> G9["Handle queue blocks"]
    G9 --> T8{"An open PR of yours the<br/>merge queue blocked?"}
    T8 -- yes --> BL["Investigate the combined-CI<br/>failure, fix if at fault, then<br/>unblock and re-queue"]

    P --> G4["Flag ready to test"]
    G4 --> T3{"Did a card move<br/>to 'In Review'?"}
    T3 -- yes --> F["Mark its session with a<br/>'ready to test' icon"]

    P --> G5["Clean up finished work"]
    G5 --> T4{"Did one of your PRs merge,<br/>or a no-PR ticket<br/>reach Done?"}
    T4 -- yes --> CU["Remove that work's workspace<br/>and close its session"]

    P --> G11["Advance the work"]
    G11 --> T10{"Did one of your<br/>PRs just merge?"}
    T10 -- yes --> AD["Judge the issue's acceptance<br/>criteria and spawn a continuation<br/>session while any remain"]

    P --> G10["Write how to test"]
    G10 --> T9{"Did the last child of a<br/>parent ticket merge, and is<br/>that merge live on nonprod?"}
    T9 -- yes --> QA["Open nonprod in your Chrome,<br/>screenshot the feature, and post<br/>'How to test' on the parent"]

    P --> G12["Improve yimbot itself"]
    G12 --> T11{"Is a nightly job due, with<br/>no self-improvement PR open?"}
    T11 -- yes --> SI["Run the job in its own session,<br/>open one draft PR on yimbot master,<br/>then close the session"]
    G12 --> MM["Master only: review open yimbot PRs<br/>and squash-merge the clean ones"]

    P --> G8["Flag ready to merge"]
    G8 --> T7{"An open PR of yours that's clean?<br/>green CI, comments resolved,<br/>no conflicts"}
    T7 -- yes --> RM["Add the 'ready-to-merge' label<br/>(the bot never removes it)"]

    classDef deploy fill:#c6f6d5,stroke:#2f855a,color:#1a202c;
    classDef claim fill:#bee3f8,stroke:#2b6cb0,color:#1a202c;
    classDef review fill:#feebc8,stroke:#c05621,color:#1a202c;
    classDef ready fill:#e9d8fd,stroke:#6b46c1,color:#1a202c;
    classDef cleanup fill:#fed7d7,stroke:#c53030,color:#1a202c;
    classDef ci fill:#fefcbf,stroke:#b7791f,color:#1a202c;
    classDef conflict fill:#fbd3e9,stroke:#a61e4d,color:#1a202c;
    classDef sync fill:#e2e8f0,stroke:#718096,color:#1a202c;
    classDef advance fill:#c4f1f9,stroke:#0987a0,color:#1a202c;
    classDef readymerge fill:#d9f99d,stroke:#65a30d,color:#1a202c;
    classDef blocked fill:#fed7aa,stroke:#c2410c,color:#1a202c;
    classDef qa fill:#fde68a,stroke:#b45309,color:#1a202c;
    classDef selfimprove fill:#e0e7ff,stroke:#4338ca,color:#1a202c;
    class G1,T1,L deploy;
    class G2,PK,M claim;
    class G3,T2,R review;
    class G6,T5,CI ci;
    class G7,T6,CF conflict;
    class G9,T8,BL blocked;
    class G4,T3,F ready;
    class G5,T4,CU cleanup;
    class S sync;
    class G11,T10,AD advance;
    class G8,T7,RM readymerge;
    class G10,T9,QA qa;
    class G12,T11,SI,MM selfimprove;
```

- **Start new work (green):** when you move a card to **In Progress**, yimbot
  opens a fresh, isolated copy of the code and has Claude start building it.
- **Size up new work:** every heartbeat, for each of your unestimated tickets in
  the team's backlog and to-do (up to the concurrency cap), it opens a
  `refine-<ticket>` tmux session that reads the ticket and enough of the code to
  judge its size, then points it in place. It never splits a ticket. The session
  never writes code, never opens a branch or PR, and never moves a ticket
  between columns; it runs in the main checkout at `CODEBASE_PATH` with no
  worktree. The ticket's row reads **refining** while it works and **refined**
  once an estimate lands, which is also what ends the session; one that dies or
  lingers past `YIMBOT_FIX_REAP_STALE_MINUTES` (default 90) without setting an
  estimate is torn down and the ticket is picked up again on a later heartbeat.
  The board's auto-refine toggle persists to a `refine` file next to the events
  log and overrides `AUTO_REFINE`. Every ticket ships as one PR, whatever its
  size, so a preview environment covers the whole feature. *(optional; settings: `AUTO_REFINE`, on by
  default; `REFINE_USERS`, comma-separated Linear names or emails, empty means
  just you; `REFINE_LABEL_FILTER`, same grammar as `LABEL_FILTER` and inherits
  it when blank; `MAX_REFINING`, defaults to 1)*
- **Share preview environments:** in a repo that defines a `preview` label
  (gemini's per-PR feature environments), every heartbeat labels the bot's next
  eligible PRs while fewer than `PREVIEW_CAP` open PRs repo-wide carry it, the
  same count the repo's own gate refuses past. PRs a reviewer is blocking go
  first, then ready-for-review before drafts, then oldest. A PR is eligible when
  it changes something a preview deploys (api, models, migrations, shared,
  workers, react-ui, js-packages, api-langserve, postgres) beyond tests and docs,
  and its branch has `api/chart/templates/seed-source.yaml` (otherwise it needs
  main merged). An approved PR gives its slot back; merged and closed PRs stop
  counting on their own. A label removed by anyone else stays removed.
  `~/preview-slots.sh` lists the slots, the queue in grant order, and the PRs
  that cannot use one with the reason; `~/preview-slots.sh <pr>` checks one PR.
  *(optional; settings: `AUTO_PREVIEW`, on by default; `PREVIEW_LABEL`, defaults
  to `preview`; `PREVIEW_CAP`, defaults to 10)*
- **Owner confirmation:** when a draft gemini PR's feature environment is live,
  yimbot pings the ticket's creator on Linear with the preview link (the row
  shows `awaiting owner`). A thumbs up or an approving reply adds the
  `owner-confirmed` label, marks the PR ready, and moves the ticket to Review.
  Each reply is classified as approve, changes, or neither, and the newest
  approve or changes reply decides. Changes start a fix session (`addressing
  owner feedback`) that pushes and pings again; a fix that pushes nothing
  flags the row. Neither raises the board flag so you can answer, and a later
  approve or changes reply clears it. With no answer it reminds the owner
  every 24 hours. Only Linear tickets are gated (Shortcut tickets have no
  thread to ping on), and PRs already open the first time the step runs are
  never pinged. The daemon writes `on` or
  `off` to the `owner-confirm` file next to the events log at startup, so
  sessions know whether to wait for the owner. In
  supervised mode your `r` key can still queue an unconfirmed PR (its row shows
  `awaiting owner`). If the
  environment is reaped while waiting (`env reaped, retrying`), it asks for a
  new slot after 24 hours, doubling each retry up to 7 days. The ready step
  holds `ready-to-merge` until the PR is confirmed. *(optional; settings:
  `AUTO_OWNER_CONFIRM`, on by default, needs the preview step;
  `OWNER_REMINDER_HOURS`, defaults to 24)*
- **Grab the next task (blue):** while you have fewer than your work-in-progress
  limit of tickets in progress, it pulls your top current-cycle to-do into progress so the
  deploy step picks it up next time. A ticket whose Linear "blocked by" relations
  point at work that has not landed yet is skipped, and one already in progress is
  moved back to to-do. A blocker counts as landed once it reaches the merge state
  (`MERGED_STATE_NAME`, defaults to `Merged`) or the review state, once it is
  closed out in any Done/Canceled state, or once its own PR merges even if nobody
  moved the ticket. Waiting for Done would be too late for normal tickets: that
  column means released. Tickets labeled `after-release` are the exception (see
  [After-release gating](#after-release-gating)). While the refine step is on, an unestimated ticket is left alone
  as well: it is the refine step's to size first. A 0-point ticket is always
  skipped, estimated or not, because a zero marks a decomposed container whose
  subtickets carry the actual work. A Todo sub-issue whose parent is In Progress
  is skipped too: that is a split in flight, and the parent's session is already
  working the slice (unless the parent is a Linear tracker, or is Merged or later).
  Tickets labeled `RISK_LABELS` (defaults to `migration,infra,security,breaking`)
  or `REJECT_LABEL`, and tickets above `MAX_ESTIMATE`, are never claimed. Before claiming, it also reads the picked ticket's description:
  when the description states a blocking dependency that was never recorded as a
  relation (for example "must land after ENG-1319"), it creates the real Linear
  relation, leaves a comment explaining what it inferred, and leaves the ticket in
  to-do for the normal blocked handling. Delete the relation if it got it wrong;
  the comment stops it being re-added. Reference, related and follow-up mentions
  are ignored, and a prerequisite named without a ticket number is never linked.
  *(optional; settings: `AUTO_CLAIM`, `MAX_IN_PROGRESS`, defaults to 3, set to 1
  for one at a time; `CLAIMS_PER_HEARTBEAT`, defaults to 1, how many tickets one
  heartbeat may claim (the WIP cap still applies); `MERGED_STATE_NAME`, defaults to `Merged`;
  `AUTO_DEPENDENCY_SCAN`, on by default; `AC_JUDGE_MODEL`, blank uses the claude
  default)*
- **Handle review comments (amber):** every heartbeat, for each of your open PRs
  that has unresolved comments, it adds a fix window to that PR's ticket session
  (or opens a standalone session if the ticket session has ended) that addresses
  every comment, gets tests green, pushes, resolves the threads, and re-requests
  review. Needs `gh` installed and authenticated; runs against the repo at
  `CODEBASE_PATH`.
- **Fix failing CI (yellow):** every heartbeat, for each of your open PRs where
  any check has concluded as failing (even while the rest of the run is still
  going), it adds a `pr-<n>-ci` fix window to that PR's
  ticket session (or opens a standalone session) that first syncs with `main`
  when the branch is stale (a common cause), otherwise fixes the build, then
  pushes and closes itself. It's a separate session from the comment fix and the
  two never run at once on the same worktree; when both a comment and a CI fix
  are due in the same heartbeat, the comment fix goes first and CI is picked up
  the next tick. Re-triggers only when a push moves the failing commit, so a
  green build never loops. Needs `gh` installed and authenticated.
- **Nudge checks that never started:** every heartbeat, for each of your
  non-draft open PRs whose CI is not failing, it compares the checks on the head
  commit with the base branch's required checks (read from its rulesets). When a
  required check has not appeared on the same head for the whole window, the
  pull_request workflows never fired, so it closes and reopens the PR once to
  re-fire them. If the reopen fails, or the checks are still missing a full
  window after the nudge, it raises the `checks-missing` flag instead of trying
  again (`pr-closed-reopen` when the PR was left closed and needs a manual
  reopen). It skips PRs in the merge queue (a pending Aviator check), and it
  matches a required check by name, by the `workflow / job` form and by a matrix
  `job (…)` suffix. A required check behind a `paths:` filter never reports on a
  PR that skips those paths, so add it to `IGNORE_CHECKS`. It reads rulesets only,
  not classic branch protection, and logs once per repo when it finds none.
  *(setting: `MISSING_CHECKS_NUDGE_MINUTES`, defaults to 20; 0 turns it
  off)*
- **Fix merge conflicts (pink):** every heartbeat, for each of your open PRs that
  is conflicting with main, it adds a `pr-<n>-conflict` fix window to that PR's
  ticket session (or opens a standalone session) that reads the PR to understand
  its intent, merges `main` in (never a rebase, never a force push), resolves the
  conflicts in a way that preserves the PR's feature, verifies, and pushes. If it
  cannot resolve safely without risking the feature, it aborts the merge and
  leaves the PR untouched for a human. It shares the PR's worktree with the
  comment and CI fixes and never runs at the same time as either; within a
  heartbeat the order is comment, conflict, queue block, then CI. Re-triggers only when
  the PR head moves, so a clean bail never loops. Needs `gh` installed and
  authenticated. A fix window also closes early once its goal is met (the PR is
  mergeable again, or CI is passing). Any fix session (comment, CI, or conflict)
  that lingers too long is torn down as a backstop, regardless of PR state;
  queue-block fixers are never reaped this way; the clock survives
  a daemon restart (`fix-timers.json` next to the events log). *(setting:
  `YIMBOT_FIX_REAP_STALE_MINUTES`, defaults to 90)*
- **Handle queue blocks (orange):** every heartbeat, for each of your open PRs
  the merge queue (Aviator) kicked out after its combined-CI batch failed (it
  carries the `blocked` label), it adds a `pr-<n>-blocked` fix window to that
  PR's ticket session (or a standalone session) that reads Aviator's comment
  for the failed checks and the associated draft PR, investigates the combined
  failure, fixes this PR's code when it is at fault, then unblocks and
  re-queues by removing the `blocked` label and re-adding `ready-to-merge`. If
  it cannot determine or safely fix the cause, it leaves the PR blocked for a
  human. Re-triggers only when the head moves, so a re-block caused by another
  PR in the batch never loops. While the label is on, the board row reads
  "merge queue blocked" (or "unblocking" once the fix window has opened) instead
  of staying on "ready to merge". When the block is only a queue conflict with
  PRs ahead of it, no session opens: the daemon waits for those PRs to land,
  then re-queues. Settings: `BLOCKED_LABEL` (defaults to
  `blocked`); re-queue reuses `READY_MERGE_LABEL`.
- **Watch other repos:** a ticket whose change lands outside the codebase repo
  (a terraform repo, say) still links its PR to the board, moves it to the
  review section, reports draft / ready to merge, and queues with `r`, as long
  as the branch there carries the ticket slug and the repo is listed in
  `EXTRA_REPOS` (comma-separated `owner/name`). The card's last line names the
  repo. A ticket with PRs in several repos still shows as one card, and only
  one of those PRs is reachable from it. Fix sessions (comments, CI, conflicts, queue blocks) run on the
  codebase repo only.
- **Flag changes-requested reviews:** in supervised mode, every heartbeat, any of
  your open PRs (drafts included) blocked by a changes-requested review raises that row's `⚑` on
  the board. No fix session can lift that block, only the reviewer re-reviewing
  can, so the flag is raised again on the next heartbeat if you unflag it while
  the review still stands.
- **Flag ready to test (purple):** when a card moves to **In Review**, it marks
  that card's session with a "ready to test" icon so you know you can run local
  dev there to try it. (yimbot no longer starts the dev env for you.)
- **Close codeless spikes:** every heartbeat, for each of your cards in
  **In Review**, yimbot checks its worktrees. Clean trees, no commits of their
  own, and no PR on any of the ticket's branches in any watched repo means the
  findings comment was the whole deliverable: yimbot mentions the creator, then
  moves the ticket to Done. Any other card entering review gets one comment
  mentioning its creator (never you). Any failed lookup leaves the card in
  review. A failed comment is retried next heartbeat; a failed move to Done is
  not, and the card gets the plain review notice instead. *(settings:
  `DONE_STATE_NAME`, defaults to `Done`; `SPIKE_REVIEW_STATE_NAME`, the state the
  sweep reads, defaults to `In Review`)*
- **Clean up finished work (red):** every heartbeat, once one of your PRs is
  merged, yimbot tears down that branch's workspace (its worktree) and closes its
  tmux session via `~/end-session.sh`, but only once no PR on that branch is
  still open in any watched repo and the ticket has landed (see below). Work
  that never gets a PR (a spike whose
  deliverable is an answer on the ticket) is reaped when its Linear ticket
  (an `eng-<n>` branch) has landed, as long as the worktree holds no local-only
  work. Landed means a completed, canceled or duplicate state type, or the merge state
  (`MERGED_STATE_NAME`) or review state (`REVIEW_STATE_NAME`) that a team maps
  to "started" even though the work is finished. Same rule gates the reap of
  a worktree whose PR closed unmerged. *(optional; setting: `AUTO_CLEANUP`,
  on by default)* Needs `gh` installed and authenticated; runs against the
  repo at `CODEBASE_PATH`.
- **Sync merged tickets:** moves your tickets in the review state to the merge
  state (`MERGED_STATE_NAME`) once every PR for the ticket has merged, as a
  backstop for the Linear GitHub integration, which only does it for PRs that
  say "Resolves"/"Closes". Waits `MERGED_SYNC_GRACE_MINUTES` (default 10) after
  the merge, skips tickets with any PR still open, and never moves a ticket
  backwards. Respects `LABEL_FILTER`. *(optional; setting: `AUTO_MERGED_SYNC`,
  on by default)* Needs `gh` installed and authenticated.
- **Trim the Go build cache:** every 15 minutes, removes entries in `go env GOCACHE`
  that no build has used in `GO_CACHE_MAX_AGE_HOURS` (defaults to 6). Go's own
  trim waits 5 days, which lets parallel worktree builds grow the cache past
  100G. The same sweep removes `go-build*` work dirs in `/tmp` untouched for an
  hour, which killed builds leave behind. *(optional; setting: `GO_CACHE_TRIM`,
  on by default; skipped when `go` isn't installed)*
- **Disk guard:** every minute, checks free space on the volumes sessions write
  to (`/tmp`, where Claude Code keeps its temp dir, the worktrees and the Go
  cache). Below `DISK_LOW_GB` (default 20) it trims the Go cache down to entries
  used in the last `GO_CACHE_EMERGENCY_MAX_AGE_MINUTES` (default 30) and holds new
  ticket launches (claim and deploy) and idle nudges, until every volume is back
  above `DISK_RECOVER_GB` (default 40). On a volume smaller than that (a
  RAM-backed `/tmp`), the marks drop to a quarter and half of its size.
- **Nudge idle sessions:** in autonomous mode, a working session whose Claude has
  sat at its prompt past `STUCK_IDLE_MINUTES` (default 30), e.g. after it stopped
  on a transient disk-full or network error and asked for "continue", is
  prompted to retry or decide and carry on. Idle is judged from Claude's Stop
  hook (`turn_ended`) and its transcript writes, including its subagents', so
  viewing the pane doesn't reset the clock. Mid-turn, and for sessions started
  before the hook existed, the pane's last screen output is used instead. It shares the 3-per-hour budget with
  the `claude --continue` relaunch of an exited Claude; past it the row stays
  stuck for a person.
- **Advance the work (teal):** every heartbeat, once one of your PRs is merged,
  yimbot judges its issue against the issue's acceptance criteria and, while any
  remain unmet, spawns a continuation session to keep working the issue.
  *(optional; settings: `AUTO_CONTINUE`, on by default; `MAX_CONTINUATIONS`,
  defaults to 5; `AC_JUDGE_MODEL`, blank uses the claude default)*
- **Write how to test (amber):** every heartbeat, once one of your PRs merges,
  yimbot finds the ticket's parent (or the ticket itself) and waits until every
  child sits in the merge or review state (Done and Canceled do not count here) and the nonprod deploy workflow has a successful
  run at or past the last merge commit. It then opens a `qa-eng-<n>` session in
  the main checkout that walks the feature in your Chrome through the Chrome
  MCP, uploads screenshots to Linear (the local files are deleted right after),
  and upserts one `How to test` comment on the parent. The comment appearing is
  the completion signal; a session that dies or runs past the timeout is killed
  and the row shows `qa failed`. A parent whose children merged in different
  repos is marked `qa failed` for now; multi-repo QA is a follow-up. QA sessions
  run one at a time (one Chrome), one spawn per heartbeat, deferred at the WIP cap.
  *(optional; settings: `QA_DEPLOY_WORKFLOW` and
  `QA_NONPROD_URL` turn it on; `QA_DEPLOY_WORKFLOW_<SLUG>` / `QA_NONPROD_URL_<SLUG>`
  per extra repo; `QA_SESSION_TIMEOUT_MINUTES`, defaults to 45)* Needs `gh`,
  Chrome with the Claude extension signed in to nonprod, and `~/attach-ticket.sh`
  linked by setup.
- **Flag ready to merge (lime):** in autonomous mode, every heartbeat, each of
  your open non-draft PRs that has stayed clean on all three signals (no
  unresolved review threads, no merge conflicts, and CI passing or no CI at all)
  for the soak gets a `ready-to-merge` label. The label goes on before approval,
  since it also pings reviewers. The bot never removes it: a PR that regresses
  keeps its label while the fixers work, and a removal by a human or the merge
  queue is final (the PR is not re-labeled). Every eligible PR is labeled in one
  tick. Only labeled PRs that are also approved (and blocked PRs, which are due
  a re-queue) count against `READY_MAX_QUEUED`; an approved PR that is still
  unlabeled waits for a free slot. `READY_MAX_AWAITING_REVIEW` optionally caps
  how many labeled PRs may sit unapproved, so reviewers are not pinged for a
  whole backlog at once. Oldest-ready goes first under either limit. PRs in
  repos with no merge queue are never labeled and take no slot. Conflicts and
  in-flight states hold rather than regress because label-driven conflict
  sweeps (like gemini's resolve-generated-conflicts workflow) discover PRs by
  this label. Aviator's own check (`aviator/checks`) never counts toward CI: it
  stays in progress on every open PR until the label queues it. Any other merge
  queue that posts a gating check like that needs it listed in `IGNORE_CHECKS`,
  or the label waits forever. *(optional; settings: `AUTO_READY_LABEL`, on by default;
  `READY_MERGE_LABEL`, defaults to `ready-to-merge` and must already exist in the
  repo; `READY_SOAK_MINUTES`, defaults to 10; `READY_MAX_QUEUED`, defaults to 3;
  `READY_MAX_AWAITING_REVIEW`, no cap by default; `IGNORE_CHECKS`, empty by
  default)* Needs `gh` installed and authenticated.
- **Improve yimbot itself (indigo):** once per local day, after
  `SELF_IMPROVE_HOUR` (defaults to 0, so a machine asleep at midnight runs it on
  wake), yimbot runs the next due self-improvement job in a
  `self-improve-<job>` tmux session on its own repo, in a worktree off `master`.
  The first job is `dead-code-scan`: it removes exports that nothing references
  (outside tests, scripts, skills and docs), together with their tests, and only when
  typecheck and every test stay green. The session opens one **draft** PR on yimbot
  `master` and exits, or logs `nothing to change` and exits; the daemon then closes
  the session and removes its worktree. A session that runs past
  `SELF_IMPROVE_REAP_STALE_MINUTES` (default 240) is reaped. One job runs at a time, and nothing starts
  while a previous self-improvement PR is open or the disk guard is holding. Jobs run
  only on the master machine (see **Master mode**). Only the master merges these PRs,
  through its master merge step; otherwise you review each draft. Each job
  is a skill plus an entry in `src/self-improve-jobs.ts`, and all share the
  `self-improve-contract` skill. *(optional; settings: `AUTO_SELF_IMPROVE`, off by
  default and the master switch; `AUTO_SELF_IMPROVE_DEAD_CODE_SCAN`, on by default
  once the master is on; `SELF_IMPROVE_HOUR`; the last run per job is kept in
  `self-improve.json` next to the events log)* Needs `gh` installed and authenticated.

## After-release gating

A ticket labeled `after-release` (the `AFTER_RELEASE_LABEL` env var renames it)
waits for its blockers to be **released**, not just merged. Each blocker counts
as satisfied only when it sits in the Done state (`DONE_STATE_NAME`, defaults to
`Done`). The Merged and review states, other completed-type states such as Ready
To Release, Canceled, and a merged PR do not count. Tickets
without the label behave as before.

- **Claim and reconcile:** the claim step defers the ticket, logging
  `ENG-1 (In Review, waiting for release)`, and the reconcile step moves it back
  to Todo if it is already In Progress.
- **No blockers:** an `after-release` ticket with no blockers is never claimed,
  and the claim step logs that once per ticket.
- **Flag-archive precheck:** a released blocker only means the flag's removal
  merged, not that prod stopped reading it. So before claiming an "Archive
  `<key>` flag …" ticket, the claim step runs the reference checks (checks 2
  and 3 of `flag-archive-check.sh`: no references on gemini `main`, elsewhere
  in the org, or in any build prod runs). It leaves the ticket in Todo while
  they fail, logging `deferring ENG-1: flag-archive precheck for <key> failed
  (…)`, and lets the next ticket take the slot. The checks run in the
  background, one ticket at a time, so a ticket is claimed on the first
  heartbeat after its checks pass. A result is reused for an hour (10 minutes
  after a check that could not run). The quiet-time and PostHog checks still run in
  the session. Disable with `FLAG_ARCHIVE_PRECHECK=false`.
- **Creating one:** `~/create-subticket.sh <PARENT> "<title>" <points> --after-release`
  adds the label on top of the inherited ones, makes the parent block the new
  subticket, and implies `--claimable` and `--no-zero-parent`. The pickup-ticket
  skill uses it for work that can only happen once the change ships (archiving a
  flag in prod, say).

**Assumption:** the parent reaches a completed state (Done) only once it has
been released. If tickets are not moved to Done when a release ships, the gate
waits forever. If someone moves a ticket to Done early, the follow-up runs
before the release. Check this holds before relying on the label.

**Prod flag archive.** The archive-flag-ticket skill archives a prod PostHog flag only
after its checklist passes. Check 4 needs the flag quiet for `FLAG_ARCHIVE_QUIET_HOURS`
(default `4`); a flag that was never called passes. Set the variable in `.env`
to change the window.

## Heavy job queue

Every session yimbot opens can be running a build, a test suite, or a code
generator at the same time as every other one. On a laptop that means several
CPU-heavy jobs fighting each other at once. The queue serializes those jobs
across every session, worktree included, so only one heavy command runs at a
time; everything else waits its turn instead of thrashing the machine.

A command qualifies by matching `HEAVY_PATTERNS`, an extended regex in
`~/.config/yimbot/heavy-jobs.conf`. Every simple command in the chain is
checked, with wrappers (`cd <path> &&`, env assignments, subshells, `bash -c`,
`if`/`for` bodies, `time`, `timeout`, `nohup`) peeled first, so
`pgrep foo; task generate` queues just like a bare `task generate`. The default covers the common build, test, and codegen
commands:

The shipped `settings/heavy-jobs.conf` covers lint, install, compile, codegen,
vitest, playwright, docker build, `task` targets, `go vet`/`generate`,
`golangci-lint` and the api-tests stack. Edit that file to add or drop commands.
The built-in fallback, used when the conf file is missing, is:

```
HEAVY_PATTERNS='^(task (generate|gqlgen|build-all|test|test-integration|ci-local)|pnpm (run )?(build|typecheck|test)[a-z:]*|go build|go test)'
```

It runs on its own: a `PreToolUse` hook in `session-settings.json`
(installed by `pnpm onboard` alongside the deny-list) intercepts a matching
command, waits for the slot, then runs it. Sessions need no cooperation.

More tunables live in the same conf file: `HEAVY_STACK_WAIT` (default `600`,
one api-tests stack per machine; a bring-up waits this long, then is denied with
a message naming the owner), `HEAVY_MIN_FREE_PCT` (default `20`, a heavy job also
waits while free memory is below this; `0` turns the gate off), `HEAVY_STALE_WAIT`
(default `30`), `HEAVY_STACK_PROJECT` (default `api-tests`) and `HEAVY_STACK_PORT`
(default `31003`). `pnpm heavy status` also prints the stack owner and takes
`--json`.

Two of them set the timeouts. `HEAVY_WAIT_TIMEOUT` caps how long a
session waits for its turn (seconds, default `1200`). Past that it gives up its
place in line and runs the command anyway, still under the lock, so a wedged
queue costs a session its fairness and never its serialization.
`HEAVY_MAX_JOB` is how long a running job is trusted to still be alive
(seconds, default `1800`) before its slot is presumed abandoned and reaped. It
is also the longest a command sits on the lock itself before giving up and
running unserialized, so nothing can block forever.

The board shows the queue in the rail down the left edge: the current
holder in green, any waiters listed below it, `idle` when nothing is
queued. It is never focused and stays out of the column rotation. Reading the
queue also reaps tickets left behind by dead sessions, so the pane is what
keeps the queue tidy on a live board.

From the command line, `pnpm heavy status` prints a row per entry: the board
key, how long it has been running or waiting, and the command. `pnpm heavy hold
'<cmd>'` puts a command you run by hand in your own terminal through the same
queue as a session's commands, ticket included, so the pane and `heavy status`
both name it while it holds the machine.

The queue needs `jq` and `flock` on `PATH`. Without them it disables itself
and every command runs unqueued, same as before the queue existed.

## TUI

Running `pnpm start` from a terminal shows a live ticket board instead of a
scrolling log: a board of your tickets, updating in place as the daemon
works. A ticket's status moves through its lifecycle as work progresses, starting at
**working**, then **addressing review** / **fixing CI** / **resolving
conflict** as those steps kick in, then **ready to test**, then **ready to
merge**, then **merged**. Merged rows stay on the board for a while so you can
see recent completions, then age out. A Linear tracker ticket (children carry
the work, the parent is zeroed) keeps a row that reads **tracker ticket**,
since it has no work of its own. Press `ctrl+c` to quit the board; it also
stops the daemon. The one exception is inside the review overlay while the
claude pane is focused, where `ctrl+c` goes to claude as its interrupt; leave
that pane first.

The board opens as a table: four stacked panes (needs attention, in progress,
ready to review, ready to merge). Needs attention holds every row waiting on a
person, whichever pane its PR would otherwise sit in: a session that handed
back a decision or review findings, and a session the stuck detector or the
nudge gave up on. It is a board-only grouping: those tickets stay In Progress
in Linear and still count toward `MAX_IN_PROGRESS`. Each pane keeps its color (red, grey,
yellow, green). The pane that has the keys (Tab cycles) shows inward arrows
around its title, like `▶ in progress 3 ◀`. In both views, at 80 columns and wider, a rail on the
left holds the background jobs and the parent tickets box. On a
narrower screen there is no rail: the table folds the parent tickets into the
in progress pane, and the kanban does not show them. Press `v` to switch to the kanban view
and `v` again to come back. The choice is not remembered across launches; the
board always opens as the table.

The kanban has one column per Linear workflow state in the team's active
cycle, colored with Linear's own state colors, and the header shows the cycle
number. It shows only your tickets in the current cycle: a session on a ticket
outside the cycle or assigned to someone else is not on the kanban, but it
still appears in the table. Each card shows the ticket key, its age (or `#PR`
once it has one), the title, the status and the repo. A card yimbot has no
session for shows the Linear state name instead. A ticket with PRs in several
repos is one card on the kanban (one PR reachable) and one row per repo in the
table. Cards are color coded: the key is bold in the column color, `#PR` is
cyan, and the status is green when healthy, yellow when waiting, red when it
needs attention and grey when idle.

In both views `j`/`k` move within a pane or column and `ctrl+j`/`ctrl+k` (or
`tab`) switch panes or columns. `h`/`l` move across the kanban columns; in
the table `h` does nothing and `l` opens the selected row like `enter`. The footer reads `r ready   R review   v view   ? help   ^c quit`,
and `?` lists every key.

GitHub decides whether a card reads **ready to review** or **ready to merge**,
not the status: a draft PR is ready to review, and a non-draft PR carrying the
`ready-to-merge` label is ready to merge. Progress inside that stage follows
the label, so a queued PR whose CI breaks reads **ready to merge, CI failing**,
then **ready to merge, fixing CI** once the fix window opens, until the label
comes off (which is what Aviator does when it blocks a PR).

Press `m` to toggle supervised and autonomous mode (see [How it works](#how-it-works)),
and `r` to add the `ready-to-merge` label to the selected row's PR by hand.

Press `R` to open the review overlay on the selected row's PR: a review plan
(an AI grouping of the changed files, `REVIEW_GROUP_MODEL`), the diff, and an
embedded claude pane (`a` focuses it, `C-h` or `C-\` comes back). In the plan,
`j`/`k` move, `space` marks a file viewed, `c` adds it to claude's context, `z`
toggles the side-by-side diff, `f` opens the flow view (an architecture map of
the PR), `o` opens the ticket session, `r` queues the PR once every file is
viewed, and `q` or `esc` goes back. Viewed marks persist in `review-state.json`
by PR and head SHA. `pnpm arch-map` regenerates the architecture map headless
(`ARCH_MAP_MODEL`).

Press `s` for the settings screen: every value `pnpm onboard` asks about, shown
with the team, the assignee the API key resolves to, the three workflow states,
the ticket slice (`LABEL_FILTER`), and the WIP cap. `tab` or `h`/`l` switch between the list and detail panes, `enter` edits the
selected row, `w` writes `.env` and restarts the daemon in place, `esc` goes back
(press it twice to discard unsaved edits). A save
is all or nothing: if the daemon refuses to start on the new config (a codebase
path that is not a git repository, a rejected API key, Linear unreachable), the
old config is restored, the daemon restarts on it, and the panel shows the
error with your edit still pending. If that rollback restart also fails, the
board's status line reads `daemon stopped` until a later save succeeds, even
if you close and reopen the settings screen without saving in between.
Settings the wizard never asks about (`BLOCKED_LABEL`, `IGNORE_CHECKS`,
`READY_MERGE_LABEL`, `EXTRA_REPOS`, `MERGED_STATE_NAME`, the reap timeout and the `TUI_*` vars)
stay hand-edited in `.env`: both `pnpm onboard` and the settings panel carry
forward any plain `KEY=value` line (one line, no `export`, no spaces around the `=`) that the
generated sections above don't own, so a save doesn't drop it. That parser is
deliberately narrow: a commented-out setting, a line with `export` or spaces
around the `=`, or a multi-line quoted value is not preserved, so keep
hand-edited lines in that plain form.

One thing to know before using it: restarting the daemon resets the advance
step's in-memory continuation counters, so an already-merged PR can drive one
more judged round and `MAX_CONTINUATIONS` counts from zero again. This is true
of any restart, including quitting the board.

The status line stays quiet while the outside services answer. When one stops
answering, a red `⚠ github`, `⚠ linear` or `⚠ claude` appears at its left.
Nothing is polled behind it: every gh, Linear and claude call the daemon already
makes reports its own outcome. A failure that never got an answer counts, and so
does a rejected credential (an expired Linear key, a gh token that needs
`gh auth login`), since every call will fail until someone fixes it. A 404, an
ordinary GraphQL error and a non-zero claude exit all leave the service marked
reachable, and a failure whose wording we do not recognize leaves the last state
standing rather than guessing. The one exception is a call killed at our own
deadline: the claude CLI retries a transport failure internally instead of
exiting, so an Anthropic outage reaches us only as that timeout, and a single TCP
connect to the host settles whether it was the network or just a slow prompt. A
warning clears on that service's next successful call, and expires on its own
after `REACH_TTL_MS` (15 minutes by default) so a one-off failure on a
rarely-called service does not sit there.

While the board runs it binds `prefix + Y` on the tmux
server, so `prefix + Y` from any session (a ticket session yimbot opened or one
of your own) switches back to the board. The binding targets the board's pane,
not just its session, so it lands on the board itself even when another window
in that session was the last one you had open there. The binding is registered
when the board starts and removed when it quits, so nothing needs adding to
your `tmux.conf`. Started outside tmux, the board skips the binding and runs
normally.

While the board owns that key it overwrites any binding of your own for it,
and quitting unbinds it entirely, so a binding you had comes back only on the
next `source-file` or tmux server restart, not on its own; this is why the
default (`Y`) is a key tmux leaves unbound. Two boards running at once clobber
each other's binding (the second to quit leaves the first with none), and
moving the board's pane into another window or session keeps the key pointing
at it, since the target is the pane itself.

A `⚑` on a row means that ticket's session raised a notification that looks like
it wants you: a permission the classifier would not auto-approve, a question
dialog, a subagent asking for input, or a hand-back. The rule errs toward
flagging, so a notification type yimbot does not recognize raises it too. The
noisy ones never do: the ~60s idle nudge, the computer-use banners, and the auth
and completion notices, so a session waiting on its own background agents stays
quiet. The gap that leaves: a session that ends its turn with a plain-text
question and no tool call raises nothing, and shows only as a climbing `DUR`.
A changes-requested review on one of your open PRs raises the flag too, every
heartbeat while the review stands: only the reviewer can lift that block, so
an unflag by hand comes back on the next heartbeat until they re-review.
Replying in the session clears the flag, and `f` toggles it by hand on the
selected row; an automated status change never clears it.

The `REASON` column says why the row is flagged, and a row flagged for several
causes at once shows them all, comma-joined in raise order (`input,decision`).
The vocabulary: `input` (the session is waiting on a person: a permission
prompt, a question dialog, a subagent ask), `changes-requested` (a reviewer is
blocking the PR), `decision` (a fix session handed back review threads that
need a human call), `findings` (a fix session collected observations worth
reading), and `manual` (you pressed `f`). Clearing the flag clears every
reason at once; a cause that still stands, like a changes-requested review,
re-raises its reason on the next heartbeat.

When stdout is not a TTY (for example `pnpm start > daemon.log 2>&1 &`), the
board is skipped and yimbot runs headless as before.

The board reads a structured event stream and can be tuned with the env vars
in `.env.example`: `EVENTS_LOG` (the event stream file, default
`events.jsonl`), `EVENTS_LOG_MAX_LINES` (max lines kept before it
self-truncates, default `500`), `TUI_KEEP_MERGED_MS` (how long a merged row
stays before it ages out, in ms, default `300000`), `TUI_MAX_ROWS` (hard cap
on rows shown, default `100`), `TUI_RETURN_KEY` (the tmux prefix-table key that
switches back to the board, default `Y`), and `DAEMON_LOG` (where daemon logs
go when the board owns the terminal, default `daemon.log`).

## Setup

```bash
pnpm install
scripts/run.sh   # first run opens the setup wizard in the TUI, writes .env, then starts
```

`scripts/run.sh` relaunches yimbot after a self-update and rolls back a crash on
boot to the previous commit. `pnpm start` runs it once with no relaunch.

Self-update polls `origin/master` and, once nothing is in flight, exits so
`scripts/run.sh` can relaunch it on the new code. `SELF_UPDATE` turns it on or
off (default on; `false`, `off`, `no` or `0` turn it off) and
`SELF_UPDATE_INTERVAL_MINUTES` sets the poll interval (default `5`). Relaunching
needs `scripts/run.sh`: under plain `pnpm start` the board shows
`update ready (restart to apply)` and waits for you, and headless runs do not
self-update at all. The header shows when the last self-update was applied
(`updated Nov 20 21:12`); only the latest one is kept, in `last-update.json`.

`pnpm start` opens a setup wizard in the TUI when yimbot is not fully set up:
no `LINEAR_API_KEY`, a `CODEBASE_PATH` that is unset or not a git repository,
or a required tool (`git`, `tmux`, `gh`, `node`, `pnpm`, `claude`) missing from
`PATH`. The auth and plugin checks run only inside the wizard, so being offline
never blocks the board. It has four steps (prerequisites, Linear
key, configure, confirm) and needs at least an 80x24 terminal. `ctrl+c` quits.
Without a usable terminal (stdout or stdin not a TTY, or `TERM=dumb`) the same
questions come up as plain CLI prompts instead.

The wizard begins with a two-tier prerequisite pre-flight:

- **Required (blocks setup until satisfied):** the tools the daemon and session
  launcher shell out to (`git`, `tmux`, `gh`, `claude`, `node`, `pnpm`), `gh`
  authentication, the `superpowers` plugin (every skill invokes it), and Claude
  Code authentication. The wizard offers to install what it can (detected package
  manager, or `npm`/`corepack` for `claude`/`pnpm`, `gh auth login` and
  `claude auth login` for auth, `claude plugin install` for `superpowers`) and
  re-checks; the rest show exact instructions and loop until fixed. Fixes and
  logins run in a command pane inside the TUI (`ctrl+]` leaves it), either one
  at a time (`f`) or all in a row ("Fix everything for me").
- **Recommended (warns, never blocks):** `gh` token `repo`+`workflow` scopes and
  git identity (both offered as one-command fixes), the `shortcut` MCP server
  the `sc-*` sessions fetch through, the `posthog` MCP server, `go-task` (`task`, which repo pre-push hooks run), Docker (`docker`, plus a running daemon; Colima on macOS) and `atlas` for repos with a compose stack and DB migrations, the vim-tmux-navigator tmux bindings (the wizard offers to append `scripts/tmux-navigator.conf` to your tmux config), and a tmux status line that shows
  `@feature_status` (the ready-to-test flag). Linear sessions need no MCP: they
  read and write tickets through `~/get-ticket.sh`, `~/comment-ticket.sh` and
  `~/move-ticket.sh`, which use the daemon's `LINEAR_API_KEY`.

### Credentials

Repos often need a login the bot cannot do itself (a migration tool's cloud token,
a registry key). Declare each one in `settings/credentials.json`:

```json
[{ "name": "atlas", "env": "ATLAS_TOKEN", "check": "d=$(mktemp -d) && HOME=\"$d\" ATLAS_NO_UPDATE_NOTIFIER=1 atlas login --token \"$ATLAS_TOKEN\" >/dev/null; rc=$?; rm -rf \"$d\"; exit $rc", "hint": "Add ATLAS_TOKEN=<token> to ~/.config/yimbot/secrets.env and chmod 600 the file" }]
```

- **Values:** `KEY=value` lines in `~/.config/yimbot/secrets.env` (override with `YIMBOT_SECRETS_FILE`). The file must be mode 0600 or yimbot refuses to read it.
- **Preflight:** before a ticket or PR-fix session launches, each `check` runs (15s timeout, no TTY). Any failure blocks the launch; the ticket stays in Todo with a `needs credential` status and the daemon log names the credential and its hint.
- **Injection:** the declared vars reach the Claude session only, through a per-launch file the pane sources and deletes. Values never appear in logs, events or the typed command.
- **Scope:** add `"repos": ["owner/name"]` to an entry to apply it to one repo only.
- **Board:** press `c` to set a missing value. It prompts with hidden input and writes the secrets file at mode 0600; the check runs at the next launch.

Then it authenticates your Linear API key, lets you pick your team and workflow
states from the real Linear data (the configure step is the settings screen),
validates the codebase path is a git repo, links the helper scripts into `~/`,
the skills into `~/.claude/skills/` and the deny-list, hooks and heavy-job
config into `~/.config/yimbot/` (the daemon re-links anything missing at
startup), then writes `.env` and continues into the
daemon and the board.

Press `W` on the board to re-run the wizard. Its finish goes through the same
path as a settings save: it writes `.env` (the old one moves to `.env.bak`) and
restarts the daemon in place, rolling back if the new config does not start.
`ctrl+c`, `q` or cancelling returns to the board and writes nothing.
`pnpm onboard` stays as the CLI version of the same wizard (also backs up the
old `.env`). You can still hand-edit `.env` from `.env.example` if you prefer.

Spawned sessions launch `claude` with `--permission-mode auto` so the pickup /
PR-fix flows run unattended: the classifier auto-approves safe actions, and
anything it escalates raises the board's `⚑` rather than hanging unnoticed. As a
safety net that never prompts, the launcher also passes
`--settings` a deny-list (`~/.config/yimbot/session-settings.json`, symlinked by
`pnpm onboard`) that hard-blocks catastrophic commands (force-push, `git clean`,
`rm -rf /` or `~`, `terraform destroy`, `kubectl delete`, `docker` prune/volume
rm, `dropdb`, `git reset --hard origin`); a denied command fails silently rather than prompting, so it adds
safety without any hang risk. Point `SESSION_SETTINGS` at your own file to extend
it per repo.

The same file wires hooks for the board's flag events (Notification,
UserPromptSubmit, Stop, SessionEnd), the heavy-queue `PreToolUse` hook, and a
`PreToolUse` hook, `~/.config/yimbot/no-self-rebase.sh` (symlinked from
`scripts/`), that
denies rebasing a branch onto its own remote in any spelling (`git pull
--rebase`, `git pull -r`, a bare `git pull` under `pull.rebase=true`,
`git rebase origin/<branch>`, `git rebase @{u}`). Fix sessions bring main in
with a merge; if a bot pushed to the branch meanwhile, a rebase onto the remote
flattens that merge and replays main's commits onto the PR as duplicates, and
the push then fast-forwards past the force-push deny. The hook tells the session
to `git pull --no-rebase` instead. Rebasing onto anything else stays allowed
(`git rebase --onto main <branch>`), since landing it would need
the force push the deny-list already blocks.

**Rejecting mis-estimated tickets.** After planning, pickup sizes the work and
runs `~/reject-ticket.sh <TICKET> <planned-points> <reason | ->`. When the
planned size is 2 or more steps above the human estimate (scale 1, 2, 3, 5, 8,
13, 21), it comments the reason, adds the `rejected` label (`REJECT_LABEL`
overrides the name), moves the ticket back to Todo (`TODO_STATE_NAME`) and
stops. When it runs inside a ticket session, it then tears that session and
its worktree down (`end-session.sh`, after a short delay so the session can
print its last line). No code was written, so nothing is lost, and the idle
nudge doesn't keep waking a session that has nothing to do. The daemon skips
labelled tickets when claiming and when launching In Progress sessions. To
retry, re-estimate the ticket or remove the label; the next claim starts a
fresh session. The skill sizes by distinct changes and risk, not raw LOC, so
a mechanical sweep (a flag removal across many files) isn't rejected for volume.

### Running a second instance

Two machines can share one Linear account and one GitHub account as long as they
work opposite slices of the board. `LABEL_FILTER` is the whole mechanism: it
gates every step (claim, deploy, ready-to-test, the PR comment/CI/conflict/
blocked fixers, advance and the ready label), with two deliberate exceptions.
The blocked-by check reads Linear state for every blocker and merged PRs across
the whole board on purpose, so a ticket isn't blocked forever behind the other
instance's work. Cleanup's
merged/closed PR lists are likewise never gated, because cleanup only acts on
worktrees that already exist on this machine.

On the new machine: clone this repo, `pnpm install`, then `pnpm onboard`. Use the
same Linear API key, but that machine's own `gh auth login`, its own Claude
login, and its own `CODEBASE_PATH`. Answer the scoping question with **only
tickets with a label** and pick `bot`.

On this machine, re-run `pnpm onboard` (or edit `.env`) and set
`LABEL_FILTER=!bot`, so it leaves the bot's tickets alone.

Label a ticket `bot` in Linear to hand it to the bot machine; everything else
stays here. A PR whose branch carries no ticket identifier counts as unlabelled
and stays with the `!bot` instance. `MAX_IN_PROGRESS` counts only the tickets in
this instance's slice, so each machine gets its own WIP cap. Both instances
still commit and open PRs as you: nothing about git or GitHub identity changes.
Finish or tear down in-flight work before relabelling a ticket to hand it to the
other machine: a PR that drops out of this instance's slice mid-flight leaves
its local worktree and any running fix session behind for a human to clear up.

## Usage

```bash
pnpm onboard   # (re)configure via the CLI prompts (W on the board does it in the TUI)
pnpm check     # one-shot: print the issues the deploy state and label filter currently match
scripts/run.sh # run the daemon (Ctrl+C to stop); opens the setup wizard first if not set up
pnpm start     # same, without relaunch after a self-update
pnpm arch-map  # regenerate the architecture map for the review overlay
pnpm heavy     # heavy job queue: status, hold
pnpm test      # unit tests (pnpm test:sh for the shell tests, pnpm typecheck for types)
```

## Session launcher & skill

When an issue enters the deploy state, the daemon shells out to
`~/new-session.sh <name>`, which creates (or reuses) a git worktree off
`CODEBASE_PATH`, opens a tmux session with a Claude window, and seeds the session
by name: ticket sessions (`eng-…` / `sc-…`) hand off to the **pickup-ticket**
skill (plan, implement, self-review, finish), which delegates spikes to
**spike-ticket**, "Archive flag" tickets to **archive-flag-ticket**, local and
preview UAT to **ticket-uat**;
continuation sessions (`eng-<n>-cont-<k>`) implement only the acceptance criteria
still open; PR comment fixes (`pr-<n>-fix`,
launched by the review step with `~/new-session.sh pr-<n>-fix <branch>`) hand off
to the **address-pr-comments** skill (fix comments, push, resolve threads,
re-request review); PR CI fixes (`pr-<n>-ci`, launched the same way) hand off to
the **fix-pr-ci** skill (sync main if stale, otherwise fix the build, push); and
PR conflict fixes (`pr-<n>-conflict`, launched the same way) hand off to the
**fix-pr-conflict** skill (understand the PR, merge main in, resolve conflicts
preserving the feature, push); PR queue blocks (`pr-<n>-blocked`) hand off to
**fix-pr-blocked**; and `refine-<ticket>` and `qa-eng-<n>` sessions use
**refine-ticket** and **qa-instructions**; `self-improve-<job>` sessions (launched with
`~/self-improve-session.sh <job> <branch>`) use the job's skill and **self-improve-contract**. A PR fix is added as a window inside its branch's
ticket session when that session is still alive, so a PR and its ticket share one
session; if the ticket session has ended, it becomes a standalone `pr-<n>-fix` /
`pr-<n>-ci` / `pr-<n>-conflict` / `pr-<n>-blocked` session instead.

Every daemon-spawned launch runs with `SESSION_DETACH=1`, so the new session is
left in the background and your tmux client stays on whatever you were doing.
Press Enter on its board row to go there. Run `~/new-session.sh <name>` yourself
and it still switches (or attaches) as before.

Teardown is the mirror: once a PR merges, the cleanup step shells out to
`~/end-session.sh <branch>` (headless), which removes that branch's worktree and
kills its tmux session. Run without an argument it tears down the current tmux
session interactively (moving your client to another session first). All ship in
this repo:
[`scripts/new-session.sh`](scripts/new-session.sh),
[`scripts/end-session.sh`](scripts/end-session.sh),
[`skills/pickup-ticket`](skills/pickup-ticket/SKILL.md),
[`skills/address-pr-comments`](skills/address-pr-comments/SKILL.md),
[`skills/fix-pr-ci`](skills/fix-pr-ci/SKILL.md),
[`skills/fix-pr-conflict`](skills/fix-pr-conflict/SKILL.md), and
[`skills/merge-main`](skills/merge-main/SKILL.md), plus the other helper scripts
in [`scripts/`](scripts/) and the rest of [`skills/`](skills/). **`pnpm onboard`
symlinks them all into place** (scripts into `~/`, skills into `~/.claude/skills/`,
config into `~/.config/yimbot/`; the full list is `hostLinks` in
`src/setup-core.ts`), verifying them in its pre-flight. An existing file
at any path is never overwritten without asking (it's backed up first).

Nothing project-specific is baked in. Point it at your repo and, if you need
per-worktree setup (ports, env files, dependency installs) or a dev-env command,
wire the optional hooks:

```bash
export CODEBASE_PATH=~/Work/your-repo
export SESSION_EDIT_DIRS="frontend backend"      # optional editor windows
export SESSION_SETUP_HOOK=~/my-worktree-setup.sh # optional; called <worktree> <name>
export SESSION_TEARDOWN_HOOK=~/my-teardown.sh    # optional; end-session.sh calls <worktree> <name>
export SESSION_LOCAL_ENV_CMD="docker compose up" # optional; staged in shell history
export PLAN_MODEL=opus                            # optional; model the session plans on
export IMPL_MODEL=sonnet                          # optional; model for implementation subagents
```

The daemon passes `PLAN_MODEL` / `IMPL_MODEL` through from its `.env` (set them in
`pnpm onboard`): the ticket session plans on `PLAN_MODEL`, and the pickup-ticket
skill runs its implementation subagents on `IMPL_MODEL` — so planning and
implementation can use different models.
