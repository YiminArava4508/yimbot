// reject-ticket.ts - reject a ticket whose planned size is far above its
// estimate: comment with the reason, add the reject label and move it back to Todo. Exit 0 when
// rejected, 3 when within tolerance (nothing written), 1 on bad usage.
// After a rejection inside a ticket session, it schedules that session's
// teardown (session + worktree, via end-session.sh): no code was written, and a
// session left idle would be woken by the idle nudge every hour, forever.
import { spawn, spawnSync } from "node:child_process";
import { openSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addIssueLabel, createComment, fetchTicket, moveIssueToStateByName } from "../src/linear-api.ts";
import { parseRejectLabel, rejectTeardownTarget, rejectTicket } from "../src/reject.ts";

const [ticket, plannedArg, reasonArg] = process.argv.slice(2);
const planned = Number(plannedArg);
if (!ticket || !reasonArg || !Number.isFinite(planned) || planned <= 0) {
  console.error('Usage: reject-ticket.ts <ticket> <planned-points> <reason | ->   ("-" reads the reason from stdin)');
  process.exit(1);
}
const apiKey = process.env.LINEAR_API_KEY?.trim();
if (!apiKey) {
  console.error("LINEAR_API_KEY is not set");
  process.exit(1);
}
const reason = reasonArg === "-" ? readFileSync(0, "utf8") : reasonArg;
if (!reason.trim()) {
  console.error("reason is empty");
  process.exit(1);
}

const result = await rejectTicket(
  {
    fetchTicket: (id) => fetchTicket(apiKey, id),
    comment: (issueId, body) => createComment(apiKey, issueId, body),
    addLabel: (issueId, teamId, label) => addIssueLabel(apiKey, issueId, teamId, label),
    moveToTodo: async (identifier) => {
      await moveIssueToStateByName(apiKey, identifier, process.env.TODO_STATE_NAME?.trim() || "Todo");
    },
  },
  parseRejectLabel(process.env.REJECT_LABEL),
  ticket,
  planned,
  reason,
);
if (!result.rejected) {
  console.log(`${result.identifier} within tolerance, proceed`);
  process.exit(3);
}
console.log(`rejected ${result.identifier}`);

// Tear down after a delay, detached, so this command returns and the session
// prints its last line before tmux kills it. The node process was started with
// the yimbot .env loaded, so end-session.sh gets CODEBASE_PATH from it.
if (process.env.TMUX) {
  const current = spawnSync("tmux", ["display-message", "-p", "#S"], { encoding: "utf8" });
  const target = current.status === 0 ? rejectTeardownTarget(current.stdout) : null;
  if (target) {
    const logPath = join(tmpdir(), `yimbot-reject-teardown-${target}.log`);
    const out = openSync(logPath, "a");
    spawn("bash", ["-c", 'sleep 15; exec bash scripts/end-session.sh "$1"', "_", target], {
      cwd: process.cwd(),
      detached: true,
      stdio: ["ignore", out, out],
    }).unref();
    console.log(`ending session ${target} in 15s (log: ${logPath})`);
  }
}
