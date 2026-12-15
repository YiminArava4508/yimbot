// Owner confirmation step: before a reviewer looks at a gated draft PR, the
// Linear ticket's creator checks its feature env and confirms on the ticket.
//
// Per PR each tick:
//   - ping:    once the env is live and the walk-through settled, post a marked
//              comment mentioning the owner with the env URL.
//   - read:    an owner 👍 on the newest ping, or an owner reply classified as
//              approval, confirms; a reply asking for changes queues an owner
//              fix session; anything else raises the board flag.
//   - remind:  every reminderMs without an owner answer, reply in the thread.
//   - reap:    a lost preview label starts a growing retry clock that merges
//              main so the env rebuilds; reminders pause meanwhile.
//   - confirm: label owner-confirmed, mark ready, move the ticket to Review and
//              say so in the thread. Each step is idempotent and retries.
import { deriveKey, isPrKey } from "./events.ts";
import type { OpenPR, PrState } from "./gh.ts";
import { type OwnerPing, type OwnerReply, type OwnerThread, ownerPingMarker } from "./linear-api.ts";
import type { OwnerConfirmState, OwnerEntry } from "./owner-confirm-state.ts";
import type { OwnerReplyVerdict } from "./owner-reply.ts";
import type { Mode } from "./mode.ts";
import type { FixKind } from "./pr-review.ts";

export const OWNER_CONFIRM_LABEL = "owner-confirmed";
export const WALK_SETTLE_MS = 30 * 60_000;
const DAY_MS = 24 * 60 * 60_000;

export function reapDelayMs(retries: number): number {
  return Math.min(DAY_MS * 2 ** retries, 7 * DAY_MS);
}

const UAT_FAILED = /^UAT: failed/m;
// Every reply the step posts carries a hidden marker, so it never reads its
// own replies as the owner's when the owner is the viewer.
const BOT_MARKER = "<!-- yimbot:";
const REMINDER_MARKER = "<!-- yimbot:owner-reminder -->";
const CONFIRMED_MARKER = "<!-- yimbot:owner-confirmed -->";
const CONFIRMED_REPLY = `${CONFIRMED_MARKER}\nConfirmed, moving to review.`;

export function envUrl(pr: number): string {
  return `https://pr-${pr}-portal.devmk8s.com`;
}

export function previewWalkMarker(sha: string): string {
  return `<!-- yimbot:preview-walk:${sha} -->`;
}

export function ownerReminderHours(raw: string | undefined): number {
  const hours = Number(raw);
  return raw?.trim() && Number.isFinite(hours) && hours > 0 ? hours : 24;
}

export function ownerPingBody(pr: number, sha: string, ownerName: string): string {
  return [
    ownerPingMarker(pr, sha),
    `@${ownerName} the feature env for #${pr} is up: ${envUrl(pr)}`,
    `React 👍 or reply "good to go" when it does what you asked; reply with what's off otherwise.`,
  ].join("\n");
}

export function ownerReminderBody(pr: number, ownerName: string): string {
  return `${REMINDER_MARKER}\n@${ownerName} reminder: the env for #${pr} is still waiting on you.`;
}

export function hasOwnerPing(state: OwnerConfirmState, pr: number): boolean {
  const entry = state[String(pr)];
  return entry !== undefined && !entry.exempt && entry.pingSha !== null;
}

export function isReaped(state: OwnerConfirmState, pr: number): boolean {
  return (state[String(pr)]?.reap ?? null) !== null;
}

// An addLabel that creates the repo label first, retrying the create on every
// call until it succeeds, so a failed setup at startup heals on a later tick.
export function ensuringLabel(
  ensure: () => Promise<void>,
  add: (n: number, label: string) => Promise<void>,
): (n: number, label: string) => Promise<void> {
  let ready = false;
  return async (n, label) => {
    if (!ready) {
      await ensure();
      ready = true;
    }
    await add(n, label);
  };
}

const OWNER_QUESTION = "owner-question";

// Like the review step, only a supervised flag holds fix work, and the flag this
// step raises for an owner question never holds the owner's own fix.
export function holdsOwnerFix(mode: Mode, reasons: ReadonlySet<string>): boolean {
  if (mode !== "supervised") return false;
  for (const r of reasons) if (r !== OWNER_QUESTION) return true;
  return false;
}

export type OwnerConfirmDeps = {
  listOpenPRs: () => Promise<OpenPR[]>;
  prState: (n: number) => Promise<PrState>;
  headSha: (n: number) => Promise<string>;
  prBody: (n: number) => Promise<string>;
  hasWalkComment: (n: number, sha: string) => Promise<boolean>;
  // Whether the preview build for `sha` finished: preview-live stays on through a rebuild.
  envLiveFor: (n: number, sha: string) => Promise<boolean>;
  fetchThread: (identifier: string, n: number) => Promise<OwnerThread>;
  postComment: (issueId: string, body: string, parentId?: string) => Promise<string>;
  classify: (reply: string) => Promise<OwnerReplyVerdict | null>;
  addLabel: (n: number, label: string) => Promise<void>;
  markReady: (n: number) => Promise<void>;
  moveToReview: (identifier: string) => Promise<void>;
  updateBranch: (n: number) => Promise<void>;
  inFlightFixKinds: (n: number, branch: string) => FixKind[];
  flagged: (n: number, branch: string) => boolean;
  raiseFlag: (n: number, branch: string, reason: string, signalTs: number) => void;
  clearFlag: (n: number, branch: string, reason: string) => void;
  spawnOwnerFix: (n: number, branch: string) => void;
  emit: (n: number, branch: string, kind: "env_reaped") => void;
  save?: () => void;
  previewLabel: string;
  liveLabel: string;
  reminderMs: number;
  now: () => number;
  log: (msg: string) => void;
};

type PrTick = {
  n: number;
  branch: string;
  entry: OwnerEntry;
  live: PrState;
  head: string;
};

function newEntry(identifier: string): OwnerEntry {
  return {
    identifier,
    pingSha: null,
    lastNudgeAt: 0,
    classified: [],
    pendingChanges: [],
    fixHead: null,
    liveSince: null,
    reap: null,
    confirmDone: false,
  };
}

function newestPing(thread: OwnerThread): OwnerPing | undefined {
  let newest: OwnerPing | undefined;
  for (const p of thread.pings) if (!newest || p.createdAt >= newest.createdAt) newest = p;
  return newest;
}

function ownerReplies(ping: OwnerPing, ownerId: string): OwnerReply[] {
  return ping.replies.filter((r) => r.userId === ownerId && !r.body.includes(BOT_MARKER));
}

function ownerAnswered(ping: OwnerPing, ownerId: string): boolean {
  return ping.thumbsUpBy.includes(ownerId) || ownerReplies(ping, ownerId).length > 0;
}

async function envLive(deps: OwnerConfirmDeps, n: number, live: PrState, head: string): Promise<boolean> {
  return live.labels.includes(deps.liveLabel) && (await deps.envLiveFor(n, head));
}

const PRUNE_AFTER_MISSED_TICKS = 3;

// A PR can drop out of the list for a tick (a gh hiccup, a filter gap), so an
// entry goes only after it has been missing several ticks in a row.
function pruneClosed(state: OwnerConfirmState, prs: OpenPR[]): void {
  const open = new Set(prs.map((p) => String(p.number)));
  for (const [key, entry] of Object.entries(state)) {
    if (open.has(key)) {
      delete entry.missedTicks;
      continue;
    }
    entry.missedTicks = (entry.missedTicks ?? 0) + 1;
    if (entry.missedTicks >= PRUNE_AFTER_MISSED_TICKS) delete state[key];
  }
}

async function finishConfirm(
  deps: OwnerConfirmDeps,
  n: number,
  entry: OwnerEntry,
  live: PrState,
  thread: OwnerThread,
): Promise<void> {
  if (!live.labels.includes(OWNER_CONFIRM_LABEL)) await deps.addLabel(n, OWNER_CONFIRM_LABEL);
  if (live.isDraft) await deps.markReady(n);
  await deps.moveToReview(entry.identifier);
  const ping = newestPing(thread);
  const replied = ping?.replies.some((r) => r.body.includes(CONFIRMED_MARKER));
  if (ping && !replied) await deps.postComment(thread.issueId, CONFIRMED_REPLY, ping.id);
  entry.confirmDone = true;
  deps.log(`PR #${n} confirmed by its owner, moved ${entry.identifier} to review`);
}

async function walkSettled(deps: OwnerConfirmDeps, n: number, entry: OwnerEntry, head: string): Promise<boolean> {
  const since = entry.liveSince;
  if (since && since.sha === head && deps.now() - since.at >= WALK_SETTLE_MS) return true;
  return deps.hasWalkComment(n, head);
}

// The entry exists from the first tick the PR is seen live, to hold liveSince
// for the walk-settle fallback.
async function firstPing(
  state: OwnerConfirmState,
  deps: OwnerConfirmDeps,
  n: number,
  identifier: string,
  live: PrState,
  head: string,
): Promise<void> {
  if (!live.isDraft || !(await envLive(deps, n, live, head))) return;
  const entry = state[String(n)] ?? newEntry(identifier);
  state[String(n)] = entry;
  if (entry.liveSince?.sha !== head) entry.liveSince = { sha: head, at: deps.now() };
  if (UAT_FAILED.test(await deps.prBody(n))) return;
  if (!(await walkSettled(deps, n, entry, head))) return;
  const thread = await deps.fetchThread(entry.identifier, n);
  const existing = newestPing(thread);
  if (existing) {
    entry.pingSha = existing.sha;
    entry.lastNudgeAt = existing.createdAt;
    deps.log(`PR #${n} already has an owner ping on ${entry.identifier}, adopting it`);
    return;
  }
  await deps.postComment(thread.issueId, ownerPingBody(n, head, thread.owner.displayName));
  entry.pingSha = head;
  entry.lastNudgeAt = deps.now();
  deps.log(`pinged ${thread.owner.displayName} on ${entry.identifier} to check PR #${n}'s feature env`);
}

type ReadReply = { reply: OwnerReply; verdict: OwnerReplyVerdict };

// Classifies fresh owner replies oldest first, stopping at the first failure.
// An approve read before a failure is dropped with everything after it, since
// a later reply the classifier has not read yet may take it back.
async function classifyFresh(deps: OwnerConfirmDeps, t: PrTick, ping: OwnerPing, ownerId: string): Promise<ReadReply[]> {
  const fresh = ownerReplies(ping, ownerId)
    .filter((r) => !t.entry.classified.includes(r.id))
    .sort((a, b) => a.createdAt - b.createdAt);
  const read: ReadReply[] = [];
  for (const reply of fresh) {
    const verdict = await deps.classify(reply.body);
    if (verdict === null) {
      deps.log(`classifying an owner reply on PR #${t.n} failed, retrying next tick`);
      const approve = read.findIndex((r) => r.verdict === "approve");
      return approve === -1 ? read : read.slice(0, approve);
    }
    read.push({ reply, verdict });
  }
  return read;
}

function lastIndexWhere(read: ReadReply[], match: (r: ReadReply) => boolean): number {
  for (let i = read.length - 1; i >= 0; i--) if (match(read[i])) return i;
  return -1;
}

// Returns true when the owner confirmed on the newest ping. The newest approve
// or changes reply decides; a newer question raises the flag, a newer answer
// clears it.
async function readResponse(
  deps: OwnerConfirmDeps,
  t: PrTick,
  ping: OwnerPing,
  ownerId: string,
): Promise<boolean> {
  if (ping.thumbsUpBy.includes(ownerId)) return true;
  const read = await classifyFresh(deps, t, ping, ownerId);
  const decisive = lastIndexWhere(read, (r) => r.verdict !== "neither");
  // The approving reply stays unclassified until the confirm lands, so a failed
  // confirm is retried next tick instead of losing the approval.
  const approving = decisive !== -1 && read[decisive].verdict === "approve" ? read[decisive].reply.id : null;
  for (const r of read) if (r.reply.id !== approving) t.entry.classified.push(r.reply.id);
  const question = lastIndexWhere(read, (r) => r.verdict === "neither");
  if (question > decisive) deps.raiseFlag(t.n, t.branch, OWNER_QUESTION, read[question].reply.createdAt);
  if (decisive === -1) return false;
  if (decisive > question) deps.clearFlag(t.n, t.branch, OWNER_QUESTION);
  if (read[decisive].verdict === "approve") return true;
  for (const r of read) if (r.verdict === "changes") t.entry.pendingChanges.push(r.reply.id);
  return false;
}

// An owner fix session that ended without moving the head leaves nothing to
// ping about, so a person follows up instead.
function ownerFixWithoutPush(deps: OwnerConfirmDeps, t: PrTick): void {
  const { entry } = t;
  if (entry.fixHead === null || t.head !== entry.fixHead) return;
  if (deps.inFlightFixKinds(t.n, t.branch).length > 0) return;
  entry.fixHead = null;
  deps.raiseFlag(t.n, t.branch, "owner-fix-no-push", deps.now());
  deps.log(`PR #${t.n}'s owner fix session ended without a push, flagged it`);
}

function ownerFix(deps: OwnerConfirmDeps, t: PrTick): void {
  if (t.entry.pendingChanges.length === 0) return;
  if (deps.inFlightFixKinds(t.n, t.branch).length > 0 || deps.flagged(t.n, t.branch)) return;
  deps.spawnOwnerFix(t.n, t.branch);
  t.entry.pendingChanges = [];
  t.entry.fixHead = t.head;
  deps.log(`PR #${t.n}'s owner asked for changes, started an owner fix session`);
}

async function postFreshPing(deps: OwnerConfirmDeps, t: PrTick, thread: OwnerThread): Promise<void> {
  const { entry } = t;
  await deps.postComment(thread.issueId, ownerPingBody(t.n, t.head, thread.owner.displayName));
  entry.pingSha = t.head;
  entry.lastNudgeAt = deps.now();
  entry.fixHead = null;
  entry.reap = null;
}

// gemini strips the preview labels from PRs older than 7 days. Merging main
// moves the head, which rebuilds the env and earns a fresh ping.
async function reapRetry(deps: OwnerConfirmDeps, t: PrTick, thread: OwnerThread): Promise<void> {
  const { entry } = t;
  const reap = entry.reap;
  if (!reap) {
    if (t.live.labels.includes(deps.previewLabel)) return;
    entry.reap = { retries: 0, nextAt: deps.now() + reapDelayMs(0), head: t.head };
    deps.emit(t.n, t.branch, "env_reaped");
    deps.log(`PR #${t.n}'s feature env was reaped, retrying in ${reapDelayMs(0) / DAY_MS} day(s)`);
    return;
  }
  if (t.head !== reap.head) {
    if (!(await envLive(deps, t.n, t.live, t.head))) return;
    await postFreshPing(deps, t, thread);
    deps.log(`pinged ${thread.owner.displayName} again on ${entry.identifier} after PR #${t.n}'s env was rebuilt`);
    return;
  }
  if (await envLive(deps, t.n, t.live, t.head)) {
    entry.reap = null;
    deps.log(`PR #${t.n}'s feature env is live again, resuming reminders`);
    return;
  }
  if (deps.now() < reap.nextAt) return;
  try {
    await deps.updateBranch(t.n);
  } catch (err) {
    deps.log(`updating PR #${t.n}'s branch failed, backing off: ${err}`);
  }
  reap.retries += 1;
  reap.nextAt = deps.now() + reapDelayMs(reap.retries);
}

// Only an owner fix round earns a new ping; other pushes keep the current ping
// as the one to answer.
async function nextPingOrRemind(
  deps: OwnerConfirmDeps,
  t: PrTick,
  thread: OwnerThread,
  ping: OwnerPing,
): Promise<void> {
  const { entry } = t;
  if (entry.fixHead !== null && t.head !== entry.fixHead && (await envLive(deps, t.n, t.live, t.head))) {
    await postFreshPing(deps, t, thread);
    deps.log(`pinged ${thread.owner.displayName} again on ${entry.identifier} after PR #${t.n}'s owner fix`);
    return;
  }
  if (entry.reap !== null) return;
  if (ownerAnswered(ping, thread.owner.id)) return;
  if (!t.live.labels.includes(deps.previewLabel)) return;
  if (deps.now() - entry.lastNudgeAt < deps.reminderMs) return;
  await deps.postComment(thread.issueId, ownerReminderBody(t.n, thread.owner.displayName), ping.id);
  entry.lastNudgeAt = deps.now();
  deps.log(`reminded ${thread.owner.displayName} about PR #${t.n}'s feature env`);
}

async function stepPr(state: OwnerConfirmState, deps: OwnerConfirmDeps, pr: OpenPR, identifier: string): Promise<void> {
  const n = pr.number;
  const branch = pr.headRefName;
  const existing = state[String(n)];
  const live = await deps.prState(n);
  // Only a PR this step tracks gets its confirm steps finished.
  if (live.labels.includes(OWNER_CONFIRM_LABEL)) {
    if (!existing || existing.confirmDone) return;
    await finishConfirm(deps, n, existing, live, await deps.fetchThread(existing.identifier, n));
    return;
  }
  const head = await deps.headSha(n);
  if (!existing || existing.pingSha === null) {
    await firstPing(state, deps, n, identifier, live, head);
    return;
  }
  const t: PrTick = { n, branch, entry: existing, live, head };
  const thread = await deps.fetchThread(existing.identifier, n);
  const ping = newestPing(thread);
  if (!ping) {
    deps.log(`PR #${n}'s owner ping is missing from ${existing.identifier}, skipping it this tick`);
    return;
  }
  // A ping this step posted but never saved (a lost state write) becomes the
  // current one, including the ping that ends an owner fix round.
  if (ping.sha !== existing.pingSha) {
    existing.pingSha = ping.sha;
    existing.lastNudgeAt = ping.createdAt;
    existing.fixHead = null;
  }
  if (await readResponse(deps, t, ping, thread.owner.id)) {
    await finishConfirm(deps, n, existing, live, thread);
    return;
  }
  ownerFixWithoutPush(deps, t);
  ownerFix(deps, t);
  await reapRetry(deps, t, thread);
  await nextPingOrRemind(deps, t, thread, ping);
}

// Shortcut tickets have no Linear thread to ping on.
function ownerTicketKey(pr: OpenPR): string | null {
  const { key } = deriveKey({ branch: pr.headRefName, pr: pr.number });
  if (isPrKey(key) || key.startsWith("SC-")) return null;
  return key;
}

// With exemptOpen, every open PR not yet tracked is recorded as exempt: the
// first run after rollout never pings a PR that was opened before it. Returns
// false when the PR list could not be read.
export async function ownerConfirmOnce(
  state: OwnerConfirmState,
  deps: OwnerConfirmDeps,
  opts: { exemptOpen?: boolean } = {},
): Promise<boolean> {
  let prs: OpenPR[];
  try {
    prs = await deps.listOpenPRs();
  } catch (err) {
    deps.log(`listing PRs failed: ${err}`);
    return false;
  }
  pruneClosed(state, prs);
  let exempted = 0;
  for (const pr of prs) {
    const key = ownerTicketKey(pr);
    if (key === null) continue;
    if (opts.exemptOpen && !state[String(pr.number)]) {
      state[String(pr.number)] = { ...newEntry(key), exempt: true };
      exempted += 1;
      deps.save?.();
    }
    if (state[String(pr.number)]?.exempt) continue;
    try {
      await stepPr(state, deps, pr, key);
    } catch (err) {
      deps.log(`owner confirm for PR #${pr.number} failed, retrying next tick: ${err}`);
    }
    deps.save?.();
  }
  if (opts.exemptOpen) deps.log(`recorded ${exempted} open PR(s) as exempt from owner confirmation`);
  return true;
}

// One heartbeat of the step. Persists state only when the step ran, so a failed
// first pass leaves no state file behind and the rollout exemption still
// applies on the next start. Returns whether the rollout is still pending.
export async function runOwnerConfirm(
  state: OwnerConfirmState,
  deps: OwnerConfirmDeps,
  rollout: boolean,
  save: () => void,
): Promise<boolean> {
  try {
    if (!(await ownerConfirmOnce(state, deps, { exemptOpen: rollout }))) return rollout;
    save();
    return false;
  } catch (err) {
    console.error(`[owner-confirm] step failed: ${err}`);
    return rollout;
  }
}
