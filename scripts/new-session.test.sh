#!/bin/bash
# Unit tests for the sourceable helpers in new-session.sh. Sourcing must load the
# functions WITHOUT running session setup (source-guard).
set -u
source "$(dirname "$0")/new-session.sh"

fail=0
assert_eq() { if [ "$1" != "$2" ]; then echo "FAIL: $3 - got [$1] want [$2]"; fail=1; fi; }
assert_defined() { if ! declare -F "$1" >/dev/null; then echo "FAIL: $1 not defined after sourcing"; fail=1; fi; }

# The helpers other scripts reuse must survive sourcing.
assert_defined seed_prompt_for
assert_defined create_worktree
assert_defined launch_claude_in
assert_defined build_claude_cmd
assert_defined default_branch_of

# default_branch_of: the DEFAULT_BRANCH override wins without reading git, and
# an unreadable repo falls back to main.
assert_eq "$(DEFAULT_BRANCH=develop default_branch_of /no/such/repo)" "develop" "DEFAULT_BRANCH override wins"
assert_eq "$(unset DEFAULT_BRANCH; default_branch_of /no/such/repo)" "main" "falls back to main when git can't resolve"

# Sessions launch in auto mode: the classifier auto-approves safe actions and no
# bypass-mode confirmation screen blocks the unattended start.
assert_eq "$(build_claude_cmd | grep -c -- '--permission-mode auto')" "1" "runs in auto mode"
assert_eq "$(build_claude_cmd | grep -c -- '--dangerously-skip-permissions')" "0" "does not bypass permissions"
assert_eq "$(build_claude_cmd | grep -c 'MREIS_WORKTREE_LOCK_DISABLE=1')" "1" "disables the worktree lock"
assert_eq "$(PLAN_MODEL=opus build_claude_cmd | grep -c -- '--model opus')" "1" "honors PLAN_MODEL"
assert_eq "$(IMPL_MODEL=sonnet build_claude_cmd | grep -c 'IMPL_MODEL=sonnet')" "1" "passes IMPL_MODEL through"
assert_eq "$(EVENTS_LOG=/tmp/x/events.jsonl build_claude_cmd | grep -c 'EVENTS_LOG=/tmp/x/events.jsonl')" "1" "passes EVENTS_LOG through"
assert_eq "$(EVENTS_LOG="/tmp/a b/events.jsonl" build_claude_cmd | grep -c 'EVENTS_LOG=/tmp/a\\ b/events.jsonl')" "1" "quotes EVENTS_LOG with spaces"
assert_eq "$(unset EVENTS_LOG; build_claude_cmd | grep -c 'EVENTS_LOG')" "0" "omits EVENTS_LOG when unset"
# Locale: a session launched without a UTF-8 locale (launchd) draws "?" for
# Claude's select pointer, so build_claude_cmd supplies one only when missing.
assert_eq "$(unset LC_ALL LC_CTYPE; LANG=en_US.UTF-8 build_claude_cmd | grep -c 'LC_CTYPE=')" "0" "leaves an existing UTF-8 LANG alone"
assert_eq "$(unset LC_ALL LANG; LC_CTYPE=C.utf8 build_claude_cmd | grep -c 'LANG=')" "0" "accepts a utf8 LC_CTYPE"
assert_eq "$(unset LC_ALL LC_CTYPE LANG; build_claude_cmd | grep -c '^LANG=en_US.UTF-8 LC_CTYPE=en_US.UTF-8 ')" "1" "adds a UTF-8 locale when none is set"
assert_eq "$(unset LC_ALL LC_CTYPE; LANG=C build_claude_cmd | grep -c 'LANG=en_US.UTF-8')" "1" "replaces a non-UTF-8 LANG"
assert_eq "$(unset LC_CTYPE LANG; LC_ALL=C build_claude_cmd | grep -c 'LC_ALL=en_US.UTF-8')" "1" "replaces a non-UTF-8 LC_ALL"
assert_eq "$(unset LC_ALL LC_CTYPE; LANG=C LC_ALL=en_GB.UTF-8 build_claude_cmd | grep -c 'LANG=')" "0" "a UTF-8 LC_ALL wins over a C LANG"
assert_eq "$(unset LC_ALL LC_CTYPE LANG; SESSION_LOCALE=C.UTF-8 build_claude_cmd | grep -c 'LANG=C.UTF-8 LC_CTYPE=C.UTF-8')" "1" "honors SESSION_LOCALE"

# Resume mode (SESSION_RESUME) reattaches to the prior conversation with
# --continue and, in launch_claude_in, sends no seed prompt.
assert_eq "$(SESSION_RESUME=1 build_claude_cmd | grep -c -- '--continue')" "1" "resume mode adds --continue"
assert_eq "$(build_claude_cmd | grep -c -- '--continue')" "0" "no --continue without resume mode"

# A deny-list settings file, when present, is passed to claude via --settings.
SETTINGS_TMP=$(mktemp)
assert_eq "$(SESSION_SETTINGS=$SETTINGS_TMP build_claude_cmd | grep -c -- "--settings $SETTINGS_TMP")" "1" "passes --settings when the file exists"
rm -f "$SETTINGS_TMP"
assert_eq "$(SESSION_SETTINGS=/no/such/settings.json build_claude_cmd | grep -c -- '--settings')" "0" "omits --settings when the file is absent"

# seed_prompt_for still classifies recognized session names.
assert_eq "$(seed_prompt_for eng-42-add-widget | grep -c 'pickup-ticket skill')" "1" "eng seed hands off to pickup-ticket"
assert_eq "$(seed_prompt_for eng-949-cont-2 | grep -c 'acceptance-criteria tracker')" "1" "eng-cont seed is AC-scoped, not the generic eng seed"
assert_eq "$(seed_prompt_for eng-949-cont-2 | grep -c 'ENG-949')" "1" "eng-cont seed names the issue"
assert_eq "$(seed_prompt_for eng-42-add-widget | grep -c 'get-ticket.sh ENG-42')" "1" "eng seed reads the ticket through the API script, not the MCP"
assert_eq "$(seed_prompt_for eng-949-cont-2 | grep -c 'get-ticket.sh ENG-949')" "1" "eng-cont seed reads the ticket through the API script"
assert_eq "$(seed_prompt_for eng-42-add-widget | grep -c 'mcp__linear')" "0" "eng seed no longer names the Linear MCP"
assert_eq "$(seed_prompt_for sc-7-foo | grep -c 'pickup-ticket skill')" "1" "sc seed hands off to pickup-ticket"
assert_eq "$(seed_prompt_for pr-9-fix | grep -c 'address-pr-comments skill')" "1" "pr-fix seed hands off to address-pr-comments"
assert_eq "$(seed_prompt_for pr-9-ci | grep -c 'fix-pr-ci skill')" "1" "pr-ci seed hands off to fix-pr-ci"
assert_eq "$(seed_prompt_for pr-9-ci | grep -c '#9')" "1" "pr-ci seed names the PR number"
assert_eq "$(seed_prompt_for pr-9-conflict | grep -c 'fix-pr-conflict skill')" "1" "pr-conflict seed hands off to fix-pr-conflict"
assert_eq "$(seed_prompt_for pr-9-conflict | grep -c '#9')" "1" "pr-conflict seed names the PR number"
assert_eq "$(seed_prompt_for pr-9-blocked | grep -c 'fix-pr-blocked skill')" "1" "pr-blocked seed hands off to fix-pr-blocked"
assert_eq "$(seed_prompt_for pr-9-blocked | grep -c '#9')" "1" "pr-blocked seed names the PR number"
assert_eq "$(skill_in_prompt "$(seed_prompt_for pr-9-blocked)")" "fix-pr-blocked" "extracts fix-pr-blocked"
assert_eq "$(seed_prompt_for pr-9-owner | grep -c 'address-owner-feedback skill')" "1" "pr-owner seed hands off to address-owner-feedback"
assert_eq "$(seed_prompt_for pr-9-owner | grep -c '#9')" "1" "pr-owner seed names the PR number"
assert_eq "$(skill_in_prompt "$(seed_prompt_for pr-9-owner)")" "address-owner-feedback" "extracts address-owner-feedback"
assert_eq "$(seed_prompt_for random-name)" "" "unrecognized name yields no seed"

# Preflight helpers survive sourcing.
assert_defined skill_in_prompt
assert_defined verify_seed_skill

# skill_in_prompt extracts the handed-off skill from each recognized seed prompt.
assert_eq "$(skill_in_prompt "$(seed_prompt_for pr-9-ci)")" "fix-pr-ci" "extracts fix-pr-ci"
assert_eq "$(skill_in_prompt "$(seed_prompt_for pr-9-conflict)")" "fix-pr-conflict" "extracts fix-pr-conflict"
assert_eq "$(skill_in_prompt "$(seed_prompt_for pr-9-fix)")" "address-pr-comments" "extracts address-pr-comments"
assert_eq "$(skill_in_prompt "$(seed_prompt_for sc-7-foo)")" "pickup-ticket" "extracts pickup-ticket"
assert_eq "$(skill_in_prompt "$(seed_prompt_for random-name)")" "" "no skill in a bare prompt"

# verify_seed_skill passes when the named skill is installed under SKILLS_DIR.
SK_TMP=$(mktemp -d)
mkdir -p "$SK_TMP/fix-pr-ci"; : > "$SK_TMP/fix-pr-ci/SKILL.md"
assert_eq "$(SKILLS_DIR=$SK_TMP verify_seed_skill pr-9-ci >/dev/null 2>&1; echo $?)" "0" "passes when skill present"

# verify_seed_skill dies (non-zero) when the named skill is absent. die() calls
# exit, which would terminate this test script if run inline; wrap the call in
# a subshell so only that subshell exits, and capture its status via $?.
SK_EMPTY=$(mktemp -d)
( SKILLS_DIR=$SK_EMPTY verify_seed_skill pr-9-ci >/dev/null 2>&1 )
assert_eq "$?" "1" "dies when skill missing"

# A bare/unrecognized name is a no-op regardless of SKILLS_DIR.
assert_eq "$(SKILLS_DIR=$SK_EMPTY verify_seed_skill random-name >/dev/null 2>&1; echo $?)" "0" "no-op for bare name"
rm -rf "$SK_TMP" "$SK_EMPTY"

# The hook emitter helpers survive sourcing.
assert_defined event_key_from_branch
assert_defined emit_hook_event
assert_defined emit_blocked_waiting

# emit_blocked_waiting writes one blocked_waiting event with the PR numbers.
BW_DIR=$(mktemp -d)
git -C "$BW_DIR" init -q -b eng-9-thing
bw_line=$( cd "$BW_DIR" && EVENTS_LOG="$BW_DIR/events.jsonl" emit_blocked_waiting 8090 8062 8081 && cat "$BW_DIR/events.jsonl" )
case "$bw_line" in
  *'"kind":"blocked_waiting"'*'"pr":8090'*'"waitingOn":[8062,8081]'*) echo "ok: blocked_waiting event" ;;
  *) echo "FAIL: blocked_waiting event: $bw_line"; exit 1 ;;
esac
rm -rf "$BW_DIR"
assert_defined deny_ask_user_question

# deny_ask_user_question: denies only while the mode file next to $EVENTS_LOG
# reads autonomous; every other state lets the tool through with no output.
ASK_DIR=$(mktemp -d)
ask() { EVENTS_LOG="$ASK_DIR/events.jsonl" deny_ask_user_question; }
assert_eq "$(ask)" "" "no mode file allows AskUserQuestion"
echo supervised > "$ASK_DIR/mode"
assert_eq "$(ask)" "" "supervised allows AskUserQuestion"
echo autonomous > "$ASK_DIR/mode"
ask_out=$(ask)
assert_eq "$(printf '%s' "$ask_out" | jq -r '.hookSpecificOutput.permissionDecision')" "deny" "autonomous denies AskUserQuestion"
assert_eq "$(printf '%s' "$ask_out" | jq -r '.hookSpecificOutput.hookEventName')" "PreToolUse" "deny names the hook event"
assert_eq "$(printf '%s' "$ask_out" | jq -r '.hookSpecificOutput.permissionDecisionReason' | grep -c 'No human is available')" "1" "deny carries the reason"
assert_eq "$(unset EVENTS_LOG; deny_ask_user_question)" "" "unset EVENTS_LOG allows AskUserQuestion"

# The settings.json wrapper loads the function through ~/new-session.sh and emits the deny.
ASK_HOME=$(mktemp -d)
ln -s "$(cd "$(dirname "$0")" && pwd)/new-session.sh" "$ASK_HOME/new-session.sh"
ASK_CMD=$(jq -r '.hooks.PreToolUse[] | select(.matcher == "AskUserQuestion") | .hooks[0].command' "$(dirname "$0")/../settings/session-settings.json")
hook_out=$(HOME="$ASK_HOME" EVENTS_LOG="$ASK_DIR/events.jsonl" bash -c "$ASK_CMD")
assert_eq "$(printf '%s' "$hook_out" | jq -r '.hookSpecificOutput.permissionDecision')" "deny" "settings hook command denies in autonomous mode"
echo supervised > "$ASK_DIR/mode"
assert_eq "$(HOME="$ASK_HOME" EVENTS_LOG="$ASK_DIR/events.jsonl" bash -c "$ASK_CMD")" "" "settings hook command allows in supervised mode"
rm -rf "$ASK_HOME" "$ASK_DIR"

# event_key_from_branch mirrors deriveKey({branch}): eng-/sc- ticket branches map
# to the uppercased TICKET-NUMBER; any other branch is its own key.
assert_eq "$(event_key_from_branch eng-123-add-widget)" "ENG-123" "eng branch -> ENG-123"
assert_eq "$(event_key_from_branch SC-42-thing)" "SC-42" "sc branch (any case) -> SC-42"
assert_eq "$(event_key_from_branch spike-refactor)" "spike-refactor" "non-ticket branch is its own key"

# emit_hook_event appends one JSON line keyed by the worktree's branch. Run it in
# a throwaway git repo so git branch --show-current resolves.
HOOK_REPO=$(mktemp -d)
git -C "$HOOK_REPO" init -q -b eng-7-demo
git -C "$HOOK_REPO" commit -q --allow-empty -m init
HOOK_LOG=$(mktemp)
( cd "$HOOK_REPO" && EVENTS_LOG="$HOOK_LOG" emit_hook_event needs_input )
assert_eq "$(wc -l < "$HOOK_LOG" | tr -d ' ')" "1" "emit_hook_event writes one line"
assert_eq "$(grep -c '"kind":"needs_input"' "$HOOK_LOG")" "1" "line carries the kind"
assert_eq "$(grep -c '"key":"ENG-7"' "$HOOK_LOG")" "1" "line is keyed ENG-7 from the branch"
# The hand-back kinds ride the same generic emitter, keyed from the branch.
HOOK_LOG_HB=$(mktemp)
( cd "$HOOK_REPO" && EVENTS_LOG="$HOOK_LOG_HB" emit_hook_event needs_decision )
( cd "$HOOK_REPO" && EVENTS_LOG="$HOOK_LOG_HB" emit_hook_event review_findings )
assert_eq "$(grep -c '"kind":"needs_decision"' "$HOOK_LOG_HB")" "1" "emit_hook_event writes needs_decision"
assert_eq "$(grep -c '"kind":"review_findings"' "$HOOK_LOG_HB")" "1" "emit_hook_event writes review_findings"
assert_eq "$(grep -c '"key":"ENG-7"' "$HOOK_LOG_HB")" "2" "hand-back lines are keyed ENG-7 from the branch"
rm -f "$HOOK_LOG_HB"
# A second argument becomes the reason field; without one the field is absent.
HOOK_LOG_REASON=$(mktemp)
( cd "$HOOK_REPO" && EVENTS_LOG="$HOOK_LOG_REASON" emit_hook_event flagged decision )
( cd "$HOOK_REPO" && EVENTS_LOG="$HOOK_LOG_REASON" emit_hook_event needs_decision )
assert_eq "$(grep -c '"kind":"flagged".*"reason":"decision"' "$HOOK_LOG_REASON")" "1" "reason arg lands as the reason field"
assert_eq "$(grep -c '"kind":"needs_decision"' "$HOOK_LOG_REASON")" "1" "reason-less call still writes its line"
assert_eq "$(grep -c '"kind":"needs_decision".*"reason"' "$HOOK_LOG_REASON")" "0" "no reason arg, no reason field"
rm -f "$HOOK_LOG_REASON"
# The emitting pane rides along when tmux provides one, so the autonomous nudge
# can target the exact stuck Claude; outside tmux the field is absent.
HOOK_LOG_PANE=$(mktemp)
( cd "$HOOK_REPO" && EVENTS_LOG="$HOOK_LOG_PANE" TMUX_PANE="%7" emit_hook_event needs_input )
( cd "$HOOK_REPO" && EVENTS_LOG="$HOOK_LOG_PANE" TMUX_PANE="" emit_hook_event needs_input )
assert_eq "$(grep -c '"pane":"%7"' "$HOOK_LOG_PANE")" "1" "TMUX_PANE lands as the pane field"
assert_eq "$(grep -c '"pane"' "$HOOK_LOG_PANE")" "1" "no TMUX_PANE, no pane field"
rm -f "$HOOK_LOG_PANE"
# No EVENTS_LOG is a silent no-op, not an error.
( cd "$HOOK_REPO" && unset EVENTS_LOG; emit_hook_event needs_input )
assert_eq "$?" "0" "emit_hook_event with no EVENTS_LOG exits 0"

# emit_turn_ended_event (Stop hook) writes turn_ended carrying the payload's
# transcript_path, JSON-escaped, so the stuck detector can stat it.
assert_defined emit_turn_ended_event
TURN_LOG=$(mktemp)
( cd "$HOOK_REPO" && EVENTS_LOG="$TURN_LOG" TMUX_PANE="%9" emit_turn_ended_event \
    <<<'{"session_id":"s","transcript_path":"/home/u/.claude/projects/p/s.jsonl","hook_event_name":"Stop","stop_hook_active":false}' )
assert_eq "$(grep -c '"kind":"turn_ended".*"transcript":"/home/u/.claude/projects/p/s.jsonl".*"pane":"%9"' "$TURN_LOG")" "1" "turn_ended carries transcript and pane"
assert_eq "$(grep -c '"key":"ENG-7"' "$TURN_LOG")" "1" "turn_ended is keyed from the branch"
: > "$TURN_LOG"
( cd "$HOOK_REPO" && EVENTS_LOG="$TURN_LOG" emit_turn_ended_event <<<'{"session_id":"s","hook_event_name":"Stop"}' )
assert_eq "$(grep -c '"kind":"turn_ended"' "$TURN_LOG")" "1" "a payload without transcript_path still writes turn_ended"
assert_eq "$(grep -c '"transcript"' "$TURN_LOG")" "0" "no transcript_path, no transcript field"
: > "$TURN_LOG"
( cd "$HOOK_REPO" && EVENTS_LOG="$TURN_LOG" emit_hook_event turn_ended "" '/a "b"/c\d.jsonl' )
assert_eq "$(node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).transcript)' "$TURN_LOG" 2>/dev/null || python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["transcript"],end="")' "$TURN_LOG")" '/a "b"/c\d.jsonl' "transcript with quotes and backslashes stays valid JSON"
rm -f "$TURN_LOG"

# emit_notification_event filters Claude Code's Notification payload: only a
# notification that means a human is blocking becomes a needs_input line.
assert_defined emit_notification_event
notify_payload() {
  printf '{"session_id":"abc","hook_event_name":"Notification","message":"m","notification_type":"%s"}' "$1"
}
NOTIFY_QUIET_LOG=$(mktemp)
for t in idle_prompt auth_success elicitation_complete elicitation_response agent_completed \
         computer_use_enter computer_use_exit push_notification; do
  ( cd "$HOOK_REPO" && EVENTS_LOG="$NOTIFY_QUIET_LOG" emit_notification_event <<<"$(notify_payload "$t")" )
done
assert_eq "$(wc -c < "$NOTIFY_QUIET_LOG" | tr -d ' ')" "0" "quiet notification types write nothing"

# A pretty-printed payload repeating the key must still resolve to one type: the
# match takes the first occurrence, so the quiet list still matches.
NOTIFY_MULTILINE_LOG=$(mktemp)
( cd "$HOOK_REPO" && EVENTS_LOG="$NOTIFY_MULTILINE_LOG" emit_notification_event <<<'{
  "notification_type": "idle_prompt",
  "agent": { "notification_type": "idle_prompt" }
}' )
assert_eq "$(wc -c < "$NOTIFY_MULTILINE_LOG" | tr -d ' ')" "0" "a multi-line payload still reads as quiet"
rm -f "$NOTIFY_MULTILINE_LOG"

# worker_permission_prompt is emitted by the CLI but absent from its documented
# enum: the ignore-list must flag it rather than swallow it.
for t in permission_prompt elicitation_dialog agent_needs_input worker_permission_prompt; do
  NOTIFY_ONE_LOG=$(mktemp)
  ( cd "$HOOK_REPO" && EVENTS_LOG="$NOTIFY_ONE_LOG" emit_notification_event <<<"$(notify_payload "$t")" )
  assert_eq "$(grep -c '"kind":"needs_input"' "$NOTIFY_ONE_LOG")" "1" "$t emits one needs_input"
  assert_eq "$(grep -c '"key":"ENG-7"' "$NOTIFY_ONE_LOG")" "1" "$t line is keyed ENG-7 from the branch"
  rm -f "$NOTIFY_ONE_LOG"
done

# Ignore-list fallthrough: a type this build has never seen, a payload with no
# notification_type, and empty stdin all still flag rather than going quiet.
NOTIFY_FALLTHROUGH_LOG=$(mktemp)
( cd "$HOOK_REPO" && EVENTS_LOG="$NOTIFY_FALLTHROUGH_LOG" emit_notification_event <<<"$(notify_payload some_future_block)" )
( cd "$HOOK_REPO" && EVENTS_LOG="$NOTIFY_FALLTHROUGH_LOG" emit_notification_event <<<'{"hook_event_name":"Notification","message":"m"}' )
( cd "$HOOK_REPO" && EVENTS_LOG="$NOTIFY_FALLTHROUGH_LOG" emit_notification_event </dev/null )
assert_eq "$?" "0" "empty stdin exits 0"
assert_eq "$(grep -c '"kind":"needs_input"' "$NOTIFY_FALLTHROUGH_LOG")" "3" "unknown type, absent type, and empty stdin all flag"

# A terminal on stdin means no notification fired at all (someone sourced the
# script and called the function by hand), which must not stamp a flag. script(1)
# supplies the pty; without one this asserts nothing, so skip it when absent.
if command -v script >/dev/null 2>&1; then
  NOTIFY_TTY_LOG=$(mktemp)
  script -qec "cd $HOOK_REPO && EVENTS_LOG=$NOTIFY_TTY_LOG bash -c 'source $(dirname "$0")/new-session.sh; emit_notification_event'" /dev/null >/dev/null 2>&1
  assert_eq "$(wc -c < "$NOTIFY_TTY_LOG" | tr -d ' ')" "0" "a tty on stdin writes nothing"
  rm -f "$NOTIFY_TTY_LOG"
fi
rm -f "$NOTIFY_QUIET_LOG" "$NOTIFY_FALLTHROUGH_LOG"

# A branch name containing a double quote (legal in git refs) must not break
# the JSON line: event_key_from_branch's fallthrough echoes it raw, so
# emit_hook_event must escape it before interpolating.
git -C "$HOOK_REPO" checkout -q -b 'weird"branch'
HOOK_LOG2=$(mktemp)
( cd "$HOOK_REPO" && EVENTS_LOG="$HOOK_LOG2" emit_hook_event needs_input )
assert_eq "$(node -e 'const l=require("fs").readFileSync(process.argv[1],"utf8").trim(); const o=JSON.parse(l); process.stdout.write(o.key)' "$HOOK_LOG2")" 'weird"branch' "malformed-char branch key round-trips through valid JSON"
rm -rf "$HOOK_REPO" "$HOOK_LOG" "$HOOK_LOG2"

# attach_mode decides how a finished launch is handed over. SESSION_DETACH (set by
# every daemon-spawned launch) wins over an inherited TMUX, so the board's client
# is never yanked off whatever the user is doing.
assert_defined attach_mode
assert_eq "$(SESSION_DETACH=1 TMUX=/tmp/tmux-1000/default,123,0 attach_mode)" "detach" "SESSION_DETACH wins over an inherited TMUX"
assert_eq "$(unset SESSION_DETACH; TMUX=/tmp/tmux-1000/default,123,0 attach_mode)" "switch" "inside tmux without the flag, switch the client"
assert_eq "$(unset SESSION_DETACH TMUX; attach_mode < /dev/null)" "detach" "headless with no tty stays detached"
assert_eq "$(SESSION_DETACH=1 attach_mode)" "detach" "SESSION_DETACH detaches outside tmux too"
# A terminal on stdin and no tmux means a person ran the script by hand: attach.
if command -v script >/dev/null 2>&1; then
  ATTACH_TTY=$(script -qec "unset SESSION_DETACH TMUX; bash -c 'source $(dirname "$0")/new-session.sh; attach_mode'" /dev/null 2>/dev/null | tr -d '\r\n')
  assert_eq "$ATTACH_TTY" "attach" "a tty with no tmux attaches"
fi

# The session settings file parses and wires both attention hooks to the emitter.
SETTINGS_JSON="$(cd "$(dirname "$0")" && pwd)/../settings/session-settings.json"
assert_eq "$(node -e 'const h=require(process.argv[1]).hooks||{}; process.stdout.write(String(!!h.Notification&&!!h.UserPromptSubmit))' "$SETTINGS_JSON")" "true" "settings define both attention hooks"
# Read the Notification entry's own command rather than grepping the whole file,
# so wiring another hook to emit_hook_event never trips these.
NOTIFY_CMD=$(node -e 'process.stdout.write(require(process.argv[1]).hooks.Notification[0].hooks[0].command)' "$SETTINGS_JSON")
assert_eq "$(printf '%s' "$NOTIFY_CMD" | grep -c 'then emit_notification_event')" "1" "Notification hook runs the notification filter"
# Fallback: a stale ~/new-session.sh without the filter must degrade to the old
# unconditional flag rather than silently disabling the hook.
assert_eq "$(printf '%s' "$NOTIFY_CMD" | grep -c 'elif command -v emit_hook_event .* then emit_hook_event needs_input')" "1" "Notification hook falls back to the generic emitter"
assert_eq "$(grep -c 'emit_hook_event input_received' "$SETTINGS_JSON")" "1" "UserPromptSubmit hook emits input_received"
SESSION_END_CMD=$(node -e 'process.stdout.write(require(process.argv[1]).hooks.SessionEnd[0].hooks[0].command)' "$SETTINGS_JSON")
assert_eq "$(printf '%s' "$SESSION_END_CMD" | grep -c 'emit_hook_event session_ended')" "1" "SessionEnd hook emits session_ended"

# reject_unapproved_mcp_servers: every .mcp.json server nobody enabled or
# disabled is rejected in the checkout's settings.local.json, so the "New MCP
# server found" dialog never stalls an unattended launch.
MCP_TMP=$(mktemp -d)
MCP_HOME=$(mktemp -d)
mkdir -p "$MCP_TMP/.claude"
printf '%s' '{"mcpServers":{"figma":{},"graphiti":{},"prod-db":{},"kept-off":{}}}' > "$MCP_TMP/.mcp.json"
printf '%s' '{"enabledMcpjsonServers":["figma"]}' > "$MCP_TMP/.claude/settings.json"
printf '%s' '{"permissions":{"allow":["Bash(ls:*)"]},"disabledMcpjsonServers":["kept-off"]}' > "$MCP_TMP/.claude/settings.local.json"
printf '{"projects":{"%s":{"enabledMcpjsonServers":["prod-db"]}}}' "$MCP_TMP" > "$MCP_HOME/.claude.json"
assert_eq "$(CLAUDE_CONFIG_DIR=$MCP_HOME reject_unapproved_mcp_servers "$MCP_TMP")" "graphiti" "rejects only the undecided server"
assert_eq "$(node -e 'const s=require(process.argv[1]); process.stdout.write(s.disabledMcpjsonServers.join(",")+"|"+s.permissions.allow[0])' "$MCP_TMP/.claude/settings.local.json")" "kept-off,graphiti|Bash(ls:*)" "appends to the local settings, keeping what was there"
assert_eq "$(CLAUDE_CONFIG_DIR=$MCP_HOME reject_unapproved_mcp_servers "$MCP_TMP")" "" "a second launch has nothing left to reject"
printf '%s' '{"enableAllProjectMcpServers":true}' > "$MCP_TMP/.claude/settings.json"
rm "$MCP_TMP/.claude/settings.local.json"
assert_eq "$(CLAUDE_CONFIG_DIR=$MCP_HOME reject_unapproved_mcp_servers "$MCP_TMP")" "" "leaves a checkout that approves all servers alone"
assert_eq "$([ -e "$MCP_TMP/.claude/settings.local.json" ] && echo written || echo absent)" "absent" "writes nothing when there is nothing to reject"
printf '%s' '{not json' > "$MCP_TMP/.claude/settings.local.json"
rm "$MCP_TMP/.claude/settings.json"
CLAUDE_CONFIG_DIR=$MCP_HOME reject_unapproved_mcp_servers "$MCP_TMP" >/dev/null 2>&1
assert_eq "$(cat "$MCP_TMP/.claude/settings.local.json")" "{not json" "never clobbers an unreadable local settings file"
assert_eq "$(reject_unapproved_mcp_servers /no/such/dir; echo "rc=$?")" "rc=0" "a checkout without .mcp.json is a no-op"
rm -rf "$MCP_TMP" "$MCP_HOME"

# Credentials: a per-launch env file is sourced inside the pane, then deleted, so
# secret values never appear in the typed command.
assert_eq "$(SESSION_ENV_FILE=/tmp/x.env build_claude_cmd | grep -c "^set -a; . '/tmp/x.env'; set +a; rm -f '/tmp/x.env'; ")" "1" "sources and removes the session env file"
assert_eq "$(unset SESSION_ENV_FILE; build_claude_cmd | grep -c 'set -a')" "0" "no env prefix when SESSION_ENV_FILE is unset"
assert_eq "$(SESSION_ENV_FILE="/tmp/a b/x.env" build_claude_cmd | grep -c "set -a; . '/tmp/a b/x.env'; ")" "1" "quotes an env file path with spaces"
assert_eq "$(SESSION_ENV_FILE=/tmp/x.env ATLAS_TOKEN=tok_secret build_claude_cmd | grep -c tok_secret)" "0" "never embeds a secret value"

if [ "$fail" -eq 0 ]; then echo "PASS: new-session.sh helper tests"; else exit 1; fi
