---
name: pickup-ticket
description: Use when picking up a Linear/Shortcut ticket in a fresh worktree session, plans the work, resolves its own uncertainties, and implements to a green PR; pauses only for genuinely dangerous, hard-to-reverse changes.
user-invocable: true
---

# Pickup Ticket

Take a ticket from "just fetched" all the way to a green, ready-for-review PR,
resolving your own uncertainties as you go. Only genuinely dangerous,
hard-to-reverse work pauses for a human "go". The caller has already fetched the
ticket and read its description, acceptance criteria, and comments before
invoking this skill.

**Never stop to ask permission to plan or to implement, and never stop just
because you have an open question or a design choice to make.** Resolving those
yourself is the job.

## Flow

**Spike check first.** If the ticket is a spike, meaning its deliverable is an
answer or recommendation (feasibility, investigation, comparison, "figure out
whether/how ...") rather than code that ships, skip this flow entirely:
invoke the `spike-ticket` skill now and follow it instead. Signals: a "spike" label, or a title/description
that asks a question or asks to investigate, research, or evaluate instead of
asking for a behavior change.

**Flag-archive check second.** If the ticket is an after-release "Archive
`<flag>` flag in prod" ticket (the `after-release` label plus that title), skip
this flow: invoke the `archive-flag-ticket` skill now and follow it instead.

1. **Plan.** Invoke `superpowers:writing-plans` and produce the implementation
   plan for this ticket. Design/plan docs are written under `docs/superpowers/`.
   Before designing any new function, helper, component, type, or module,
   deliberately search the repo for existing functionality that already does
   something similar, and design to reuse or extend it; plan new code only
   where nothing existing fits. When the plan surfaces an **open question or a
   design fork**, resolve it yourself: pick the simplest reversible option
   that satisfies the ticket's acceptance criteria, and record the decision
   plus the rejected alternative in the plan (a short "Decisions" note),
   including what existing code was reused or why a candidate did not fit. Do
   not pause to ask. The whole ticket ships as one PR (see **PR Size
   Limits** below), so plan it as one change.

   - **Sizing notes are estimation context, not a plan.** A "Sizing",
     "Justification", or similar estimation section in the ticket may point you
     at related tickets or code to read, but never take the approach, mechanism,
     or type from it. Derive the approach from the problem statement,
     acceptance criteria, comments, and the codebase. If the note's suggestion
     and an existing pattern disagree, follow the existing pattern and record
     the choice under Decisions.
   - **Look up the existing UI pattern.** When the ticket asks for user-facing
     behavior (a filter, input, column, form field), find a feature in the repo
     that already behaves the way the ticket asks, or the one a reviewer would
     compare it to, and copy its configuration and component. Name that
     reference feature in the plan's Decisions note. Only build new behavior
     when no existing feature does the same thing.
   - **Look up the default path.** For that same behavior, trace what a user
     gets without changing any setting: the default operator, predicate, mode,
     or variant the UI selects when the feature first renders. Plan for the
     requested behavior to work on that default path, the same way it does on
     the reference feature. Behavior that only appears after the user picks a
     non-default option does not meet the ticket.

1a. **Size check.** Size the plan on the 1, 2, 3, 5, 8, 13, 21 scale. Skip this step
   when the ticket has no estimate or a 0 estimate. Size by the judgment and
   risk the work needs, not by file count or LOC:
   - **Mechanical, repeated edits count once per distinct pattern.** Removing a
     released feature flag (collapse to the enabled path, delete the flag-off
     branches, their tests and the code only they used), a rename, or a
     dead-code sweep is one pattern applied many times. Size it by the number
     of distinct patterns and the places that need real thought, plus the cost
     of running the test suites. Deletions are near-free. Hundreds of files of
     the same edit are not a 5.
   - **Count what needs judgment:** new behavior, data model or API changes,
     migrations, security or access-control changes, and anything where
     reviewers have to read the reasoning, not just the diff.
   - The estimate came from a human who already knows the shape of the work.
     Only call it wrong when the plan has real work the ticket did not
     anticipate. Volume of the shape the ticket already describes doesn't
     count.

   For `eng-*` tickets, write the reason to a file (the estimate, your planned
   size, and the evidence: the distinct changes and the risky spots, with files
   touched and rough changed LOC as context) and run
   `~/reject-ticket.sh <TICKET> <planned-points> - < reason.md`. Exit 0 means
   the ticket was rejected (comment posted, `rejected` label added, ticket moved back to Todo): print one
   line saying so and **STOP**, write no code. The script tears this session and
   its worktree down a few seconds later, so don't wait or do anything else. Exit 3 means the plan is within
   tolerance: continue. Any other exit (1, 127 for a missing script, a network
   error) means the check itself failed: print the error and **STOP**, do not
   implement a ticket whose size check did not complete. For `sc-*` tickets, when your planned size is 2 or more
   steps above the estimate, post the reason with `stories-create-comment`, add
   the `rejected` label with `stories-update`, and STOP. Never change the
   estimate yourself.

2. **Classify** the plan against the Hard-Stop Rubric below.

3. **Branch:**
   - **HARD STOP** → print a concise summary naming which hard-stop trigger(s)
     fired and the path to the plan, then **STOP and wait for the human to say
     "go"** (or to amend the plan). Do not write code.
   - **Otherwise** → announce "No hard-stop triggers (<one-line reason>);
     implementing automatically." then continue to step 4.

4. **Implement.** Check the environment for `IMPL_MODEL` (e.g. `echo "$IMPL_MODEL"`).
   - If it is **set**, dispatch the implementation to subagents so it runs on
     that model: use `superpowers:subagent-driven-development` and pass
     `model: <IMPL_MODEL>` to each implementation subagent. The
     planning/orchestration session (this one) stays on its own model.
   - If it is **unset**, invoke `superpowers:executing-plans` and implement
     in-session.
   Either way, implement the plan task-by-task using
   `superpowers:test-driven-development`.

   For user-facing behavior, the first failing test covers the default path
   found in step 1: render or build the feature with its default settings
   (no operator, predicate, or mode chosen by the test), feed it the input the
   ticket describes, and assert the requested result. Tests that only set a
   non-default option do not count toward this.

5. **Self-review and fix.** With the tests green, run one round of code review on
   the changes before finishing (before any PR): invoke
   `superpowers:requesting-code-review`. Triage the findings by severity and act:
   - **Critical / High / Medium** → fix every one of them.
   - **Low** → fix only if the change is small and localized; otherwise leave it
     and note it in the summary.
   Re-run the full test suite after fixing and loop until it is green again.

6. **Reuse audit (before any PR).** With tests green, run a dedicated reuse
   audit on the full change set: a focused pass (dispatch a subagent that
   greps/reads the repo), separate from the code review in step 5. For every
   new function, helper, component, type, or extraction the change
   introduces, search the repo for existing functionality that already
   covers it. Refactor every confirmed duplication to reuse the existing
   code; never ship a new invention when the repo already covers it. Re-run
   the full test suite and loop until it is green again.

6a. **Local UAT (before any PR).** Before step 7,
   invoke the `ticket-uat` skill now (local phase). Continue only once it has
   recorded a `UAT:` line for the PR body.

7. **Ship at green.** When the full test suite passes, run the
   end-of-implementation steps in this order:
   - **Check PR size** against the **PR Size Limits** below
     (`git diff main...HEAD --stat`, ignoring generated files, lockfiles,
     and snapshots).
   - **Open the PR** (always): push the branch to origin
     (`git push -u origin HEAD`) and open a PR with `gh pr create`.
     **Check the operating mode first**: read
     `"$(dirname "$EVENTS_LOG")/mode"` (if `EVENTS_LOG` is unset or the
     file is missing, treat it as `supervised`). In `supervised` mode pass
     `--draft` (a human marks the PR ready for review); in `autonomous`
     mode open it non-draft. The daemon's review and ready steps process
     drafts too, so this only gates the merge. One exception: when
     `"$(dirname "$EVENTS_LOG")/owner-confirm"` says `on` and the ticket is
     a Linear `eng-*` ticket, a gemini PR opens with `--draft` in both modes,
     because the owner confirmation step may mark it ready (see Preview
     below). A `UAT: failed` result from
     step 6a forces `--draft` in either mode, and a failed preview walk-through
     converts the PR back to draft (`gh pr ready --undo`). **Always create a brand-new
     PR; never reopen a previously
     closed PR, even one referenced by the branch, commit, or ticket.** Title = the ticket summary; body = a short "what changed /
     why / test result", the `UAT:` line from step 6a, any **Decisions** you made to resolve uncertainty
     (with the alternative you rejected, and what was reused), and the
     ticket reference so the tracker auto-links the PR. Follow the repo's
     commit/PR conventions: never mention Claude, Claude Code, or AI, and
     add no "Generated with" or "Co-Authored-By" trailers.
   - **Preview (gemini PRs).** Right after `gh pr create`,
     invoke the `ticket-uat` skill now (preview phase). Then check
     gating. The PR is gated by owner confirmation only when all three
     hold: `"$(dirname "$EVENTS_LOG")/owner-confirm"` says `on` (an unset
     `EVENTS_LOG` or a missing file means off), the ticket is a Linear
     `eng-*` ticket (never a Shortcut `sc-*` one), and
     `~/preview-slots.sh <pr>` exits 0. If the script exits with anything
     other than 0 or 3, run it once more and use that result. A gated PR
     stays a draft: do not move a gated ticket to Review. The daemon moves
     it when the ticket's owner confirms the preview. A PR that is not gated
     follows the mode rule: unless UAT failed, move the ticket to Review as
     below in both modes, and in `autonomous` mode, if it opened as a draft,
     run `gh pr ready <pr>`.
   - **If the change lands in another repo** (a terraform repo, say), branch
     there under the same name as this worktree's branch and open the PR from
     that checkout (`gh pr create` in that directory). The board links a PR to
     this session by the ticket slug in its branch name, so a differently
     named branch leaves the row without a PR. When one repo's PR has to
     merge before the other, put `Merge-after: <owner>/<repo>#<number>` on its
     own line in the dependent PR's body (the PR that must wait). The board
     reads it to number the PRs on the ticket's row and to queue them in order.
   - **Defer post-release work.** If the ticket asks for work that can only
     happen after the change ships (for example "after it deploys", "after
     release", archiving a flag in prod), do NOT do that work. Before moving the
     ticket to Review, run
     `~/create-subticket.sh <TICKET> "<follow-up title>" <points> --after-release`.
     For a flag archive, title it exactly "Archive `<flag-key>` flag in prod"
     and put these two lines in the description, since the `archive-flag-ticket`
     skill reads them: `Flag key: <exact key>` and
     `PostHog flag ID: <id>` (prod project 117986, verified). Also list the
     checks still outstanding (experiments, surveys, dependent flags,
     scheduled changes, early-access features, replay link, external
     consumers) and the readback to record. Link the follow-up in the final
     summary and in a comment on the parent ticket. Use `Resolves <TICKET>` in
     the PR body. The after-release follow-up holds the remaining work, and the
     parent has to reach Done for the follow-up to unblock.
   - **Move the ticket to the Review column** in the kanban board (not Done,
     since Review signals the PR is ready for someone to review) once the
     PR is open. Move it once. Skip this when UAT failed
     (local or preview phase): the draft PR waits for a human. Skip it too
     for a gated gemini PR (see Preview above).
   - **Spin up the local server on this session's tmux pane** so the change
     can be inspected running. When step 6a already started it, this no-ops.
   Then STOP. Print a summary of what changed, the PR URL, the preview URL when one was requested, and the test result.

## Hard-Stop Rubric

The PR is the human checkpoint. Code that only takes effect once the PR is
merged or deployed (including **database migrations, schema changes,
authentication, and billing/payments logic**, even breaking ones) is **not** a
reason to pause. Write it, ship the PR, and let the human review it there.

Pause for a human "go" **only** when implementation itself would **destroy or
mutate real resources right now**, before any review can happen:

- Running a migration or any destructive command against a real (dev, staging,
  or prod) database, rather than just committing the migration file.
- Deleting or overwriting real infrastructure, data, or resources.
- Any data-destroying or otherwise irreversible command executed during
  implementation.

**Exception:** the only prod change allowed without a go is archiving a PostHog
flag through the `archive-flag-ticket` skill.

Nothing else pauses. Writing migration, auth, or billing code, touching many
files, touching shared or core code, or the plan containing an open question is
**not** a reason to stop, resolve it and keep going.

When unsure, **bias toward proceeding**: resolve the uncertainty with a
documented default and implement. Pause only when running the work itself would
irreversibly change real resources before the PR can be reviewed, never merely
because the change is sensitive, breaking, or you have a question.

## PR Size Limits

**One ticket, one PR.** Ship all of the ticket's work in a single PR, whatever
its size, so one preview environment covers the whole feature and a reviewer
can validate it end to end. Never split it into slice PRs or subtickets.

- Still keep the diff focused: no drive-by refactors, generated files and
  lockfiles only where the change needs them.
- **Over 500 LOC** (`git diff main...HEAD --stat`, ignoring generated files,
  lockfiles, and snapshots): add a short `## Why one PR` section to the PR body
  saying the change has to be reviewed and previewed as a whole, and list the
  files a reviewer should read first.
