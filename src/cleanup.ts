import type { MergedPR, OpenPR } from "./gh.ts";
import type { TicketState } from "./linear-api.ts";
import { isContinuationBranch, issueFromBranch } from "./pr-advance.ts";

export type Worktree = { path: string; branch: string };

export type CleanupDeps = {
  // Live git worktrees (any location; filtered here to the worktrees dir).
  listWorktrees: () => Worktree[];
  // The viewer's merged PRs (number + head branch), gh-backed hence async.
  listMergedPRs: () => Promise<MergedPR[]>;
  // The viewer's closed-but-not-merged PRs (spikes, abandoned work). Their
  // worktree keeps a live session, so the orphan sweep spares it, and its PR
  // never merges, so the merged path ignores it; this reaps it when nothing
  // would be lost.
  listClosedUnmergedPRs: () => Promise<MergedPR[]>;
  // The viewer's open PRs. A worktree with NO PR anywhere (open, merged, or
  // closed) is a spike's: its ticket's Linear state is the only completion
  // signal, so the no-PR reap below keys off issueState instead of gh.
  listOpenPRs: () => Promise<OpenPR[]>;
  // The Linear workflow state of an issue by identifier (ENG-<n>). A landed
  // state on a no-PR worktree's ticket means the work is finished, so the
  // worktree/session can go. Also gates the closed-unmerged reap: a closed PR
  // alone can't prove the work is done (a successor PR may not exist yet), so
  // it holds until the ticket lands.
  issueState: (identifier: string) => Promise<TicketState | null>;
  // State names that count as landed despite a non-terminal type, lowercased.
  // Shared with the blocked-by rule (clearedStateNames), so "a blocker has
  // landed" and "this ticket is finished" never drift apart.
  clearedStates: Set<string>;
  // Whether a closed PR's worktree holds no work teardown would destroy: a clean
  // tree AND every commit pushed to its own origin branch (the branch survives on
  // origin, recoverable). Gates the closed-unmerged teardown. Not the base-ref
  // "inert" check: a closed PR's commits never reach main, so comparing against
  // base would spare every spike that produced a commit.
  hasNoUnpushedWork: (worktreePath: string) => boolean;
  // Only worktrees under this directory are torn down, so the main checkout is
  // never touched even if a branch name somehow collides.
  worktreesDir: string;
  // Tear down a worktree by its branch (== its ticket session name): docker down,
  // worktree remove, branch delete, kill the branch-named session. Via end-session.sh.
  teardown: (branch: string) => void;
  // Reconcile the board against the full merged-branch set each tick. Called even
  // when a merged PR has no worktree left to tear down, so a row stuck on a stale
  // action status (e.g. "fixing CI") still transitions to merged. The open set
  // rides along so a merged branch never marks its ticket's row merged while
  // another PR on that row is still open; skipped when the open list can't be
  // fetched.
  reconcileMerged?: (merged: MergedPR[], open: OpenPR[]) => void;
  // The merged worktrees held this tick (open sibling PR, ticket not landed, or
  // its lookup failed), by branch, so their rows can say so. Called with the
  // full list every tick the merged path runs, so a lifted hold clears.
  reportHeldMerged?: (branches: string[]) => void;
  // Live tmux session names, for the pr-<n>-fix session scan below.
  listSessions: () => string[];
  // Kill a tmux session by exact name (a merged PR's fix session).
  killSession: (session: string) => void;
  log: (msg: string) => void;
};

// Whether a ticket's work has landed, so its worktree and session can go. A
// completed or canceled type says so outright. Otherwise the state name decides:
// a team can map several states to "started" -- ENG has "In Progress", "In
// Review", "Merged" and "Deployed To Nonprod" -- and the ones past merge mean
// the work is finished even though Linear still calls the ticket started. Same
// rule the blocked-by check uses, from the same configured set.
export function ticketWorkLanded(state: TicketState | null, cleared: Set<string>): boolean {
  if (state === null) return false;
  if (state.type === "completed" || state.type === "canceled") return true;
  return cleared.has(state.name.trim().toLowerCase());
}

// The tmux session / worktree dir a branch (or session name) maps to, mirroring
// new-session.sh's rule exactly (`sed 's/[^a-zA-Z0-9-]/-/g' | cut -c1-50`). The
// tmux session keeps the full name while the worktree dir is this sanitized form,
// so for a long or special-char name the two differ.
export function sanitizeBranchToSession(branch: string): string {
  return branch.replace(/[^a-zA-Z0-9-]/g, "-").slice(0, 50);
}

// Worktrees to tear down: branch is in the merged set AND the worktree lives
// under worktreesDir. The path filter keeps the main checkout (and any unrelated
// worktree) out even if its branch name matched a merged PR.
export function selectMergedWorktrees(
  worktrees: Worktree[],
  mergedBranches: Set<string>,
  worktreesDir: string,
): Worktree[] {
  const prefix = worktreesDir.endsWith("/") ? worktreesDir : `${worktreesDir}/`;
  return worktrees.filter((w) => mergedBranches.has(w.branch) && w.path.startsWith(prefix));
}

// A worktree enriched with the facts the reattach step needs to judge it.
// `hasSession` is whether a live tmux session belongs to its ticket; `ageMs` is
// how long since the worktree dir was created (to clear the launch race).
export type OrphanFacts = {
  worktree: Worktree;
  hasSession: boolean;
  // A launch is in progress: new-session.sh has created the worktree but not yet
  // its session (its .yimbot-launching marker is present). Session-less by nature,
  // so it needs its own guard to avoid being reattached mid-setup.
  launching: boolean;
  ageMs: number;
};

// Worktrees to re-couple with a session: a session-less worktree older than one
// heartbeat (past the launch race), with no launch in progress, and whose PR has
// not resolved (merged or closed, which the cleanup step tears down, and
// reattaching one would race that teardown).
// No inert gate: reattaching never destroys work, and the tmux session persists
// even if the resume finds no prior conversation, so an empty worktree is
// re-coupled once, not looped over. Any guard failing spares it.
export function selectOrphanWorktrees(
  facts: OrphanFacts[],
  opts: { resolved: Set<string>; minAgeMs: number },
): Worktree[] {
  return facts
    .filter(
      (f) =>
        !f.hasSession &&
        !f.launching &&
        f.ageMs >= opts.minAgeMs &&
        !opts.resolved.has(f.worktree.branch),
    )
    .map((f) => f.worktree);
}

export type OrphanSweepDeps = {
  // Live git worktrees (filtered here to the worktrees dir).
  listWorktrees: () => Worktree[];
  // Live tmux session names.
  listSessions: () => string[];
  // Only worktrees under this dir are considered, never the main checkout.
  worktreesDir: string;
  // Branches of the viewer's resolved (merged + closed) PRs. A resolved worktree
  // belongs to the cleanup step; excluding it here keeps reattach from racing the
  // teardown. Empty on a fetch failure, so a transient gh error only defers a
  // re-couple, never resurrects a resolved worktree.
  resolvedBranches: () => Promise<Set<string>>;
  // Whether a live session belongs to the ticket owning this worktree dir name.
  // Prefix-matched (not exact) so the 50-char worktree/full session-name split
  // new-session.sh makes for long tickets can't produce a false "session-less".
  hasSessionFor: (worktreeName: string, sessions: string[]) => boolean;
  // Whether new-session.sh is still launching this worktree (its .yimbot-launching
  // marker is present) — spared so a slow setup hook is never reattached mid-launch.
  isLaunching: (worktreePath: string) => boolean;
  // Age of the worktree dir (now - mtime), to clear the launch race.
  ageMs: (worktreePath: string) => number;
  minAgeMs: number;
  // Re-couple a worktree to a session by its branch, resuming the prior
  // conversation. Via new-session.sh with SESSION_RESUME.
  reattach: (branch: string) => void;
  log: (msg: string) => void;
};

// One reattach-step tick. Re-couples each session-less, unresolved worktree to a
// fresh session on the existing worktree instead of reaping it, so a session that
// died (crash, manual kill, reboot) while its PR is still open comes back with its
// work intact. The mtime check runs only on session-less, in-dir
// worktrees, so an active worktree costs no IO.
export async function sweepOrphanWorktrees(deps: OrphanSweepDeps): Promise<void> {
  let worktrees: Worktree[];
  try {
    worktrees = deps.listWorktrees();
  } catch (err) {
    deps.log(`reattach: worktree list failed: ${err}`);
    return;
  }

  let sessions: string[];
  try {
    sessions = deps.listSessions();
  } catch (err) {
    deps.log(`reattach: session list failed: ${err}`);
    return;
  }

  let resolved: Set<string>;
  try {
    resolved = await deps.resolvedBranches();
  } catch (err) {
    // A fetch failure must not resurrect a resolved worktree; defer this tick.
    deps.log(`reattach: resolved PR list failed: ${err}`);
    return;
  }

  const prefix = deps.worktreesDir.endsWith("/") ? deps.worktreesDir : `${deps.worktreesDir}/`;
  const facts: OrphanFacts[] = worktrees
    .filter((w) => w.path.startsWith(prefix))
    .map((w) => {
      const name = w.path.slice(prefix.length);
      const hasSession = deps.hasSessionFor(name, sessions);
      const launching = hasSession ? false : deps.isLaunching(w.path);
      // Skip the mtime IO for anything a cheap guard already excludes.
      const skip = hasSession || launching;
      return { worktree: w, hasSession, launching, ageMs: skip ? 0 : deps.ageMs(w.path) };
    });

  for (const w of selectOrphanWorktrees(facts, { resolved, minAgeMs: deps.minAgeMs })) {
    try {
      deps.reattach(w.branch);
      deps.log(`reattach: re-coupled ${w.branch} (session-less, PR still open)`);
    } catch (err) {
      deps.log(`reattach: relaunch failed for ${w.branch}: ${err}`);
    }
  }
}

const FIX_SESSION_RE = /^pr-(\d+)-(?:fix|ci)$/;

// Live "pr-<n>-fix" / "pr-<n>-ci" sessions whose PR number is in the merged set.
// A fix session is named by PR number (not branch), so the branch-keyed worktree
// teardown never targets it; and it can outlive its worktree (the worktree may
// already be gone). So it is reconciled directly against the merged-PR numbers.
export function selectMergedFixSessions(sessions: string[], mergedPrNumbers: Set<number>): string[] {
  return sessions.filter((s) => {
    const m = FIX_SESSION_RE.exec(s);
    return m !== null && mergedPrNumbers.has(Number(m[1]));
  });
}

// One Linear answer per ticket per tick: a branch in both the merged and the
// closed set, or several worktrees of one ticket, would otherwise each pay a
// round trip.
type LandedMemo = Map<string, Promise<TicketState | null>>;

// Why a ticket-backed branch's teardown must wait, or null to proceed. A
// branch with no Linear identifier (Shortcut, ad-hoc) has nothing to ask, so
// its PR state alone decides. A failed lookup holds too: reaping on an
// unanswered question is the one mistake that cannot be undone.
async function ticketHold(branch: string, deps: CleanupDeps, memo: LandedMemo): Promise<string | null> {
  const identifier = issueFromBranch(branch);
  if (identifier === null) return null;
  let pending = memo.get(identifier);
  if (!pending) {
    pending = deps.issueState(identifier);
    memo.set(identifier, pending);
  }
  let state: TicketState | null;
  try {
    state = await pending;
  } catch (err) {
    return `issue state lookup failed for ${identifier}: ${err}`;
  }
  if (!ticketWorkLanded(state, deps.clearedStates)) {
    return `ticket ${identifier} not landed: ${state?.name ?? "unknown"}`;
  }
  return null;
}

// One cleanup-step tick, run every heartbeat. Independent reconciliations against
// the viewer's PRs: (a) tear down each merged worktree (removes the worktree + its
// branch-named ticket session); (a2) tear down each closed-unmerged worktree that
// is inert (a spike's session-backed worktree the merged path and orphan sweep both
// miss); and (b) kill each live pr-<n>-fix / pr-<n>-ci session whose PR merged. All
// are self-deduping (a removed worktree / killed session is simply gone next tick),
// so there is no seen-set. Every external call is wrapped so a failure logs and
// continues, never crashing the heartbeat.
export async function cleanupOnce(deps: CleanupDeps): Promise<void> {
  let worktrees: Worktree[];
  try {
    worktrees = deps.listWorktrees();
  } catch (err) {
    deps.log(`worktree list failed: ${err}`);
    return;
  }

  let merged: MergedPR[];
  try {
    merged = await deps.listMergedPRs();
  } catch (err) {
    deps.log(`merged PR list failed: ${err}`);
    return;
  }

  const landedMemo: LandedMemo = new Map();
  const mergedBranches = new Set(merged.map((p) => p.headRefName));
  // Fix sessions only ever run on codebase-repo PRs, and PR numbers are
  // per-repo counters, so an extra repo's merge must not match one by number.
  const mergedNumbers = new Set(merged.filter((p) => !p.repo).map((p) => p.number));

  // Fetched before the board reconcile: without the open set, a merged PR
  // would mark its whole ticket row merged while sibling PRs are open.
  // Also feeds path (a3) below. On failure both sit the tick out.
  let openPRs: OpenPR[] | null = null;
  try {
    openPRs = await deps.listOpenPRs();
  } catch (err) {
    deps.log(`open PR list failed: ${err}`);
  }
  const openBranches: Set<string> | null = openPRs && new Set(openPRs.map((p) => p.headRefName));

  if (openPRs !== null) deps.reconcileMerged?.(merged, openPRs);

  // Closed-but-not-merged PRs (spikes, abandoned/superseded work). Fetched up front
  // because path (a2) needs it. A failure to list is non-fatal: closedBranches
  // stays empty and path (a2) reaps nothing this tick.
  let closed: MergedPR[] = [];
  let closedListFailed = false;
  try {
    closed = await deps.listClosedUnmergedPRs();
  } catch (err) {
    closedListFailed = true;
    deps.log(`closed PR list failed: ${err}`);
  }
  const closedBranches = new Set(closed.map((p) => p.headRefName));

  // (a) normal merged worktrees: tear down worktree + branch-named ticket session. A merge in one repo is not
  // the ticket done: a sibling PR on the same branch in another repo may be
  // open, and the ticket may still be in flight, so both gates hold the worktree
  // (mirroring the closed-unmerged path below).
  const mergedWorktrees = selectMergedWorktrees(worktrees, mergedBranches, deps.worktreesDir);
  if (openBranches === null) {
    if (mergedWorktrees.length > 0) deps.log(`merged teardown deferred (open PR list unavailable)`);
  } else {
    const held: string[] = [];
    for (const w of mergedWorktrees) {
      if (openBranches.has(w.branch)) {
        deps.log(`kept ${w.branch} (PR merged but branch has an open PR)`);
        held.push(w.branch);
        continue;
      }
      const hold = await ticketHold(w.branch, deps, landedMemo);
      if (hold !== null) {
        deps.log(`kept ${w.branch} (PR merged but ${hold})`);
        held.push(w.branch);
        continue;
      }
      try {
        deps.teardown(w.branch);
        deps.log(`torn down ${w.branch} (PR merged)`);
      } catch (err) {
        deps.log(`teardown failed for ${w.branch}: ${err}`);
      }
    }
    deps.reportHeldMerged?.(held);
  }

  // (a2) closed-but-not-merged PRs (spikes, abandoned/superseded work): tear down
  // worktree + branch-named session, but only when no unpushed work would be lost
  // (clean tree, everything on origin). A live session does NOT spare it (unlike
  // the orphan sweep) — the teardown kills it. The closed-PR set was fetched above.
  // A closed PR alone cannot prove the branch is done: a mid-review refactor closes
  // the old PR and opens a successor from the same branch, or hasn't opened it yet.
  // So an open PR on the branch holds the worktree, and a Linear-backed branch also
  // holds until its ticket goes terminal. Without
  // the open set an open successor is invisible, so the path sits the tick out.
  const closedWorktrees = selectMergedWorktrees(worktrees, closedBranches, deps.worktreesDir);
  if (openBranches === null) {
    if (closedWorktrees.length > 0) deps.log(`closed-unmerged teardown deferred (open PR list unavailable)`);
  } else {
    for (const w of closedWorktrees) {
      if (openBranches.has(w.branch)) {
        deps.log(`kept ${w.branch} (PR closed unmerged but branch has an open PR)`);
        continue;
      }
      // Branches with no Linear identifier (Shortcut, ad-hoc) can't be looked up,
      // so PR state alone decides for them.
      const hold = await ticketHold(w.branch, deps, landedMemo);
      if (hold !== null) {
        deps.log(`kept ${w.branch} (PR closed unmerged but ${hold})`);
        continue;
      }
      if (!deps.hasNoUnpushedWork(w.path)) {
        deps.log(`kept ${w.branch} (PR closed unmerged but worktree has unsaved work)`);
        continue;
      }
      try {
        deps.teardown(w.branch);
        deps.log(`torn down ${w.branch} (PR closed unmerged, no unsaved work)`);
      } catch (err) {
        deps.log(`teardown failed for ${w.branch}: ${err}`);
      }
    }
  }

  // (a3) worktrees with NO PR anywhere (a true spike never opens one): the ticket's
  // Linear state is the only completion signal, so reap once it goes terminal
  // (Done/Canceled — the human closing it out is the gate, mirroring a PR merge).
  // Needs the full PR picture to know "no PR": if the open list failed above, or
  // the closed list failed (a closed-PR worktree would masquerade as no-PR),
  // this path sits the tick out.
  if (openBranches !== null && !closedListFailed) {
    const prefix = deps.worktreesDir.endsWith("/") ? deps.worktreesDir : `${deps.worktreesDir}/`;
    for (const w of worktrees) {
      if (!w.path.startsWith(prefix)) continue;
      if (mergedBranches.has(w.branch) || closedBranches.has(w.branch) || openBranches.has(w.branch)) continue;
      // An AC continuation shares its issue with an already-merged PR, and that
      // issue may be Done while the continuation is still working: never its reap
      // trigger. Its own PR (once opened and merged/closed) tears it down instead.
      if (isContinuationBranch(w.branch)) continue;
      const identifier = issueFromBranch(w.branch);
      if (identifier === null) continue;
      let state: TicketState | null;
      try {
        state = await deps.issueState(identifier);
      } catch (err) {
        deps.log(`issue state lookup failed for ${identifier}: ${err}`);
        continue;
      }
      if (!ticketWorkLanded(state, deps.clearedStates)) continue;
      // Same guard as the closed-unmerged path: unsaved work spares the worktree.
      if (!deps.hasNoUnpushedWork(w.path)) {
        deps.log(`kept ${w.branch} (ticket ${identifier} ${state!.name} but worktree has unsaved work)`);
        continue;
      }
      try {
        deps.teardown(w.branch);
        deps.log(`torn down ${w.branch} (ticket ${identifier} ${state!.name}, no PR)`);
      } catch (err) {
        deps.log(`teardown failed for ${w.branch}: ${err}`);
      }
    }
  }

  // (b) merged PRs' fix sessions → kill directly (branch teardown can't, and the
  // worktree may already be gone).
  let sessions: string[];
  try {
    sessions = deps.listSessions();
  } catch (err) {
    deps.log(`session list failed: ${err}`);
    return;
  }

  for (const s of selectMergedFixSessions(sessions, mergedNumbers)) {
    try {
      deps.killSession(s);
      deps.log(`killed ${s} (PR merged)`);
    } catch (err) {
      deps.log(`kill failed for ${s}: ${err}`);
    }
  }
}
