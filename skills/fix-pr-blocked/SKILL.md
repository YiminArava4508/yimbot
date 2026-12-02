---
name: fix-pr-blocked
description: Use when a yimbot review session opens on an existing PR branch that the merge queue (Aviator) blocked after its combined-CI batch failed, to investigate the failure, fix this PR if it is at fault, then unblock and re-queue it.
user-invocable: true
---

# Fix PR Blocked by the Merge Queue

Take a pull request the merge queue kicked out (it carries the `blocked` label and
lost `ready-to-merge`) back to "unblocked and re-queued." The worktree is already
checked out on the PR's branch, and the seed prompt gave you the PR number. This
runs fully automatically. Never fake a green build: never disable, skip, or delete
a check or test to make it pass. If you cannot legitimately unblock it, leave the
`blocked` label on, push nothing, and report why.

The failure did not happen on this PR's own head. The queue merges your PR together
with the PRs ahead of it into a combined draft PR and runs CI on that. So the cause
is often not your PR at all, it is another PR in the batch or a flake. Investigate
before you touch any code.

## Flow

1. **Confirm the PR and repo.** Read the PR number from the seed prompt. Get the
   slug with `gh repo view --json owner,name`. Sanity-check the branch and state
   with `gh pr view <number> --json number,headRefName,state` and
   `git branch --show-current`. This worktree is shared with the ticket session and
   the user may be running local dev in it, so record the pre-existing state with
   `git status --porcelain` before you touch anything. Never blanket-stage the tree.

   Before you merge, fast-forward the local branch to its remote (a bot or another
   session may have pushed): `git fetch origin main "$(git branch --show-current)"`
   then `git merge --ff-only "origin/$(git branch --show-current)"`. If that
   fast-forward fails, the branch has diverged: a bot (e.g. an automated "merge
   main" workflow) or another session pushed while this worktree held unpushed
   commits. That is routine, not a reason to stop. Merge the remote branch in,
   never rebase, never `git reset --hard`, never force push:

   ```bash
   git merge --no-edit "origin/$(git branch --show-current)"
   ```

   then carry on with the `origin/main` merge. Resolve the remote merge's conflicts
   the same way as main's. A diverged branch often carries the same migration under
   two numbers (one side renumbered it, the other did not): keep the copy that
   sorts after main's latest, `git rm` the other, and rehash `atlas.sum`. Stop only
   when a conflict in hand-written code cannot be reconciled safely (see "Stopping
   for a human" below).

2. **Read the Aviator block.** Read the queue's comment to learn what failed and
   where:

   ```bash
   gh pr view <number> --comments
   ```

   Find the most recent "This pull request failed to merge" comment. Note the
   "Failed checks:" list and the "Associated Draft PR #<n>" number. If there is no
   such comment (a stray `blocked` label with no queue failure), stop: leave the
   label alone and report that there is nothing to unblock. Do not proceed to flag
   ready-to-test or close the session, just report and stop.

3. **Investigate the combined failure.** Read the associated draft PR's failing
   logs:

   ```bash
   gh pr checks <draft-number>
   gh run view --log-failed   # or: gh run view <run-id> --log-failed
   ```

   Decide whether the failure is caused by this PR's changes or by another PR in
   the batch (or a flake). Read enough of the failure to be sure.

   If the failure is only "merge conflict detected" with a "Potential conflicting
   pull requests" list and no "Failed checks:", the daemon normally handles it
   without a session. Treat it like step 3's "another PR's fault" case.

4. **Fix if this PR is at fault.** Reproduce the failure locally, then fix it
   **in this session**. PR-fix work always runs on the stronger session model:
   never delegate it to cheaper implementation subagents, and ignore
   `IMPL_MODEL` even when it is set.
   Use `superpowers:test-driven-development` for anything that changes behavior, and
   run the failing suite locally until it is genuinely green. Keep a running record
   of the exact file paths you edit; you stage only those in step 5.

   A migration check failing with "added out of order" or "SKIPPED by
   linear-skip" is not a code defect: main (or a PR batched ahead of this one)
   gained a newer migration. Renumber this branch's migrations past main's latest
   with the project's rebase task (e.g. `cd api/v1 && task atlas-auto-rebase`),
   check they keep their relative order, rehash `atlas.sum`, and stage only the
   migrations directory. No test-driven-development step applies.

   Never post a PR comment describing the fix: this work is not a response to
   any review comment, so the commit and your session summary are the record.
   The label edits in step 6 stay, since the merge queue needs them.

5. **Commit and push** to the PR branch, staging only the paths you edited by name,
   never `git add -A`:

   ```bash
   git add path/to/file-a path/to/file-b
   git commit -m "fix combined-CI failure"
   git push
   ```

   If the push is rejected (non-fast-forward), merge the remote branch in and retry
   once: `git pull --no-rebase --no-edit origin "$(git branch --show-current)" &&
   git push`. Never `git pull --rebase` here: a rebase flattens any main merge and
   replays main's commits onto the branch as duplicates. If that merge conflicts,
   resolve it like any other: an `atlas.sum` or migration-numbering conflict is
   mechanical (renumber or drop the duplicate migration, rehash, stage), then
   commit and push. Only if a conflict in hand-written code cannot be reconciled
   safely, or the push still fails, stop: `git merge --abort`, follow "Stopping for
   a human" below, and leave the session open. Never force push.

6. **Unblock and re-queue.** This is the required final action on the success path,
   whether or not step 4 pushed anything (a transient or other-PR failure is
   unblocked with no code change, as a single retry):

   ```bash
   gh pr edit <number> --remove-label "blocked" --add-label "ready-to-merge"
   ```

   `blocked` and `ready-to-merge` are the daemon's DEFAULT label names
   (`BLOCKED_LABEL` and `READY_MERGE_LABEL`). If those env vars have been
   customized in the daemon config, use those exact names here instead: remove
   the block label this PR actually carries, and add the queue's ready label.

7. **Wait for queued PRs instead of re-queuing.** If you conclude the block is a
   conflict with other queued PRs and not this PR's fault (this branch merges
   cleanly with main, and the listed PRs have not landed yet), do not re-queue
   and do not leave the window open. Record the PR numbers you are waiting on,
   then close your window as in step 10. The daemon holds the PR, re-checks
   those PRs every tick, and swaps `blocked` for `ready-to-merge` once they all
   merged or closed (or starts a conflict fix if the PR then conflicts with main):

   ```bash
   bash -c 'source ~/new-session.sh && emit_blocked_waiting <number> <waiting-pr> [<waiting-pr> ...]'
   ```

8. **Bail cleanly when uncertain.** Only for real uncertainty or a PR that is
   genuinely broken: if you cannot determine the cause, or a fix
   would be risky, or you could not make the build green: leave the `blocked` label
   on, push nothing, leave the session open, and report why. Never re-queue a PR you
   believe is genuinely broken. yimbot dedups by the blocked head SHA, so it will
   not immediately retry; a human takes it from here.

9. **Flag ready to test** so the user knows they can run local dev here:

   ```bash
   tmux set-option -t "$(tmux display-message -p '#{session_name}')" @feature_status "#[fg=cyan]▶"
   ```

10. **Close the session (final step, success and waiting paths).** Print your summary first
   (what failed, whose fault it was, whether you fixed code or just re-queued, the
   local test result), then close the session. Your fix name is
   `pr-<number>-blocked`:
   - If this session's own name equals `pr-<number>-blocked`, kill it:
     ```bash
     tmux kill-session -t "=pr-<number>-blocked"
     ```
   - Otherwise kill just this window inside the ticket session:
     ```bash
     tmux kill-window -t "$(tmux display-message -p '#{session_name}'):pr-<number>-blocked"
     ```
   Close on the success path and after recording a wait (step 7). If you bailed at
   step 2, step 5, or step 8, leave the session open for a human.

## Stopping for a human

Every path above that ends with "stop" or "needs a human" also raises it on the
board, so the row shows "needs decision" instead of still looking busy, and
whoever is watching knows to look:

```bash
~/needs-decision.sh "PR #<number>: <one-line reason, e.g. conflict in api/foo.go needs a product call>"
```

Then print your summary and leave the session open. Do not stop for anything a
rule above tells you how to resolve (a diverged remote, an `atlas.sum` or
migration-numbering conflict): those are routine.
