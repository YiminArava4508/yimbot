#!/bin/bash
# Checks that pickup-ticket's conditional workflows live in their own skills
# and that pickup hands off to them.
set -u
cd "$(dirname "$0")/.."

fail=0
SK=skills
PICKUP=$SK/pickup-ticket/SKILL.md

has() { # file string label
  grep -qF -- "$2" "$1" 2>/dev/null || { echo "FAIL: $3 - [$2] not in $1"; fail=1; }
}
lacks() { # file string label
  if grep -qF -- "$2" "$1" 2>/dev/null; then echo "FAIL: $3 - [$2] still in $1"; fail=1; fi
}
frontmatter_ok() { # name
  local f="$SK/$1/SKILL.md"
  [ -f "$f" ] || { echo "FAIL: $f missing"; fail=1; return; }
  has "$f" "name: $1" "$1 frontmatter name"
  lacks "$f" "user-invocable" "$1 is not user-invocable"
}

frontmatter_ok spike-ticket
has "$SK/spike-ticket/SKILL.md" "Leave no local-only work" "spike steps moved"
lacks "$PICKUP" "## Spike Tickets" "spike section removed from pickup"
has "$PICKUP" 'invoke the `spike-ticket` skill now' "pickup hands off spikes"

frontmatter_ok archive-flag-ticket
has "$SK/archive-flag-ticket/SKILL.md" "Fail closed." "flag checklist moved"
has "$SK/archive-flag-ticket/SKILL.md" "Every other prod change still needs a" "posthog exception moved"
lacks "$PICKUP" "## Flag Archive Tickets" "flag section removed from pickup"
lacks "$PICKUP" "**Flag Archive Tickets**" "no stale flag section refs"
has "$PICKUP" 'invoke the `archive-flag-ticket` skill now' "pickup hands off flag archives"
has "$PICKUP" 'through the `archive-flag-ticket` skill' "rubric points at the skill"


U="$SK/ticket-uat/SKILL.md"
frontmatter_ok ticket-uat
has "$U" "## Local phase" "local phase"
has "$U" "## Preview phase" "preview phase"
has "$U" "pnpm test:playwright tests/" "runs through the heavy queue"
lacks "$U" "npx playwright" "no queue bypass"
has "$U" "~/.cache/yimbot/uat/" "fixed screenshot path"
lacks "$U" '$SHOT' "no shell var across calls"
lacks "$U" 'BASE_URL=$(' "no captured base url var"
has "$U" "timeout: 600000" "wait has a long bash timeout"
has "$U" "exits 2" "force retry only on timeout"
has "$U" "react-ui/.env.local" "credentials source"
has "$U" "PLAYWRIGHT_USERNAME" "credentials checked"
has "$U" "env skip" "auth failure is an env skip"
has "$U" "rm -f ~/.cache/yimbot/uat/" "cleanup after failed upload"
has "$U" "single PR" "preview walk-through covers the single PR"
lacks "$PICKUP" "7b. Preview walk-through" "7b removed from pickup"
lacks "$PICKUP" "--add-label preview" "preview label rule moved"
lacks "$PICKUP" "step 7b" "no stale 7b refs"
has "$PICKUP" 'invoke the `ticket-uat` skill now (local phase)' "pickup hands off local UAT"
has "$PICKUP" 'invoke the `ticket-uat` skill now (preview phase)' "pickup hands off preview UAT"
has "$PICKUP" "One ticket, one PR." "pickup ships one PR by default"
has "$PICKUP" "Why one PR" "large single PRs explain themselves"
lacks "$PICKUP" "split-ticket-prs" "pickup never hands off to a split skill"
lacks "$PICKUP" "SPLIT_TICKETS" "no split switch in pickup"
has "$SK/refine-ticket/SKILL.md" "Never create subtickets" "refine only estimates"
lacks "$SK/refine-ticket/SKILL.md" "SPLIT_TICKETS" "no split switch in refine"
lacks "$U" "--add-label preview" "sessions never label previews"
has "$U" "~/preview-slots.sh <pr>" "uat checks preview eligibility"
has "$U" "Preview: queued for a slot" "a queued PR is noted, not blocked"
has "$U" "<!-- yimbot:preview-walk:<sha>:<result> -->" "walk comment starts with the sha and result marker"
has "$PICKUP" 'a gemini PR opens with `--draft` in both modes' "possibly gated gemini PRs open as drafts"
has "$PICKUP" '/owner-confirm"` says `on`' "pickup reads the daemon's owner-confirm status"
has "$PICKUP" 'a Linear `eng-*` ticket' "only Linear tickets are gated"
has "$PICKUP" '`~/preview-slots.sh <pr>` exits 0' "gated needs an eligible preview"
has "$PICKUP" 'gh pr edit <pr> --add-label owner-gate' "gated PRs carry the gate label the daemon reads"
lacks "$PICKUP" "then treat the PR as gated" "an unknown exit never strands a draft"
has "$PICKUP" 'run `gh pr ready <pr>`' "autonomous not-gated PRs are marked ready"
has "$PICKUP" "unless UAT failed, move the ticket to Review" "UAT-failed PRs never skip the draft rule"
has "$PICKUP" "do not move a gated ticket to Review" "gated tickets wait for the owner"

has "$U" "wait-local-env.sh <absolute-worktree-path> 540" "wait exits before the tool timeout"

C="$SK/self-improve-contract/SKILL.md"
frontmatter_ok self-improve-contract
has "$C" "gh pr create --draft" "contract opens draft PRs"
has "$C" "Never mark it ready" "contract never marks ready"
has "$C" "kill-session" "contract ends the session"
has "$C" "Prove or skip" "contract skips unproven changes"
has "$C" "pnpm typecheck" "contract verifies with typecheck"

D="$SK/dead-code-scan/SKILL.md"
frontmatter_ok address-owner-feedback
has "$SK/address-owner-feedback/SKILL.md" "never writes to Linear" "owner skill never writes to Linear"
has "$SK/address-owner-feedback/SKILL.md" "~/get-ticket.sh" "owner skill reads the ticket through the script"
has "$SK/address-owner-feedback/SKILL.md" '(@<displayName>)' "owner skill matches the owner by handle"
has "$SK/address-owner-feedback/SKILL.md" "after the newest ping" "owner skill reads only replies after the newest ping"
has "$SK/address-owner-feedback/SKILL.md" '`<!-- yimbot:`' "owner skill skips yimbot's own comments"

frontmatter_ok dead-code-scan
has "$D" 'invoke the `self-improve-contract` skill' "scan invokes the contract first"
has "$D" "Never in scope" "scan lists what it must not touch"
has "$D" "Provable means all of" "scan states the provable rule"


if [ "$fail" -eq 0 ]; then echo "PASS: skills split tests"; fi
exit "$fail"
