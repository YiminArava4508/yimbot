import { PrLeftClosedError, type BlockedInfo, BlockReason, ChecksInfo, HumanChangesRequested, MergeableInfo, MissingChecks, OpenPR, PrLifecycle, UnresolvedInfo } from "./gh.ts";
import type { Mode } from "./mode.ts";

// The tmux session name for a PR's fix run. Keyed by PR number (not branch) so
// the in-flight guard is one-fix-session-per-PR regardless of the branch slug.
export function fixSessionName(prNumber: number): string {
  return `pr-${prNumber}-fix`;
}

// The tmux session name for a PR's CI-fix run (sibling of fixSessionName).
export function ciSessionName(prNumber: number): string {
  return `pr-${prNumber}-ci`;
}

// The tmux session name for a PR's merge-conflict-fix run (sibling of the two above).
export function conflictSessionName(prNumber: number): string {
  return `pr-${prNumber}-conflict`;
}

// The tmux session name for a PR's merge-queue-blocked fix (sibling of the others).
export function blockedSessionName(prNumber: number): string {
  return `pr-${prNumber}-blocked`;
}

// The tmux session name for a PR's ticket-owner feedback fix (sibling of the others).
export function ownerFixSessionName(prNumber: number): string {
  return `pr-${prNumber}-owner`;
}

// Per-process record of the newest other-authored unresolved comment timestamp
// (epoch ms) handled per PR. Re-triggering compares against this so a later round
// of comments re-spawns while threads deliberately left unresolved do not loop.
// `lastHandledCiSha` is the sibling for the CI-fix step: the failing head SHA
// handled per PR, so a still-red build re-triggers only when the head moves (a
// fix push) and a green build never does.
//
// `pendingSpawn` records a fixer we spawned but have not yet seen live via
// `inFlightFixKinds`. Spawns are detached, so a session/window is invisible for a
// tick or two after `spawnFix`/`spawnCiFix` returns (slow standalone setup hook).
// The tmux-visibility guard alone would then let the *other* fix kind (a
// different session name) spawn onto the PR's shared worktree in that window.
// The latch blocks the other kind until the first becomes visible (then it
// clears and `inFlightFixKinds` takes over), while still allowing a genuinely
// newer round of the same kind to re-trigger. It is also time-bound: a fixer
// that finishes inside one heartbeat (a quick conflict merge) is never seen
// live, so nothing else would ever clear it; after `pendingSpawnMaxMs` the
// setup window it covers is over and the latch is dropped.
// In-memory: a restart clears it (at most one already-handled round re-runs).
export type FixKind = "fix" | "ci" | "conflict" | "blocked" | "owner";

export const ALL_FIX_KINDS: FixKind[] = ["fix", "ci", "conflict", "blocked", "owner"];

const SESSION_NAME_BY_KIND: Record<FixKind, (prNumber: number) => string> = {
  fix: fixSessionName,
  ci: ciSessionName,
  conflict: conflictSessionName,
  blocked: blockedSessionName,
  owner: ownerFixSessionName,
};

// The session/window name for a PR's fix of a given kind.
export function sessionNameFor(kind: FixKind, prNumber: number): string {
  return SESSION_NAME_BY_KIND[kind](prNumber);
}

export type ReviewState = {
  lastHandledAt: Map<number, number>;
  lastHandledCiSha: Map<number, string>;
  lastHandledConflictSha: Map<number, string>;
  lastHandledBlockedSha: Map<number, string>;
  pendingSpawn: Map<number, { kind: FixKind; at: number }>;
  // PRs the merge queue blocked only because of siblings queued ahead of them:
  // held by the daemon (no session) until every sibling has merged or closed.
  waiting: Map<number, { waitingOn: number[]; headSha: string; commentAt: string; hold: "landing" | "overlap"; note?: string }>;
  // The failure comment (createdAt) a PR was last re-queued for. A re-block that
  // shows the same comment brought no new information, so it goes to a session.
  requeuedFor: Map<number, string>;
  // "<prNumber>:<kind>" -> epoch ms the fix was first seen in flight. Drives the
  // stale reap backstop. The watcher persists it (fix-timers.json) across restarts.
  fixSeenAt: Map<string, number>;
  // PR -> the head its required checks have been missing on since `at`. In memory only: a
  // restart just restarts the window.
  missingChecksSince: Map<number, { headSha: string; at: number }>;
  // PR -> the head already nudged, and whether the follow-up flag went up. The watcher
  // persists it so a restart cannot nudge or flag the same head twice.
  nudgedChecks: Map<number, { sha: string; flagged: boolean }>;
};

export function freshReviewState(): ReviewState {
  return {
    lastHandledAt: new Map(),
    lastHandledCiSha: new Map(),
    lastHandledConflictSha: new Map(),
    lastHandledBlockedSha: new Map(),
    pendingSpawn: new Map(),
    waiting: new Map(),
    requeuedFor: new Map(),
    fixSeenAt: new Map(),
    missingChecksSince: new Map(),
    nudgedChecks: new Map(),
  };
}

export type PrReviewDeps = {
  // The viewer's open PRs, drafts included.
  listOpenPRs: () => Promise<OpenPR[]>;
  // Unresolved-thread summary for a PR: count + newest other-authored comment ms.
  unresolvedInfo: (prNumber: number) => Promise<UnresolvedInfo>;
  // Mergeability summary for a PR: conflicting/mergeable/unknown + head SHA.
  mergeableInfo: (prNumber: number) => Promise<MergeableInfo>;
  // CI summary for a PR: rollup state + head SHA.
  checksInfo: (prNumber: number) => Promise<ChecksInfo>;
  // Blocked summary for a PR: carries the merge-queue "blocked" label + head SHA.
  blockedInfo: (prNumber: number) => Promise<BlockedInfo>;
  // The operating mode, read fresh every tick so a TUI toggle applies at the
  // next heartbeat without a restart.
  mode: () => Mode;
  // Author-aware changes-requested: only reviewers outside the trusted set
  // (e.g. Copilot's review bot) count as a human block. Supervised mode only.
  humanChangesRequested: (prNumber: number) => Promise<HumanChangesRequested>;
  // The PR's attention state on the board: whether its flag is up, and when a
  // human last cleared it (epoch ms; null if never). Drives supervised gating
  // and the acknowledged-signal check.
  flagState: (prNumber: number, branch: string) => { flagged: boolean; clearedAt: number | null };
  // Raise the board's attention flag for a PR. `signalTs` is when the
  // underlying condition last changed, so an acknowledged (unflagged) signal
  // is not re-raised.
  raiseFlag: (prNumber: number, branch: string, reason: string, signalTs?: number) => void;
  // Which fix kinds are currently in flight for a PR (comment/ci/conflict).
  // Empty means no fixer is on the shared worktree. Replaces the old boolean
  // guard so the reaper can act per kind.
  inFlightFixKinds: (prNumber: number, branch: string) => FixKind[];
  // Tear down a PR's fix of a kind (tmux session/window only, never the worktree).
  reapFix: (prNumber: number, branch: string, kind: FixKind) => void;
  // Called when no fixer is in flight or starting: move the row off a fix
  // session's status, since a fixer that closes itself emits nothing.
  settleFixStatus: (prNumber: number, branch: string) => void;
  // Called for each fixer seen in flight: put back its status if a settle
  // fired while it was invisible (slow start, transient tmux read failure).
  restoreFixStatus: (prNumber: number, branch: string, kind: FixKind) => void;
  // Why the queue blocked a PR, from its failure comment.
  blockReason: (prNumber: number) => Promise<BlockReason>;
  // Whether a PR is still open, merged, or closed.
  prLifecycle: (prNumber: number) => Promise<PrLifecycle>;
  // Record the waiting state on the board: the PR is held until `waitingOn` land.
  markWaiting: (prNumber: number, branch: string, waitingOn: number[], kind: "landing" | "overlap", note?: string) => void;
  // Why an open waited-on PR cannot merge by itself ("needs approval"), read
  // from the same gh call prLifecycle already makes. Undefined when unknown.
  holderNote?: (prNumber: number) => string | undefined;
  // Swap the blocked label for the ready label. No session involved. Resolves
  // to null once queued, or to the older queued PR it overlaps and must wait on
  // (nothing is relabeled then).
  requeue: (prNumber: number, branch: string) => Promise<number | null>;
  // What a blocked fixer's window is doing: `working` when claude is mid-turn,
  // `quietMs` since its last output. Null when it cannot be read (window gone,
  // tmux down), which never closes anything.
  blockedPaneActivity: (prNumber: number, branch: string) => { working: boolean; quietMs: number } | null;
  // A blocked window must be quiet this long before the daemon may close it for
  // a finished job (conflicting PR, label gone): enough to clear a mid-relabel.
  blockedSettleMs: number;
  // A blocked window quiet this long is dead whatever the PR looks like.
  blockedStuckMs: number;
  // Injected clock (epoch ms) for the stale-reap timer; Date.now in production.
  now: () => number;
  // Stale-reap threshold: reap a fix in flight longer than this regardless of state.
  reapStaleMs: number;
  // How long the mid-spawn latch may block the other fix kinds before it is
  // assumed to have run its course unseen (a couple of heartbeats).
  pendingSpawnMaxMs: number;
  // Launch a comment-fix session (session name, branch to check out, PR number).
  spawnFix: (sessionName: string, branch: string, prNumber: number) => void;
  // Launch a CI-fix session (session name, branch to check out, PR number).
  spawnCiFix: (sessionName: string, branch: string, prNumber: number) => void;
  // Launch a merge-conflict-fix session (session name, branch to check out, PR number).
  spawnConflictFix: (sessionName: string, branch: string, prNumber: number) => void;
  // Launch a merge-queue-blocked fix session (session name, branch to check out, PR number).
  spawnBlockedFix: (sessionName: string, branch: string, prNumber: number) => void;
  missingRequiredChecks?: (prNumber: number) => Promise<MissingChecks>;
  nudgeChecks?: (prNumber: number) => Promise<void>;
  missingChecksNudgeMs?: number;
  log: (msg: string) => void;
};

// Whether a fix's remit is definitively complete, per PR state. Strict on
// purpose: conflict waits out GitHub's post-push UNKNOWN window (only MERGEABLE
// counts), CI waits out a re-running suite (only passing counts), and a comment
// fix has no crisp signal so it relies on the stale backstop. A gh read error is
// "not met" (never reap on a failed read); the caller logs it.
async function reapObjectiveMet(kind: FixKind, prNumber: number, deps: PrReviewDeps): Promise<boolean> {
  if (kind === "conflict") return (await deps.mergeableInfo(prNumber)).state === "mergeable";
  if (kind === "ci") return (await deps.checksInfo(prNumber)).state === "passing";
  return false;
}

// One review-step tick, run every heartbeat. For each open PR (drafts included:
// supervised mode opens PRs as drafts and a human marks them ready), in
// supervised mode first notice human review signals (a changes-requested review
// by a non-trusted reviewer, then, from the thread read, a non-trusted
// comment): each raises the board flag, and a flagged PR gets NO fix work of
// any kind until a person unflags it. Unflagging acknowledges the signals it
// covered; only a strictly newer signal re-raises. In autonomous mode no review
// signal is read or raised and nothing blocks.
//
// Both signals are read before the in-flight check below, so a human comment
// landing mid-fix raises the flag on the next heartbeat rather than waiting out
// the fixer (up to a 90-minute stale reap). The running fixer is left to finish
// or be reaped; only new fix work is what a flag holds off.
//
// Then skip if any fix (comment, conflict, blocked, CI, or owner) is actively
// running, then handle in priority order: comments, then conflict, then
// blocked, then CI. All five fix kinds
// share the PR's worktree, so at most one is spawned per PR per tick; the others
// are picked up a later tick once the running one has ended.
//
// Comments first — skip if nothing is unresolved, if only the viewer's own
// replies remain, or if the newest actionable comment (trusted authors only in
// supervised mode, any other author in autonomous) is not newer than the last
// one handled (so deliberately-left threads never loop); otherwise spawn a
// comment fix, record the timestamp, and move on.
//
// Conflict second — only when there is no comment work. Skip unless the PR is
// conflicting with the base (mergeable/unknown do nothing); skip if we already
// handled this head SHA (so a clean bail that pushes nothing never loops, and a
// resolution re-triggers only when the head moves); otherwise spawn a conflict
// fix and record the SHA.
//
// Blocked third, only when there is no comment or conflict work. Skip unless
// the merge queue has the PR's blocked label set; skip if we already handled this
// head SHA; otherwise spawn a blocked fix and record the SHA.
//
// CI last, only when there is no comment, conflict, or blocked work. Skip unless
// CI has concluded as failing (passing/pending/none do nothing); skip if we
// already handled this failing head SHA (so a red build re-triggers only when a
// fix push moves the head); otherwise spawn a CI fix and record the SHA.
// The fix kind latched as mid-spawn for a PR, or undefined once the latch has
// aged past `pendingSpawnMaxMs` (dropped on read).
function pendingKind(state: ReviewState, prNumber: number, deps: PrReviewDeps): FixKind | undefined {
  const entry = state.pendingSpawn.get(prNumber);
  if (entry === undefined) return undefined;
  if (deps.now() - entry.at < deps.pendingSpawnMaxMs) return entry.kind;
  state.pendingSpawn.delete(prNumber);
  return undefined;
}

// Close a blocked fixer's window when it is idle and its job is over: the PR now
// conflicts with main, the blocked label is gone, or the window has been quiet
// past the stuck threshold. A working or unreadable window is never touched.
// The conflict path picks the PR up on a later tick, once the window is gone.
async function closeDeadBlockedFixer(pr: OpenPR, deps: PrReviewDeps): Promise<boolean> {
  const activity = deps.blockedPaneActivity(pr.number, pr.headRefName);
  if (activity === null || activity.working || activity.quietMs < deps.blockedSettleMs) return false;
  let reason: string | null = activity.quietMs >= deps.blockedStuckMs ? "idle past stuck threshold" : null;
  if (reason === null) {
    try {
      if ((await deps.mergeableInfo(pr.number)).state === "conflicting") reason = "PR now conflicts with main";
      else if (!(await deps.blockedInfo(pr.number)).blocked) reason = "blocked label gone";
    } catch (err) {
      deps.log(`blocked window check failed for PR #${pr.number}: ${err}`);
      return false;
    }
  }
  if (reason === null) return false;
  deps.reapFix(pr.number, pr.headRefName, "blocked");
  deps.log(`closed ${blockedSessionName(pr.number)} for PR #${pr.number} (${reason})`);
  return true;
}

// Handles a blocked PR that is clean with main. True when the daemon owns it
// this tick (waiting on queued siblings, or just re-queued), false to let the
// blocked fixer session take it. Never consults lastHandledBlockedSha, so a
// re-block at the same head can re-enter the waiting state.
function noteFor(prs: number[], deps: PrReviewDeps): string | undefined {
  for (const n of prs) {
    const note = deps.holderNote?.(n);
    if (note) return note;
  }
  return undefined;
}

async function holdForQueue(
  pr: OpenPR,
  headSha: string,
  mergeState: MergeableInfo["state"],
  state: ReviewState,
  deps: PrReviewDeps,
): Promise<boolean> {
  let held = state.waiting.get(pr.number);
  if (held && held.headSha !== headSha) {
    state.waiting.delete(pr.number);
    held = undefined;
  }
  if (!held) {
    let reason: BlockReason;
    try {
      reason = await deps.blockReason(pr.number);
    } catch (err) {
      deps.log(`block reason read failed for PR #${pr.number}: ${err}`);
      return false;
    }
    if (reason.kind !== "conflict" || state.requeuedFor.get(pr.number) === reason.commentAt) return false;
    held = { waitingOn: reason.waitingOn, headSha, commentAt: reason.commentAt, hold: "landing" };
    state.waiting.set(pr.number, held);
    held.note = noteFor(held.waitingOn, deps);
    deps.markWaiting(pr.number, pr.headRefName, held.waitingOn, "landing", held.note);
    deps.log(`PR #${pr.number} blocked by queue conflict, waiting on ${held.waitingOn.map((n) => `#${n}`).join(", ")}`);
  }
  try {
    const open: number[] = [];
    for (const n of held.waitingOn) if ((await deps.prLifecycle(n)) === "open") open.push(n);
    if (open.length > 0) {
      const note = noteFor(open, deps);
      if (open.length < held.waitingOn.length || note !== held.note) {
        held.waitingOn = open;
        held.note = note;
        deps.markWaiting(pr.number, pr.headRefName, open, held.hold, note);
      }
      return true;
    }
  } catch (err) {
    deps.log(`waiting PR check failed for PR #${pr.number}: ${err}`);
    return true;
  }
  if (mergeState !== "mergeable") return true; // GitHub still computing; the conflict path covers "conflicting"
  let holder: number | null;
  try {
    holder = await deps.requeue(pr.number, pr.headRefName);
  } catch (err) {
    deps.log(`requeue failed for PR #${pr.number}: ${err}`);
    return true;
  }
  if (holder !== null) {
    held.waitingOn = [holder];
    held.hold = "overlap";
    held.note = noteFor([holder], deps);
    deps.markWaiting(pr.number, pr.headRefName, [holder], "overlap", held.note);
    deps.log(`PR #${pr.number} overlaps queued PR #${holder}, waiting on it before re-queueing`);
    return true;
  }
  state.waiting.delete(pr.number);
  state.requeuedFor.set(pr.number, held.commentAt);
  deps.log(`re-queued PR #${pr.number} (waited on ${held.waitingOn.map((n) => `#${n}`).join(", ")})`);
  return true;
}

// Adds the PR to `seen` when its checks were evaluated this tick, so reviewOnce can drop a clock
// the PR did not reach (draft, fix in flight, conflicting, failing): a window only counts
// consecutive ticks.
async function nudgeMissingChecks(pr: OpenPR, state: ReviewState, deps: PrReviewDeps, seen: Set<number>): Promise<void> {
  const { missingRequiredChecks, nudgeChecks, missingChecksNudgeMs } = deps;
  if (pr.isDraft || !missingRequiredChecks || !nudgeChecks || missingChecksNudgeMs === undefined) return;
  let checks: MissingChecks;
  try {
    checks = await missingRequiredChecks(pr.number);
  } catch (err) {
    deps.log(`missing-check read failed for PR #${pr.number}: ${err}`);
    return;
  }
  // A queued PR's checks run on the merge group, and closing it would drop it from the queue.
  if (checks.missing.length === 0 || checks.queued) return;
  seen.add(pr.number);
  const since = state.missingChecksSince.get(pr.number);
  if (since?.headSha !== checks.headSha) {
    state.missingChecksSince.set(pr.number, { headSha: checks.headSha, at: deps.now() });
    return;
  }
  if (deps.now() - since.at < missingChecksNudgeMs) return;
  const names = checks.missing.join(", ");
  const nudged = state.nudgedChecks.get(pr.number);
  if (nudged?.sha === checks.headSha) {
    if (nudged.flagged) return;
    state.nudgedChecks.set(pr.number, { sha: nudged.sha, flagged: true });
    deps.raiseFlag(pr.number, pr.headRefName, "checks-missing", since.at);
    return;
  }
  state.nudgedChecks.set(pr.number, { sha: checks.headSha, flagged: false });
  state.missingChecksSince.set(pr.number, { headSha: checks.headSha, at: deps.now() });
  try {
    await nudgeChecks(pr.number);
    deps.log(`closed and reopened PR #${pr.number}: required checks never started @ ${checks.headSha} (${names})`);
  } catch (err) {
    state.nudgedChecks.set(pr.number, { sha: checks.headSha, flagged: true });
    const reason = err instanceof PrLeftClosedError ? "pr-closed-reopen" : "checks-missing";
    deps.raiseFlag(pr.number, pr.headRefName, reason, deps.now());
    deps.log(`nudge failed for PR #${pr.number} (${names} missing @ ${checks.headSha}): ${err}`);
  }
}

export async function reviewOnce(state: ReviewState, deps: PrReviewDeps): Promise<void> {
  let prs: OpenPR[];
  try {
    prs = await deps.listOpenPRs();
  } catch (err) {
    deps.log(`pr list failed: ${err}`);
    return;
  }

  const mode = deps.mode();
  const openNumbers = new Set(prs.map((p) => p.number));
  for (const n of state.nudgedChecks.keys()) if (!openNumbers.has(n)) state.nudgedChecks.delete(n);
  const nudgeSeen = new Set<number>();
  for (const pr of prs) {
    const att = mode === "supervised" ? deps.flagState(pr.number, pr.headRefName) : { flagged: false, clearedAt: null };
    // A signal is acknowledged when a human unflagged the row after it fired;
    // acknowledged signals neither flag nor block (emitFlagged applies the
    // same rule via signalTs, so raiseFlag stays a plain pass-through).
    const acknowledged = (signalAt: number | null) =>
      signalAt !== null && att.clearedAt !== null && signalAt <= att.clearedAt;
    // Whether a human owns this PR right now: its flag is already up, or a
    // human review signal below raises it this tick. Supervised only; in
    // autonomous mode this never becomes true and nothing blocks.
    let humanBlocked = att.flagged;
    if (mode === "supervised") {
      // A human changes-requested review is a block no fix session can lift, so
      // it is noticed before every skip below (fix in flight, mid-spawn latch)
      // and on every tick it persists (emitFlagged dedupes while the flag is
      // up, and an unflag acknowledges it via the signal timestamp). A failed
      // read only loses this tick's report.
      try {
        const cr = await deps.humanChangesRequested(pr.number);
        if (cr.requested && !acknowledged(cr.latestAt)) {
          deps.raiseFlag(pr.number, pr.headRefName, "changes-requested", cr.latestAt ?? undefined);
          humanBlocked = true;
        }
      } catch (err) {
        deps.log(`review decision read failed for PR #${pr.number}: ${err}`);
      }
    }
    const running = deps.inFlightFixKinds(pr.number, pr.headRefName);
    // Read before the in-flight skip below, so a human comment landing mid-fix
    // flags the row now instead of staying invisible until the fixer is reaped
    // (a stale reap is 90 minutes). Only the flag needs it that early, and the
    // flag is supervised-only, so a running fixer in autonomous mode skips the
    // read rather than paying a thread query per heartbeat for nothing. A failed
    // read leaves info null, which sits out the fix handling below for this tick;
    // the reap still runs.
    let info: UnresolvedInfo | null = null;
    if (running.length === 0 || mode === "supervised") {
      try {
        info = await deps.unresolvedInfo(pr.number);
      } catch (err) {
        deps.log(`thread info failed for PR #${pr.number}: ${err}`);
      }
    }
    if (mode === "supervised" && info !== null && info.newestHumanCommentAt !== null && !acknowledged(info.newestHumanCommentAt)) {
      deps.raiseFlag(pr.number, pr.headRefName, "human-comment", info.newestHumanCommentAt);
      humanBlocked = true;
    }
    // Prune timers for kinds no longer in flight so a future fix of that kind
    // starts a fresh stale clock (runs even when nothing is in flight now).
    for (const kind of ALL_FIX_KINDS) {
      if (!running.includes(kind)) state.fixSeenAt.delete(`${pr.number}:${kind}`);
    }
    if (running.length > 0) {
      const now = deps.now();
      for (const kind of running) {
        deps.restoreFixStatus(pr.number, pr.headRefName, kind);
        // A blocked fix owns its whole lifecycle: the fix-pr-blocked skill fixes the
        // Aviator combined-CI failure, swaps blocked -> ready-to-merge, then closes its
        // own session. The daemon never reaps one that is working, or it races that
        // work (the label clears mid-investigation, or right after the skill's own
        // relabel, before it finishes cleaning up). Only an idle window whose job no
        // longer makes sense is closed (see closeDeadBlockedFixer). Either way it
        // counts as in flight, so it keeps the other fix kinds off the worktree.
        if (kind === "blocked") {
          await closeDeadBlockedFixer(pr, deps);
          continue;
        }
        const key = `${pr.number}:${kind}`;
        if (!state.fixSeenAt.has(key)) state.fixSeenAt.set(key, now);
        const stale = now - (state.fixSeenAt.get(key) as number) >= deps.reapStaleMs;
        let done = false;
        if (!stale) {
          try {
            done = await reapObjectiveMet(kind, pr.number, deps);
          } catch (err) {
            deps.log(`reap check failed for PR #${pr.number} (${kind}): ${err}`);
          }
        }
        if (stale || done) {
          deps.reapFix(pr.number, pr.headRefName, kind);
          state.fixSeenAt.delete(key);
          deps.log(`reaped ${sessionNameFor(kind, pr.number)} for PR #${pr.number} (${stale ? "stale" : "objective met"})`);
        }
      }
      state.pendingSpawn.delete(pr.number); // a fixer is (or was) running; do not spawn this tick
      continue;
    }
    // A fixer we spawned but have not yet seen live: blocks the *other* kind
    // (which has a different session name the tmux guard can't dedupe) from
    // landing on the shared worktree until this one becomes visible.
    const pending = pendingKind(state, pr.number, deps);
    if (!pending) deps.settleFixStatus(pr.number, pr.headRefName);

    if (info === null) continue; // the read above failed; this PR sits the tick out
    // Supervised: a flagged PR belongs to a human. Spawn nothing (comment,
    // conflict, blocked, or CI) until they unflag it.
    if (humanBlocked) continue;

    // Which comments count as work: in supervised mode only trusted reviewers'
    // (a human's comment flags instead, above); in autonomous mode anyone's.
    const actionableAt = mode === "supervised" ? info.newestTrustedCommentAt : info.newestOtherCommentAt;
    const lastHandled = state.lastHandledAt.get(pr.number);
    const hasNewComment =
      info.count > 0 && actionableAt !== null && (lastHandled === undefined || actionableAt > lastHandled);
    if (hasNewComment) {
      if (pending && pending !== "fix") continue; // another fix kind is starting on the shared worktree; wait
      const name = fixSessionName(pr.number);
      try {
        deps.spawnFix(name, pr.headRefName, pr.number);
        state.lastHandledAt.set(pr.number, actionableAt as number);
        state.pendingSpawn.set(pr.number, { kind: "fix", at: deps.now() });
        deps.log(`spawned ${name} for PR #${pr.number} (${info.count} unresolved, new comment)`);
      } catch (err) {
        deps.log(`spawn failed for PR #${pr.number}: ${err}`);
      }
      continue; // one fix per PR per tick, all four fixes share the worktree
    }

    let mergeable: MergeableInfo;
    try {
      mergeable = await deps.mergeableInfo(pr.number);
    } catch (err) {
      deps.log(`mergeable info failed for PR #${pr.number}: ${err}`);
      continue;
    }
    if (mergeable.state === "conflicting") {
      // A conflicting PR never falls through to CI: a red build can't be fixed
      // while the branch won't merge, and a CI fix must not land on a conflicting
      // worktree. Spawn a conflict fix when it's a head we haven't handled and no
      // other fix kind is mid-spawn; otherwise just wait.
      const unhandled = state.lastHandledConflictSha.get(pr.number) !== mergeable.headSha;
      if (unhandled && !(pending && pending !== "conflict")) {
        const name = conflictSessionName(pr.number);
        try {
          deps.spawnConflictFix(name, pr.headRefName, pr.number);
          state.lastHandledConflictSha.set(pr.number, mergeable.headSha);
          state.pendingSpawn.set(pr.number, { kind: "conflict", at: deps.now() });
          deps.log(`spawned ${name} for PR #${pr.number} (conflicting @ ${mergeable.headSha})`);
        } catch (err) {
          deps.log(`conflict spawn failed for PR #${pr.number}: ${err}`);
        }
      }
      continue; // one fix per PR per tick, all four fixes share the worktree
    }

    let blocked: BlockedInfo;
    try {
      blocked = await deps.blockedInfo(pr.number);
    } catch (err) {
      deps.log(`blocked info failed for PR #${pr.number}: ${err}`);
      continue;
    }
    if (blocked.blocked) {
      // The merge queue kicked this PR out after its batch failed. A pure merge
      // conflict with PRs queued ahead is not this PR's fault: the daemon holds
      // it until they land (no session). Anything else, a real combined-CI
      // failure, goes to a blocked fix on an unhandled head and when no other
      // fix kind is mid-spawn; dedup by head SHA bounds that to one automated
      // attempt per head, so a re-block at the same SHA does not loop.
      if (await holdForQueue(pr, blocked.headSha, mergeable.state, state, deps)) continue;
      const unhandled = state.lastHandledBlockedSha.get(pr.number) !== blocked.headSha;
      if (unhandled && !(pending && pending !== "blocked")) {
        const name = blockedSessionName(pr.number);
        try {
          deps.spawnBlockedFix(name, pr.headRefName, pr.number);
          state.lastHandledBlockedSha.set(pr.number, blocked.headSha);
          state.pendingSpawn.set(pr.number, { kind: "blocked", at: deps.now() });
          deps.log(`spawned ${name} for PR #${pr.number} (blocked @ ${blocked.headSha})`);
        } catch (err) {
          deps.log(`blocked spawn failed for PR #${pr.number}: ${err}`);
        }
      }
      continue; // one fix per PR per tick, all four fixes share the worktree
    }
    state.waiting.delete(pr.number);

    let checks: ChecksInfo;
    try {
      checks = await deps.checksInfo(pr.number);
    } catch (err) {
      deps.log(`checks info failed for PR #${pr.number}: ${err}`);
      continue;
    }
    if (checks.state !== "failing") {
      await nudgeMissingChecks(pr, state, deps, nudgeSeen);
      continue;
    }
    if (state.lastHandledCiSha.get(pr.number) === checks.headSha) continue; // already handled this red head
    if (pending && pending !== "ci") continue; // another fix kind is starting on the shared worktree; wait

    const ciName = ciSessionName(pr.number);
    try {
      deps.spawnCiFix(ciName, pr.headRefName, pr.number);
      state.lastHandledCiSha.set(pr.number, checks.headSha);
      state.pendingSpawn.set(pr.number, { kind: "ci", at: deps.now() });
      deps.log(`spawned ${ciName} for PR #${pr.number} (CI failing @ ${checks.headSha})`);
    } catch (err) {
      deps.log(`ci spawn failed for PR #${pr.number}: ${err}`);
    }
  }
  for (const n of state.missingChecksSince.keys()) if (!nudgeSeen.has(n)) state.missingChecksSince.delete(n);
}
