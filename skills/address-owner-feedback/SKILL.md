---
name: address-owner-feedback
description: Use when a yimbot owner session opens on an existing PR branch because the ticket's owner asked for changes on the feature env, to make those changes with TDD, push, and end the session.
---

# Address Owner Feedback

The person who wrote the Linear ticket tried the feature env and replied to
yimbot's ping with changes they want. Make those changes on this PR's branch and
push. The worktree is already checked out on the PR's branch and the seed prompt
gave you the PR number. This skill never writes to Linear and never posts GitHub
comments or resolves threads: yimbot reads the push and handles the follow-up.

## Flow

1. **Confirm the PR.** Read the PR number from the seed prompt. Check
   `gh pr view <number> --json number,headRefName,state` and
   `git branch --show-current`. Record `git status --porcelain` first: the
   worktree is shared with the ticket session, and those files are not yours to
   commit.

2. **Find the ticket.** The branch slug starts with the ticket id (`eng-123-...`
   is ENG-123, `sc-45-...` is sc-45).

3. **Read the feedback.** Run `~/get-ticket.sh <TICKET>`. Each comment
   heading reads `Name (@<displayName>) (<timestamp>)`. Find the newest comment
   containing `yimbot:owner-confirm:<pr>:` (the ping) and note the
   `@<displayName>` it mentions: that person is the owner. The feedback is
   every comment whose heading shows that `(@<displayName>)` with a timestamp
   after the newest ping. Skip any comment containing `<!-- yimbot:` (yimbot's
   own reminders and notes), comments from anyone else, and anything older
   than the newest ping.

4. **Make the change in this session.** Use `superpowers:test-driven-development`:
   a failing test, then the code, then green. Do not delegate to subagents.
   Verify each ask against the codebase first. If an ask is unclear or a large
   risky decision, do the clear parts and leave the rest for the final summary.
   Keep a list of the exact paths you edit.

5. **Get tests green.** Run the project's full test suite and typecheck, and loop
   until green. Do not push red.

6. **Commit and push.** Stage only the paths you edited, by name, never
   `git add -A`:

   ```bash
   git add path/to/file-a path/to/file-b
   git commit -m "address owner feedback"
   git push
   ```

   If the push is rejected, merge the remote branch in and retry once, never
   rebase and never force push:

   ```bash
   git pull --no-rebase --no-edit origin "$(git branch --show-current)" && git push
   ```

   If that fails or a conflict in hand-written code cannot be reconciled, run
   `~/needs-decision.sh "PR #<number>: <one-line reason>"`, print your summary,
   and leave the session open.

7. **Close the session (final step).** Print your summary first (what the owner
   asked, what changed, the test result), then as the very last action close the
   session. Your fix name is `pr-<number>-owner`:
   - If this tmux session's own name equals `pr-<number>-owner`, kill it:
     ```bash
     tmux kill-session -t "=pr-<number>-owner"
     ```
   - Otherwise you are a `pr-<number>-owner` window inside the branch's ticket
     session, so kill just this window:
     ```bash
     tmux kill-window -t "$(tmux display-message -p '#{session_name}'):pr-<number>-owner"
     ```
