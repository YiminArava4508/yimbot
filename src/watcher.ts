import { filterArchiveReady, freshPrecheckState, type PrecheckResult, type PrecheckState } from "./claim-precheck.ts";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  type AC,
  AC_COMMENT_MARKER,
  type Judgment,
  parseAcceptanceCriteria,
  renderAcComment,
} from "./acceptance.ts";
import {
  isAfterReleaseOrphan,
  isClearedState,
  mergedIdentifierSet,
  unsatisfiedBlockers,
} from "./blocked.ts";
import { selectClaims } from "./claim.ts";
import { dropRejected, filterByLabel, hasLabel, type LabelFilter } from "./labels.ts";
import {
  candidateLines,
  DEPENDENCY_COMMENT_MARKER,
  normalizeDescription,
  renderDependencyComment,
} from "./dependency.ts";
import {
  type CleanupDeps,
  cleanupOnce,
  type OrphanSweepDeps,
  sanitizeBranchToSession,
  sweepOrphanWorktrees,
  type Worktree,
} from "./cleanup.ts";
import { type MergedSyncDeps, mergedSyncOnce } from "./merged-sync.ts";
import { AWAITING_SLICES_STATUS, WORKING_STATUS, currentStatus, deriveKey, fixStartKind, isFixerStatus, isHoldStatus, emitEvent, emitFlagged, emitSection, emitStatus, foldAttention, mergedRowKeys, prRowKey, readEvents, reduceRows, sectionKind, statusFor, ticketKeyOf, titleFromBranch, yieldsToVerdict, type YimbotEvent } from "./events.ts";
import { loadFixSeenAt, saveFixSeenAt } from "./fix-timers.ts";
import { loadNudgedChecks, saveNudgedChecks } from "./nudged-checks.ts";
import type { ChecksInfo, MergeableInfo, MergedPR, OpenPR, PrState, UnresolvedInfo } from "./gh.ts";
import { setHeldMergedKeys } from "./held-merged.ts";
import { readMode } from "./mode.ts";
import { freshNudgeState, type NudgeDeps, nudgeOnce } from "./nudge.ts";
import { clearDeadRaises, type StaleRaiseDeps } from "./stale-raise.ts";
import { claimWorktreeForFixer, fsLockDeps, releaseWorktreeFromFixer } from "./worktree-lock.ts";
import { readPaneActivity } from "./blocked-pane.ts";
import { SHELL_COMMANDS, detectStuckSessions, isClaudeCommand, freshStuckState, stuckIdleMs, transcriptLastWriteMs, type PaneInfo, type StuckDeps } from "./stuck-sessions.ts";
import {
  countAssignedInState,
  createBlocksRelation,
  createComment,
  type CycleTodoIssue,
  fetchMarkedCommentBody,
  fetchCycleTodoIssues,
  fetchOwnerThread,
  fetchIssueByIdentifier,
  fetchIssueEstimate,
  fetchInProgressIssuesWithBlockers,
  fetchIssuesInState,
  fetchUnestimatedIssues,
  type IssueWithBlockers,
  type LinearContext,
  type LinearIssue,
  moveIssueToState,
  moveIssueToStateByName,
  type StateIssue,
  upsertMarkedComment,
  fetchCommentBodiesBy,
  type TicketState,
} from "./linear-api.ts";
import { advanceOnce, type AdvanceDeps, freshAdvanceState } from "./pr-advance.ts";
import { boardReadyKind, boardReadyToMerge, freshReadyState, type PrReadyDeps, readyOnce } from "./pr-ready.ts";
import {
  blockedSessionName,
  ALL_FIX_KINDS,
  type FixKind,
  freshReviewState,
  type PrReviewDeps,
  ownerFixSessionName,
  reviewOnce,
  sessionNameFor,
} from "./pr-review.ts";
import { freshQaState, loadQaState, type QaPhase, type QaUnit, saveQaState } from "./qa-state.ts";
import { isLinearTracker, loadTrackerState, saveTrackerState, type TrackerShape } from "./tracker-state.ts";
import { qaOnce, type QaDeps } from "./qa.ts";
import { freshPreviewState, type PreviewDeps, previewOnce } from "./preview.ts";
import { hasOwnerPing, holdsOwnerFix, isReaped, OWNER_CONFIRM_LABEL, type OwnerConfirmDeps, runOwnerConfirm } from "./owner-confirm.ts";
import { loadOwnerConfirmState, ownerConfirmStatePath, saveOwnerConfirmState } from "./owner-confirm-state.ts";
import { buildOwnerReplyPrompt, parseOwnerReplyVerdict } from "./owner-reply.ts";
import { runHeadless, withoutApiKey } from "./headless.ts";
import { envOr, codebasePath } from "./env.ts";
import {
  type CheckRunner,
  defaultEnvDir,
  defaultManifestPath,
  defaultSecretsPath,
  loadManifestFile,
  preflight,
  type PreflightFailure,
  type PreflightResult,
  repoSlugOf,
  writeSessionEnv,
} from "./credentials.ts";
import { freshRefineState, refineOnce, type RefineDeps } from "./refine.ts";
import { freshSelfImproveState, selfImproveOnce, type SelfImproveDeps } from "./self-improve.ts";
import { SELF_IMPROVE_JOBS, type SelfImproveJob } from "./self-improve-jobs.ts";
import { loadSelfImproveState, saveSelfImproveState } from "./self-improve-state.ts";
import { existingSelfImproveBranch, removeSelfImproveWorktree, selfImproveBranch, selfImproveDoneEvent, spawnSelfImproveSession } from "./self-improve-host.ts";
import { readRefineEnabled } from "./refine-toggle.ts";
import { masterMergeOnce, type MasterMergeDeps } from "./master-merge.ts";

export const sessionScriptPath = join(homedir(), "new-session.sh");
export const endSessionScriptPath = join(homedir(), "end-session.sh");
export const worktreesDir = join(homedir(), "Work/worktrees");
export const refineScriptPath = join(homedir(), "refine-session.sh");
export const qaScriptPath = join(homedir(), "qa-session.sh");

// tmux user option + glyph marking a session's feature as ready for the user to
// run local dev and test. Session-scoped, so it clears for free when the session
// ends; displayed by window-status / choose-tree in ~/.config/tmux/tmux.conf.
export const featureReadyOption = "@feature_status";
export const featureReadyGlyph = "#[fg=cyan]▶";

export type WatchState = {
  seen: Set<string>;
  initialized: boolean;
};

export type WatcherDeps = {
  fetchIssues: () => Promise<LinearIssue[]>;
  // Handle one newly-appeared issue. `name` is the buildSessionName slug (used
  // by the deploy action); `issue` is passed for actions that need the raw
  // identifier (e.g. the review-icon action's prefix match).
  launch: (name: string, issue: LinearIssue) => Promise<void> | void;
  log: (msg: string) => void;
};

// Must produce names new-session.sh's sanitization ([a-zA-Z0-9-], 50 chars)
// passes through unchanged, so the tmux session and worktree dir agree.
export function buildSessionName(identifier: string, title: string): string {
  return `${identifier}-${title}`
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, 50)
    .replace(/^-+|-+$/g, "");
}

// A ticket session is launched with name == branch, so a PR's head branch
// resolves to its ticket session name; the fix guard looks for a window there.
// Re-exported from cleanup.ts, which owns the sanitize rule.
export { sanitizeBranchToSession };

// The sanitized identifier plus a trailing dash — the shared prefix of the
// tmux session name and worktree dir new-session.sh created for this issue.
// The trailing dash is a boundary so ENG-4 never matches an eng-42-* name.
function identifierPrefix(identifier: string): string {
  return `${identifier.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")}-`;
}

// Find the tmux session or ~/Work/worktrees dir belonging to this issue by
// matching on the identifier prefix, so a title edit since creation (which
// would change the slug tail) still resolves. Sessions are considered before
// worktrees; ties break by sort order for determinism. Null if nothing matches.
export function findExistingSession(
  identifier: string,
  sessions: string[],
  worktrees: string[],
): string | null {
  const prefix = identifierPrefix(identifier);
  const candidates = [...sessions, ...worktrees].filter((name) => name.startsWith(prefix)).sort();
  return candidates[0] ?? null;
}

// The ticket identifier at the head of a worktree/branch slug (eng-1104, sc-42).
const WORKTREE_IDENTIFIER_RE = /^[a-z]+-\d+/;

// Whether a live tmux session belongs to the ticket owning this worktree dir.
// Matches on the identifier prefix, not the exact name, because new-session.sh
// truncates the worktree dir to 50 chars but keeps the full session name — for a
// long title the two differ. A dir whose name has no ticket identifier returns
// true (spare it): the orphan sweep must never reap an unrecognized worktree.
export function hasSessionForWorktree(worktreeName: string, sessions: string[]): boolean {
  const m = WORKTREE_IDENTIFIER_RE.exec(worktreeName.toLowerCase());
  if (!m) return true;
  return findExistingSession(m[0], sessions, []) !== null;
}

export type FeatureReadyDeps = {
  listSessions: () => string[];
  listWorktrees: () => string[];
  markReady: (session: string) => void;
  log: (msg: string) => void;
};

// Action for the review-icon step: when an issue enters "In Review", flag its
// existing session as feature-ready-to-test (a tmux status glyph) so the user
// knows they can run local dev there. No-op (just logs) if no session matches.
// Fires once per issue via the poll's seen-set, so a manual clear of the icon
// isn't re-applied on the next heartbeat.
export function markFeatureReady(issue: LinearIssue, deps: FeatureReadyDeps): void {
  const match = findExistingSession(issue.identifier, deps.listSessions(), deps.listWorktrees());
  if (!match) {
    deps.log(`no existing session for ${issue.identifier}, skipping ready-to-test flag`);
    return;
  }
  deps.markReady(match);
  deps.log(`flagged ${match} ready to test for ${issue.identifier}`);
}

export function reviewNoticeBody(people: string[]): string | null {
  if (people.length === 0) return null;
  const mentions = people.map((p) => `@${p}`).join(" ");
  return `${mentions} this ticket moved to review.`;
}

export type ReviewNoticeDeps = {
  comment: (issueId: string, body: string) => Promise<unknown>;
  log: (msg: string) => void;
};

export async function notifyReview(issue: LinearIssue & { people: string[] }, deps: ReviewNoticeDeps): Promise<void> {
  const body = reviewNoticeBody(issue.people);
  if (!body) {
    deps.log(`nobody to mention on ${issue.identifier}, skipping review notice`);
    return;
  }
  await deps.comment(issue.id, body);
  deps.log(`mentioned ${issue.people.join(", ")} on ${issue.identifier}`);
}

export const SPIKE_DONE_MARKER = "<!-- yimbot:spike-done -->";

export function spikeDoneBody(creator: string | null): string {
  const text = "findings are in the comments above. No code was needed, so this ticket moved to Done.";
  return `${SPIKE_DONE_MARKER}\n${creator ? `@${creator} ${text}` : text}`;
}

// A viewer-authored comment counts as spike findings unless yimbot wrote it
// (any <!-- yimbot marker, colon or hyphen, or the plain review notice).
export function isFindingsComment(body: string): boolean {
  if (body.includes("<!-- yimbot")) return false;
  return !body.trim().endsWith("this ticket moved to review.");
}

export type CodelessSpikeDeps = {
  // Dir names under worktreesDir, across every repo's worktrees.
  worktreeDirs: () => string[];
  worktreesDir: string;
  // Head branches of the viewer's PRs (open, merged, closed) in the watched repos.
  prBranches: () => Promise<Set<string>>;
  hasNoCode: (worktreePath: string) => boolean;
};

function isTicketBranch(branch: string, identifier: string): boolean {
  const leaf = (branch.split("/").pop() ?? "").toLowerCase();
  return leaf === identifier.toLowerCase() || leaf.startsWith(identifierPrefix(identifier));
}

// A ticket in review whose worktrees all hold no code, and with no PR on any of
// its branches, is a spike whose whole deliverable is its findings comment. Any
// doubt (no worktree, a failed lookup) answers false, so code never closes.
export async function isCodelessSpike(identifier: string, deps: CodelessSpikeDeps): Promise<boolean> {
  const prefix = identifierPrefix(identifier);
  const mine = deps.worktreeDirs().filter((name) => name.startsWith(prefix));
  if (mine.length === 0) return false;
  if (!mine.every((name) => deps.hasNoCode(join(deps.worktreesDir, name)))) return false;
  try {
    const prs = await deps.prBranches();
    return ![...prs].some((b) => isTicketBranch(b, identifier));
  } catch {
    return false;
  }
}

export type SpikeSweepDeps = {
  isCodeless: (identifier: string) => Promise<boolean>;
  // True once the spike session has posted its findings on the ticket.
  hasFindings: (issueId: string) => Promise<boolean>;
  // Idempotent: edits the SPIKE_DONE_MARKER comment in place when it exists.
  upsertComment: (issueId: string, body: string) => Promise<void>;
  moveToDone: (identifier: string) => Promise<void>;
  markRow: (identifier: string, kind: "spike_awaiting_approval" | "spike_closed") => void;
  log: (msg: string) => void;
};

// Issues whose move to Done failed and got a review notice instead; never retried
// while they stay in review, so a bad DONE_STATE_NAME can't loop every heartbeat.
export type SpikeSweepState = { fellBack: Set<string> };

export function freshSpikeSweepState(): SpikeSweepState {
  return { fellBack: new Set() };
}

// Every heartbeat, close each codeless spike in review: ping the creator, then
// move it to Done. Runs on every issue in review (no seen-set), so a restart or
// a failed write is picked up again on the next sweep. Returns the ids it owns
// this tick, which the review notice then skips.
export async function closeCodelessSpikes(
  issues: StateIssue[],
  state: SpikeSweepState,
  deps: SpikeSweepDeps,
): Promise<Set<string>> {
  const ids = new Set(issues.map((i) => i.id));
  for (const id of state.fellBack) if (!ids.has(id)) state.fellBack.delete(id);
  const handled = new Set<string>();
  for (const issue of issues) {
    if (state.fellBack.has(issue.id)) {
      handled.add(issue.id);
      continue;
    }
    if (issue.hasPrLink) continue;
    if (!(await deps.isCodeless(issue.identifier))) continue;
    try {
      if (!(await deps.hasFindings(issue.id))) continue;
    } catch (err) {
      deps.log(`findings lookup failed on ${issue.identifier}, leaving it for the next heartbeat: ${err}`);
      handled.add(issue.id);
      continue;
    }
    handled.add(issue.id);
    deps.markRow(issue.identifier, "spike_awaiting_approval");
    try {
      await deps.upsertComment(issue.id, spikeDoneBody(issue.creator));
    } catch (err) {
      deps.log(`spike ping failed on ${issue.identifier}, retrying next heartbeat: ${err}`);
      continue;
    }
    try {
      await deps.moveToDone(issue.identifier);
      deps.markRow(issue.identifier, "spike_closed");
      deps.log(`moved codeless spike ${issue.identifier} to Done`);
    } catch (err) {
      deps.log(`move to Done failed on ${issue.identifier}, left in review: ${err}`);
      state.fellBack.add(issue.id);
      const notice = reviewNoticeBody(issue.people) ?? "this ticket moved to review.";
      await deps.upsertComment(issue.id, `${SPIKE_DONE_MARKER}\n${notice}`).catch((e) => deps.log(`${e}`));
    }
  }
  return handled;
}

// Forget issues that left the watched state so moving back in fires again.
export function pruneSeen(state: WatchState, current: LinearIssue[]): void {
  const ids = new Set(current.map((i) => i.id));
  for (const id of state.seen) if (!ids.has(id)) state.seen.delete(id);
}

export function detectNewIssues(state: WatchState, issues: LinearIssue[]): LinearIssue[] {
  if (!state.initialized) {
    // Issues already in the watched state at startup are the baseline;
    // only transitions that happen while we're running launch sessions.
    for (const issue of issues) state.seen.add(issue.id);
    state.initialized = true;
    return [];
  }
  return issues.filter((issue) => !state.seen.has(issue.id));
}

export async function pollOnce(state: WatchState, deps: WatcherDeps): Promise<void> {
  let issues: LinearIssue[];
  try {
    issues = await deps.fetchIssues();
  } catch (err) {
    deps.log(`poll failed: ${err}`);
    return;
  }

  for (const issue of detectNewIssues(state, issues)) {
    const name = buildSessionName(issue.identifier, issue.title);
    try {
      await deps.launch(name, issue);
      // Mark seen only after the action succeeds so failures retry next poll.
      // (Success logging is the action's responsibility — it varies per step.)
      state.seen.add(issue.id);
    } catch (err) {
      deps.log(`failed to handle ${issue.identifier}: ${err}`);
    }
  }
}

// Per-process latch of issues the deploy step has already launched or adopted.
// Not a startup baseline: unlike the review-icon poll, the deploy step must be
// restart-safe (see deployOnce), so it reconciles against live sessions instead
// of assuming everything present at startup is handled.
export type DeployState = {
  launched: Set<string>;
  // Failed launches per issue, so the retry below is bounded. See releaseLaunch.
  attempts: Map<string, number>;
  // Identifiers of the In Progress issues that are Linear trackers this tick
  // (see isLinearTracker). Rebuilt from the fetch every tick, so an issue that
  // left In Progress drops out; persisted for the TUI, which keeps these rows on
  // the board although no worktree or PR backs them.
  trackers: Set<string>;
};

export function freshDeployState(): DeployState {
  return { launched: new Set(), attempts: new Map(), trackers: new Set() };
}

// How many times a launch may fail before the deploy step stops retrying it.
export const MAX_LAUNCH_ATTEMPTS = 3;

// Un-latch an issue whose new-session.sh exited non-zero, so the next heartbeat
// retries it. deployOnce latches on spawn rather than on exit (the script runs
// for minutes; awaiting it would stall the heartbeat), which without this leaves
// a ticket whose script died latched for the whole process lifetime -- exactly
// how ENG-2099 ended up with an open PR and no worktree.
//
// Bounded, because the two failure shapes differ. Died AFTER creating the
// worktree: the next tick's findExistingSession adopts it and no retry happens
// anyway. Died BEFORE: the cause is usually persistent (a missing seed skill, a
// git worktree add that cannot work), and an unbounded retry would relaunch
// every heartbeat forever. So give up at the cap, once, loudly.
export function releaseLaunch(
  state: DeployState,
  issueId: string,
  identifier: string,
  log: (msg: string) => void,
): void {
  const attempts = (state.attempts.get(issueId) ?? 0) + 1;
  if (attempts > MAX_LAUNCH_ATTEMPTS) return; // already given up; stay quiet
  state.attempts.set(issueId, attempts);
  if (attempts >= MAX_LAUNCH_ATTEMPTS) {
    log(`giving up on ${identifier} after ${attempts} failed launches; create its worktree by hand`);
    return;
  }
  state.launched.delete(issueId);
}

// An In Progress issue as the deploy step sees it. The tracker fields are
// optional so callers that only know the LinearIssue shape still type-check;
// without them an issue is dev work.
export type DeployIssue = LinearIssue & TrackerShape;

export type DeployDeps = {
  fetchIssues: () => Promise<DeployIssue[]>;
  listSessions: () => string[];
  listWorktrees: () => string[];
  // Create a worktree + session for a launched issue.
  launch: (name: string, issue: LinearIssue) => Promise<void> | void;
  // Report a Linear tracker's board row this tick.
  reportTracker?: (issue: DeployIssue) => void;
  // Persist the tracker set when it changes.
  saveTrackers?: (identifiers: Set<string>) => void;
  log: (msg: string) => void;
};

function sameSet(a: Set<string>, b: Set<string>): boolean {
  return a.size === b.size && [...a].every((x) => b.has(x));
}

// One deploy-step tick. For each In-Progress issue: a Linear tracker (a parent
// decomposed in Linear, no work of its own) gets a board row and nothing else;
// otherwise skip it if already launched/adopted this process; else, if a session
// or worktree already exists for it, adopt it (latch, no relaunch); else launch
// one and latch it.
//
// The tracker check runs before the latch and adopt checks so a ticket launched
// as dev work and decomposed afterwards (or whose stale session is still up)
// flips to a tracker without a restart. A tracker is never latched, so it is
// re-evaluated every tick and launches the moment it stops matching.
//
// This is restart-safe where the old seen-set baseline was not: after a restart
// the latch is empty, but a live ticket's existing session/worktree makes it
// adopted (never double-launched), while a genuinely orphaned In-Progress ticket
// (no session AND no worktree) is relaunched once. Because a launched/adopted
// ticket is latched for the process, the cleanup step removing its worktree after
// its PR merges does NOT retrigger a launch.
export async function deployOnce(state: DeployState, deps: DeployDeps): Promise<void> {
  let issues: DeployIssue[];
  try {
    issues = await deps.fetchIssues();
  } catch (err) {
    deps.log(`deploy poll failed: ${err}`);
    return;
  }

  const sessions = deps.listSessions();
  const worktrees = deps.listWorktrees();
  const trackers = new Set<string>();
  for (const issue of issues) {
    if (isLinearTracker(issue)) {
      trackers.add(issue.identifier);
      deps.reportTracker?.(issue);
      continue;
    }
    if (state.launched.has(issue.id)) continue;
    if (findExistingSession(issue.identifier, sessions, worktrees)) {
      state.launched.add(issue.id); // adopt an existing session/worktree
      continue;
    }
    const name = buildSessionName(issue.identifier, issue.title);
    try {
      await deps.launch(name, issue);
      state.launched.add(issue.id); // latch only after a successful launch, so failures retry
      deps.log(`launched session '${name}' for ${issue.identifier}`);
    } catch (err) {
      deps.log(`failed to launch ${issue.identifier}: ${err}`);
    }
  }
  if (sameSet(trackers, state.trackers)) return;
  for (const id of trackers) if (!state.trackers.has(id)) deps.log(`${id} is a Linear tracker: row only, no session`);
  state.trackers = trackers;
  deps.saveTrackers?.(trackers);
}

export type DependencyScanDeps = {
  // Existing yimbot dependency-scan comment body, "" when the ticket has none.
  fetchMarker: (issueId: string) => Promise<string>;
  // Blocker identifiers inferred from the description, [] when none qualify.
  scan: (identifier: string, description: string) => Promise<string[]>;
  // Resolve a ticket identifier (ENG-1319) to its Linear uuid.
  resolveId: (identifier: string) => Promise<string>;
  createRelation: (blockerId: string, blockedId: string) => Promise<void>;
  writeMarker: (issueId: string, body: string) => Promise<void>;
};

export type ClaimDeps = {
  // Credentials a launch would be blocked on; claiming holds while any are listed,
  // so tickets stay in Todo instead of idling In Progress with no session.
  credentialsBlocked?: () => PreflightFailure[];
  // Whether the autonomous claim step is enabled at all.
  autoClaim: boolean;
  // Label names that disqualify a ticket from being claimed.
  riskLabels: string[];
  rejectLabel: string;
  // Label that gates a ticket on its blockers being completed (AFTER_RELEASE_LABEL).
  afterReleaseLabel: string;
  // State an after-release ticket's blockers must be in (DONE_STATE_NAME).
  doneStateName: string;
  // Which slice of the board this instance works (LABEL_FILTER).
  labelFilter: LabelFilter;
  // Whether the claim step skips tickets with no estimate. Read per tick so it
  // tracks the refine toggle without a daemon restart.
  requireEstimate: () => boolean;
  // Inclusive estimate ceiling (MAX_ESTIMATE); null claims any size.
  maxEstimate: number | null;
  // Ceiling on the personal In-Progress WIP: the claim step acts only while the
  // count is below this. 1 restores the old one-at-a-time behavior.
  maxInProgress: number;
  // Most tickets one heartbeat may claim; the WIP cap still bounds the total.
  claimsPerHeartbeat: number;
  // Viewer-wide count (across all teams) of the personal In-Progress WIP.
  countInProgress: () => Promise<number>;
  // The watched team's active-cycle Todo issues assigned to the viewer.
  fetchCycleTodos: () => Promise<CycleTodoIssue[]>;
  // Merged ticket identifiers for the blocked-by filter. Absent when gh is
  // unavailable, in which case the filter is skipped.
  fetchMergedIdentifiers?: () => Promise<Set<string>>;
  // State names that count as a blocker's work having landed (clearedStateNames).
  clearedStates: Set<string>;
  // Whether an identifier is one of the deploy step's Linear trackers. Its
  // children are the work, not slices a session is still carving.
  isLinearTracker?: (identifier: string) => boolean;
  // Move the chosen ticket into the watched "In Progress" state, so the
  // deploy step picks it up on the next poll.
  moveToInProgress: (issue: CycleTodoIssue) => Promise<void>;
  // Adjudicates the picked ticket's description for a dependency never recorded
  // as a Linear relation; null or absent disables the step.
  dependencyScan?: DependencyScanDeps | null;
  // Flag-archive reference checks (2 and 3) for an "Archive `<key>` flag ..."
  // ticket; the claim step leaves it in Todo until they pass. Absent disables.
  flagArchivePrecheck?: (key: string) => Promise<PrecheckResult>;
  log: (msg: string) => void;
};

// Adjudicate the picked ticket's description and record any blocker it names as
// a real Linear relation.
//
// Detection failures fail open ("claim"), so a broken scanner never halts the
// claim step. Blockers recorded successfully fail closed for this tick only
// ("deferred"): the ticket is now marked, so it is excluded from future scans by
// the marker check above. A write failure after blockers were identified also
// fails closed ("skip"), but since no marker was written the ticket would be
// rescanned and fail closed again every heartbeat forever, so claimOnce latches a
// "skip" verdict into the per-process skip set so this ticket alone stalls,
// not the whole claim step.
type BlockerVerdict = "claim" | "deferred" | "skip";

// Narrow the cited source lines to the ones naming a blocker actually recorded,
// not every candidate line, so the marker's audit trail matches what was really
// acted on (a description can name a rejected blocker alongside an accepted
// one). Whole-identifier boundary match, consistent with parseDependencies in
// dependency.ts. Falls back to the full candidate list if nothing matches,
// rather than emitting an empty Source section.
function linesForRecorded(lines: string[], recorded: string[]): string[] {
  const ids = recorded.map((id) => id.toUpperCase());
  const filtered = lines.filter((line) => {
    const upper = line.toUpperCase();
    return ids.some((id) => new RegExp(`\\b${id}\\b`).test(upper));
  });
  return filtered.length > 0 ? filtered : lines;
}

async function recordInferredBlockers(
  scan: DependencyScanDeps,
  next: CycleTodoIssue,
  log: (msg: string) => void,
): Promise<BlockerVerdict> {
  // Free prefilter first: a description with no candidate lines has nothing to
  // scan, so skip the marker fetch entirely rather than paying a network call
  // for the common case of a description that never mentions another ticket.
  const normalized = normalizeDescription(next.description);
  const lines = candidateLines(normalized);
  if (lines.length === 0) return "claim";

  let blockers: string[];
  try {
    if ((await scan.fetchMarker(next.id)) !== "") return "claim";
    blockers = await scan.scan(next.identifier, next.description);
  } catch (err) {
    log(`dependency scan failed for ${next.identifier}: ${err}`);
    return "claim";
  }
  if (blockers.length === 0) return "claim";

  const recorded: string[] = [];
  try {
    for (const identifier of blockers) {
      let blockerId: string;
      try {
        blockerId = await scan.resolveId(identifier);
      } catch (err) {
        log(`dependency scan: ${identifier} did not resolve, skipping: ${err}`);
        continue;
      }
      await scan.createRelation(blockerId, next.id);
      recorded.push(identifier);
    }
    if (recorded.length === 0) return "claim";
    await scan.writeMarker(
      next.id,
      renderDependencyComment(next.identifier, recorded, linesForRecorded(lines, recorded)),
    );
  } catch (err) {
    log(`dependency scan: failed to record blockers for ${next.identifier}: ${err}`);
    return "skip";
  }
  log(`inferred ${next.identifier} blocked by ${recorded.join(", ")} from its description; wrote relation`);
  return "deferred";
}

// Per-process latch of tickets a write-failed dependency-scan adjudication has
// skipped. Without this, a ticket whose marker write keeps failing is the
// deterministic top pick forever: every heartbeat rescans it (an LLM call),
// fails closed on the same write, and the claim step never reaches any other
// ticket. Latching it here lets the next tick fall through to the
// next-priority ticket instead, so only the broken ticket stalls.
export type ClaimState = { skip: Set<string>; orphansLogged: Set<string>; archivePrecheck: PrecheckState };

export function freshClaimState(): ClaimState {
  return { skip: new Set(), orphansLogged: new Set(), archivePrecheck: freshPrecheckState() };
}

// A precheck result stands this long; a check that threw is retried sooner.
export const ARCHIVE_PRECHECK_TTL_MS = 60 * 60_000;
export const ARCHIVE_PRECHECK_ERROR_TTL_MS = 10 * 60_000;

// A started parent means its session may still be carving slices. A parent in
// a cleared state (Merged or later) has landed, so its Todo children are late
// follow-ups that are safe to claim. A Linear tracker has no session at all.
function splitInFlight(todo: CycleTodoIssue, cleared: Set<string>, isTracker?: (identifier: string) => boolean): boolean {
  const parent = todo.parent;
  if (!parent || isClearedState(parent.stateName, cleared)) return false;
  if (isTracker?.(parent.identifier)) return false;
  return parent.stateType === "started";
}

// One tick of the claim step. Gated by the WIP cap: acts while fewer than
// maxInProgress tickets are In Progress (there is no review-queue cap — in-review
// PRs are worked automatically by the review step). It claims at most
// claimsPerHeartbeat tickets per tick (default 1), so the count climbs toward the
// cap at that pace. When the gate is open it selects the top eligible
// current-cycle Todos and moves them to In Progress; it never launches anything
// itself.
//
// Known limitation: launching relies on the deploy step detecting the Todo→In
// Progress transition, and that step only fires once per issue per daemon
// lifetime (its seen-set is never cleared). So if a human moves an
// already-launched ticket back to Todo, the claim step can re-pick it and move
// it to In Progress but the deploy step will ignore it — it stays In Progress
// with no session and stalls the claim step until a human intervenes. This only
// happens on a manual backward move; the normal forward flow is unaffected.
export async function claimOnce(state: ClaimState, deps: ClaimDeps): Promise<void> {
  if (!deps.autoClaim) return;
  const blocked = deps.credentialsBlocked?.() ?? [];
  if (blocked.length > 0) {
    deps.log(`holding claims: needs credential ${blocked.map((f) => f.name).join(", ")}`);
    return;
  }

  let slots: number;
  try {
    slots = Math.min(deps.claimsPerHeartbeat, deps.maxInProgress - (await deps.countInProgress()));
  } catch (err) {
    deps.log(`claim failed: ${err}`);
    return;
  }
  if (slots < 1) return; // at WIP cap

  let todos: CycleTodoIssue[];
  try {
    todos = await deps.fetchCycleTodos();
  } catch (err) {
    deps.log(`claim failed: ${err}`);
    return;
  }
  todos = todos.filter((t) => !state.skip.has(t.id));
  // A slice of a pickup split sits in Todo while its parent's session is still
  // carving it: claiming it would launch a second session on the same work.
  todos = todos.filter((t) => {
    if (!splitInFlight(t, deps.clearedStates, deps.isLinearTracker)) return true;
    deps.log(`deferring ${t.identifier}: parent ${t.parent!.identifier} is in progress (split in flight)`);
    return false;
  });
  // Filtered once, up front, so the deferral logging below and selectNextClaim
  // agree on which todos are actually in this instance's slice.
  const inSlice = filterByLabel(deps.labelFilter, todos);

  const requireEstimate = deps.requireEstimate();
  if (requireEstimate) {
    for (const t of inSlice) {
      if (t.estimate === null) deps.log(`deferring ${t.identifier}: no estimate (waiting for refine)`);
    }
  }

  let merged: Set<string> | null = null;
  if (deps.fetchMergedIdentifiers) {
    try {
      merged = await deps.fetchMergedIdentifiers();
    } catch (err) {
      deps.log(`claim failed: ${err}`);
      return;
    }
  }
  for (const t of inSlice) {
    const afterRelease = hasLabel(t.labels, deps.afterReleaseLabel);
    if (isAfterReleaseOrphan(afterRelease, t.blockedBy)) {
      if (!state.orphansLogged.has(t.id)) {
        state.orphansLogged.add(t.id);
        deps.log(`deferring ${t.identifier}: ${deps.afterReleaseLabel} but has no blockers (nothing to wait on)`);
      }
      continue;
    }
    if (merged === null && !afterRelease) continue;
    const holdouts = unsatisfiedBlockers(
      t.blockedBy,
      merged ?? new Set(),
      deps.clearedStates,
      afterRelease ? deps.doneStateName : null,
    );
    if (holdouts) deps.log(`deferring ${t.identifier}: blocked by ${holdouts}`);
  }

  const ranked = selectClaims(inSlice, {
    riskLabels: deps.riskLabels,
    rejectLabel: deps.rejectLabel,
    afterReleaseLabel: deps.afterReleaseLabel,
    doneStateName: deps.doneStateName,
    merged,
    clearedStates: deps.clearedStates,
    labelFilter: deps.labelFilter,
    requireEstimate,
    maxEstimate: deps.maxEstimate,
  });

  // An archive-flag ticket whose prod references are not gone yet would only
  // park a session on a hand-back; skip it so the next ticket takes the slot.
  const candidates = deps.flagArchivePrecheck
    ? filterArchiveReady(ranked, slots, {
        check: deps.flagArchivePrecheck,
        state: state.archivePrecheck,
        ttlMs: ARCHIVE_PRECHECK_TTL_MS,
        errorTtlMs: ARCHIVE_PRECHECK_ERROR_TTL_MS,
        now: Date.now,
        log: deps.log,
      })
    : ranked;

  for (const next of candidates.slice(0, slots)) {
    // Adjudicates each ticket about to be claimed, so at most `slots` per heartbeat.
    if (deps.dependencyScan) {
      const verdict = await recordInferredBlockers(deps.dependencyScan, next, deps.log);
      if (verdict === "skip") state.skip.add(next.id);
      if (verdict !== "claim") continue;
    }

    try {
      await deps.moveToInProgress(next);
      deps.log(`claimed ${next.identifier} → In Progress`);
    } catch (err) {
      deps.log(`failed to move ${next.identifier}: ${err}`);
      return;
    }
  }
}

export type ReconcileDeps = {
  // The viewer's In-Progress issues in the watched team, with their blockers.
  fetchInProgress: () => Promise<IssueWithBlockers[]>;
  // Merged ticket identifiers, for the blocked check.
  fetchMergedIdentifiers: () => Promise<Set<string>>;
  // State names that count as a blocker's work having landed (clearedStateNames).
  clearedStates: Set<string>;
  // Label that gates a ticket on its blockers being completed (AFTER_RELEASE_LABEL).
  afterReleaseLabel: string;
  // State an after-release ticket's blockers must be in (DONE_STATE_NAME).
  doneStateName: string;
  // Move a blocked issue back to Todo.
  moveToTodo: (issueId: string) => Promise<void>;
  // Drop an issue id from the deploy latch so it relaunches once unblocked.
  unlatchDeploy: (issueId: string) => void;
  log: (msg: string) => void;
};

// One tick of the reconcile step. Moves every In-Progress ticket whose blocker
// has no merged PR back to Todo and clears the deploy latch, so it is out of the
// deploy poll's In-Progress set before deploy runs (a blocked ticket never gets
// launched) and a later re-claim relaunches it once unblocked. It never tears the
// worktree/session down: a worktree lives until its PR resolves, so a ticket that
// was already launched before it became blocked keeps its in-progress work. Runs
// before deploy so a just-moved-back ticket is already Todo when deploy looks.
// Each ticket is isolated: one failure does not abort the rest.
export async function reconcileBlockedInProgress(deps: ReconcileDeps): Promise<void> {
  let issues: IssueWithBlockers[];
  try {
    issues = await deps.fetchInProgress();
  } catch (err) {
    deps.log(`reconcile failed: ${err}`);
    return;
  }

  let merged: Set<string>;
  try {
    merged = await deps.fetchMergedIdentifiers();
  } catch (err) {
    deps.log(`reconcile failed: ${err}`);
    return;
  }

  for (const issue of issues) {
    const holdouts = unsatisfiedBlockers(
      issue.blockedBy,
      merged,
      deps.clearedStates,
      hasLabel(issue.labels, deps.afterReleaseLabel) ? deps.doneStateName : null,
    );
    if (!holdouts) continue;
    try {
      await deps.moveToTodo(issue.id);
      deps.unlatchDeploy(issue.id);
      deps.log(`moved ${issue.identifier} back to Todo: blocked by ${holdouts}`);
    } catch (err) {
      deps.log(`failed to move ${issue.identifier} back: ${err}`);
    }
  }
}

export type ClaimConfig = {
  autoClaim: boolean;
  // See ClaimDeps.flagArchivePrecheck; absent disables the precheck.
  flagArchivePrecheck?: (key: string) => Promise<PrecheckResult>;
  riskLabels: string[];
  rejectLabel: string;
  afterReleaseLabel: string;
  labelFilter: LabelFilter;
  maxInProgress: number;
  claimsPerHeartbeat: number;
  // Inclusive estimate ceiling (MAX_ESTIMATE); null claims any size.
  maxEstimate: number | null;
  // Watched-team Todo context (team + Todo state + viewer) for cycle queries.
  todoContext: LinearContext;
  // State name for the viewer-wide, team-agnostic In-Progress WIP count.
  progressStateName: string;
};

export type WatcherConfig = {
  apiKey: string;
  // Which slice of the board this instance works; applied to every step.
  labelFilter: LabelFilter;
  progressContext: LinearContext;
  // Context for the In-Review Linear poll that flags a session ready-to-test.
  reviewContext: LinearContext;
  // Where pickup-ticket parks a finished spike (SPIKE_REVIEW_STATE_NAME); the spike sweep reads it.
  spikeReviewContext: LinearContext;
  // State a codeless spike moves to when it enters review (DONE_STATE_NAME).
  doneStateName: string;
  heartbeatIntervalMinutes: number;
  // True while the daemon's disk guard reports low free space. Holds new ticket
  // launches (claim + deploy) and idle nudges, which would only hit ENOSPC.
  // Absent means never low.
  diskLow?: () => boolean;
  // How long a fix session may stay in flight before the reaper tears it down as
  // stale, regardless of PR state (backstop for bailed/crashed/stuck sessions and
  // for comment fixes, which have no crisp PR-state objective).
  reapStaleMs: number;
  // Linear state names that mean a blocker's work has landed: the merge state
  // and the post-merge review state. Completed and canceled states always count,
  // so they are not listed here.
  clearedStates: Set<string>;
  claim: ClaimConfig;
  // Refine step: unestimated Backlog/Todo tickets get a sizing session before
  // the claim step may touch them; null disables the step (AUTO_REFINE off).
  // autoRefineDefault seeds the live toggle (AUTO_REFINE); the R key on the
  // board overrides it per tick via the refine toggle file.
  refine: { autoRefineDefault: boolean; maxRefining: number; labelFilter: LabelFilter; assigneeIds: string[] };
  // Self-improvement jobs on the yimbot repo itself (draft PRs only); null
  // disables the step (AUTO_SELF_IMPROVE off, or gh unavailable).
  selfImprove: {
    repoRoot: string;
    hour: number;
    reapStaleMs: number;
    jobEnabled: (job: SelfImproveJob) => boolean;
    prForBranch: (branch: string) => Promise<number | null>;
    openSelfImprovePrs: () => Promise<number>;
  } | null;
  // Master-only review and merge of yimbot repo PRs; null disables the step
  // (not master, AUTO_MASTER_MERGE off, or gh unavailable).
  masterMerge: { deps: MasterMergeDeps } | null;
  // gh-backed hooks for the review step; null disables PR comment + CI handling
  // (e.g. when gh isn't available or the repo couldn't be resolved at startup).
  // listOpenPRs spans every repo (EXTRA_REPOS included) for the board and the
  // ready step; listFixableOpenPRs is the codebase repo's only, since a fix
  // session's worktree is cut from codebasePath.
  prReview: (Pick<PrReviewDeps, "listOpenPRs" | "unresolvedInfo" | "mergeableInfo" | "checksInfo" | "blockedInfo" | "blockReason" | "prLifecycle" | "holderNote" | "humanChangesRequested" | "missingRequiredChecks" | "nudgeChecks" | "missingChecksNudgeMs"> & {
    listFixableOpenPRs: () => Promise<OpenPR[]>;
    requeue: (prNumber: number) => Promise<number | null>;
  }) | null;
  // gh-backed hooks for the cleanup step; null disables it (AUTO_CLEANUP off, or
  // gh unavailable). When set, each heartbeat tears down the worktree + session
  // of every merged PR whose branch has a worktree under worktreesDir.
  cleanup: {
    codebasePath: string;
    listMergedPRs: () => Promise<MergedPR[]>;
    listClosedUnmergedPRs: () => Promise<MergedPR[]>;
    listOpenPRs: () => Promise<OpenPR[]>;
    // Linear state type of an issue by identifier, for the no-PR (spike) reap.
    issueState: (identifier: string) => Promise<TicketState | null>;
    clearedStates: Set<string>;
  } | null;
  // Merged sync step: null disables it (AUTO_MERGED_SYNC off, or gh unavailable).
  // Moves review-state tickets whose PRs all merged to the merged state.
  mergedSync: Pick<
    MergedSyncDeps,
    "listMergedPRs" | "listOpenPRs" | "fetchState" | "reviewStateName" | "mergedStateName" | "graceMs"
  > | null;
  // gh-backed hooks for the advance step; null disables it (AUTO_CONTINUE off, or
  // gh unavailable). When set, each heartbeat judges merged PRs' issues against
  // their AC tracker and spawns a continuation while criteria remain.
  advance: {
    listMergedPRs: () => Promise<MergedPR[]>;
    fetchAcComment: (issueId: string) => Promise<string>;
    fetchDescription: (identifier: string) => Promise<{ id: string; description: string }>;
    judge: (open: AC[]) => Promise<Judgment>;
    writeAcComment: (issueId: string, body: string) => Promise<void>;
    activeCount: () => Promise<number>;
    maxInProgress: number;
    maxRounds: number;
  } | null;
  // QA step: null disables it (no QA_DEPLOY_WORKFLOW/QA_NONPROD_URL, or gh
  // unavailable). Everything gh- or Linear-backed lives here; the watcher adds
  // tmux, spawn, events and the clock.
  qa: Omit<QaDeps, "hasSession" | "kill" | "spawn" | "liveQaSessions" | "now" | "emit" | "log"> | null;
  // gh-backed hooks for the ready step; null disables it (AUTO_READY_LABEL off, or
  // gh unavailable). When set, each heartbeat adds the ready label (autonomous
  // mode only) to a non-draft open PR that has been clean on all three signals
  // (no unresolved threads, mergeable, CI passing/none) for soakMs straight,
  // every eligible PR in one tick, limited by maxQueued (approved + labeled PRs
  // in the queue) and maxAwaitingReview. Add-only: the step never removes the
  // label, and supervised mode never touches it.
  ready: {
    listOpenPRs: () => Promise<OpenPR[]>;
    unresolvedInfo: (n: number) => Promise<UnresolvedInfo>;
    mergeableInfo: (n: number) => Promise<MergeableInfo>;
    checksInfo: (n: number) => Promise<ChecksInfo>;
    prState: (n: number) => Promise<PrState>;
    addLabel: (n: number, label: string) => Promise<void>;
    mergesManually?: (n: number) => Promise<boolean>;
    label: string;
    blockedLabel: string;
    soakMs: number;
    maxQueued: number;
    maxAwaitingReview?: number;
  } | null;
  // gh-backed hooks for the preview step; null disables it (AUTO_PREVIEW off, the
  // repo has no preview label, or gh unavailable). See preview.ts.
  preview: Omit<PreviewDeps, "log"> | null;
  // gh-backed hooks for the owner confirmation step; null disables it
  // (AUTO_OWNER_CONFIRM off, or the preview step off).
  // The watcher adds the Linear side, the classifier, fix spawning and flags.
  ownerConfirm:
    | (Omit<
        OwnerConfirmDeps,
        | "log"
        | "inFlightFixKinds"
        | "flagged"
        | "raiseFlag"
        | "clearFlag"
        | "spawnOwnerFix"
        | "emit"
        | "now"
        | "fetchThread"
        | "postComment"
        | "moveToReview"
        | "classify"
      > & { reviewStateName: string })
    | null;
  // gh-backed source for the blocked-by handling (claim deferral + reconcile
  // move-back); null disables both (gh unavailable). Reuses listMyMergedPRs.
  blocked: {
    listMergedPRs: () => Promise<MergedPR[]>;
  } | null;
  // Adjudicator for dependencies stated only in a ticket's description; null
  // disables the scan. The Linear side is built here from config.apiKey.
  dependencyScan: {
    scan: (identifier: string, description: string) => Promise<string[]>;
  } | null;
};

// Env for a daemon-spawned session launch: SESSION_DETACH tells new-session.sh to
// leave the new session in the background rather than switching the client onto it.
// The daemon inherits the board's TMUX, so without this every ticket or PR fix
// launch would pull the user off whatever they were doing.
export function detachedSessionEnv(
  base: NodeJS.ProcessEnv,
  extra: NodeJS.ProcessEnv = {},
): NodeJS.ProcessEnv {
  return { ...base, ...extra, SESSION_DETACH: "1" };
}

// How much of a failed new-session.sh's output to keep. The `die` line and the
// git/tmux error under it are at the end, so a tail is what matters; bounded so
// a chatty setup hook cannot pin megabytes per launch.
export const LAUNCH_LOG_TAIL = 4000;

// The last `limit` chars of a growing stream. Keeps the tail and drops the head,
// because that is the end a script failure is written at.
export function tailBuffer(limit: number): { push: (chunk: string) => void; text: () => string } {
  let buf = "";
  return {
    push: (chunk) => {
      buf = (buf + chunk).slice(-limit);
    },
    text: () => buf,
  };
}

export type LaunchEnvResult = { env: NodeJS.ProcessEnv } | { blocked: PreflightFailure[] };
export type LaunchEnvResolver = (name: string) => Promise<LaunchEnvResult>;

export type LaunchEnvDeps = {
  manifest: () => ReturnType<typeof loadManifestFile>;
  repo: () => string;
  secretsPath: string;
  envDir: string;
  run?: CheckRunner;
  emitBlocked: (name: string) => void;
  log: (msg: string) => void;
};

const CREDENTIAL_LOG_COOLDOWN_MS = 30 * 60 * 1000;
const credentialLogged = new Map<string, number>();

function defaultLaunchEnvDeps(): LaunchEnvDeps {
  return {
    manifest: () => loadManifestFile(defaultManifestPath()),
    repo: () => {
      try {
        return repoSlugOf(codebasePath());
      } catch {
        return "";
      }
    },
    secretsPath: defaultSecretsPath(),
    envDir: defaultEnvDir(),
    emitBlocked: (name) => {
      const { key, label } = deriveKey({ branch: name });
      emitStatus({ kind: "needs_credential", key, label, title: titleFromBranch(name) });
    },
    log: (msg) => console.log(`[credentials] ${msg}`),
  };
}

const CREDENTIAL_GATE_TTL_MS = 60_000;
let credentialGate: { key: string; at: number; result: PreflightResult } | null = null;
let credentialGateEpoch = 0;

// One preflight per TTL window, shared by the claim step, the launch paths and
// the fix spawners, so a blocked credential costs one check per minute rather
// than one per ticket per heartbeat. A manifest that cannot be read blocks.
export async function refreshCredentialGate(
  overrides: Partial<LaunchEnvDeps> = {},
  now: () => number = Date.now,
): Promise<PreflightResult> {
  const deps = { ...defaultLaunchEnvDeps(), ...overrides };
  const repo = deps.repo();
  const key = `${deps.secretsPath}|${repo}`;
  if (credentialGate && credentialGate.key === key && now() - credentialGate.at < CREDENTIAL_GATE_TTL_MS) {
    return credentialGate.result;
  }
  const epoch = credentialGateEpoch;
  let result: PreflightResult;
  try {
    result = await preflight({ manifest: deps.manifest(), repo, secretsPath: deps.secretsPath, run: deps.run });
  } catch (err) {
    result = {
      ok: false,
      env: {},
      failures: [{ name: "credentials manifest", env: "", hint: "fix settings/credentials.json", detail: String(err) }],
    };
  }
  if (epoch === credentialGateEpoch) credentialGate = { key, at: now(), result };
  return result;
}

export function resetCredentialGate(): void {
  credentialGateEpoch++;
  credentialGate = null;
}

export function currentCredentialBlock(): PreflightFailure[] {
  return credentialGate?.result.failures ?? [];
}

// Thrown by the fix spawners before they emit events or lock a worktree, so the
// caller's own try/catch skips its "handled" latch and retries next heartbeat.
export function assertCredentialsOk(blocked: () => PreflightFailure[] = currentCredentialBlock): void {
  const failures = blocked();
  if (failures.length > 0) throw new Error(`needs credential: ${failures.map((f) => f.name).join(", ")}`);
}

// Verify the repo's declared credentials, then build the env a session launch
// runs with. A failed check blocks the launch when `block` is set (nothing is
// written, so no secret file is left behind); otherwise the launch goes ahead
// with whatever values exist. `announce: false` keeps the board row quiet for
// launches (PR fixes) that have no ticket row of their own.
export async function launchEnvFor(
  name: string,
  opts: { block: false; extra?: NodeJS.ProcessEnv },
  deps?: Partial<LaunchEnvDeps>,
): Promise<{ env: NodeJS.ProcessEnv }>;
export async function launchEnvFor(
  name: string,
  opts: { block: boolean; announce?: boolean; extra?: NodeJS.ProcessEnv },
  deps?: Partial<LaunchEnvDeps>,
): Promise<LaunchEnvResult>;
export async function launchEnvFor(
  name: string,
  opts: { block: boolean; announce?: boolean; extra?: NodeJS.ProcessEnv },
  overrides: Partial<LaunchEnvDeps> = {},
): Promise<LaunchEnvResult> {
  const deps = { ...defaultLaunchEnvDeps(), ...overrides };
  const { failures, env: values } = await refreshCredentialGate(deps);

  if (failures.length > 0) {
    const names = failures.map((f) => f.name).join(", ");
    const logKey = `${name}:${names}`;
    const last = credentialLogged.get(logKey) ?? 0;
    if (Date.now() - last >= CREDENTIAL_LOG_COOLDOWN_MS) {
      credentialLogged.set(logKey, Date.now());
      for (const f of failures) deps.log(`${name} needs credential ${f.name}: ${f.hint} (${f.detail})`);
    }
    if (opts.block) {
      if (opts.announce !== false) deps.emitBlocked(name);
      return { blocked: failures };
    }
  }

  const extra = opts.extra ?? {};
  try {
    const file = writeSessionEnv(deps.envDir, name, values);
    return { env: detachedSessionEnv(process.env, file ? { ...extra, SESSION_ENV_FILE: file } : extra) };
  } catch (err) {
    if (opts.block) throw err;
    deps.log(`could not write session env for ${name}: ${err}`);
    return { env: detachedSessionEnv(process.env, extra) };
  }
}

export async function launchSession(
  name: string,
  onFail?: (code: number | null) => void,
  resolveEnv: LaunchEnvResolver = (n) => launchEnvFor(n, { block: true }),
): Promise<void> {
  const resolved = await resolveEnv(name);
  if ("blocked" in resolved) {
    throw new Error(`needs credential: ${resolved.blocked.map((f) => f.name).join(", ")}`);
  }
  // Piped rather than ignored: a non-zero exit used to report only its code, so
  // why the script died (a missing seed skill, a git worktree add that failed)
  // was unrecoverable from daemon.log. Both streams feed one tail because the
  // script interleaves its own log lines with git's and tmux's.
  const proc = spawn("bash", [sessionScriptPath, name], {
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: resolved.env,
  });
  proc.unref();
  const tail = tailBuffer(LAUNCH_LOG_TAIL);
  for (const stream of [proc.stdout, proc.stderr]) {
    stream?.setEncoding("utf8");
    stream?.on("data", (chunk: string) => tail.push(chunk));
    stream?.on("error", () => {}); // a torn pipe must not raise on the daemon
  }
  // spawn() reports failures like ENOENT asynchronously via 'error'; wait for
  // the 'spawn' event so callers can treat a failed launch as an error and retry.
  const result = new Promise<void>((resolve, reject) => {
    proc.once("spawn", () => resolve());
    proc.once("error", (err) => reject(err));
  });
  // The script runs detached, so its exit lands long after the promise above
  // resolved: `onFail` is how the deploy step's latch learns the launch it
  // already counted as started did not finish. See releaseLaunch.
  proc.once("exit", (code) => {
    if (code === 0) return;
    const out = tail.text().trimEnd();
    console.error(
      `[watcher] new-session.sh for '${name}' exited ${code}` + (out ? `\n${out}` : " (no output)"),
    );
    onFail?.(code);
  });
  return result;
}

// Re-couple a session-less worktree to a fresh tmux session on the EXISTING
// worktree, resuming its prior conversation (SESSION_RESUME=1 → claude --continue)
// so in-progress work is never re-run from the seed. new-session.sh reuses the
// registered worktree and names the session after the branch. Detached and
// fire-and-forget, mirroring launchSession: a failure is logged and the next
// heartbeat retries (nothing was created, so the guard won't block).
export function reattachSession(branch: string): void {
  console.log(`[reattach] re-coupling session to worktree '${branch}' (resume)`);
  void launchEnvFor(branch, { block: false, extra: { SESSION_RESUME: "1" } }).then(({ env }) => {
    const proc = spawn("bash", [sessionScriptPath, branch], { detached: true, stdio: "ignore", env });
    proc.unref();
    proc.once("error", (err) => console.error(`[reattach] new-session.sh for '${branch}' failed: ${err}`));
    proc.once("exit", (code) => {
      if (code !== 0) console.error(`[reattach] new-session.sh for '${branch}' exited ${code}`);
    });
  });
}

// Launch a PR fix run: new-session.sh <pr-<n>-fix> <branch>. The script reuses
// the branch's worktree and, when the branch's ticket session is still alive,
// adds the fix as a window there; otherwise it falls back to a standalone
// pr-<n>-fix session. Detached and fire-and-forget — a spawn failure is logged,
// and the next heartbeat retries (nothing was created, so the guard won't block).
export async function spawnFixSession(
  name: string,
  branch: string,
  resolveEnv: LaunchEnvResolver = (n) => launchEnvFor(n, { block: true, announce: false }),
  spawnProc: typeof spawn = spawn,
  release: (branch: string) => void = unlockFromFixer,
): Promise<void> {
  try {
    const resolved = await resolveEnv(name);
    if ("blocked" in resolved) {
      release(branch);
      return;
    }
    const proc = spawnProc("bash", [sessionScriptPath, name, branch], {
      detached: true,
      stdio: "ignore",
      env: resolved.env,
    });
    proc.unref();
    proc.once("error", (err) => console.error(`[review] new-session.sh for '${name}' failed: ${err}`));
    proc.once("exit", (code) => {
      if (code !== 0) console.error(`[review] new-session.sh for '${name}' exited ${code}`);
    });
  } catch (err) {
    console.error(`[review] could not start '${name}': ${err}`);
    release(branch);
  }
}

// The tmux session name for an AC continuation run. Keyed by issue number and
// round so repeated continuations on the same issue get distinct sessions.
export function continuationSessionName(issueNumber: string, round: number): string {
  return `eng-${issueNumber}-cont-${round}`;
}

// Launch an AC continuation run: new-session.sh eng-<n>-cont-<round>. A fresh
// branch off main (single arg, no worktree reuse) whose seed routes to the
// pickup-ticket skill scoped by the issue's open ACs.
export function spawnContinuationSession(issueNumber: string, round: number): void {
  const name = continuationSessionName(issueNumber, round);
  void launchEnvFor(name, { block: false }).then(({ env }) => {
    const proc = spawn("bash", [sessionScriptPath, name], { detached: true, stdio: "ignore", env });
    proc.unref();
    proc.once("error", (err) => console.error(`[advance] new-session.sh for '${name}' failed: ${err}`));
    proc.once("exit", (code) => {
      if (code !== 0) console.error(`[advance] new-session.sh for '${name}' exited ${code}`);
    });
  });
}

// Launch a refine run: refine-session.sh <identifier>. Detached and
// fire-and-forget like the other spawners; a failure is logged and the next
// heartbeat retries (refineOnce re-selects the still-unestimated ticket).
export function spawnRefineSession(identifier: string): void {
  const proc = spawn("bash", [refineScriptPath, identifier], { detached: true, stdio: "ignore" });
  proc.unref();
  proc.once("error", (err) => console.error(`[refine] refine-session.sh for '${identifier}' failed: ${err}`));
  proc.once("exit", (code) => {
    if (code !== 0) console.error(`[refine] refine-session.sh for '${identifier}' exited ${code}`);
  });
}

export function qaSessionArgs(identifier: string, nonprodUrl: string, children: string[], prs: string[]): string[] {
  return [qaScriptPath, identifier, nonprodUrl, children.join(","), prs.join(",")];
}

// Launch a QA run: qa-session.sh <parent> <nonprod-url> <children> <prs>.
// Detached and fire-and-forget like the other spawners; a failure is logged
// and qaOnce sees a missing session next tick and fails the unit.
export function spawnQaSession(identifier: string, nonprodUrl: string, children: string[], prs: string[]): void {
  const proc = spawn("bash", qaSessionArgs(identifier, nonprodUrl, children, prs), {
    detached: true,
    stdio: "ignore",
    env: detachedSessionEnv(process.env),
  });
  proc.unref();
  proc.once("error", (err) => console.error(`[qa] qa-session.sh for '${identifier}' failed: ${err}`));
  proc.once("exit", (code) => {
    if (code !== 0) console.error(`[qa] qa-session.sh for '${identifier}' exited ${code}`);
  });
}

// Whether a tmux session by this name currently exists.
export function tmuxHasSession(name: string): boolean {
  try {
    execFileSync("tmux", ["has-session", "-t", `=${name}`], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

// Kill a tmux session by exact name. Best-effort: no-op if tmux is not running or
// the session is already gone. Used by the cleanup step for merged PRs' fix sessions.
export function killTmuxSession(name: string): void {
  try {
    execFileSync("tmux", ["kill-session", "-t", `=${name}`], { stdio: "ignore" });
  } catch {
    /* tmux not running or session already gone */
  }
}

// Kill a single tmux window by "session:window". Best-effort: no-op if tmux is
// not running or the window is already gone. Used by the reaper to end a fix that
// runs as a window inside the branch's ticket session, leaving the session alive.
export function killTmuxWindow(session: string, window: string): void {
  try {
    execFileSync("tmux", ["kill-window", "-t", `=${session}:${window}`], { stdio: "ignore" });
  } catch {
    /* tmux not running or window already gone */
  }
}

// Whether a window by this name exists in the given tmux session. False when the
// session or the tmux server is absent.
export function tmuxWindowExists(session: string, window: string): boolean {
  try {
    const out = execFileSync("tmux", ["list-windows", "-t", `=${session}`, "-F", "#{window_name}"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return out.split("\n").some((name) => name.trim() === window);
  } catch {
    return false;
  }
}


// Hand a fixer window the worktree's lock (and give it back): a fixer is the only
// thing the daemon runs on a PR's worktree, and the lock hook would otherwise
// refuse it because the ticket session claimed the tree. Best-effort.
const lockLog = (msg: string) => console.log(`[lock] ${msg}`);
function worktreeFor(branch: string): string {
  return join(worktreesDir, sanitizeBranchToSession(branch));
}
export function lockForFixer(branch: string, kind: FixKind, prNumber: number): void {
  try {
    claimWorktreeForFixer(worktreeFor(branch), kind, prNumber, fsLockDeps(lockLog));
  } catch (err) {
    lockLog(`claim failed for PR #${prNumber}: ${err}`);
  }
}
export function unlockFromFixer(branch: string): void {
  try {
    releaseWorktreeFromFixer(worktreeFor(branch), fsLockDeps(lockLog));
  } catch (err) {
    lockLog(`release failed for ${branch}: ${err}`);
  }
}

// The session/window name for a PR's fix of a given kind.
function fixNameForKind(prNumber: number, kind: FixKind): string {
  return sessionNameFor(kind, prNumber);
}

// Which fix kinds are currently in flight for a PR. A fix (comment `pr-<n>-fix`,
// CI `pr-<n>-ci`, conflict `pr-<n>-conflict`, blocked `pr-<n>-blocked`, or owner `pr-<n>-owner`) lives
// either as a standalone session (when the ticket session was gone) or as a
// window inside the branch's ticket session. Any present kind means a fixer is
// on this PR's shared worktree.
export function inFlightFixKinds(prNumber: number, branch: string): FixKind[] {
  const ticketSession = sanitizeBranchToSession(branch);
  const kinds: FixKind[] = [];
  for (const kind of ALL_FIX_KINDS) {
    const name = fixNameForKind(prNumber, kind);
    if (tmuxHasSession(name) || tmuxWindowExists(ticketSession, name)) kinds.push(kind);
  }
  return kinds;
}

// Tear down a PR's fix of a given kind: kill the standalone `pr-<n>-<kind>`
// session if it exists, otherwise the same-named window inside the ticket
// session. Never touches the worktree (shared with the ticket session).
export function reapFix(prNumber: number, branch: string, kind: FixKind): void {
  const name = fixNameForKind(prNumber, kind);
  if (tmuxHasSession(name)) {
    killTmuxSession(name);
  } else {
    const ticketSession = sanitizeBranchToSession(branch);
    if (tmuxWindowExists(ticketSession, name)) killTmuxWindow(ticketSession, name);
  }
  unlockFromFixer(branch);
}

// Flag a tmux session's feature as ready to test by setting the session-scoped
// @feature_status glyph. Best-effort: tmux may not be running.
export function setFeatureReady(session: string): void {
  try {
    // Plain session name (not "=name"): set-option rejects the exact-match
    // prefix, and tmux resolves an exact session name before any prefix match.
    execFileSync("tmux", ["set-option", "-t", session, featureReadyOption, featureReadyGlyph], {
      stdio: "ignore",
    });
  } catch {
    /* tmux not running or session gone — nothing to flag */
  }
}

// Current tmux session names; empty if no server is running.
export function listTmuxSessions(): string[] {
  try {
    const out = execFileSync("tmux", ["list-sessions", "-F", "#{session_name}"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return out.split("\n").map((s) => s.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

// Worktree directory names under ~/Work/worktrees; empty if the dir is absent.
function listWorktreeDirs(): string[] {
  try {
    return readdirSync(worktreesDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

// Parse `git worktree list --porcelain` into path+branch pairs. Entries with no
// branch (detached HEAD, bare) are skipped: they have no branch to reconcile
// against a merged PR. Prunable entries (registration whose directory is gone)
// are skipped too: there is no worktree to clean, and selecting one would make
// end-session.sh die every heartbeat. Blocks are separated by blank lines; a
// trailing block with no final blank line is still flushed.
export function parseWorktreePorcelain(output: string): Worktree[] {
  const result: Worktree[] = [];
  let path: string | null = null;
  let branch: string | null = null;
  let prunable = false;
  const flush = () => {
    if (path && branch && !prunable) result.push({ path, branch });
    path = null;
    branch = null;
    prunable = false;
  };
  for (const line of output.split("\n")) {
    if (line.startsWith("worktree ")) {
      flush();
      path = line.slice("worktree ".length).trim();
    } else if (line.startsWith("branch ")) {
      branch = line.slice("branch ".length).trim().replace(/^refs\/heads\//, "");
    } else if (line.startsWith("prunable")) {
      prunable = true;
    } else if (line === "") {
      flush();
    }
  }
  flush();
  return result;
}

// The live git worktrees of the codebase repo (path + branch). Empty on any git
// error (missing repo, git absent).
export function listGitWorktrees(codebasePath: string): Worktree[] {
  try {
    const out = execFileSync("git", ["-C", codebasePath, "worktree", "list", "--porcelain"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return parseWorktreePorcelain(out);
  } catch {
    return [];
  }
}

// The deriveKey() keys of the codebase's worktrees under `dir` — the set the TUI
// intersects its event rows against so the board shows exactly the live worktrees.
// Filtered to `dir` so the main checkout and unrelated worktrees are excluded;
// each branch maps through deriveKey, matching how every step keys its events.
export function worktreeKeysUnder(worktrees: Worktree[], dir: string): Set<string> {
  const prefix = dir.endsWith("/") ? dir : `${dir}/`;
  const keys = new Set<string>();
  for (const w of worktrees) {
    if (!w.path.startsWith(prefix)) continue;
    keys.add(worktreeKey(w));
  }
  return keys;
}

// The board key a branch or dir name yields, or null when it names no ticket:
// deriveKey echoes the name back unchanged when it finds no ticket slug in it.
function ticketKey(name: string): string | null {
  const key = deriveKey({ branch: name }).key;
  return key === name ? null : key;
}

// A worktree's board key. Normally its branch carries the ticket slug, but a
// reroot or rebase can park a worktree on an off-ticket branch (tmp-*, a fixup
// branch) mid-flight, and new-session.sh's dir still names the ticket. Falling
// back to the dir keeps the row on the board and its session jump working
// through any such detour. A dir naming no ticket either (a hand-made worktree)
// leaves the branch key alone, so those rows keep matching their PR events.
function worktreeKey(w: Worktree): string {
  return ticketKey(w.branch) ?? ticketKey(basename(w.path)) ?? w.branch;
}

// The ticket identifier backing a worktree, from its branch or, when the branch
// is off-ticket, its dir. Null when neither names one.
function worktreeIdentifier(w: Worktree): string | null {
  const m =
    WORKTREE_IDENTIFIER_RE.exec(w.branch.toLowerCase()) ??
    WORKTREE_IDENTIFIER_RE.exec(basename(w.path).toLowerCase());
  return m ? m[0] : null;
}

export function liveWorktreeKeys(codebasePath: string, dir: string = worktreesDir): Set<string> {
  return worktreeKeysUnder(listGitWorktrees(codebasePath), dir);
}

// Board keys of worktrees under `dir` that still have a live tmux session — the
// keys the TUI treats as manual work in progress: their terminal (merged) rows
// render as "working (manual)" instead of aging off the board, since cleanup
// only leaves a merged key's worktree + session alive when someone is still on it.
export function manuallyLiveKeys(worktrees: Worktree[], sessions: string[], dir: string = worktreesDir): Set<string> {
  const keys = new Set<string>();
  for (const key of worktreeKeysUnder(worktrees, dir)) {
    if (resolveSessionForKey(key, worktrees, sessions)) keys.add(key);
  }
  return keys;
}

export type ParentRowReportDeps = {
  currentStatus: (key: string) => string | undefined;
  emitStatus: (ev: Omit<YimbotEvent, "ts">) => void;
};

const TRACKING_REPLACES = new Set([WORKING_STATUS, AWAITING_SLICES_STATUS]);

// A Linear tracker's row (see isLinearTracker), keyed by the ticket identifier
// since it has no branch. Never over a hold status, which already owes a human
// an answer, and only over the "working" a fresh session starts with or a
// status left by an older run, so no unrelated row is disturbed.
export function reportLinearTrackerRow(
  issue: { identifier: string; title: string },
  deps: ParentRowReportDeps,
): void {
  const row = { ...deriveKey({ identifier: issue.identifier }), title: issue.title };
  const current = deps.currentStatus(row.key);
  if (isHoldStatus(current)) return;
  if (current !== undefined && !TRACKING_REPLACES.has(current)) return;
  deps.emitStatus({ kind: "tracking", ...row });
}

// Board keys of the deploy step's Linear trackers. Like refine and QA rows,
// these have no worktree or PR, so the board's live-key filter unions them in.
export function liveTrackerKeys(identifiers: Iterable<string>): Set<string> {
  const keys = new Set<string>();
  for (const identifier of identifiers) keys.add(deriveKey({ identifier }).key);
  return keys;
}

// Board keys of live refine sessions. Refine rows have no worktree, so the
// board's live-key filter unions these in to keep them visible while refining.
export function liveRefineKeys(sessions: string[]): Set<string> {
  const keys = new Set<string>();
  for (const s of sessions) {
    if (!s.startsWith("refine-")) continue;
    keys.add(deriveKey({ identifier: s.slice("refine-".length) }).key);
  }
  return keys;
}

// A QA session name, strictly. A Linear team keyed `QA` gives dev sessions like
// `qa-123-title`, which a `qa-` prefix test would mistake for QA work.
export const QA_SESSION_RE = /^qa-[a-z]+-\d+$/;

const LIVE_QA_PHASES: ReadonlySet<QaPhase> = new Set(["waiting-children", "awaiting-deploy", "in-session"]);

// Board keys of QA units still in flight. Same story as refine: a QA unit is a
// parent ticket with no worktree and no PR of its own, so without this its rows
// are filtered off the board. Sessions alone are not enough, since a unit waiting
// on children or on a deploy has no session yet.
export function liveQaKeys(sessions: string[], units: Iterable<QaUnit>): Set<string> {
  const keys = new Set<string>();
  for (const s of sessions) {
    if (!QA_SESSION_RE.test(s)) continue;
    keys.add(deriveKey({ identifier: s.slice("qa-".length) }).key);
  }
  for (const u of units) {
    if (!LIVE_QA_PHASES.has(u.phase)) continue;
    keys.add(deriveKey({ identifier: u.identifier }).key);
  }
  return keys;
}

// The live tmux session backing a board row's key, so the TUI can jump to it.
// Finds the worktree whose key matches (worktreeKey, the same mapping the board
// uses), then the session for it: the exact branch name first, else the ticket
// identifier prefix so a title edit since launch still resolves. Null when no
// worktree backs the key (e.g. a merged/PR-only row) or no session is live.
export function resolveSessionForKey(
  key: string,
  worktrees: Worktree[],
  sessions: string[],
): string | null {
  const ticket = ticketKeyOf(key);
  const wt = worktrees.find((w) => worktreeKey(w) === ticket);
  if (!wt) {
    const refine = `refine-${ticket.toLowerCase()}`;
    return sessions.includes(refine) ? refine : null;
  }
  if (sessions.includes(wt.branch)) return wt.branch;
  const identifier = worktreeIdentifier(wt);
  return identifier ? findExistingSession(identifier, sessions, []) : null;
}

// Every pane id the tmux server currently has, or null when no server is
// reachable. One spawn answers both "is tmux up" and "does pane %N exist" for
// the stale-raise step.
export function listTmuxPaneIds(): Set<string> | null {
  try {
    const out = execFileSync("tmux", ["list-panes", "-a", "-F", "#{pane_id}"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return new Set(out.split("\n").map((s) => s.trim()).filter(Boolean));
  } catch {
    return null;
  }
}

export function parsePaneInfo(out: string): Map<string, PaneInfo> {
  const panes = new Map<string, PaneInfo>();
  for (const line of out.split("\n")) {
    const [id, cmd, activity, session] = line.split("\t");
    if (!id || !cmd) continue;
    panes.set(id, { cmd, activityMs: Number(activity) * 1000, session: session ?? "" });
  }
  return panes;
}

// Every pane with its foreground command and last-output time, or null when no
// tmux server is reachable.
export function listTmuxPaneInfo(): Map<string, PaneInfo> | null {
  try {
    const out = execFileSync("tmux", ["list-panes", "-a", "-F", "#{pane_id}\t#{pane_current_command}\t#{window_activity}\t#{session_name}"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return parsePaneInfo(out);
  } catch {
    return null;
  }
}

type Exec = (file: string, args: string[]) => string;
const runExec: Exec = (file, args) => execFileSync(file, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });

// Type `claude --continue` (the same command new-session.sh builds for a resume)
// into a pane whose Claude exited and left a shell. Returns false, typing
// nothing, when the pane is gone or its foreground is not a shell: a recycled
// %N id or an editor would run the keystrokes as something unintended.
export function resumeClaudeInPane(pane: string, exec: Exec = runExec): boolean {
  try {
    const fg = exec("tmux", ["display", "-p", "-t", pane, "#{pane_current_command}"]).trim();
    if (!SHELL_COMMANDS.has(fg)) return false;
    const cmd = exec("bash", ["-c", 'source "$1" && SESSION_RESUME=1 build_claude_cmd', "_", sessionScriptPath]).trim();
    if (!cmd) return false;
    exec("tmux", ["send-keys", "-t", pane, cmd, "C-m"]);
    return true;
  } catch {
    return false;
  }
}

// Deliver the autonomous-mode nudge into a pane: Escape first (declines a
// pending permission dialog; a no-op at an idle prompt), then the prompt text,
// then Enter. Returns false without typing anything when the pane is gone or
// its foreground process is not Claude (a crashed session leaves a shell; a
// tmux server restart recycles %N ids onto unrelated panes) — literal
// keystrokes into an arbitrary shell or editor would execute the prompt as
// commands. Other tmux failures throw; the nudge step logs and retries.
//
// interrupt: false skips the Escape, for a Claude believed idle: if it is in
// fact mid-turn, the text then queues as its next message rather than
// cancelling the work in progress.
export function sendNudge(pane: string, prompt: string, { interrupt = true }: { interrupt?: boolean } = {}): boolean {
  let cmd: string;
  try {
    cmd = execFileSync("tmux", ["display", "-p", "-t", pane, "#{pane_current_command}"], {
      encoding: "utf8",
    }).trim();
  } catch {
    return false; // pane gone
  }
  if (!isClaudeCommand(cmd)) return false;
  if (interrupt) execFileSync("tmux", ["send-keys", "-t", pane, "Escape"], { stdio: "ignore" });
  execFileSync("tmux", ["send-keys", "-t", pane, "-l", prompt], { stdio: "ignore" });
  execFileSync("tmux", ["send-keys", "-t", pane, "Enter"], { stdio: "ignore" });
  return true;
}

// Switch the current tmux client to `session`. No-op returning false when not
// inside tmux (nothing to switch) or the session is gone — the TUI stays put.
export function switchToSession(session: string): boolean {
  if (!process.env.TMUX) return false;
  try {
    execFileSync("tmux", ["switch-client", "-t", `=${session}`], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

// Argv for the server-wide tmux binding that switches back to the board. Split
// out from the exec calls so the argv is unit-testable. The target is the
// board's pane id, not its session: a `switch-client` aimed at a session lands
// on whichever window that session last had current, so a session-only target
// misses the board whenever another window there is active. A pane id also
// survives renames and window renumbering.
export function returnKeyBindArgs(pane: string, key: string): string[] {
  return ["bind-key", "-T", "prefix", key, "switch-client", "-t", pane];
}

export function returnKeyUnbindArgs(key: string): string[] {
  return ["unbind-key", "-T", "prefix", key];
}

// The pane this process runs in, or null when it is not under tmux.
export function currentTmuxPane(): string | null {
  if (!process.env.TMUX) return null;
  return process.env.TMUX_PANE || null;
}

// Mirrors switchToSession's guard: outside tmux there is no server this
// process belongs to, so shelling out would hit whatever default socket tmux
// picks rather than the intended one.
export function bindReturnKey(pane: string, key: string): boolean {
  if (!process.env.TMUX) return false;
  try {
    execFileSync("tmux", returnKeyBindArgs(pane, key), { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

export function unbindReturnKey(key: string): void {
  if (!process.env.TMUX) return;
  try {
    execFileSync("tmux", returnKeyUnbindArgs(key), { stdio: "ignore" });
  } catch {
    /* tmux not running, or the key was never bound */
  }
}

// Whether `git status --porcelain` output holds any change other than yimbot's own
// marker files (.yimbot-launching, plus the .yimbot-parent-session and
// .yimbot-split-parent that older split worktrees still carry).
// Those are daemon metadata written into the worktree, not user work, so a worktree
// dirty only with markers must still count as clean for reap decisions.
export function porcelainHasNonMarkerChanges(porcelain: string): boolean {
  return porcelain
    .split("\n")
    .filter((l) => l.length > 3)
    .some((l) => !/(^|\/)\.yimbot-[^/]*$/.test(l.slice(3)));
}

// Whether a worktree holds no work teardown would destroy: a clean working tree
// AND no commit that lives only locally (every commit on HEAD is reachable from
// some origin ref, so it survives on the remote and is recoverable). Spares only
// genuinely local work — the right test both for a closed PR, whose commits never
// reach the base ref but are safely on its origin branch, and for a never-pushed
// spike branch sitting at a pushed ref's tip, which holds nothing of its own. Any
// git error → false (the reapers then keep the worktree rather than risk losing work).
export function worktreeFullyPushed(worktreePath: string): boolean {
  try {
    const dirty = execFileSync("git", ["-C", worktreePath, "status", "--porcelain"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    if (porcelainHasNonMarkerChanges(dirty)) return false;
    const localOnly = execFileSync(
      "git",
      ["-C", worktreePath, "rev-list", "--count", "HEAD", "--not", "--remotes=origin"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
    return localOnly === "0";
  } catch {
    return false;
  }
}

// Whether a worktree carries no code: a clean tree and no commit that is missing
// from every origin ref other than the branch's own. A spike that pushed its
// scaffolding for reference still has code. Any git error answers false.
export function worktreeHasNoCode(worktreePath: string): boolean {
  try {
    const git = (args: string[]) =>
      execFileSync("git", ["-C", worktreePath, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    if (porcelainHasNonMarkerChanges(git(["status", "--porcelain"]))) return false;
    const branch = git(["rev-parse", "--abbrev-ref", "HEAD"]).trim();
    if (branch === "HEAD") return false;
    const ahead = git(["rev-list", "--count", "HEAD", "--not", `--exclude=origin/${branch}`, "--remotes=origin"]).trim();
    return ahead === "0";
  } catch {
    return false;
  }
}

// Milliseconds since a worktree dir was last modified. A stat failure returns 0
// (treated as brand-new → spared), so a vanished dir is never swept.
export function worktreeAgeMs(worktreePath: string): number {
  try {
    return Date.now() - statSync(worktreePath).mtimeMs;
  } catch {
    return 0;
  }
}

// How long a .yimbot-launching marker is honored. Well above any realistic setup
// hook, but finite so a leaked marker (new-session.sh SIGKILL'd / OOM'd / the box
// rebooted mid-launch) eventually stops protecting a dead worktree, letting the
// sweep self-heal it instead of blocking it forever.
export const LAUNCH_MARKER_TTL_MS = 30 * 60 * 1000;

// Whether a launch marker still counts as an in-progress launch: present AND
// younger than the TTL. `mtimeMs` is null when the marker is absent. A stale
// marker returns false so the worktree falls back to the normal sweep guards.
export function isLaunchMarkerActive(mtimeMs: number | null, nowMs: number, ttlMs: number): boolean {
  return mtimeMs !== null && nowMs - mtimeMs < ttlMs;
}

// IO wrapper: does this worktree have a live (non-stale) launch marker? A stat
// error means no readable marker → not launching (fall back to the other guards).
export function launchMarkerActive(worktreePath: string, ttlMs: number): boolean {
  let mtimeMs: number | null;
  try {
    mtimeMs = statSync(join(worktreePath, ".yimbot-launching")).mtimeMs;
  } catch {
    mtimeMs = null;
  }
  return isLaunchMarkerActive(mtimeMs, Date.now(), ttlMs);
}

// Tear down a merged branch's worktree + session via end-session.sh <branch>.
// The script runs headless (arg given), so it skips the interactive client UI and
// just kills the session by name. Detached and fire-and-forget, mirroring
// spawnFixSession: a failure is logged and the next heartbeat retries (nothing
// was removed, so the worktree still appears and is re-selected). `reason` names
// the step that triggered the reap so daemon.log records which teardowns yimbot
// initiated (a worktree gone with no such line was removed out of band).
export function runEndSession(branch: string, reason: string): void {
  console.log(`[teardown] reaping worktree + session '${branch}' (${reason})`);
  const proc = spawn("bash", [endSessionScriptPath, branch], { detached: true, stdio: "ignore" });
  proc.unref();
  proc.once("error", (err) => console.error(`[teardown] end-session.sh for '${branch}' failed: ${err}`));
  proc.once("exit", (code) => {
    if (code !== 0) console.error(`[teardown] end-session.sh for '${branch}' exited ${code}`);
  });
}

let heartbeatActive = false;

export function heartbeatRunning(): boolean {
  return heartbeatActive;
}

// Runs in its own try/catch so a failed master merge (state file included) never stops the claim step.
export async function runMasterMergeStep(
  masterMerge: WatcherConfig["masterMerge"],
  step: (deps: MasterMergeDeps) => Promise<void> = masterMergeOnce,
  logError: (msg: string) => void = console.error,
): Promise<void> {
  if (!masterMerge) return;
  try {
    await step(masterMerge.deps);
  } catch (err) {
    logError(`[master-merge] step failed: ${err}`);
  }
}

export function startWatcher(config: WatcherConfig): () => void {
  const log = (msg: string) => console.log(`[watcher] ${msg}`);

  // Deploy step: issues in "In Progress" → create a worktree + session. Reconciles
  // against live sessions/worktrees each tick (restart-safe), so it is given the
  // session/worktree listers rather than a startup baseline.
  const deployState = freshDeployState();
  deployState.trackers = loadTrackerState();
  const deployDeps: DeployDeps = {
    fetchIssues: async () =>
      dropRejected(
        filterByLabel(config.labelFilter, await fetchIssuesInState(config.apiKey, config.progressContext)),
        config.claim.rejectLabel,
      ),
    listSessions: listTmuxSessions,
    listWorktrees: listWorktreeDirs,
    launch: async (name, issue) => {
      await launchSession(name, () => releaseLaunch(deployState, issue.id, issue.identifier, log));
      const { key, label } = deriveKey({ branch: name });
      emitEvent({ kind: "task_started", key, label, title: titleFromBranch(name) });
    },
    reportTracker: (issue) => reportLinearTrackerRow(issue, { currentStatus, emitStatus }),
    saveTrackers: saveTrackerState,
    log,
  };

  // Review-icon poll: issues entering "In Review" → flag their session ready to
  // test (a tmux glyph). Fires once per issue via the seen-set, so a manual clear
  // of the glyph sticks.
  const reviewIconLog = (msg: string) => console.log(`[review] ${msg}`);
  const reviewIconState: WatchState = { seen: new Set(), initialized: false };
  const reviewIconDeps: WatcherDeps = {
    fetchIssues: async () =>
      filterByLabel(config.labelFilter, await fetchIssuesInState(config.apiKey, config.reviewContext)),
    launch: (_name, issue) =>
      markFeatureReady(issue, {
        listSessions: listTmuxSessions,
        listWorktrees: listWorktreeDirs,
        markReady: setFeatureReady,
        log: reviewIconLog,
      }),
    log: reviewIconLog,
  };

  // Review-notice poll: every entry into "In Review" mentions the creator. The
  // seen-set is pruned so a bounce out and back in notifies again. Codeless
  // spikes are swept first, every heartbeat, and skip the notice.
  const reviewNoticeLog = (msg: string) => console.log(`[review-notice] ${msg}`);
  const reviewNoticeState: WatchState = { seen: new Set(), initialized: false };
  const spikeSweepState = freshSpikeSweepState();
  const spikeLog = (msg: string) => console.log(`[spike] ${msg}`);
  const spikeDeps = (): SpikeSweepDeps => {
    const { cleanup } = config;
    let prs: Promise<Set<string>> | null = null;
    const prBranches = () => {
      prs ??= cleanup
        ? Promise.all([cleanup.listOpenPRs(), cleanup.listMergedPRs(), cleanup.listClosedUnmergedPRs()]).then(
            (lists) => new Set(lists.flat().map((p) => p.headRefName)),
          )
        : Promise.reject(new Error("cleanup step off, PR lists unavailable"));
      return prs;
    };
    return {
      isCodeless: (identifier) =>
        isCodelessSpike(identifier, { worktreeDirs: listWorktreeDirs, worktreesDir, prBranches, hasNoCode: worktreeHasNoCode }),
      hasFindings: async (id) => {
        const bodies = await fetchCommentBodiesBy(config.apiKey, id, config.spikeReviewContext.viewerId);
        return bodies.some(isFindingsComment);
      },
      upsertComment: (id, body) => upsertMarkedComment(config.apiKey, id, SPIKE_DONE_MARKER, body),
      moveToDone: async (identifier) => {
        await moveIssueToStateByName(config.apiKey, identifier, config.doneStateName);
      },
      markRow: (identifier, kind) => emitStatus({ kind, ...deriveKey({ identifier }) }),
      log: spikeLog,
    };
  };
  const reviewNoticeDeps: WatcherDeps = {
    fetchIssues: async () => {
      const issues = filterByLabel(config.labelFilter, await fetchIssuesInState(config.apiKey, config.reviewContext));
      const spikeIssues =
        config.spikeReviewContext.stateId === config.reviewContext.stateId
          ? issues
          : filterByLabel(config.labelFilter, await fetchIssuesInState(config.apiKey, config.spikeReviewContext));
      const spikes = await closeCodelessSpikes(spikeIssues, spikeSweepState, spikeDeps());
      const rest = issues.filter((i) => !spikes.has(i.id));
      pruneSeen(reviewNoticeState, rest);
      return rest;
    },
    launch: (_name, issue) =>
      notifyReview(issue as StateIssue, {
        comment: (id, body) => createComment(config.apiKey, id, body),
        log: reviewNoticeLog,
      }),
    log: reviewNoticeLog,
  };

  // Review step (gh-driven): each heartbeat, address comments on open PRs.
  // The stale-reap timers come back from disk so a restart mid-fix does not
  // restart a stuck fixer's 90-minute clock.
  const reviewState = freshReviewState();
  reviewState.fixSeenAt = loadFixSeenAt();
  reviewState.nudgedChecks = loadNudgedChecks();
  // Per-tick memo for flagState below; reset at the top of every heartbeat.
  let attentionSnapshot: ReturnType<typeof foldAttention> | null = null;
  const prReviewDeps: PrReviewDeps | null = config.prReview && {
    listOpenPRs: config.prReview.listFixableOpenPRs,
    unresolvedInfo: config.prReview.unresolvedInfo,
    mergeableInfo: config.prReview.mergeableInfo,
    checksInfo: config.prReview.checksInfo,
    blockedInfo: config.prReview.blockedInfo,
    blockReason: config.prReview.blockReason,
    prLifecycle: config.prReview.prLifecycle,
    holderNote: config.prReview.holderNote,
    markWaiting: (prNumber, branch, waitingOn, hold, waitNote) => {
      const { key, label } = prRowKey({ branch, pr: prNumber });
      const kind = hold === "overlap" ? "queue_held" : "blocked_waiting";
      emitStatus({ kind, key, label, title: titleFromBranch(branch), pr: prNumber, waitingOn, waitNote });
    },
    requeue: (prNumber) => config.prReview!.requeue(prNumber),
    mode: readMode,
    humanChangesRequested: config.prReview.humanChangesRequested,
    missingRequiredChecks: config.prReview.missingRequiredChecks,
    nudgeChecks: config.prReview.nudgeChecks,
    missingChecksNudgeMs: config.prReview.missingChecksNudgeMs,
    // Every hook here keys by prRowKey, never the bare branch: a PR whose branch
    // has no ticket slug must land on the same pr:<n> row the readiness and
    // merge steps write, or its fix status strands on a row nothing closes.
    // The PR's attention state, keyed the same way the board keys its rows, so
    // supervised gating and the manual `f` toggle agree on what "flagged" means.
    // Folded once per heartbeat (reset below): a raise for one PR cannot change
    // another key's state, so the snapshot stays valid across the tick's PRs.
    flagState: (prNumber, branch) => {
      attentionSnapshot ??= foldAttention(readEvents());
      const a = attentionSnapshot.get(prRowKey({ branch, pr: prNumber }).key);
      return { flagged: (a?.reasons.size ?? 0) > 0, clearedAt: a?.clearedAt ?? null };
    },
    raiseFlag: (prNumber, branch, reason, signalTs) => {
      const { key, label } = prRowKey({ branch, pr: prNumber });
      emitFlagged({ key, label, title: titleFromBranch(branch), pr: prNumber, reason, signalTs });
    },
    inFlightFixKinds,
    reapFix,
    settleFixStatus: (prNumber, branch) => {
      const { key, label } = prRowKey({ branch, pr: prNumber });
      if (isFixerStatus(currentStatus(key))) emitStatus({ kind: "fix_ended", key, label, pr: prNumber });
      unlockFromFixer(branch);
    },
    restoreFixStatus: (prNumber, branch, kind) => {
      const { key, label } = prRowKey({ branch, pr: prNumber });
      if (currentStatus(key) === statusFor("fix_ended")?.status) {
        emitStatus({ kind: fixStartKind(kind), key, label, title: titleFromBranch(branch), pr: prNumber });
      }
    },
    blockedPaneActivity: (prNumber, branch) =>
      readPaneActivity(blockedSessionName(prNumber), sanitizeBranchToSession(branch)),
    blockedSettleMs: 2 * 60 * 1000,
    blockedStuckMs: stuckIdleMs(process.env.STUCK_IDLE_MINUTES),
    now: Date.now,
    reapStaleMs: config.reapStaleMs,
    pendingSpawnMaxMs: 2 * config.heartbeatIntervalMinutes * 60 * 1000,
    spawnFix: (name, branch, prNumber) => {
      assertCredentialsOk();
      const { key, label } = prRowKey({ branch, pr: prNumber });
      emitEvent({ kind: "review_started", key, label, title: titleFromBranch(branch), pr: prNumber });
      lockForFixer(branch, "fix", prNumber);
      spawnFixSession(name, branch);
    },
    spawnCiFix: (name, branch, prNumber) => {
      assertCredentialsOk();
      const { key, label } = prRowKey({ branch, pr: prNumber });
      emitEvent({ kind: "ci_fix_started", key, label, title: titleFromBranch(branch), pr: prNumber });
      lockForFixer(branch, "ci", prNumber);
      spawnFixSession(name, branch);
    },
    spawnConflictFix: (name, branch, prNumber) => {
      assertCredentialsOk();
      const { key, label } = prRowKey({ branch, pr: prNumber });
      emitEvent({ kind: "conflict_fix_started", key, label, title: titleFromBranch(branch), pr: prNumber });
      lockForFixer(branch, "conflict", prNumber);
      spawnFixSession(name, branch);
    },
    spawnBlockedFix: (name, branch, prNumber) => {
      assertCredentialsOk();
      const { key, label } = prRowKey({ branch, pr: prNumber });
      emitEvent({ kind: "blocked_fix_started", key, label, title: titleFromBranch(branch), pr: prNumber });
      lockForFixer(branch, "blocked", prNumber);
      spawnFixSession(name, branch);
    },
    log: reviewIconLog,
  };

  // Cleanup step (gh-driven): each heartbeat, tear down the worktree + session of
  // every merged PR whose branch still has a worktree.
  const cleanupLog = (msg: string) => console.log(`[cleanup] ${msg}`);
  const { cleanup } = config;
  const cleanupDeps: CleanupDeps | null = cleanup && {
    listWorktrees: () => listGitWorktrees(cleanup.codebasePath),
    listMergedPRs: cleanup.listMergedPRs,
    listClosedUnmergedPRs: cleanup.listClosedUnmergedPRs,
    listOpenPRs: cleanup.listOpenPRs,
    issueState: cleanup.issueState,
    clearedStates: cleanup.clearedStates,
    hasNoUnpushedWork: worktreeFullyPushed,
    worktreesDir,
    teardown: (branch) => {
      const { key, label } = deriveKey({ branch });
      emitStatus({ kind: "merged", key, label, title: titleFromBranch(branch) });
      runEndSession(branch, "cleanup (merged/closed PR or done ticket)");
    },
    // Every tick, transition any board row still shown as active to merged once its
    // PR has merged, even with no worktree left for teardown to emit against (the
    // worktree was reaped, or cleaned up out of band). Scoped to keys already on the
    // board so a backlog of old merges never spawns fresh rows. A ticket's
    // follow-up or stacked PR shares its row key, so a key is only marked merged
    // once no open PR maps to it.
    reconcileMerged: (merged, open) => {
      const events = readEvents();
      const active = new Set(
        reduceRows(events, Date.now())
          .filter((r) => !r.terminal)
          .map((r) => r.key),
      );
      for (const k of mergedRowKeys(merged, open)) {
        if (!active.has(k.key)) continue;
        // A unit that is its own ticket has a merged PR the whole time QA runs,
        // so without this the row flips between `merged` and its qa status every
        // tick. The QA step owns the row until it posts or fails.
        if (currentStatus(k.key, events)?.startsWith("qa")) continue;
        emitStatus({ kind: "merged", key: k.key, label: k.label });
      }
    },
    reportHeldMerged: (branches) => setHeldMergedKeys(new Set(branches.map((b) => deriveKey({ branch: b }).key))),
    listSessions: listTmuxSessions,
    killSession: killTmuxSession,
    log: cleanupLog,
  };

  // Reattach step: re-couple a session-less worktree to a fresh session on the
  // existing worktree (resuming its prior conversation) instead of reaping it, so a
  // session that died while its PR is still open comes back with its work intact.
  // Shares the cleanup step's codebase handle and merged/closed PR sources (a
  // resolved worktree is cleanup's to tear down) and is gated on it. Runs AFTER
  // cleanup in the heartbeat — see the heartbeat below.
  const reattachLog = (msg: string) => console.log(`[reattach] ${msg}`);
  const sweepDeps: OrphanSweepDeps | null = cleanup && {
    listWorktrees: () => listGitWorktrees(cleanup.codebasePath),
    listSessions: listTmuxSessions,
    worktreesDir,
    resolvedBranches: async () => {
      const [merged, closed] = await Promise.all([
        cleanup.listMergedPRs(),
        cleanup.listClosedUnmergedPRs(),
      ]);
      return new Set([...merged, ...closed].map((p) => p.headRefName));
    },
    hasSessionFor: hasSessionForWorktree,
    isLaunching: (path) => launchMarkerActive(path, LAUNCH_MARKER_TTL_MS),
    ageMs: worktreeAgeMs,
    minAgeMs: config.heartbeatIntervalMinutes * 60 * 1000,
    reattach: reattachSession,
    log: reattachLog,
  };

  // Advance step (gh-driven): each heartbeat, judge merged PRs' issues against
  // their AC tracker and spawn a continuation while criteria remain open.
  const advanceLog = (msg: string) => console.log(`[advance] ${msg}`);
  const advanceState = freshAdvanceState();
  const advanceDeps: AdvanceDeps | null = config.advance && {
    ...config.advance,
    spawnContinuation: (issueNumber, round) => {
      const { key, label } = deriveKey({ branch: `eng-${issueNumber}` });
      emitEvent({ kind: "task_started", key, label });
      spawnContinuationSession(issueNumber, round);
    },
    markReady: (identifier: string) => {
      const match = findExistingSession(identifier, listTmuxSessions(), listWorktreeDirs());
      if (match) setFeatureReady(match);
    },
    log: advanceLog,
  };

  const mergedSyncDeps: MergedSyncDeps | null = config.mergedSync && {
    ...config.mergedSync,
    listReviewIssues: async () =>
      filterByLabel(config.labelFilter, await fetchIssuesInState(config.apiKey, config.reviewContext)),
    moveToMerged: async (identifier) => {
      await moveIssueToStateByName(config.apiKey, identifier, config.mergedSync!.mergedStateName);
    },
    now: Date.now,
    log: (msg) => console.log(msg),
  };

  const qaLog = (msg: string) => console.log(`[qa] ${msg}`);
  const qaState = config.qa ? loadQaState() : freshQaState();
  const qaDeps: QaDeps | null = config.qa && {
    ...config.qa,
    hasSession: tmuxHasSession,
    kill: killTmuxSession,
    spawn: (unit, children, nonprodUrl) => spawnQaSession(unit.identifier, nonprodUrl, children, unit.prs),
    liveQaSessions: () => listTmuxSessions().filter((n) => QA_SESSION_RE.test(n)).length,
    now: Date.now,
    emit: (kind, identifier) => {
      const { key, label } = deriveKey({ identifier });
      emitStatus({ kind, key, label });
    },
    log: qaLog,
  };

  // Ready step (gh-driven): each heartbeat, add the ready-to-merge label to clean
  // open PRs (autonomous mode only; never removed here, and at most once per PR
  // via the latch in readyState, so a removed label stays removed). Independent
  // of the fixers, which keep running on every open PR, so a labeled PR that
  // regresses is still fixed and simply keeps its label while the fixers work.
  const readyLog = (msg: string) => console.log(`[ready] ${msg}`);
  const readyState = freshReadyState();
  // Rebuilt from scratch by listOpenPRs each tick, before addLabel runs (see
  // readyOnce), so the wraps below can key events by branch like every
  // other step instead of by PR number, letting them unify with the ticket's
  // row. Cleared each tick so closed/merged PRs do not accumulate forever.
  const prBranchByNumber = new Map<number, string>();
  // The PR's EXTRA_REPOS slug, so the row's TUI actions address the right repo.
  const prRepoByNumber = new Map<number, string>();
  // The PR's title, sent as prTitle so the board shows it (see YimbotEvent.prTitle).
  const prTitleByNumber = new Map<number, string>();
  const keyForPr = (n: number) => {
    const branch = prBranchByNumber.get(n);
    const repo = prRepoByNumber.get(n);
    const k = branch ? prRowKey({ branch, pr: n, repo }) : deriveKey({ pr: n });
    return { ...k, repo, prTitle: prTitleByNumber.get(n) };
  };
  // Loaded before the ready step, which holds a pinged PR until its owner confirms.
  // No state file yet means the step's first run: PRs already open are exempt.
  let ownerRollout = !existsSync(ownerConfirmStatePath());
  const ownerState = loadOwnerConfirmState();
  const readyDeps: PrReadyDeps | null = config.ready && {
    ...config.ready,
    listOpenPRs: async () => {
      const prs = await config.ready!.listOpenPRs();
      prBranchByNumber.clear();
      prRepoByNumber.clear();
      prTitleByNumber.clear();
      for (const pr of prs) {
        prBranchByNumber.set(pr.number, pr.headRefName);
        if (pr.repo) prRepoByNumber.set(pr.number, pr.repo);
        if (pr.title) prTitleByNumber.set(pr.number, pr.title);
      }
      return prs;
    },
    // Board emission is owned by onVerdict below (fires whether or not a label
    // write happens), so a PR that is ready but already carries the label still
    // shows ready-to-merge, and a queued PR held with the label reconciles off a
    // stale fix status. The label writers stay pure GitHub side effects. A ready
    // draft says "draft pr" instead: it cannot merge until a human marks it
    // ready for review.
    onVerdict: (n: number, verdict, hasLabel, isDraft, reason, manual, approved, changesRequested, awaitingOwner) => {
      const k = keyForPr(n);
      if (!boardReadyToMerge(verdict, hasLabel)) {
        const status = currentStatus(k.key);
        // An extra-repo PR's row exists only through its own events (no
        // session ever emitted task_started for it), so a PR that is not yet
        // ready still needs a row to sit in the review pane.
        if (k.repo && status === undefined) {
          emitStatus({ kind: "task_started", key: k.key, label: k.label, pr: n, repo: k.repo, prTitle: k.prTitle });
        }
        // A row still claiming readiness, or one whose fixer has finished, names
        // the failure after a hard failure. A live fixer's own status ("fixing
        // CI", "addressing review") is already the truth and is left alone.
        if (verdict === "regressed" && reason && yieldsToVerdict(status)) {
          const kind = reason === "ci" ? "ci_failing" : "review_unresolved";
          emitStatus({ kind, key: k.key, label: k.label, pr: n, repo: k.repo, prTitle: k.prTitle });
        }
        return;
      }
      // A PR the overlap gate is holding keeps its "waiting on queue" row until the label goes on.
      if (!hasLabel && currentStatus(k.key) === statusFor("queue_held")?.status) return;
      const kind = boardReadyKind(isDraft, hasLabel, readMode(), manual, approved, changesRequested, awaitingOwner);
      // The owner step's reap status outlives this tick's awaiting-owner verdict.
      const shown = kind === "awaiting_owner" && isReaped(ownerState, n) ? "env_reaped" : kind;
      emitStatus({ kind: shown, key: k.key, label: k.label, pr: n, repo: k.repo, prTitle: k.prTitle });
    },
    // Where the row sits, reported separately from its status so a queued PR
    // stays in the merge pane while its status walks through a CI fix or a
    // review round. Deduped by emitSection, so this is a no-op most heartbeats.
    onSection: (n: number, section) => {
      const k = keyForPr(n);
      emitSection({ kind: sectionKind(section), key: k.key, label: k.label, pr: n, repo: k.repo, prTitle: k.prTitle });
    },
    // A queue-blocked PR stops reading as ready-to-merge. Left alone once the
    // blocked fixer has claimed the row ("unblocking"), so this never stomps a
    // fix in flight; the label coming off hands the row back to onVerdict.
    onBlocked: (n: number) => {
      const k = keyForPr(n);
      const status = currentStatus(k.key);
      if (status === statusFor("blocked_fix_started")?.status || status === statusFor("blocked_waiting")?.status) return;
      emitStatus({ kind: "merge_blocked", key: k.key, label: k.label, pr: n, repo: k.repo, prTitle: k.prTitle });
    },
    onHeld: (n: number, holder: number) => {
      const k = keyForPr(n);
      emitStatus({ kind: "queue_held", key: k.key, label: k.label, pr: n, repo: k.repo, prTitle: k.prTitle, waitingOn: [holder], waitNote: config.prReview?.holderNote?.(holder) });
    },
    addLabel: (n: number, label: string) => config.ready!.addLabel(n, label),
    // The owner step tracks home-repo PRs only; an extra-repo PR can share a number.
    awaitingOwner: config.ownerConfirm
      ? (n, labels) => !prRepoByNumber.has(n) && hasOwnerPing(ownerState, n) && !labels.includes(OWNER_CONFIRM_LABEL)
      : undefined,
    mode: readMode,
    now: () => Date.now(),
    log: readyLog,
  };

  const previewState = freshPreviewState();
  const previewDeps: PreviewDeps | null = config.preview && {
    ...config.preview,
    log: (msg) => console.log(`[preview] ${msg}`),
  };

  const ownerLog = (msg: string) => console.log(`[owner-confirm] ${msg}`);
  const { ownerConfirm } = config;
  // An owner reply is untrusted text: classify it with no tools, from an empty
  // dir, so no CLAUDE.md or project memory rides along.
  const classifyOwnerReply = ownerConfirm
    ? runHeadless(envOr("IMPL_MODEL", "sonnet"), mkdtempSync(join(tmpdir(), "yimbot-owner-reply-")), undefined, undefined, withoutApiKey(), {
        restricted: true,
      })
    : null;
  const ownerDeps: OwnerConfirmDeps | null = ownerConfirm && classifyOwnerReply && prReviewDeps && {
    ...ownerConfirm,
    fetchThread: (identifier, n) => fetchOwnerThread(config.apiKey, identifier, n),
    postComment: (issueId, body, parentId) => createComment(config.apiKey, issueId, body, fetch, parentId),
    moveToReview: async (identifier) => {
      await moveIssueToStateByName(config.apiKey, identifier, ownerConfirm.reviewStateName);
    },
    classify: async (reply) => {
      try {
        return parseOwnerReplyVerdict(await classifyOwnerReply(buildOwnerReplyPrompt(reply)));
      } catch (err) {
        ownerLog(`classifier failed: ${err}`);
        return null;
      }
    },
    // The review step runs first in the tick, and a fixer it just spawned is
    // not visible in tmux yet, so its pending latch counts as in flight.
    inFlightFixKinds: (n, branch) => {
      const kinds = inFlightFixKinds(n, branch);
      const pending = reviewState.pendingSpawn.get(n);
      if (pending && Date.now() - pending.at < prReviewDeps.pendingSpawnMaxMs) kinds.push(pending.kind);
      return kinds;
    },
    flagged: (n, branch) => {
      attentionSnapshot ??= foldAttention(readEvents());
      const reasons = attentionSnapshot.get(prRowKey({ branch, pr: n }).key)?.reasons ?? new Set<string>();
      return holdsOwnerFix(readMode(), reasons);
    },
    // Drops the tick's attention memo so `flagged` sees this raise right away.
    raiseFlag: (n, branch, reason, signalTs) => {
      prReviewDeps.raiseFlag(n, branch, reason, signalTs);
      attentionSnapshot = null;
    },
    clearFlag: (n, branch, reason) => {
      attentionSnapshot ??= foldAttention(readEvents());
      const { key, label } = prRowKey({ branch, pr: n });
      if (!attentionSnapshot.get(key)?.reasons.has(reason)) return;
      emitEvent({ kind: "unflagged", key, label, reason });
      attentionSnapshot = null;
    },
    spawnOwnerFix: (n, branch) => {
      assertCredentialsOk();
      const { key, label } = prRowKey({ branch, pr: n });
      emitEvent({ kind: "owner_fix_started", key, label, title: titleFromBranch(branch), pr: n });
      lockForFixer(branch, "owner", n);
      spawnFixSession(ownerFixSessionName(n), branch);
      reviewState.pendingSpawn.set(n, { kind: "owner", at: Date.now() });
    },
    emit: (n, branch, kind) => {
      const { key, label } = prRowKey({ branch, pr: n });
      emitStatus({ kind, key, label, title: titleFromBranch(branch), pr: n });
    },
    save: () => saveOwnerConfirmState(ownerState),
    now: Date.now,
    log: ownerLog,
  };

  const refineLog = (msg: string) => console.log(`[refine] ${msg}`);
  const refineState = freshRefineState();
  const { refine } = config;
  const refineEnabled = () => readRefineEnabled(refine.autoRefineDefault);
  const refineDeps: RefineDeps = {
    autoRefine: refineEnabled,
    maxRefining: refine.maxRefining,
    labelFilter: refine.labelFilter,
    fetchUnestimated: () =>
      fetchUnestimatedIssues(config.apiKey, config.progressContext.teamId, refine.assigneeIds),
    fetchEstimate: (identifier) => fetchIssueEstimate(config.apiKey, identifier),
    hasSession: tmuxHasSession,
    listSessions: listTmuxSessions,
    spawn: (identifier, title) => {
      const { key, label } = deriveKey({ identifier });
      emitEvent({ kind: "refine_started", key, label, title });
      spawnRefineSession(identifier);
    },
    kill: killTmuxSession,
    markRefined: (identifier, title) => {
      const { key, label } = deriveKey({ identifier });
      emitStatus({ kind: "refined", key, label, title });
    },
    now: Date.now,
    reapStaleMs: config.reapStaleMs,
    log: refineLog,
  };

  const selfImproveState = freshSelfImproveState();
  const { selfImprove } = config;
  const selfImproveKey = (job: SelfImproveJob) => `self-improve:${job.id}`;
  const selfImproveDeps: SelfImproveDeps | null = selfImprove
    ? {
        enabled: () => true,
        jobEnabled: selfImprove.jobEnabled,
        jobs: SELF_IMPROVE_JOBS,
        hourOverride: selfImprove.hour,
        diskHeld: () => config.diskLow?.() ?? false,
        now: () => new Date(),
        loadState: loadSelfImproveState,
        saveState: saveSelfImproveState,
        hasSession: tmuxHasSession,
        listSessions: listTmuxSessions,
        branchFor: (job, now) => selfImproveBranch(job.id, now),
        existingBranch: (job) => existingSelfImproveBranch(selfImprove.repoRoot, job.id),
        prForBranch: selfImprove.prForBranch,
        openSelfImprovePrs: selfImprove.openSelfImprovePrs,
        spawn: (job, branch) => spawnSelfImproveSession(job.id, branch),
        kill: killTmuxSession,
        removeWorktree: (branch, deleteBranch) => removeSelfImproveWorktree(selfImprove.repoRoot, branch, deleteBranch),
        markStarted: (job) =>
          emitEvent({ kind: "self_improve_started", key: selfImproveKey(job), label: job.label, title: job.label }),
        markDone: (job, pr) => emitStatus(selfImproveDoneEvent(job, pr)),
        reapStaleMs: selfImprove.reapStaleMs,
        log: (msg) => console.log(`[self-improve] ${msg}`),
      }
    : null;

  // Claim step: on each heartbeat, while below the WIP cap, move the top
  // current-cycle Todo into "In Progress" so the deploy step launches it.
  const claimLog = (msg: string) => console.log(`[claim] ${msg}`);
  const claimState = freshClaimState();
  const { claim } = config;
  const viewerId = config.progressContext.viewerId;
  const fetchMergedIdentifiers = config.blocked
    ? async () => mergedIdentifierSet(await config.blocked!.listMergedPRs())
    : undefined;
  const dependencyScanDeps: DependencyScanDeps | null = config.dependencyScan && {
    fetchMarker: (issueId) => fetchMarkedCommentBody(config.apiKey, issueId, DEPENDENCY_COMMENT_MARKER),
    scan: config.dependencyScan.scan,
    resolveId: async (identifier) => (await fetchIssueByIdentifier(config.apiKey, identifier)).id,
    createRelation: (blockerId, blockedId) => createBlocksRelation(config.apiKey, blockerId, blockedId),
    writeMarker: (issueId, body) =>
      upsertMarkedComment(config.apiKey, issueId, DEPENDENCY_COMMENT_MARKER, body),
  };
  const claimDeps: ClaimDeps = {
    autoClaim: claim.autoClaim,
    riskLabels: claim.riskLabels,
    rejectLabel: claim.rejectLabel,
    afterReleaseLabel: claim.afterReleaseLabel,
    doneStateName: config.doneStateName,
    labelFilter: claim.labelFilter,
    requireEstimate: refineEnabled,
    maxEstimate: claim.maxEstimate,
    maxInProgress: claim.maxInProgress,
    claimsPerHeartbeat: claim.claimsPerHeartbeat,
    countInProgress: () =>
      countAssignedInState(
        config.apiKey,
        viewerId,
        claim.progressStateName,
        claim.labelFilter,
        fetch,
        claim.rejectLabel,
      ),
    fetchCycleTodos: () => fetchCycleTodoIssues(config.apiKey, claim.todoContext),
    fetchMergedIdentifiers,
    clearedStates: config.clearedStates,
    isLinearTracker: (identifier) => deployState.trackers.has(identifier),
    moveToInProgress: async (issue) => {
      await moveIssueToState(config.apiKey, issue.id, config.progressContext.stateId);
      const { key, label } = deriveKey({ identifier: issue.identifier });
      emitEvent({ kind: "task_started", key, label, title: issue.title });
      if (config.advance) {
        try {
          const detail = await fetchIssueByIdentifier(config.apiKey, issue.identifier);
          // Seed once: a re-claim must not clobber a tracker that already has
          // satisfied/skipped ACs, so no-op when one is present.
          const existing = await fetchMarkedCommentBody(config.apiKey, detail.id, AC_COMMENT_MARKER);
          if (existing) return;
          const acs = parseAcceptanceCriteria(detail.description);
          if (acs.length > 0) {
            await upsertMarkedComment(config.apiKey, detail.id, AC_COMMENT_MARKER, renderAcComment(acs));
          }
        } catch (err) {
          claimLog(`AC seed failed for ${issue.identifier}: ${err}`);
        }
      }
    },
    credentialsBlocked: currentCredentialBlock,
    dependencyScan: dependencyScanDeps,
    flagArchivePrecheck: claim.flagArchivePrecheck,
    log: claimLog,
  };

  // Reconcile step: on each heartbeat, move any In-Progress ticket whose blocker
  // has no merged PR back to Todo and clear the deploy latch, so it is out of the
  // In-Progress set before deploy runs and a later re-claim relaunches it once
  // unblocked. It never tears the worktree/session down — a worktree lives until
  // its PR resolves.
  const reconcileLog = (msg: string) => console.log(`[reconcile] ${msg}`);
  const reconcileDeps: ReconcileDeps | null = config.blocked && {
    fetchInProgress: async () =>
      filterByLabel(
        config.labelFilter,
        await fetchInProgressIssuesWithBlockers(config.apiKey, config.progressContext),
      ),
    fetchMergedIdentifiers: async () => mergedIdentifierSet(await config.blocked!.listMergedPRs()),
    clearedStates: config.clearedStates,
    afterReleaseLabel: config.claim.afterReleaseLabel,
    doneStateName: config.doneStateName,
    moveToTodo: (issueId) => moveIssueToState(config.apiKey, issueId, config.claim.todoContext.stateId),
    unlatchDeploy: (issueId) => void deployState.launched.delete(issueId),
    log: reconcileLog,
  };

  // Nudge step: in autonomous mode, answer needs_input raises by prompting the
  // stuck session to resolve the block itself (capped; then flagged "stuck").
  const nudgeState = freshNudgeState();
  const nudgeDeps: NudgeDeps = {
    mode: readMode,
    events: readEvents,
    send: sendNudge,
    raiseFlag: (key, label, reason) => emitFlagged({ key, label, reason }),
    log: (msg) => console.log(`[nudge] ${msg}`),
    maxNudges: 3,
  };

  // Stale-raise step: drop a hook-raised reason whose Claude pane is gone
  // (reaped or killed), so a dead session cannot hold a row flagged forever.
  // Runs before the nudge so the nudge never chases a pane this step just wrote
  // off.
  const staleRaiseDeps: StaleRaiseDeps = {
    events: readEvents,
    livePanes: listTmuxPaneIds,
    clear: (key, label, reason) => emitEvent({ kind: "unflagged", key, label, reason }),
    log: (msg) => console.log(`[stale] ${msg}`),
  };

  const diskLow = config.diskLow ?? (() => false);

  // Stuck-session step: a working row whose Claude is gone or silent shows as
  // stuck, and an exited Claude in a surviving pane is resumed in place. In
  // autonomous mode an idle live Claude is prompted to carry on (held while the
  // disk is low, where a retry would just hit ENOSPC again).
  const stuckState = freshStuckState();
  const stuckDeps: StuckDeps = {
    events: readEvents,
    rows: () => reduceRows(readEvents(), Date.now()),
    panes: listTmuxPaneInfo,
    hasSessionFor: (key) => hasSessionForWorktree(key.toLowerCase(), listTmuxSessions()),
    ownsSession: (session, key) => {
      const m = WORKTREE_IDENTIFIER_RE.exec(key.toLowerCase());
      return m !== null && findExistingSession(m[0], [session], []) !== null;
    },
    now: Date.now,
    idleMs: stuckIdleMs(process.env.STUCK_IDLE_MINUTES),
    lastWriteMs: transcriptLastWriteMs,
    emit: (e) => emitEvent(e),
    resume: resumeClaudeInPane,
    canNudge: () => readMode() === "autonomous" && !diskLow(),
    nudge: (pane, prompt) => {
      try {
        return sendNudge(pane, prompt, { interrupt: false });
      } catch {
        return false;
      }
    },
    log: (msg) => console.log(`[stuck] ${msg}`),
  };

  let running = false;
  const heartbeat = async () => {
    if (running) return;
    running = true;
    heartbeatActive = true;
    attentionSnapshot = null;
    try {
      await refreshCredentialGate().catch((err) => console.error(`[credentials] preflight failed: ${err}`));
      clearDeadRaises(staleRaiseDeps);
      detectStuckSessions(stuckState, stuckDeps);
      nudgeOnce(nudgeState, nudgeDeps);
      if (reconcileDeps) await reconcileBlockedInProgress(reconcileDeps);
      // A low disk holds new ticket sessions: each new worktree adds a checkout,
      // dependencies and builds, and would hit ENOSPC on its first command.
      // Deploy catches up once space is back (its latch only sets on launch).
      if (diskLow()) console.log("[watcher] disk low: holding deploy and claim");
      else await deployOnce(deployState, deployDeps);
      await pollOnce(reviewIconState, reviewIconDeps);
      await pollOnce(reviewNoticeState, reviewNoticeDeps);
      if (prReviewDeps) {
        await reviewOnce(reviewState, prReviewDeps);
        saveFixSeenAt(reviewState.fixSeenAt);
        saveNudgedChecks(reviewState.nudgedChecks);
      }
      if (cleanupDeps) await cleanupOnce(cleanupDeps);
      // The reattach step MUST run after cleanup: cleanup tears down resolved
      // (merged/closed) worktrees, and reattach re-couples the rest. Running it
      // last means its own merged/closed fetch sees any PR that resolved this tick
      // and skips that worktree, so reattach never spawns a session on a worktree
      // cleanup is concurrently tearing down. (deploy adopts a re-coupled worktree
      // on the next tick regardless of order — it matches on the worktree dir,
      // which reattach reuses rather than creates.)
      if (sweepDeps) await sweepOrphanWorktrees(sweepDeps);
      if (mergedSyncDeps) await mergedSyncOnce(mergedSyncDeps);
      if (advanceDeps) await advanceOnce(advanceState, advanceDeps);
      if (qaDeps) {
        await qaOnce(qaState, qaDeps);
        saveQaState(qaState);
      }
      if (readyDeps) await readyOnce(readyState, readyDeps);
      if (previewDeps) await previewOnce(previewState, previewDeps);
      if (ownerDeps) {
        ownerRollout = await runOwnerConfirm(ownerState, ownerDeps, ownerRollout, () => saveOwnerConfirmState(ownerState));
      }
      // Refine runs right before claim so an estimate that lands this tick is
      // visible to the claim query on the next one, never mid-selection.
      await refineOnce(refineState, refineDeps);
      if (selfImproveDeps) {
        try {
          await selfImproveOnce(selfImproveState, selfImproveDeps);
        } catch (err) {
          console.error(`[self-improve] step failed: ${err}`);
        }
      }
      await runMasterMergeStep(config.masterMerge);
      // The claim step MUST run last: the deploy poll fetches first, so a ticket
      // the claim step moves to In Progress this tick is launched on the NEXT
      // tick (not double-launched now), and the higher In-Progress count keeps
      // the WIP cap accounting correct.
      if (!diskLow()) await claimOnce(claimState, claimDeps);
    } finally {
      running = false;
      heartbeatActive = false;
    }
  };

  const safeHeartbeat = () =>
    void heartbeat().catch((err) => console.error(`[watcher] heartbeat crashed: ${err}`));

  safeHeartbeat();
  const timer = setInterval(safeHeartbeat, config.heartbeatIntervalMinutes * 60 * 1000);
  return () => clearInterval(timer);
}
