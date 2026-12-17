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
import type { OpenPR, PrLifecycle, PrState } from "./gh.ts";
import { type OwnerPing, type OwnerReply, type OwnerThread, ownerPingMarker } from "./linear-api.ts";
import type { OwnerConfirmState, OwnerEntry } from "./owner-confirm-state.ts";
import type { OwnerReplyVerdict } from "./owner-reply.ts";
import type { Mode } from "./mode.ts";
import type { FixKind } from "./pr-review.ts";

export const OWNER_CONFIRM_LABEL = "owner-confirmed";
// The session adds this when it gates a PR on its owner; only labeled PRs are pinged.
export const OWNER_GATE_LABEL = "owner-gate";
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

export type WalkResult = "pass" | "fail";

export function previewWalkMarker(sha: string, result: WalkResult): string {
  return `<!-- yimbot:preview-walk:${sha}:${result} -->`;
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
  return entry !== undefined && entry.pingSha !== null;
}

export function isReaped(state: OwnerConfirmState, pr: number): boolean {
  return (state[String(pr)]?.reap ?? null) !== null;
}

// Runs fn on each call until one succeeds, then never again.
export function untilSucceeds(fn: () => Promise<void>): () => Promise<void> {
  let done = false;
  return async () => {
    if (done) return;
    await fn();
    done = true;
  };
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
const OWNER_IS_YOU = "owner-is-you";
const OWNER_PING_MISSING = "owner-ping-missing";
// Flags this step raises for a person to see, never to hold the owner's fix.
const NEVER_HOLDS = new Set([OWNER_QUESTION, OWNER_IS_YOU, OWNER_PING_MISSING]);
const MAX_CLASSIFY_FAILURES = 3;

// Like the review step, only a supervised flag holds fix work, and the flag this
// step raises for an owner question never holds the owner's own fix.
export function holdsOwnerFix(mode: Mode, reasons: ReadonlySet<string>): boolean {
  if (mode !== "supervised") return false;
  for (const r of reasons) if (!NEVER_HOLDS.has(r)) return true;
  return false;
}

export type OwnerConfirmDeps = {
  listOpenPRs: () => Promise<OpenPR[]>;
  prState: (n: number) => Promise<PrState>;
  headSha: (n: number) => Promise<string>;
  prBody: (n: number) => Promise<string>;
  walkResult: (n: number, sha: string) => Promise<WalkResult | null>;
  prLifecycle: (n: number) => Promise<PrLifecycle>;
  // Sessions cannot add a label the repo lacks; called every tick.
  ensureGateLabel?: () => Promise<void>;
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

// A PR can drop out of the list without closing (a gh hiccup, a label lookup
// failure), so an entry goes only once gh says its PR closed or merged.
async function pruneClosed(state: OwnerConfirmState, deps: OwnerConfirmDeps, prs: OpenPR[]): Promise<void> {
  const open = new Set(prs.map((p) => String(p.number)));
  for (const key of Object.keys(state)) {
    if (open.has(key)) continue;
    try {
      if ((await deps.prLifecycle(Number(key))) !== "open") delete state[key];
    } catch (err) {
      deps.log(`checking whether PR #${key} closed failed, keeping its state: ${err}`);
    }
  }
}

// Linear does not notify a self-mention, so a ping to the viewer needs the board.
function flagIfOwnerIsViewer(deps: OwnerConfirmDeps, n: number, branch: string, thread: OwnerThread): void {
  if (thread.ownerIsViewer) deps.raiseFlag(n, branch, OWNER_IS_YOU, deps.now());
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

// A passed walk settles at once and a failed one never does; with no walk
// result the env settles after WALK_SETTLE_MS live.
async function walkSettled(deps: OwnerConfirmDeps, n: number, entry: OwnerEntry, head: string): Promise<boolean> {
  const result = await deps.walkResult(n, head);
  if (result !== null) return result === "pass";
  const since = entry.liveSince;
  return since !== null && since.sha === head && deps.now() - since.at >= WALK_SETTLE_MS;
}

// The entry exists from the first tick the PR is seen live, to hold liveSince
// for the walk-settle fallback.
async function firstPing(
  state: OwnerConfirmState,
  deps: OwnerConfirmDeps,
  n: number,
  branch: string,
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
  flagIfOwnerIsViewer(deps, n, branch, thread);
  deps.log(`pinged ${thread.owner.displayName} on ${entry.identifier} to check PR #${n}'s feature env`);
}

type ReadReply = { reply: OwnerReply; verdict: OwnerReplyVerdict };

// Classifies fresh owner replies oldest first, stopping at the first failure.
// An approve read before a failure is dropped with everything after it, since
// a later reply the classifier has not read yet may take it back. A reply that
// fails MAX_CLASSIFY_FAILURES times is read as a question, so a person looks.
async function classifyFresh(deps: OwnerConfirmDeps, t: PrTick, ping: OwnerPing, ownerId: string): Promise<ReadReply[]> {
  const { entry } = t;
  const fresh = ownerReplies(ping, ownerId)
    .filter((r) => !entry.classified.includes(r.id))
    .sort((a, b) => a.createdAt - b.createdAt);
  const read: ReadReply[] = [];
  for (const reply of fresh) {
    const verdict = await deps.classify(reply.body);
    if (verdict !== null) {
      read.push({ reply, verdict });
      continue;
    }
    const failures = (entry.classifyFailures?.[reply.id] ?? 0) + 1;
    if (failures >= MAX_CLASSIFY_FAILURES) {
      if (entry.classifyFailures) delete entry.classifyFailures[reply.id];
      deps.log(`gave up classifying an owner reply on PR #${t.n}, flagging it as a question`);
      read.push({ reply, verdict: "neither" });
      continue;
    }
    entry.classifyFailures = { ...entry.classifyFailures, [reply.id]: failures };
    deps.log(`classifying an owner reply on PR #${t.n} failed, retrying next tick`);
    const approve = read.findIndex((r) => r.verdict === "approve");
    return approve === -1 ? read : read.slice(0, approve);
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
  if (ping.thumbsUpBy.includes(ownerId) || t.entry.approved) return true;
  const read = await classifyFresh(deps, t, ping, ownerId);
  for (const r of read) t.entry.classified.push(r.reply.id);
  const decisive = lastIndexWhere(read, (r) => r.verdict !== "neither");
  const question = lastIndexWhere(read, (r) => r.verdict === "neither");
  if (question > decisive) deps.raiseFlag(t.n, t.branch, OWNER_QUESTION, deps.now());
  if (decisive === -1) return false;
  if (decisive > question) deps.clearFlag(t.n, t.branch, OWNER_QUESTION);
  if (read[decisive].verdict === "approve") {
    // Remembered so a confirm that fails is retried, not re-classified.
    t.entry.approved = true;
    return true;
  }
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
  flagIfOwnerIsViewer(deps, t.n, t.branch, thread);
}

function fixRunning(deps: OwnerConfirmDeps, t: PrTick): boolean {
  return deps.inFlightFixKinds(t.n, t.branch).length > 0;
}

// A new head earns a ping only once its env is live and its walk settled.
async function readyToPing(deps: OwnerConfirmDeps, t: PrTick): Promise<boolean> {
  if (!(await envLive(deps, t.n, t.live, t.head))) return false;
  if (t.entry.liveSince?.sha !== t.head) t.entry.liveSince = { sha: t.head, at: deps.now() };
  return walkSettled(deps, t.n, t.entry, t.head);
}

// gemini strips the preview labels from PRs older than 7 days. Merging main
// moves the head, which rebuilds the env and earns a fresh ping. The preview
// step releases an approved PR's slot on purpose, so that is never a reap.
async function reapRetry(deps: OwnerConfirmDeps, t: PrTick, thread: OwnerThread): Promise<void> {
  const { entry } = t;
  const reap = entry.reap;
  if (!reap) {
    if (t.live.labels.includes(deps.previewLabel) || t.live.approved) return;
    entry.reap = { retries: 0, nextAt: deps.now() + reapDelayMs(0), head: t.head };
    deps.emit(t.n, t.branch, "env_reaped");
    deps.log(`PR #${t.n}'s feature env was reaped, retrying in ${reapDelayMs(0) / DAY_MS} day(s)`);
    return;
  }
  const live = await envLive(deps, t.n, t.live, t.head);
  if (live && t.head !== reap.head) {
    if (fixRunning(deps, t) || !(await readyToPing(deps, t))) return;
    await postFreshPing(deps, t, thread);
    deps.log(`pinged ${thread.owner.displayName} again on ${entry.identifier} after PR #${t.n}'s env was rebuilt`);
    return;
  }
  if (live) {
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
  const fixLanded = entry.fixHead !== null && t.head !== entry.fixHead && !fixRunning(deps, t);
  if (fixLanded && (await readyToPing(deps, t))) {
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

// The ping was deleted or fell past the comments the thread read returns. A
// fresh one goes out once, a reminder interval later and only on a pingable env,
// with a flag; if that one never shows up either, a person takes it from there.
async function repostMissingPing(deps: OwnerConfirmDeps, t: PrTick, thread: OwnerThread): Promise<void> {
  const { entry } = t;
  const due = deps.now() - entry.lastNudgeAt >= deps.reminderMs;
  if (!due || entry.pingReposted || entry.reap !== null || fixRunning(deps, t) || !(await readyToPing(deps, t))) {
    deps.log(`PR #${t.n}'s owner ping is missing from ${entry.identifier}, skipping it this tick`);
    return;
  }
  await postFreshPing(deps, t, thread);
  entry.pingReposted = true;
  deps.raiseFlag(t.n, t.branch, OWNER_PING_MISSING, deps.now());
  deps.log(`PR #${t.n}'s owner ping went missing from ${t.entry.identifier}, posted a new one`);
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
    // The gate label decides whether a PR is pinged; a tracked PR keeps going without it.
    if (!live.labels.includes(OWNER_GATE_LABEL)) return;
    await firstPing(state, deps, n, branch, identifier, live, head);
    return;
  }
  if (UAT_FAILED.test(await deps.prBody(n))) {
    deps.log(`PR #${n} records UAT: failed, holding its owner confirmation`);
    return;
  }
  const t: PrTick = { n, branch, entry: existing, live, head };
  const thread = await deps.fetchThread(existing.identifier, n);
  const ping = newestPing(thread);
  if (!ping) {
    await repostMissingPing(deps, t, thread);
    return;
  }
  delete existing.pingReposted;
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

// Returns false when the PR list could not be read.
export async function ownerConfirmOnce(state: OwnerConfirmState, deps: OwnerConfirmDeps): Promise<boolean> {
  let prs: OpenPR[];
  try {
    prs = await deps.listOpenPRs();
  } catch (err) {
    deps.log(`listing PRs failed: ${err}`);
    return false;
  }
  try {
    await deps.ensureGateLabel?.();
  } catch (err) {
    deps.log(`creating the owner-gate label failed, retrying next tick: ${err}`);
  }
  await pruneClosed(state, deps, prs);
  for (const pr of prs) {
    const key = ownerTicketKey(pr);
    if (key === null) continue;
    try {
      await stepPr(state, deps, pr, key);
    } catch (err) {
      deps.log(`owner confirm for PR #${pr.number} failed, retrying next tick: ${err}`);
    }
    deps.save?.();
  }
  return true;
}

// One heartbeat of the step. Persists state only when the step ran.
export async function runOwnerConfirm(state: OwnerConfirmState, deps: OwnerConfirmDeps, save: () => void): Promise<void> {
  try {
    if (await ownerConfirmOnce(state, deps)) save();
  } catch (err) {
    console.error(`[owner-confirm] step failed: ${err}`);
  }
}
