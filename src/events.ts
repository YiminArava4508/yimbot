import { EventEmitter } from "node:events";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { envOr } from "./env.ts";
import type { MergedPR, OpenPR } from "./gh.ts";
import type { FixKind } from "./pr-review.ts";

export type EventKind =
  | "task_started"
  | "review_started"
  | "ci_fix_started"
  | "conflict_fix_started"
  | "blocked_fix_started"
  | "owner_fix_started"
  | "awaiting_owner"
  | "env_reaped"
  | "needs_credential"
  | "blocked_waiting"
  | "queue_held"
  | "fix_ended"
  | "merge_blocked"
  | "ci_failing"
  | "review_unresolved"
  | "ready_to_merge"
  | "draft_pr"
  | "ready_unqueued"
  | "ready_manual"
  | "needs_approval"
  | "changes_requested"
  | "ready_regressed"
  | "awaiting_slices"
  | "tracking"
  | "merged"
  | "flagged"
  | "unflagged"
  | "needs_input"
  | "input_received"
  // Stop hook: Claude finished a turn and is back at its prompt. Only the stuck
  // detector reads it; it is not a status or an attention signal.
  | "turn_ended"
  | "session_ended"
  | "session_stuck"
  | "session_resumed"
  | "needs_decision"
  | "review_findings"
  | "refine_started"
  | "refined"
  | "self_improve_started"
  | "self_improve_done"
  | "master_merged"
  | "master_review_findings"
  | "qa_waiting"
  | "qa_awaiting_deploy"
  | "qa_started"
  | "qa_posted"
  | "qa_failed"
  | "spike_awaiting_approval"
  | "spike_closed"
  | "section_tasks"
  | "section_review"
  | "section_merge";

export type YimbotEvent = {
  ts: number;
  kind: EventKind;
  key: string;
  label: string;
  title?: string;
  // The PR's own title, carried on events from the PR poller. Wins over
  // `title` on the board: a session's title is only its branch slug, cut off
  // at the branch name's length, and a PR no session ever ran on (the second
  // half of a split) has no other source of one.
  prTitle?: string;
  pr?: number;
  // owner/name when `pr` lives in one of EXTRA_REPOS; absent for the codebase
  // repo. The TUI's gh calls for the row route through it.
  repo?: string;
  // Why a raise event (needs_input/flagged) raised the flag: input,
  // changes-requested, human-comment, stuck, decision, findings, or manual.
  // Absent on events from older builds; the fold defaults those by kind.
  reason?: string;
  // The tmux pane the emitting hook ran in. Every hook-emitted event carries
  // it; the autonomous-mode nudge uses it to target the exact stuck Claude, and
  // the stale-raise step to notice that Claude is gone.
  pane?: string;
  // turn_ended: the session's Claude transcript (.jsonl), whose writes, and its
  // subagents', show the session is still working after its turn ended.
  transcript?: string;
  // The queued PRs a blocked_waiting row is waiting on to land.
  waitingOn?: number[];
  // Why the holder itself is stuck, e.g. "needs approval"; shown on the wait text.
  waitNote?: string;
};

const TICKET = /^(eng|sc)-(\d+)/i;

export function deriveKey(opts: { identifier?: string; branch?: string; pr?: number }): {
  key: string;
  label: string;
} {
  if (opts.identifier) {
    const key = opts.identifier.toUpperCase();
    return { key, label: key };
  }
  if (opts.branch) {
    const m = TICKET.exec(opts.branch);
    if (m) {
      const key = `${m[1].toUpperCase()}-${m[2]}`;
      return { key, label: key };
    }
  }
  if (opts.pr != null) return { key: `pr:${opts.pr}`, label: `PR #${opts.pr}` };
  const key = opts.branch ?? "unknown";
  return { key, label: key };
}

// Whether a row key is the pr:<n> fallback, i.e. the branch carried no ticket slug.
// An extra-repo row's key keeps the prefix (pr:<n>@owner/repo).
export function isPrKey(key: string): boolean {
  return key.startsWith("pr:");
}

// The board row a PR belongs to. A codebase-repo PR folds into its ticket's
// row; a PR in an EXTRA_REPOS repo gets a row of its own, keyed by ticket and
// repo but labeled like the ticket, so a ticket spanning repos shows one row
// per PR instead of one row flipping between them.
export function prRowKey(opts: { branch: string; pr: number; repo?: string }): { key: string; label: string } {
  const base = deriveKey({ branch: opts.branch, pr: opts.pr });
  if (!opts.repo) return base;
  return { key: `${base.key}@${opts.repo}`, label: base.label };
}

// The ticket (or pr:<n>) key behind a row key: an extra-repo row's key minus
// its repo suffix. Worktrees and sessions are keyed by ticket, so every lookup
// from a row to its session goes through this.
export function ticketKeyOf(key: string): string {
  const at = key.indexOf("@");
  return at === -1 ? key : key.slice(0, at);
}

// Events from builds before prRowKey keyed an extra-repo PR by ticket alone,
// with the repo only in `repo`. Fold them onto the row they would get today,
// so a replayed events log neither duplicates the row nor leaks the PR onto
// the ticket row.
export function rowKeyOf(e: YimbotEvent): string {
  if (e.repo && !e.key.includes("@")) return `${e.key}@${e.repo}`;
  return e.key;
}

// The board rows to mark merged: every merged PR's row that no open PR still
// maps to. Rows are per ticket per repo, so a codebase PR waits on the
// ticket's other codebase PRs and an extra-repo PR on the ticket's other PRs
// in that repo; the worktree teardown, not the row, waits across repos.
export function mergedRowKeys(merged: MergedPR[], open: OpenPR[]): { key: string; label: string }[] {
  const openKeys = new Set(open.map((o) => prRowKey({ branch: o.headRefName, pr: o.number, repo: o.repo }).key));
  const out: { key: string; label: string }[] = [];
  const seen = new Set<string>();
  for (const p of merged) {
    const k = prRowKey({ branch: p.headRefName, pr: p.number, repo: p.repo });
    if (openKeys.has(k.key) || seen.has(k.key)) continue;
    seen.add(k.key);
    out.push(k);
  }
  return out;
}

export function titleFromBranch(branch: string): string {
  return branch
    .replace(TICKET, "")
    .replace(/[^a-z0-9]+/gi, " ")
    .trim();
}

// flagged/unflagged/needs_input/input_received and the section_* kinds have no
// entry: they are attention-timeline and board-placement signals folded
// separately in reduceRows, not a status. statusFor returns undefined for them.
const STATUS: Partial<Record<EventKind, { status: string; terminal: boolean }>> = {
  task_started: { status: "working", terminal: false },
  review_started: { status: "addressing review", terminal: false },
  ci_fix_started: { status: "fixing CI", terminal: false },
  conflict_fix_started: { status: "resolving conflict", terminal: false },
  blocked_fix_started: { status: "unblocking", terminal: false },
  owner_fix_started: { status: "addressing owner feedback", terminal: false },
  awaiting_owner: { status: "awaiting owner", terminal: false },
  env_reaped: { status: "env reaped, retrying", terminal: false },
  needs_credential: { status: "needs credential", terminal: false },
  // The queue blocked the PR only because of siblings queued ahead of it; the
  // daemon holds it until they land, then re-queues it. No session involved.
  blocked_waiting: { status: "waiting on queue", terminal: false },
  // A ready PR the daemon is not queueing yet because it edits the same files as
  // an older queued PR; `waitingOn` names that PR.
  queue_held: { status: "waiting on queue", terminal: false },
  // A fix session closed itself (or was reaped) and the PR's verdict has not
  // replaced it yet, typically CI re-running on the fix push.
  fix_ended: { status: "fix done", terminal: false },
  merge_blocked: { status: "merge queue blocked", terminal: false },
  ci_failing: { status: "CI failing", terminal: false },
  review_unresolved: { status: "unresolved threads", terminal: false },
  ready_to_merge: { status: "ready to merge", terminal: false },
  draft_pr: { status: "draft pr", terminal: false },
  ready_unqueued: { status: "ready: r to queue", terminal: false },
  ready_manual: { status: "ready: merge manually", terminal: false },
  needs_approval: { status: "needs approval", terminal: false },
  changes_requested: { status: "changes requested", terminal: false },
  ready_regressed: { status: "working", terminal: false },
  awaiting_slices: { status: "waiting on slices", terminal: false },
  tracking: { status: "tracker ticket", terminal: false },
  merged: { status: "merged", terminal: true },
  needs_decision: { status: "needs decision", terminal: false },
  review_findings: { status: "review findings", terminal: false },
  refine_started: { status: "refining", terminal: false },
  refined: { status: "refined", terminal: true },
  self_improve_started: { status: "self-improving", terminal: false },
  self_improve_done: { status: "self-improved", terminal: true },
  qa_waiting: { status: "qa: waiting on children", terminal: false },
  qa_awaiting_deploy: { status: "qa: awaiting deploy", terminal: false },
  qa_started: { status: "qa: in session", terminal: false },
  qa_posted: { status: "qa posted", terminal: true },
  // Terminal like `refined`: a failed QA run has nothing left driving it, and
  // the row has to stay put until a human looks at it.
  qa_failed: { status: "qa failed", terminal: true },
  spike_awaiting_approval: { status: "awaiting approval", terminal: false },
  spike_closed: { status: "spike closed", terminal: true },
};

// Takes a plain string, not EventKind: the log persists across versions, so a
// read can surface a kind this build has retired. Returns undefined for any
// kind not in STATUS; callers skip those rather than crash.
export function statusFor(kind: string): { status: string; terminal: boolean } | undefined {
  return STATUS[kind as EventKind];
}

// Which pane a row sits in. Reported by the daemon from live GitHub truth (the
// ready label and the draft flag) rather than derived from status, so a queued
// PR stays put while its status walks through a CI fix, a conflict fix or a
// review round. Only the label coming off moves it.
export type Section = "tasks" | "review" | "merge";

const SECTION: Partial<Record<EventKind, Section>> = {
  section_tasks: "tasks",
  section_review: "review",
  section_merge: "merge",
};

// Tolerant of unknown kinds for the same reason statusFor is: the log outlives
// the build that wrote it.
export function sectionFor(kind: string): Section | undefined {
  return SECTION[kind as EventKind];
}

export function sectionKind(section: Section): EventKind {
  return `section_${section}` as EventKind;
}

export const MERGED_STATUS = STATUS.merged!.status;
export const HELD_MERGED_STATUS = "merged, waiting on ticket";
export const AWAITING_SLICES_STATUS = STATUS.awaiting_slices!.status;
export const TRACKING_STATUS = STATUS.tracking!.status;
export const WORKING_STATUS = STATUS.task_started!.status;

export const STUCK_STATUS = "stuck";

// Refine and QA sessions run in the main checkout under their own names, so
// their panes cannot be matched to the row: they are left to their own reapers.
const WORKING_FAMILY = new Set([
  STATUS.task_started!.status,
  STATUS.review_started!.status,
  STATUS.ci_fix_started!.status,
  STATUS.conflict_fix_started!.status,
  STATUS.blocked_fix_started!.status,
  "working (manual)",
]);

export function isWorkingStatus(status: string): boolean {
  return WORKING_FAMILY.has(status);
}

// Keys whose session is currently stuck, with the reason. A stuck mark lasts
// until the session resumes, the person answers it, or any status event lands.
export function foldStuck(events: YimbotEvent[]): Map<string, string> {
  const stuck = new Map<string, string>();
  for (const e of events) {
    const key = rowKeyOf(e);
    if (e.kind === "session_stuck") stuck.set(key, e.reason ?? "session ended");
    else if (e.kind === "session_resumed" || e.kind === "input_received" || statusFor(e.kind)) stuck.delete(key);
  }
  return stuck;
}

// The statuses that only claim the PR is ready (queued, waiting on r, or a
// clean draft). Anything else on a review or merge row is progress worth
// showing next to the section.
const READY_CLAIM_STATUSES = new Set([
  STATUS.ready_to_merge!.status,
  STATUS.ready_unqueued!.status,
  STATUS.ready_manual!.status,
  STATUS.draft_pr!.status,
]);

export function isReadyClaim(status: string | undefined): boolean {
  return status !== undefined && READY_CLAIM_STATUSES.has(status);
}

const FIXER_STATUSES = new Set([
  STATUS.review_started!.status,
  STATUS.ci_fix_started!.status,
  STATUS.conflict_fix_started!.status,
  STATUS.blocked_fix_started!.status,
  STATUS.owner_fix_started!.status,
]);

// The statuses a fix session sets when it starts. Only true while that session
// lives; once it is gone the row has to move off them.
export function isFixerStatus(status: string | undefined): boolean {
  return status !== undefined && FIXER_STATUSES.has(status);
}

const FIX_START_KIND: Record<FixKind, EventKind> = {
  fix: "review_started",
  ci: "ci_fix_started",
  conflict: "conflict_fix_started",
  blocked: "blocked_fix_started",
  owner: "owner_fix_started",
};

export function fixStartKind(kind: keyof typeof FIX_START_KIND): EventKind {
  return FIX_START_KIND[kind];
}

// Statuses a regressed readiness verdict may replace with the named failure:
// a readiness claim, or a finished fix whose result is now known.
export function yieldsToVerdict(status: string | undefined): boolean {
  return (
    isReadyClaim(status) ||
    status === STATUS.awaiting_owner!.status ||
    status === STATUS.fix_ended!.status ||
    status === STATUS.needs_approval!.status ||
    status === STATUS.changes_requested!.status
  );
}

// A split parent's row: it has no work of its own, only slices to wait on.
// A parent whose status is a hold (needs decision, review findings) is not
// one of these; it owes a human an answer and stays out of the parents pane.
const PARENT_STATUSES = new Set([TRACKING_STATUS, AWAITING_SLICES_STATUS]);

export function isParentRow(row: Pick<BoardRow, "status">): boolean {
  return PARENT_STATUSES.has(row.status);
}

// Statuses that mean a human already owes this row an answer. A status derived
// from somewhere other than the row's own session (the split parent's "waiting
// on slices") must not overwrite one, or the row stops saying what it needs.
const HOLD_STATUSES = new Set([STATUS.needs_decision!.status, STATUS.review_findings!.status]);

export function isHoldStatus(status: string | undefined): boolean {
  return status !== undefined && HOLD_STATUSES.has(status);
}

export const bus = new EventEmitter();
bus.setMaxListeners(0);

export function eventsLogPath(): string {
  return envOr("EVENTS_LOG", join(process.cwd(), "events.jsonl"));
}

// Pin an absolute EVENTS_LOG into the environment so child processes (the
// sessions new-session.sh launches, and their Claude hooks) resolve the same
// log file the TUI reads regardless of their own cwd. Returns the pinned path.
export function pinEventsLog(): string {
  const abs = resolve(eventsLogPath());
  process.env.EVENTS_LOG = abs;
  return abs;
}

function maxLines(): number {
  const n = Number(envOr("EVENTS_LOG_MAX_LINES", "500"));
  return Number.isInteger(n) && n > 0 ? n : 500;
}

function parseLine(line: string): YimbotEvent | null {
  try {
    return JSON.parse(line) as YimbotEvent;
  } catch {
    return null; // malformed line (e.g. a torn write)
  }
}

// The standing state a key carries, which a trim must not lose with the lines
// that set it:
// - "clear" (unflag, input received) keeps an already acknowledged raise
//   signal down, via emitFlagged's signalTs check, so losing it would re-flag a
//   signal a human dismissed.
// - "section" is the row's pane. Section events only fire on a change, so a
//   long-lived queued PR's is older than its status lines and would be trimmed
//   first, dropping the row into the tasks pane until the next heartbeat
//   re-reported it.
// - "status" is the row itself: reduceRows builds rows only from status events.
//   A session's task_started fires once and nothing re-observes it before a PR
//   exists, so on a busy board a long-running or stalled pre-PR session lost
//   its row, and with it the stuck detector's idle nudge.
// - "pane" is the newest event naming the row's tmux pane (and its turn
//   state), which the stuck detector needs to judge and nudge that session.
// - "stuck" is the stuck mark, so a row already reported stuck is not
//   re-reported every time its session_stuck line ages out.
// status, pane and stuck only stand while the key's newest status is
// non-terminal; see ROW_KINDS.
function standingKinds(e: YimbotEvent): string[] {
  const kinds: string[] = [];
  // A reason-scoped unflag (stale-raise.ts) is not an acknowledgment and
  // carries no clearedAt, so it must not stand in for the key's real clear.
  if ((e.kind === "unflagged" && !e.reason) || e.kind === "input_received") kinds.push("clear");
  if (sectionFor(e.kind) !== undefined) kinds.push("section");
  if (statusFor(e.kind) !== undefined) kinds.push("status");
  if (e.pane) kinds.push("pane");
  if (e.kind === "session_stuck" || e.kind === "session_resumed") kinds.push("stuck");
  return kinds;
}

// Kinds that only matter while the row is live. A merged (or otherwise
// terminal) row ages off the board on its own, so keeping these for it would
// only grow the log by a few lines per finished ticket, forever.
const ROW_KINDS = new Set(["status", "pane", "stuck"]);

// Keep the newest dropped event of each standing kind per key, unless the kept
// window already holds a newer one. At most five extra lines per live key, and
// two per finished one, ride above the cap.
function preservedStanding(dropped: string[], kept: string[]): string[] {
  const newest = new Map<string, { e: YimbotEvent; line: string }>();
  // Whether each key's newest status, across both windows, is terminal.
  const terminal = new Map<string, { ts: number; terminal: boolean }>();
  const idOf = (key: string, kind: string) => `${key}\u0000${kind}`;
  const noteStatus = (key: string, e: YimbotEvent) => {
    const mapped = statusFor(e.kind);
    const cur = terminal.get(key);
    if (mapped && (!cur || e.ts >= cur.ts)) terminal.set(key, { ts: e.ts, terminal: mapped.terminal });
  };
  for (const line of dropped) {
    const e = parseLine(line);
    if (e === null) continue;
    const key = rowKeyOf(e);
    noteStatus(key, e);
    for (const kind of standingKinds(e)) {
      const cur = newest.get(idOf(key, kind));
      if (!cur || e.ts >= cur.e.ts) newest.set(idOf(key, kind), { e, line });
    }
  }
  if (newest.size === 0) return [];
  for (const line of kept) {
    const e = parseLine(line);
    if (e === null) continue;
    const key = rowKeyOf(e);
    noteStatus(key, e);
    for (const kind of standingKinds(e)) {
      const cur = newest.get(idOf(key, kind));
      if (cur && e.ts >= cur.e.ts) newest.delete(idOf(key, kind));
    }
  }
  // One event can stand for several kinds (an input_received is both a clear
  // and a pane); write it once.
  const out = new Map<string, YimbotEvent>();
  for (const [id, { e, line }] of newest) {
    const [key, kind] = id.split("\u0000");
    if (ROW_KINDS.has(kind) && terminal.get(key)?.terminal !== false) continue;
    out.set(line, e);
  }
  return [...out.values()].sort((a, b) => a.ts - b.ts).map((e) => JSON.stringify(e));
}

export function emitEvent(ev: Omit<YimbotEvent, "ts"> & { ts?: number }): void {
  const full: YimbotEvent = { ...ev, ts: ev.ts ?? Date.now() };
  try {
    const path = eventsLogPath();
    appendFileSync(path, JSON.stringify(full) + "\n");
    const lines = readFileSync(path, "utf8").split("\n").filter(Boolean);
    const cap = maxLines();
    if (lines.length > cap) {
      const kept = lines.slice(-cap);
      writeFileSync(path, [...preservedStanding(lines.slice(0, -cap), kept), ...kept].join("\n") + "\n");
    }
  } catch {
    // Best-effort telemetry: never crash the daemon on a log IO failure.
  }
  try {
    bus.emit("event", full);
  } catch {
    // A listener throwing must not propagate into the emitter.
  }
}

// Emit an OBSERVED status, deduped against the log: append only when the derived
// status for this key differs from the last one already recorded for it. Steps
// that reconcile against live state every tick use this to reflect what they SEE
// (a PR gone green, a merged worktree) without bloating the log or the board, so
// a row transitions off a stale action status even when no write drove it.
export function emitStatus(ev: Omit<YimbotEvent, "ts"> & { ts?: number }): void {
  const last = lastStatusEvent(ev.key);
  if (last !== undefined && statusFor(last.kind)?.status === statusFor(ev.kind)?.status && sameWait(last, ev)) return;
  emitEvent(ev);
}

function waitingKindOf(kind: EventKind): "landing" | "overlap" | undefined {
  if (kind === "blocked_waiting") return "landing";
  return kind === "queue_held" ? "overlap" : undefined;
}

// Two observations of one status only differ when they are waiting rows that
// wait on a different set of PRs, in a different way, or with a different note.
// Everything else stays a pure status compare, so heartbeats never re-append.
function sameWait(a: YimbotEvent, b: Pick<YimbotEvent, "kind" | "waitingOn" | "waitNote">): boolean {
  if (waitingKindOf(a.kind) !== waitingKindOf(b.kind)) return false;
  if (!waitingKindOf(b.kind)) return true;
  const was = new Set(a.waitingOn ?? []);
  const now = new Set(b.waitingOn ?? []);
  if (was.size !== now.size || [...now].some((n) => !was.has(n))) return false;
  return (a.waitNote ?? "") === (b.waitNote ?? "");
}

function lastStatusEvent(key: string, events: YimbotEvent[] = readEvents()): YimbotEvent | undefined {
  let last: YimbotEvent | undefined;
  for (const e of events) if (e.key === key && statusFor(e.kind)) last = e;
  return last;
}

// The status a key's row currently shows, or undefined for a key with no
// status-bearing event yet. Only status-bearing kinds count: a flag or section
// event landing after the status must not read back as "no status", which would
// defeat emitStatus's dedupe and re-append the same status every heartbeat.
export function currentStatus(key: string, events: YimbotEvent[] = readEvents()): string | undefined {
  let last: string | undefined;
  for (const e of events) {
    if (e.key !== key) continue;
    const mapped = statusFor(e.kind);
    if (mapped) last = mapped.status;
  }
  return last;
}

// A PR the operator queued by hand: the board's r, or y at the end of a review
// pass. Recording the section alongside the status moves the row now instead of
// leaving it where it was until the next heartbeat re-reports it.
export function emitQueuedToMerge(ev: { key: string; label: string; pr: number; repo?: string }): void {
  emitStatus({ kind: "ready_to_merge", ...ev });
  emitSection({ kind: sectionKind("merge"), ...ev });
}

// The section counterpart of emitStatus: append only when the key's section
// actually changes. The daemon reports every open PR's section each heartbeat,
// so without this the log would fill with restatements.
export function emitSection(ev: Omit<YimbotEvent, "ts"> & { ts?: number }): void {
  let last: Section | undefined;
  let lastPrTitle: string | undefined;
  for (const e of readEvents()) {
    if (e.key !== ev.key) continue;
    last = foldSection(last, e);
    lastPrTitle = e.prTitle ?? lastPrTitle;
  }
  // A new or renamed PR title re-reports the unchanged section, so a row from
  // before PR titles were sent (or a PR retitled since) still gets it. Section
  // events survive the log trim, so the title does too.
  const titleChanged = ev.prTitle !== undefined && ev.prTitle !== lastPrTitle;
  if (last !== undefined && last === sectionFor(ev.kind) && !titleChanged) return;
  emitEvent(ev);
}

// The reason a raise event carries; events persisted before reasons existed
// default by kind (needs_input was always a session waiting on a person, and
// every reason-less flagged was the manual toggle).
function reasonFor(e: YimbotEvent): string {
  return e.reason ?? (e.kind === "needs_input" ? "input" : "manual");
}

// panes maps each pending reason to the tmux panes that raised it via a session
// hook (a ticket session and a pr-N-fix window on the same branch share a key).
// Daemon-side raises carry no pane and have no entry.
export type Attention = { reasons: Set<string>; panes: Map<string, Set<string>>; clearedAt: number | null };

// Fold each key's attention timeline into its set of raise reasons (in raise
// order) plus the timestamp of its last clear. Walking events in time order, a
// needs-input or flagged event adds its reason, and an input-received or manual
// unflag clears the whole set while recording when: human engagement
// acknowledges every pending reason at once, and only a signal NEWER than that
// acknowledgment may re-raise (see emitFlagged). An unflag that names a reason
// drops just that reason (the raiser's session died, see stale-raise.ts) and is
// not an acknowledgment, so clearedAt stays. Status events never clear
// anything: the flag strictly means a human must look, so an automated
// transition (a conflict fix or CI fix spawning) must not swallow a pending ask.
export function foldAttention(events: YimbotEvent[]): Map<string, Attention> {
  const att = new Map<string, Attention>();
  const entry = (key: string): Attention => {
    let a = att.get(key);
    if (!a) att.set(key, (a = { reasons: new Set(), panes: new Map(), clearedAt: null }));
    return a;
  };
  for (const e of events) {
    if (e.kind === "needs_input" || e.kind === "flagged") {
      const a = entry(e.key);
      const reason = reasonFor(e);
      a.reasons.add(reason);
      if (e.pane) {
        let panes = a.panes.get(reason);
        if (!panes) a.panes.set(reason, (panes = new Set()));
        panes.add(e.pane);
      }
    } else if (e.kind === "unflagged" && e.reason) {
      const a = entry(e.key);
      a.reasons.delete(e.reason);
      a.panes.delete(e.reason);
    } else if (e.kind === "input_received" || e.kind === "unflagged") {
      const a = entry(e.key);
      a.reasons.clear();
      a.panes.clear();
      a.clearedAt = e.ts;
    }
  }
  return att;
}

// Fold each key's placement timeline into its current section: last section
// event wins. A key the daemon has never reported on (a task row with no PR,
// or a log written before section events existed) is absent, and reduceRows
// defaults it to the tasks pane. A task start with no PR is fresh work on the
// ticket, so it drops the section an earlier, now closed PR left behind: the
// daemon only reports open PRs and would never move the row back.
function foldSection(prev: Section | undefined, e: YimbotEvent): Section | undefined {
  if (e.kind === "task_started" && e.pr === undefined) return undefined;
  return sectionFor(e.kind) ?? prev;
}

export function foldSections(events: YimbotEvent[]): Map<string, Section> {
  const sections = new Map<string, Section>();
  for (const e of events) {
    const key = rowKeyOf(e);
    const next = foldSection(sections.get(key), e);
    if (next === undefined) sections.delete(key);
    else sections.set(key, next);
  }
  return sections;
}

// Raise the attention flag for a key, deduped per (key, reason) against the
// folded state: a persisting condition re-noticed every tick appends nothing
// while its reason is already up (so it never truncates other rows' history),
// and a second distinct reason still lands. `signalTs` is when the underlying
// condition last changed (a comment's or review's timestamp): a raise whose
// signal is not newer than the key's last clear is dropped, so an unflag
// acknowledges the condition and only fresh signals re-raise. Without a
// signalTs the old behavior stands: any notice after an unflag re-raises.
export function emitFlagged(ev: Omit<YimbotEvent, "ts" | "kind"> & { reason: string; signalTs?: number }): void {
  const a = foldAttention(readEvents()).get(ev.key);
  if (a?.reasons.has(ev.reason)) return;
  if (ev.signalTs !== undefined && a?.clearedAt != null && ev.signalTs <= a.clearedAt) return;
  const { signalTs: _signalTs, ...rest } = ev;
  emitEvent({ ...rest, kind: "flagged" });
}

export function readEvents(path: string = eventsLogPath()): YimbotEvent[] {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return [];
  }
  const out: YimbotEvent[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    const e = parseLine(line);
    if (e) out.push(e);
  }
  return out;
}

// One PR on a ticket row that spans several PRs (see groupTicketRows).
export type PrRef = { pr: number; repo?: string; status: string; terminal: boolean; order?: number; after?: { pr: number; repo?: string }[] };

export type BoardRow = {
  key: string;
  label: string;
  title?: string;
  pr?: number;
  repo?: string;
  // Every PR of a ticket whose rows were grouped, primary PR first. Unset on a single-PR row.
  prs?: PrRef[];
  status: string;
  terminal: boolean;
  // The pane this row belongs in, independent of status. See Section above.
  section: Section;
  ts: number;
  startTs: number;
  flagged: boolean;
  // The pending raise reasons, in raise order; flagged === (length > 0).
  flagReasons: string[];
  // Why the row shows "stuck": its session ended or went quiet.
  stuckReason?: string;
  // The PRs a "waiting on queue" row is waiting on.
  waitingOn?: number[];
  // "landing": PRs ahead in the queue must land. "overlap": held behind a queued PR that edits the same files.
  waitingKind?: "landing" | "overlap";
  waitingNote?: string;
};

function keepMergedMsDefault(): number {
  const n = Number(envOr("TUI_KEEP_MERGED_MS", "300000"));
  return Number.isFinite(n) && n >= 0 ? n : 300000;
}

function maxRowsDefault(): number {
  const n = Number(envOr("TUI_MAX_ROWS", "100"));
  return Number.isInteger(n) && n > 0 ? n : 100;
}

export function isFlagged(row: BoardRow): boolean {
  return row.flagged;
}

export function reduceRows(
  events: YimbotEvent[],
  now: number,
  opts: {
    keepMergedMs?: number;
    maxRows?: number;
    manualLiveKeys?: Set<string>;
    heldMergedKeys?: Set<string>;
  } = {},
): BoardRow[] {
  const keepMergedMs = opts.keepMergedMs ?? keepMergedMsDefault();
  const maxRows = opts.maxRows ?? maxRowsDefault();

  const byKey = new Map<string, BoardRow>();
  // Newest PR title per key; see YimbotEvent.prTitle.
  const prTitles = new Map<string, string>();
  for (const e of events) {
    const mapped = statusFor(e.kind);
    const key = rowKeyOf(e);
    const prev = byKey.get(key);
    if (!mapped) {
      // Section events carry the PR before any status event does (a non-draft
      // PR in review with CI still running), so take the number from them.
      if (prev && e.pr !== undefined && sectionFor(e.kind)) {
        prev.pr = e.pr;
        prev.repo = e.repo ?? prev.repo;
      }
      if (e.prTitle && sectionFor(e.kind)) prTitles.set(key, e.prTitle);
      continue; // flag signals + any kind retired in a newer build
    }
    if (e.prTitle) prTitles.set(key, e.prTitle);
    const startTs = prev ? (prev.terminal ? e.ts : prev.startTs) : e.ts;
    byKey.set(key, {
      key,
      label: e.label,
      title: e.title ?? prev?.title,
      pr: e.pr ?? prev?.pr,
      repo: e.repo ?? prev?.repo,
      status: mapped.status,
      terminal: mapped.terminal,
      section: "tasks",
      ts: e.ts,
      startTs,
      flagged: false,
      flagReasons: [],
      waitingOn: e.kind === "blocked_waiting" || e.kind === "queue_held" ? e.waitingOn : undefined,
      waitingKind: waitingKindOf(e.kind),
      waitingNote: waitingKindOf(e.kind) ? e.waitNote : undefined,
    });
  }

  // A merged row has no live PR left to report a section, so it keeps whatever
  // it last had; the merge pane is where merged rows have always shown, so
  // force it there rather than dropping it into tasks. Keyed on the merged
  // status rather than on `terminal`, because `refined` is terminal too and a
  // refined ticket has no PR and never entered the queue.
  for (const row of byKey.values()) {
    row.title = prTitles.get(row.key) ?? row.title;
  }

  const sections = foldSections(events);
  for (const row of byKey.values()) {
    row.section = row.status === MERGED_STATUS ? "merge" : (sections.get(row.key) ?? "tasks");
  }

  const attention = foldAttention(events);
  for (const row of byKey.values()) {
    row.flagReasons = [...(attention.get(row.key)?.reasons ?? [])];
    row.flagged = row.flagReasons.length > 0;
  }

  // A terminal key whose worktree still has a live session is manual work in
  // progress (cleanup declined the teardown), not history: show it as working
  // instead of "merged"/aging it out. `manualLiveKeys` carries those keys.
  // A merged worktree cleanup is holding for the ticket's other PRs or its
  // Linear state (`heldMergedKeys`) is neither history nor manual work: say
  // what it is waiting on and keep it on the merge pane until the hold lifts.
  const manualLive = opts.manualLiveKeys ?? new Set<string>();
  const heldMerged = opts.heldMergedKeys ?? new Set<string>();
  const holdRow = (r: BoardRow): BoardRow => {
    if (!r.terminal) return r;
    if (r.status === MERGED_STATUS && heldMerged.has(r.key)) {
      return { ...r, status: HELD_MERGED_STATUS, terminal: false };
    }
    if (manualLive.has(r.key)) {
      return { ...r, status: "working (manual)", terminal: false, section: sections.get(r.key) ?? "tasks" };
    }
    return r;
  };
  const stuck = foldStuck(events);
  const stuckRow = (r: BoardRow): BoardRow => {
    const reason = stuck.get(r.key);
    if (r.terminal || reason === undefined || !isWorkingStatus(r.status)) return r;
    return { ...r, status: STUCK_STATUS, stuckReason: reason };
  };
  let rows = [...byKey.values()]
    .map(holdRow)
    .map(stuckRow)
    .filter((r) => !(r.terminal && now - r.ts > keepMergedMs));
  rows.sort((a, b) => b.ts - a.ts);

  while (rows.length > maxRows) {
    if (rows.length === 0) break;
    let idx = -1;
    for (let i = rows.length - 1; i >= 0; i--) {
      if (rows[i].terminal) {
        idx = i;
        break;
      }
    }
    rows.splice(idx >= 0 ? idx : rows.length - 1, 1);
  }
  return rows;
}

// Keep only rows something still backs: a non-terminal row survives iff a
// worktree exists for its key OR its PR is still open, so a session/worktree
// reaped before merge stops showing as active while genuinely live work does
// not vanish. The open-PR half matters because a worktree is a local
// convenience, not the work: a session reaped early leaves an open PR with
// nothing on this machine, and the operator still has to be able to review and queue it.
//
// Terminal (merged) rows are kept regardless: their worktree is already gone by
// design, and reduceRows still ages them out past the linger window.
//
// A PR-less ticket row is dropped when a live, unmerged extra-repo row for the
// same ticket exists: the PR row tells the ticket's story, and the ticket's
// session stays reachable through it (ticketKeyOf). A row that is flagged, on
// hold or a split parent keeps its place, since only it carries that state.
//
// `liveKeys` is the deriveKey() keys of the codebase's worktrees; `openPrKeys`
// is the same for the instance's open PRs. An empty openPrKeys (review step off,
// or no successful gh list yet) leaves the worktree rule as the only one.
export function filterToLiveRows(
  rows: BoardRow[],
  liveKeys: Set<string>,
  openPrKeys: Set<string> = new Set(),
): BoardRow[] {
  const live = rows.filter((r) => r.terminal || liveKeys.has(r.key) || openPrKeys.has(r.key));
  const repoTickets = new Set(live.filter((r) => !r.terminal && r.key.includes("@")).map((r) => ticketKeyOf(r.key)));
  const foldedIntoRepoRow = (r: BoardRow) =>
    !r.terminal &&
    r.pr == null &&
    !r.flagged &&
    !isHoldStatus(r.status) &&
    r.status !== AWAITING_SLICES_STATUS &&
    r.status !== TRACKING_STATUS &&
    repoTickets.has(r.key);
  return live.filter((r) => !foldedIntoRepoRow(r));
}
