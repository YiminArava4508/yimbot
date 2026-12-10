import assert from "node:assert/strict";
import { test } from "node:test";
import { PrLeftClosedError, type BlockedInfo, BlockReason, ChecksInfo, CiState, MergeableInfo, MergeableState, MissingChecks, OpenPR, PrLifecycle, UnresolvedInfo } from "./gh.ts";
import {
  blockedSessionName,
  ciSessionName,
  conflictSessionName,
  type FixKind,
  fixSessionName,
  freshReviewState,
  type PrReviewDeps,
  reviewOnce,
  sessionNameFor,
} from "./pr-review.ts";

function pr(number: number, overrides: Partial<OpenPR> = {}): OpenPR {
  return { number, headRefName: `eng-${number}-x`, isDraft: false, ...overrides };
}

// Default shape mirrors a pre-split caller: any other-authored comment counts
// as human unless the test says it came from a trusted reviewer.
function info(
  count: number,
  newestOtherCommentAt: number | null,
  split: { trustedTs?: number | null; humanTs?: number | null } = {},
): UnresolvedInfo {
  return {
    count,
    newestOtherCommentAt,
    newestTrustedCommentAt: split.trustedTs ?? null,
    newestHumanCommentAt: split.humanTs !== undefined ? split.humanTs : newestOtherCommentAt,
  };
}

const noComments = info(0, null);
function ci(state: CiState, headSha = "sha"): ChecksInfo {
  return { state, headSha };
}
function merge(state: MergeableState, headSha = "sha"): MergeableInfo {
  return { state, headSha };
}
const noConflict = merge("mergeable");

function deps(overrides: Partial<PrReviewDeps> = {}): {
  deps: PrReviewDeps;
  spawned: { name: string; branch: string; prNumber: number }[];
  ciSpawned: { name: string; branch: string; prNumber: number }[];
  conflictSpawned: { name: string; branch: string; prNumber: number }[];
  blockedSpawned: { name: string; branch: string; prNumber: number }[];
  reaped: { prNumber: number; branch: string; kind: string }[];
  settled: { prNumber: number; branch: string }[];
  restored: { prNumber: number; branch: string; kind: string }[];
  flagRaised: { prNumber: number; branch: string; reason: string; signalTs?: number }[];
  logs: string[];
  waiting: { prNumber: number; waitingOn: number[] }[];
  waitingHold: { kind: string; note?: string }[];
  requeued: number[];
} {
  const spawned: { name: string; branch: string; prNumber: number }[] = [];
  const ciSpawned: { name: string; branch: string; prNumber: number }[] = [];
  const conflictSpawned: { name: string; branch: string; prNumber: number }[] = [];
  const blockedSpawned: { name: string; branch: string; prNumber: number }[] = [];
  const reaped: { prNumber: number; branch: string; kind: string }[] = [];
  const settled: { prNumber: number; branch: string }[] = [];
  const restored: { prNumber: number; branch: string; kind: string }[] = [];
  const flagRaised: { prNumber: number; branch: string; reason: string; signalTs?: number }[] = [];
  const logs: string[] = [];
  const waiting: { prNumber: number; waitingOn: number[] }[] = [];
  const waitingHold: { kind: string; note?: string }[] = [];
  const requeued: number[] = [];
  const d: PrReviewDeps = {
    listOpenPRs: async () => [pr(4706)],
    unresolvedInfo: async () => info(2, 1000),
    mergeableInfo: async () => noConflict,
    checksInfo: async () => ci("passing"),
    blockedInfo: async () => ({ blocked: false, headSha: "sha" }),
    mode: () => "autonomous",
    humanChangesRequested: async () => ({ requested: false, latestAt: null }),
    flagState: () => ({ flagged: false, clearedAt: null }),
    raiseFlag: (prNumber, branch, reason, signalTs) => void flagRaised.push({ prNumber, branch, reason, signalTs }),
    inFlightFixKinds: () => [],
    reapFix: (prNumber, branch, kind) => void reaped.push({ prNumber, branch, kind }),
    settleFixStatus: (prNumber, branch) => void settled.push({ prNumber, branch }),
    restoreFixStatus: (prNumber, branch, kind) => void restored.push({ prNumber, branch, kind }),
    blockReason: async () => ({ kind: "other" }),
    prLifecycle: async () => "open",
    markWaiting: (prNumber, _branch, waitingOn, kind, note) => {
      waiting.push({ prNumber, waitingOn });
      waitingHold.push({ kind, note });
    },
    requeue: async (prNumber) => {
      requeued.push(prNumber);
      return null;
    },
    blockedPaneActivity: () => null,
    blockedSettleMs: 2 * 60 * 1000,
    blockedStuckMs: 30 * 60 * 1000,
    now: () => 0,
    reapStaleMs: 90 * 60 * 1000,
    pendingSpawnMaxMs: 6 * 60 * 1000,
    spawnFix: (name, branch, prNumber) => void spawned.push({ name, branch, prNumber }),
    spawnCiFix: (name, branch, prNumber) => void ciSpawned.push({ name, branch, prNumber }),
    spawnConflictFix: (name, branch, prNumber) => void conflictSpawned.push({ name, branch, prNumber }),
    spawnBlockedFix: (name, branch, prNumber) => void blockedSpawned.push({ name, branch, prNumber }),
    log: (m) => void logs.push(m),
    ...overrides,
  };
  return { deps: d, spawned, ciSpawned, conflictSpawned, blockedSpawned, reaped, settled, restored, flagRaised, logs, waiting, waitingHold, requeued };
}

test("fixSessionName is keyed by PR number", () => {
  assert.equal(fixSessionName(4706), "pr-4706-fix");
});

test("ciSessionName is keyed by PR number", () => {
  assert.equal(ciSessionName(4706), "pr-4706-ci");
});

test("reviewOnce spawns a CI fix for a PR with failing CI and no comments", async () => {
  const { deps: d, ciSpawned } = deps({ unresolvedInfo: async () => noComments, checksInfo: async () => ci("failing", "abc") });
  const state = freshReviewState();
  await reviewOnce(state, d);
  assert.deepEqual(ciSpawned, [{ name: "pr-4706-ci", branch: "eng-4706-x", prNumber: 4706 }]);
  assert.equal(state.lastHandledCiSha.get(4706), "abc");
});

test("reviewOnce does not spawn a CI fix for passing/pending/none CI", async () => {
  for (const state of ["passing", "pending", "none"] as CiState[]) {
    const { deps: d, ciSpawned } = deps({ unresolvedInfo: async () => noComments, checksInfo: async () => ci(state) });
    await reviewOnce(freshReviewState(), d);
    assert.equal(ciSpawned.length, 0, `${state} must not spawn`);
  }
});

test("reviewOnce does not re-spawn a CI fix for the same failing SHA", async () => {
  const { deps: d, ciSpawned } = deps({ unresolvedInfo: async () => noComments, checksInfo: async () => ci("failing", "abc") });
  const state = freshReviewState();
  await reviewOnce(state, d);
  await reviewOnce(state, d);
  assert.equal(ciSpawned.length, 1);
});

test("reviewOnce re-spawns a CI fix when the failing SHA changes", async () => {
  let sha = "abc";
  const { deps: d, ciSpawned } = deps({ unresolvedInfo: async () => noComments, checksInfo: async () => ci("failing", sha) });
  const state = freshReviewState();
  await reviewOnce(state, d);
  sha = "def"; // a fix push moved the head; still red
  await reviewOnce(state, d);
  assert.equal(ciSpawned.length, 2);
  assert.equal(state.lastHandledCiSha.get(4706), "def");
});

test("reviewOnce prefers the comment fix and skips CI the same tick when both are actionable", async () => {
  const { deps: d, spawned, ciSpawned } = deps({
    unresolvedInfo: async () => info(1, 1000),
    checksInfo: async () => ci("failing", "abc"),
  });
  const state = freshReviewState();
  await reviewOnce(state, d);
  assert.deepEqual(spawned.map((s) => s.name), ["pr-4706-fix"]);
  assert.equal(ciSpawned.length, 0);
  assert.equal(state.lastHandledCiSha.has(4706), false, "CI SHA is not recorded when CI was skipped");
});

test("reviewOnce does not spawn a CI fix while a just-spawned comment fix is not yet visible", async () => {
  // Comment fix spawned tick 1; not yet in flight (session/window starting).
  // The cross-kind latch must suppress the CI spawn onto the shared worktree.
  const { deps: d, spawned, ciSpawned } = deps({
    unresolvedInfo: async () => info(1, 1000),
    checksInfo: async () => ci("failing", "abc"),
  });
  const state = freshReviewState();
  await reviewOnce(state, d); // spawns the comment fix
  await reviewOnce(state, d); // must NOT spawn CI while the comment fix is unobserved
  assert.equal(spawned.length, 1);
  assert.equal(ciSpawned.length, 0);
});

test("reviewOnce spawns the CI fix after the comment fix has been seen live and finished", async () => {
  let inFlight = false;
  const { deps: d, spawned, ciSpawned } = deps({
    unresolvedInfo: async () => info(1, 1000),
    checksInfo: async () => ci("failing", "abc"),
    inFlightFixKinds: () => (inFlight ? ["fix"] : []),
  });
  const state = freshReviewState();
  await reviewOnce(state, d); // tick 1: spawn comment fix (latch = fix)
  inFlight = true;
  await reviewOnce(state, d); // tick 2: comment fix now visible → clears latch, skips
  inFlight = false;
  await reviewOnce(state, d); // tick 3: comment fix gone → CI failing on unhandled sha spawns
  assert.equal(spawned.length, 1);
  assert.deepEqual(ciSpawned.map((s) => s.name), ["pr-4706-ci"]);
});

test("reviewOnce does not spawn a comment fix while a just-spawned CI fix is not yet visible", async () => {
  // Tick 1 has no comment work, so CI wins and its fix is spawned (latch = ci).
  // Tick 2 a comment arrives before the CI fix is visible; it must be suppressed.
  let comments: UnresolvedInfo = noComments;
  const { deps: d, spawned, ciSpawned } = deps({
    unresolvedInfo: async () => comments,
    checksInfo: async () => ci("failing", "abc"),
  });
  const state = freshReviewState();
  await reviewOnce(state, d); // CI-only failure → spawn CI fix (latch = ci)
  comments = info(1, 2000); // a comment now arrives, CI fix not yet visible
  await reviewOnce(state, d); // must NOT spawn the comment fix onto the shared worktree
  assert.equal(ciSpawned.length, 1);
  assert.equal(spawned.length, 0);
});

test("reviewOnce lets the CI fix through once the mid-spawn latch has aged out unseen", async () => {
  // A conflict fixer that merges, pushes, and closes itself inside one heartbeat
  // is never observed in flight, so nothing clears the latch. Once it is older
  // than pendingSpawnMaxMs it has served its purpose and must stop blocking the
  // CI fix on the new (red) head.
  let now = 0;
  let mergeable: MergeableInfo = merge("conflicting", "old");
  const { deps: d, conflictSpawned, ciSpawned } = deps({
    unresolvedInfo: async () => noComments,
    mergeableInfo: async () => mergeable,
    checksInfo: async () => ci("failing", "new"),
    now: () => now,
    pendingSpawnMaxMs: 6 * 60 * 1000,
  });
  const state = freshReviewState();
  await reviewOnce(state, d); // tick 1: spawn conflict fix (latch = conflict)
  mergeable = noConflict; // the fixer pushed its merge and closed itself, unseen
  now = 3 * 60 * 1000;
  await reviewOnce(state, d); // tick 2: latch still fresh → CI must wait
  assert.equal(ciSpawned.length, 0);
  now = 6 * 60 * 1000;
  await reviewOnce(state, d); // tick 3: latch aged out → CI fix spawns
  assert.equal(conflictSpawned.length, 1);
  assert.deepEqual(ciSpawned.map((s) => s.name), ["pr-4706-ci"]);
});

test("reviewOnce skips CI when a fix is already in flight", async () => {
  const { deps: d, ciSpawned } = deps({
    unresolvedInfo: async () => noComments,
    checksInfo: async () => ci("failing", "abc"),
    inFlightFixKinds: () => ["fix"],
  });
  await reviewOnce(freshReviewState(), d);
  assert.equal(ciSpawned.length, 0);
});

test("conflictSessionName is keyed by PR number", () => {
  assert.equal(conflictSessionName(4706), "pr-4706-conflict");
});

test("reviewOnce spawns a conflict fix for a conflicting PR with no comments and passing CI", async () => {
  const { deps: d, conflictSpawned } = deps({
    unresolvedInfo: async () => noComments,
    mergeableInfo: async () => merge("conflicting", "abc"),
  });
  const state = freshReviewState();
  await reviewOnce(state, d);
  assert.deepEqual(conflictSpawned, [{ name: "pr-4706-conflict", branch: "eng-4706-x", prNumber: 4706 }]);
  assert.equal(state.lastHandledConflictSha.get(4706), "abc");
});

test("reviewOnce does not spawn a conflict fix for mergeable or unknown PRs", async () => {
  for (const s of ["mergeable", "unknown"] as MergeableState[]) {
    const { deps: d, conflictSpawned } = deps({
      unresolvedInfo: async () => noComments,
      mergeableInfo: async () => merge(s),
    });
    await reviewOnce(freshReviewState(), d);
    assert.equal(conflictSpawned.length, 0, `${s} must not spawn`);
  }
});

test("reviewOnce does not re-spawn a conflict fix for the same head SHA", async () => {
  const { deps: d, conflictSpawned } = deps({
    unresolvedInfo: async () => noComments,
    mergeableInfo: async () => merge("conflicting", "abc"),
  });
  const state = freshReviewState();
  await reviewOnce(state, d);
  await reviewOnce(state, d);
  assert.equal(conflictSpawned.length, 1);
});

test("reviewOnce re-spawns a conflict fix when the head SHA moves", async () => {
  let sha = "abc";
  const { deps: d, conflictSpawned } = deps({
    unresolvedInfo: async () => noComments,
    mergeableInfo: async () => merge("conflicting", sha),
  });
  const state = freshReviewState();
  await reviewOnce(state, d);
  sha = "def"; // a human pushed; still conflicting on the new head
  await reviewOnce(state, d);
  assert.equal(conflictSpawned.length, 2);
  assert.equal(state.lastHandledConflictSha.get(4706), "def");
});

test("reviewOnce prefers the comment fix and skips the conflict fix the same tick", async () => {
  const { deps: d, spawned, conflictSpawned } = deps({
    unresolvedInfo: async () => info(1, 1000),
    mergeableInfo: async () => merge("conflicting", "abc"),
  });
  const state = freshReviewState();
  await reviewOnce(state, d);
  assert.deepEqual(spawned.map((s) => s.name), ["pr-4706-fix"]);
  assert.equal(conflictSpawned.length, 0);
  assert.equal(state.lastHandledConflictSha.has(4706), false, "conflict SHA is not recorded when it was skipped");
});

test("reviewOnce prefers the conflict fix over the CI fix the same tick", async () => {
  const { deps: d, conflictSpawned, ciSpawned } = deps({
    unresolvedInfo: async () => noComments,
    mergeableInfo: async () => merge("conflicting", "abc"),
    checksInfo: async () => ci("failing", "abc"),
  });
  const state = freshReviewState();
  await reviewOnce(state, d);
  assert.deepEqual(conflictSpawned.map((s) => s.name), ["pr-4706-conflict"]);
  assert.equal(ciSpawned.length, 0);
  assert.equal(state.lastHandledCiSha.has(4706), false, "CI SHA is not recorded when CI was skipped");
});

test("reviewOnce does not spawn a CI fix while a just-spawned conflict fix is not yet visible", async () => {
  const { deps: d, conflictSpawned, ciSpawned } = deps({
    unresolvedInfo: async () => noComments,
    mergeableInfo: async () => merge("conflicting", "abc"),
    checksInfo: async () => ci("failing", "def"),
  });
  const state = freshReviewState();
  await reviewOnce(state, d); // spawns the conflict fix (latch = conflict)
  await reviewOnce(state, d); // must NOT spawn CI while the conflict fix is unobserved
  assert.equal(conflictSpawned.length, 1);
  assert.equal(ciSpawned.length, 0);
});

test("reviewOnce does not spawn a comment fix while a just-spawned conflict fix is not yet visible", async () => {
  let comments: UnresolvedInfo = noComments;
  const { deps: d, spawned, conflictSpawned } = deps({
    unresolvedInfo: async () => comments,
    mergeableInfo: async () => merge("conflicting", "abc"),
  });
  const state = freshReviewState();
  await reviewOnce(state, d); // conflict-only → spawn conflict fix (latch = conflict)
  comments = info(1, 2000); // a comment now arrives, conflict fix not yet visible
  await reviewOnce(state, d); // must NOT spawn the comment fix onto the shared worktree
  assert.equal(conflictSpawned.length, 1);
  assert.equal(spawned.length, 0);
});

test("reviewOnce skips a conflict fix when a fix is already in flight", async () => {
  const { deps: d, conflictSpawned } = deps({
    unresolvedInfo: async () => noComments,
    mergeableInfo: async () => merge("conflicting", "abc"),
    inFlightFixKinds: () => ["fix"],
  });
  await reviewOnce(freshReviewState(), d);
  assert.equal(conflictSpawned.length, 0);
});

test("reviewOnce continues to the next PR when one PR's mergeable info throws", async () => {
  const { deps: d, conflictSpawned, logs } = deps({
    listOpenPRs: async () => [pr(1), pr(2)],
    unresolvedInfo: async () => noComments,
    mergeableInfo: async (n) => {
      if (n === 1) throw new Error("gh mergeable 502");
      return merge("conflicting", "abc");
    },
  });
  await reviewOnce(freshReviewState(), d);
  assert.deepEqual(conflictSpawned.map((s) => s.name), ["pr-2-conflict"]);
  assert.ok(logs.some((l) => /gh mergeable 502/.test(l)));
});

test("reviewOnce spawns a fix for a PR with a new other-authored comment", async () => {
  const { deps: d, spawned } = deps();
  await reviewOnce(freshReviewState(), d);
  assert.deepEqual(spawned, [{ name: "pr-4706-fix", branch: "eng-4706-x", prNumber: 4706 }]);
});

test("reviewOnce records the handled timestamp so the same round does not re-spawn", async () => {
  const { deps: d, spawned } = deps();
  const state = freshReviewState();
  await reviewOnce(state, d);
  await reviewOnce(state, d); // same newestOtherCommentAt=1000
  assert.equal(spawned.length, 1);
  assert.equal(state.lastHandledAt.get(4706), 1000);
});

test("reviewOnce re-spawns when a newer comment arrives", async () => {
  let ts = 1000;
  const { deps: d, spawned } = deps({ unresolvedInfo: async () => info(1, ts) });
  const state = freshReviewState();
  await reviewOnce(state, d); // handles 1000
  ts = 2000; // new comment
  await reviewOnce(state, d); // handles 2000
  assert.equal(spawned.length, 2);
  assert.equal(state.lastHandledAt.get(4706), 2000);
});

test("reviewOnce does not loop on deliberately-left threads (older timestamp)", async () => {
  const { deps: d, spawned } = deps({ unresolvedInfo: async () => info(3, 1000) });
  const state = freshReviewState();
  state.lastHandledAt.set(4706, 1000); // already handled up to here
  await reviewOnce(state, d);
  assert.equal(spawned.length, 0);
});

test("reviewOnce skips when only the viewer's own replies remain (null timestamp)", async () => {
  const { deps: d, spawned } = deps({ unresolvedInfo: async () => info(2, null) });
  await reviewOnce(freshReviewState(), d);
  assert.equal(spawned.length, 0);
});

test("reviewOnce fixes draft PRs like any other", async () => {
  const { deps: d, spawned } = deps({ listOpenPRs: async () => [pr(1, { isDraft: true })] });
  await reviewOnce(freshReviewState(), d);
  assert.deepEqual(spawned.map((s) => s.name), ["pr-1-fix"]);
});

test("reviewOnce skips a PR with no unresolved threads", async () => {
  const { deps: d, spawned } = deps({ unresolvedInfo: async () => info(0, null) });
  await reviewOnce(freshReviewState(), d);
  assert.equal(spawned.length, 0);
});

test("reviewOnce skips a PR whose fix is already in flight", async () => {
  const { deps: d, spawned } = deps({ inFlightFixKinds: (n) => (n === 4706 ? ["fix"] : []) });
  await reviewOnce(freshReviewState(), d);
  assert.equal(spawned.length, 0);
});

test("reviewOnce swallows a listOpenPRs failure without throwing or spawning", async () => {
  const { deps: d, spawned, logs } = deps({
    listOpenPRs: async () => {
      throw new Error("gh 500");
    },
  });
  await reviewOnce(freshReviewState(), d); // must not throw
  assert.equal(spawned.length, 0);
  assert.ok(logs.some((l) => /gh 500/.test(l)));
});

test("reviewOnce continues to the next PR when one PR's thread info throws", async () => {
  const { deps: d, spawned, logs } = deps({
    listOpenPRs: async () => [pr(1), pr(2)],
    unresolvedInfo: async (n) => {
      if (n === 1) throw new Error("graphql 502");
      return info(1, 1000);
    },
  });
  await reviewOnce(freshReviewState(), d);
  assert.deepEqual(spawned.map((s) => s.name), ["pr-2-fix"]);
  assert.ok(logs.some((l) => /graphql 502/.test(l)));
});

test("reviewOnce reaps a conflict fix once the PR is mergeable", async () => {
  const { deps: d, reaped } = deps({
    inFlightFixKinds: () => ["conflict"],
    mergeableInfo: async () => merge("mergeable", "abc"),
  });
  await reviewOnce(freshReviewState(), d);
  assert.deepEqual(reaped, [{ prNumber: 4706, branch: "eng-4706-x", kind: "conflict" }]);
});

test("reviewOnce does not reap a conflict fix while still conflicting or unknown", async () => {
  for (const state of ["conflicting", "unknown"] as const) {
    const { deps: d, reaped } = deps({
      inFlightFixKinds: () => ["conflict"],
      mergeableInfo: async () => merge(state, "abc"),
    });
    await reviewOnce(freshReviewState(), d);
    assert.equal(reaped.length, 0, `state ${state} must not reap`);
  }
});

test("reviewOnce reaps a CI fix once checks are passing", async () => {
  const { deps: d, reaped } = deps({
    inFlightFixKinds: () => ["ci"],
    checksInfo: async () => ci("passing", "abc"),
  });
  await reviewOnce(freshReviewState(), d);
  assert.deepEqual(reaped.map((r) => r.kind), ["ci"]);
});

test("reviewOnce does not reap a CI fix while failing or pending", async () => {
  for (const state of ["failing", "pending"] as const) {
    const { deps: d, reaped } = deps({
      inFlightFixKinds: () => ["ci"],
      checksInfo: async () => ci(state, "abc"),
    });
    await reviewOnce(freshReviewState(), d);
    assert.equal(reaped.length, 0, `state ${state} must not reap`);
  }
});

test("reviewOnce never objective-reaps a comment fix (backstop only)", async () => {
  const { deps: d, reaped } = deps({ inFlightFixKinds: () => ["fix"] });
  await reviewOnce(freshReviewState(), d); // mergeable + passing by default, but kind is comment
  assert.equal(reaped.length, 0);
});

test("reviewOnce reaps any in-flight fix once it has been in flight past reapStaleMs", async () => {
  let clock = 0;
  const { deps: d, reaped } = deps({
    inFlightFixKinds: () => ["fix"],
    mergeableInfo: async () => merge("conflicting", "abc"), // objective NOT met
    checksInfo: async () => ci("failing", "abc"),
    now: () => clock,
    reapStaleMs: 1000,
  });
  const state = freshReviewState();
  await reviewOnce(state, d); // clock=0: first sighting, timer starts, not stale
  assert.equal(reaped.length, 0);
  clock = 1000; // exactly reapStaleMs later
  await reviewOnce(state, d);
  assert.deepEqual(reaped.map((r) => r.kind), ["fix"]);
});

test("reviewOnce does not reap on the tick a fix is first seen", async () => {
  const { deps: d, reaped } = deps({
    inFlightFixKinds: () => ["fix"],
    now: () => 5_000_000,
    reapStaleMs: 1000,
  });
  await reviewOnce(freshReviewState(), d); // fresh state: firstSeen = now, elapsed 0
  assert.equal(reaped.length, 0);
});

test("reviewOnce does not reap when the objective read throws", async () => {
  const { deps: d, reaped, logs } = deps({
    inFlightFixKinds: () => ["conflict"],
    mergeableInfo: async () => {
      throw new Error("gh mergeable 502");
    },
  });
  await reviewOnce(freshReviewState(), d);
  assert.equal(reaped.length, 0);
  assert.ok(logs.some((l) => /gh mergeable 502/.test(l)));
});

test("reviewOnce reap does not clear the handled-SHA maps (anti-loop preserved)", async () => {
  const { deps: d } = deps({
    inFlightFixKinds: () => ["conflict"],
    mergeableInfo: async () => merge("mergeable", "abc"),
  });
  const state = freshReviewState();
  state.lastHandledConflictSha.set(4706, "old");
  await reviewOnce(state, d);
  assert.equal(state.lastHandledConflictSha.get(4706), "old");
});

test("reviewOnce prunes a fix timer once the kind is no longer in flight", async () => {
  let kinds: FixKind[] = ["fix"];
  const { deps: d } = deps({
    inFlightFixKinds: () => kinds,
    now: () => 0,
    reapStaleMs: 1000,
  });
  const state = freshReviewState();
  await reviewOnce(state, d); // records fixSeenAt "4706:fix" = 0
  assert.equal(state.fixSeenAt.get("4706:fix"), 0);
  kinds = [];
  await reviewOnce(state, d); // no longer in flight -> pruned
  assert.equal(state.fixSeenAt.has("4706:fix"), false);
});

test("supervised: a human changes-requested review flags the PR and spawns nothing", async () => {
  const { deps: d, flagRaised, spawned, ciSpawned, conflictSpawned } = deps({
    mode: () => "supervised",
    humanChangesRequested: async () => ({ requested: true, latestAt: 500 }),
    unresolvedInfo: async () => info(1, 1000, { trustedTs: 1000, humanTs: null }),
    mergeableInfo: async () => merge("conflicting", "abc"),
    checksInfo: async () => ci("failing", "abc"),
  });
  await reviewOnce(freshReviewState(), d);
  assert.deepEqual(flagRaised, [{ prNumber: 4706, branch: "eng-4706-x", reason: "changes-requested", signalTs: 500 }]);
  assert.equal(spawned.length + ciSpawned.length + conflictSpawned.length, 0);
});

test("supervised: a human comment flags the PR and spawns nothing", async () => {
  const { deps: d, flagRaised, spawned, ciSpawned, conflictSpawned } = deps({
    mode: () => "supervised",
    unresolvedInfo: async () => info(2, 1500, { trustedTs: 900, humanTs: 1500 }),
    mergeableInfo: async () => merge("conflicting", "abc"),
    checksInfo: async () => ci("failing", "abc"),
  });
  await reviewOnce(freshReviewState(), d);
  assert.deepEqual(flagRaised, [{ prNumber: 4706, branch: "eng-4706-x", reason: "human-comment", signalTs: 1500 }]);
  assert.equal(spawned.length + ciSpawned.length + conflictSpawned.length, 0);
});

test("supervised: trusted-only comments spawn a fix and raise nothing", async () => {
  const { deps: d, flagRaised, spawned } = deps({
    mode: () => "supervised",
    unresolvedInfo: async () => info(1, 1000, { trustedTs: 1000, humanTs: null }),
  });
  const state = freshReviewState();
  await reviewOnce(state, d);
  assert.equal(flagRaised.length, 0);
  assert.deepEqual(spawned.map((s) => s.name), ["pr-4706-fix"]);
  assert.equal(state.lastHandledAt.get(4706), 1000);
});

test("supervised: an already-flagged PR (e.g. manual flag) gets no fix work", async () => {
  const { deps: d, spawned, ciSpawned, conflictSpawned, blockedSpawned } = deps({
    mode: () => "supervised",
    flagState: () => ({ flagged: true, clearedAt: null }),
    unresolvedInfo: async () => info(1, 1000, { trustedTs: 1000, humanTs: null }),
    mergeableInfo: async () => merge("conflicting", "abc"),
    checksInfo: async () => ci("failing", "abc"),
    blockedInfo: async () => ({ blocked: true, headSha: "abc" }),
  });
  await reviewOnce(freshReviewState(), d);
  assert.equal(spawned.length + ciSpawned.length + conflictSpawned.length + blockedSpawned.length, 0);
});

test("supervised: an acknowledged human comment neither flags nor blocks trusted work", async () => {
  const { deps: d, flagRaised, spawned } = deps({
    mode: () => "supervised",
    flagState: () => ({ flagged: false, clearedAt: 2000 }),
    unresolvedInfo: async () => info(2, 2500, { trustedTs: 2500, humanTs: 1500 }),
  });
  await reviewOnce(freshReviewState(), d);
  assert.equal(flagRaised.length, 0);
  assert.deepEqual(spawned.map((s) => s.name), ["pr-4706-fix"]);
});

test("supervised: an acknowledged changes-requested review does not re-flag", async () => {
  const { deps: d, flagRaised } = deps({
    mode: () => "supervised",
    flagState: () => ({ flagged: false, clearedAt: 2000 }),
    humanChangesRequested: async () => ({ requested: true, latestAt: 500 }),
    unresolvedInfo: async () => noComments,
  });
  await reviewOnce(freshReviewState(), d);
  assert.equal(flagRaised.length, 0);
});

test("supervised: flags changes-requested even while a fix is in flight", async () => {
  const { deps: d, flagRaised } = deps({
    mode: () => "supervised",
    humanChangesRequested: async () => ({ requested: true, latestAt: 500 }),
    inFlightFixKinds: () => ["fix"],
  });
  await reviewOnce(freshReviewState(), d);
  // The harness default carries an unresolved human comment too, so both human
  // signals report; emitFlagged dedupes them into the one flag downstream.
  assert.deepEqual(
    flagRaised.map((f) => f.reason),
    ["changes-requested", "human-comment"],
  );
});

test("supervised: raises on every tick the block persists (emitFlagged dedupes)", async () => {
  const { deps: d, flagRaised } = deps({
    mode: () => "supervised",
    humanChangesRequested: async () => ({ requested: true, latestAt: 500 }),
    unresolvedInfo: async () => noComments,
  });
  const state = freshReviewState();
  await reviewOnce(state, d);
  await reviewOnce(state, d);
  assert.equal(flagRaised.length, 2);
});

test("supervised: draft PRs flag on human review signals like any other", async () => {
  const { deps: d, flagRaised } = deps({
    mode: () => "supervised",
    listOpenPRs: async () => [pr(1, { isDraft: true })],
    humanChangesRequested: async () => ({ requested: true, latestAt: 500 }),
    unresolvedInfo: async () => noComments,
  });
  await reviewOnce(freshReviewState(), d);
  assert.equal(flagRaised.length, 1);
});

test("supervised: still handles trusted comments when the review decision read throws", async () => {
  const { deps: d, spawned, logs } = deps({
    mode: () => "supervised",
    humanChangesRequested: async () => {
      throw new Error("gh decision 502");
    },
    unresolvedInfo: async () => info(1, 1000, { trustedTs: 1000, humanTs: null }),
  });
  await reviewOnce(freshReviewState(), d);
  assert.deepEqual(spawned.map((s) => s.name), ["pr-4706-fix"]);
  assert.ok(logs.some((l) => /gh decision 502/.test(l)));
});

test("autonomous: never reads the review decision and never flags", async () => {
  let crReads = 0;
  const { deps: d, flagRaised, spawned } = deps({
    humanChangesRequested: async () => {
      crReads++;
      return { requested: true, latestAt: 500 };
    },
  });
  await reviewOnce(freshReviewState(), d);
  assert.equal(crReads, 0);
  assert.equal(flagRaised.length, 0);
  assert.deepEqual(spawned.map((s) => s.name), ["pr-4706-fix"]);
});

test("autonomous: a raised flag does not block fix work", async () => {
  const { deps: d, spawned } = deps({
    flagState: () => ({ flagged: true, clearedAt: null }),
    unresolvedInfo: async () => info(2, 1000),
  });
  await reviewOnce(freshReviewState(), d);
  assert.deepEqual(spawned.map((s) => s.name), ["pr-4706-fix"]);
});

test("autonomous: human comments spawn a comment fix like any other", async () => {
  const { deps: d, spawned } = deps({
    unresolvedInfo: async () => info(2, 1500, { trustedTs: null, humanTs: 1500 }),
  });
  const state = freshReviewState();
  await reviewOnce(state, d);
  assert.deepEqual(spawned.map((s) => s.name), ["pr-4706-fix"]);
  assert.equal(state.lastHandledAt.get(4706), 1500);
});

test("blockedSessionName is keyed by PR number", () => {
  assert.equal(blockedSessionName(4929), "pr-4929-blocked");
});

test("reviewOnce spawns a blocked fix for a blocked PR with no comments/conflict/CI work", async () => {
  const { deps: d, blockedSpawned } = deps({
    unresolvedInfo: async () => noComments,
    blockedInfo: async () => ({ blocked: true, headSha: "abc" }),
  });
  const state = freshReviewState();
  await reviewOnce(state, d);
  assert.deepEqual(blockedSpawned, [{ name: "pr-4706-blocked", branch: "eng-4706-x", prNumber: 4706 }]);
  assert.equal(state.lastHandledBlockedSha.get(4706), "abc");
});

test("reviewOnce does not spawn a blocked fix when the PR is not blocked", async () => {
  const { deps: d, blockedSpawned } = deps({
    unresolvedInfo: async () => noComments,
    blockedInfo: async () => ({ blocked: false, headSha: "abc" }),
  });
  await reviewOnce(freshReviewState(), d);
  assert.equal(blockedSpawned.length, 0);
});

test("reviewOnce does not re-spawn a blocked fix for the same blocked SHA", async () => {
  const { deps: d, blockedSpawned } = deps({
    unresolvedInfo: async () => noComments,
    blockedInfo: async () => ({ blocked: true, headSha: "abc" }),
  });
  const state = freshReviewState();
  await reviewOnce(state, d);
  await reviewOnce(state, d);
  assert.equal(blockedSpawned.length, 1);
});

test("reviewOnce re-spawns a blocked fix when the blocked SHA changes", async () => {
  let sha = "abc";
  const { deps: d, blockedSpawned } = deps({
    unresolvedInfo: async () => noComments,
    blockedInfo: async () => ({ blocked: true, headSha: sha }),
  });
  const state = freshReviewState();
  await reviewOnce(state, d);
  sha = "def";
  await reviewOnce(state, d);
  assert.equal(blockedSpawned.length, 2);
});

test("a blocked PR takes precedence over its own failing CI (no CI fix spawned)", async () => {
  const { deps: d, blockedSpawned, ciSpawned } = deps({
    unresolvedInfo: async () => noComments,
    blockedInfo: async () => ({ blocked: true, headSha: "abc" }),
    checksInfo: async () => ci("failing", "abc"),
  });
  await reviewOnce(freshReviewState(), d);
  assert.equal(blockedSpawned.length, 1);
  assert.equal(ciSpawned.length, 0);
});

test("a conflicting blocked PR resolves the conflict first (no blocked fix this tick)", async () => {
  const { deps: d, blockedSpawned, conflictSpawned } = deps({
    unresolvedInfo: async () => noComments,
    mergeableInfo: async () => merge("conflicting", "abc"),
    blockedInfo: async () => ({ blocked: true, headSha: "abc" }),
  });
  await reviewOnce(freshReviewState(), d);
  assert.equal(conflictSpawned.length, 1);
  assert.equal(blockedSpawned.length, 0);
});

test("reviewOnce never reaps a blocked fix, even once the label is gone", async () => {
  // The fix-pr-blocked skill owns the blocked lifecycle (fix, relabel, self-close).
  // The daemon must not reap it even when its objective looks met.
  const { deps: d, reaped } = deps({
    inFlightFixKinds: () => ["blocked"] as FixKind[],
    blockedInfo: async () => ({ blocked: false, headSha: "abc" }),
  });
  await reviewOnce(freshReviewState(), d);
  assert.equal(reaped.length, 0);
});

test("reviewOnce never reaps a blocked fix, even past reapStaleMs", async () => {
  let clock = 0;
  const { deps: d, reaped } = deps({
    inFlightFixKinds: () => ["blocked"] as FixKind[],
    blockedInfo: async () => ({ blocked: false, headSha: "abc" }),
    now: () => clock,
    reapStaleMs: 1000,
  });
  const state = freshReviewState();
  await reviewOnce(state, d);
  clock = 1_000_000; // far past the stale threshold
  await reviewOnce(state, d);
  assert.equal(reaped.length, 0);
});

test("sessionNameFor covers owner", () => {
  assert.equal(sessionNameFor("owner", 7), "pr-7-owner");
});

test("reviewOnce never reaps an owner fix on objective", async () => {
  let clock = 0;
  const { deps: d, reaped } = deps({
    inFlightFixKinds: () => ["owner"] as FixKind[],
    now: () => clock,
    reapStaleMs: 1000,
  });
  const state = freshReviewState();
  await reviewOnce(state, d);
  clock = 500;
  await reviewOnce(state, d);
  assert.equal(reaped.length, 0);
  clock = 1_000_000;
  await reviewOnce(state, d);
  assert.equal(reaped.length, 1);
  assert.equal(reaped[0]?.kind, "owner");
});

test("reviewOnce spawns nothing while an owner fix runs", async () => {
  const { deps: d, spawned } = deps({
    inFlightFixKinds: () => ["owner"] as FixKind[],
    unresolvedInfo: async () => info(2, 5000),
  });
  await reviewOnce(freshReviewState(), d);
  assert.equal(spawned.length, 0);
});

test("reviewOnce does not reap a blocked fix while the label remains", async () => {
  const { deps: d, reaped } = deps({
    inFlightFixKinds: () => ["blocked"] as FixKind[],
    blockedInfo: async () => ({ blocked: true, headSha: "abc" }),
  });
  await reviewOnce(freshReviewState(), d);
  assert.equal(reaped.length, 0);
});

test("reviewOnce keeps a running blocked fix from spawning other fix kinds", async () => {
  const { deps: d, spawned, ciSpawned, conflictSpawned, blockedSpawned } = deps({
    inFlightFixKinds: () => ["blocked"] as FixKind[],
    unresolvedInfo: async () => info(2, 5000),
    mergeableInfo: async () => merge("conflicting", "abc"),
    checksInfo: async () => ci("failing", "abc"),
    blockedInfo: async () => ({ blocked: true, headSha: "abc" }),
  });
  await reviewOnce(freshReviewState(), d);
  assert.equal(spawned.length + ciSpawned.length + conflictSpawned.length + blockedSpawned.length, 0);
});

test("a new human comment flags the row even while a fixer is in flight", async () => {
  const h = deps({
    mode: () => "supervised",
    inFlightFixKinds: () => ["fix"],
    unresolvedInfo: async () => info(1, 5000, { humanTs: 5000 }),
  });
  await reviewOnce(freshReviewState(), h.deps);
  assert.deepEqual(
    h.flagRaised.map((f) => f.reason),
    ["human-comment"],
  );
  // The running fixer is still the review step's to reap, not to pre-empt.
  assert.deepEqual(h.spawned, []);
});

test("an acknowledged human comment does not re-flag a PR with a fixer in flight", async () => {
  const h = deps({
    mode: () => "supervised",
    inFlightFixKinds: () => ["fix"],
    flagState: () => ({ flagged: false, clearedAt: 6000 }),
    unresolvedInfo: async () => info(1, 5000, { humanTs: 5000 }),
  });
  await reviewOnce(freshReviewState(), h.deps);
  assert.deepEqual(h.flagRaised, []);
});

test("a failed thread read does not stop the in-flight fixer from being reaped", async () => {
  const h = deps({
    mode: () => "supervised",
    inFlightFixKinds: () => ["fix"],
    unresolvedInfo: async () => {
      throw new Error("gh down");
    },
    now: () => 100 * 60 * 1000,
  });
  const state = freshReviewState();
  state.fixSeenAt.set("4706:fix", 0);
  await reviewOnce(state, h.deps);
  assert.deepEqual(
    h.reaped.map((r) => r.kind),
    ["fix"],
  );
});

test("reviewOnce settles the fix status once no fixer is in flight or starting", async () => {
  const { deps: d, settled } = deps({ unresolvedInfo: async () => noComments });
  await reviewOnce(freshReviewState(), d);
  assert.deepEqual(settled, [{ prNumber: 4706, branch: "eng-4706-x" }]);
});

test("reviewOnce leaves the fix status alone while a fixer is in flight", async () => {
  const { deps: d, settled } = deps({ inFlightFixKinds: () => ["ci"] });
  await reviewOnce(freshReviewState(), d);
  assert.equal(settled.length, 0);
});

test("reviewOnce leaves the fix status alone while a just-spawned fixer is not yet visible", async () => {
  const { deps: d, ciSpawned, settled } = deps({ unresolvedInfo: async () => noComments, checksInfo: async () => ci("failing", "abc") });
  const state = freshReviewState();
  await reviewOnce(state, d); // settles, then spawns the CI fix
  await reviewOnce(state, d); // fixer still starting: must not settle
  assert.equal(ciSpawned.length, 1);
  assert.equal(settled.length, 1);
});

test("reviewOnce settles the fix status of a flagged PR too", async () => {
  const { deps: d, settled } = deps({
    mode: () => "supervised",
    flagState: () => ({ flagged: true, clearedAt: null }),
    unresolvedInfo: async () => info(1, 1000, { humanTs: 1000 }),
  });
  await reviewOnce(freshReviewState(), d);
  assert.equal(settled.length, 1);
});

test("reviewOnce restores the status of each fixer it sees in flight", async () => {
  const { deps: d, restored } = deps({ inFlightFixKinds: () => ["ci"] });
  await reviewOnce(freshReviewState(), d);
  assert.deepEqual(restored, [{ prNumber: 4706, branch: "eng-4706-x", kind: "ci" }]);
});

test("reviewOnce reads the flag state by PR number as well as branch", async () => {
  const seen: [number, string][] = [];
  const { deps: d } = deps({
    mode: () => "supervised",
    flagState: (prNumber, branch) => {
      seen.push([prNumber, branch]);
      return { flagged: false, clearedAt: null };
    },
  });
  await reviewOnce(freshReviewState(), d);
  assert.deepEqual(seen, [[4706, "eng-4706-x"]]);
});

const MIN = 60 * 1000;

test("an idle blocked window is closed once the PR conflicts, then a conflict fix spawns", async () => {
  let windowOpen = true;
  const h = deps({
    inFlightFixKinds: () => (windowOpen ? (["blocked"] as FixKind[]) : []),
    reapFix: () => void (windowOpen = false),
    blockedPaneActivity: () => ({ working: false, quietMs: 5 * MIN }),
    mergeableInfo: async () => merge("conflicting", "abc"),
    blockedInfo: async () => ({ blocked: true, headSha: "abc" }),
    unresolvedInfo: async () => info(0, null),
  });
  const state = freshReviewState();
  await reviewOnce(state, h.deps);
  assert.equal(windowOpen, false);
  assert.equal(h.conflictSpawned.length, 0);
  await reviewOnce(state, h.deps);
  assert.deepEqual(h.conflictSpawned, [{ name: "pr-4706-conflict", branch: "eng-4706-x", prNumber: 4706 }]);
});

test("an idle blocked window is closed once the blocked label is gone", async () => {
  const h = deps({
    inFlightFixKinds: () => ["blocked"] as FixKind[],
    blockedPaneActivity: () => ({ working: false, quietMs: 5 * MIN }),
    blockedInfo: async () => ({ blocked: false, headSha: "abc" }),
  });
  await reviewOnce(freshReviewState(), h.deps);
  assert.deepEqual(h.reaped, [{ prNumber: 4706, branch: "eng-4706-x", kind: "blocked" }]);
});

test("an actively working blocked window is never closed", async () => {
  const h = deps({
    inFlightFixKinds: () => ["blocked"] as FixKind[],
    blockedPaneActivity: () => ({ working: true, quietMs: 60 * MIN }),
    mergeableInfo: async () => merge("conflicting", "abc"),
    blockedInfo: async () => ({ blocked: false, headSha: "abc" }),
  });
  await reviewOnce(freshReviewState(), h.deps);
  assert.equal(h.reaped.length, 0);
});

test("a blocked window with unreadable activity is never closed", async () => {
  const h = deps({
    inFlightFixKinds: () => ["blocked"] as FixKind[],
    blockedPaneActivity: () => null,
    mergeableInfo: async () => merge("conflicting", "abc"),
  });
  await reviewOnce(freshReviewState(), h.deps);
  assert.equal(h.reaped.length, 0);
});

test("a blocked window still blocked and clean with main is left alone until it goes idle past the stuck threshold", async () => {
  let quietMs = 5 * MIN;
  const h = deps({
    inFlightFixKinds: () => ["blocked"] as FixKind[],
    blockedPaneActivity: () => ({ working: false, quietMs }),
    blockedInfo: async () => ({ blocked: true, headSha: "abc" }),
  });
  const state = freshReviewState();
  await reviewOnce(state, h.deps);
  assert.equal(h.reaped.length, 0);
  quietMs = 31 * MIN;
  await reviewOnce(state, h.deps);
  assert.deepEqual(h.reaped, [{ prNumber: 4706, branch: "eng-4706-x", kind: "blocked" }]);
});

test("a freshly quiet blocked window is not closed even when the PR conflicts", async () => {
  const h = deps({
    inFlightFixKinds: () => ["blocked"] as FixKind[],
    blockedPaneActivity: () => ({ working: false, quietMs: 10_000 }),
    mergeableInfo: async () => merge("conflicting", "abc"),
  });
  await reviewOnce(freshReviewState(), h.deps);
  assert.equal(h.reaped.length, 0);
});

const queueConflict = (commentAt = "t1", waitingOn = [8062, 8081]): BlockReason => ({ kind: "conflict", waitingOn, commentAt });

test("a queue merge conflict block records waiting and spawns no session", async () => {
  const h = deps({
    blockedInfo: async () => ({ blocked: true, headSha: "abc" }),
    unresolvedInfo: async () => info(0, null),
    blockReason: async () => queueConflict(),
  });
  await reviewOnce(freshReviewState(), h.deps);
  assert.deepEqual(h.waiting, [{ prNumber: 4706, waitingOn: [8062, 8081] }]);
  assert.equal(h.blockedSpawned.length, 0);
  assert.equal(h.requeued.length, 0);
});

test("a waiting PR stays held while any sibling is still open", async () => {
  const life: Record<number, PrLifecycle> = { 8062: "merged", 8081: "open" };
  const h = deps({
    blockedInfo: async () => ({ blocked: true, headSha: "abc" }),
    unresolvedInfo: async () => info(0, null),
    blockReason: async () => queueConflict(),
    prLifecycle: async (n) => life[n],
  });
  const state = freshReviewState();
  await reviewOnce(state, h.deps);
  await reviewOnce(state, h.deps);
  assert.equal(h.requeued.length, 0);
  assert.deepEqual(h.waiting.map((w) => w.waitingOn), [[8062, 8081], [8081]]);
});

test("a waiting PR drops merged and closed siblings from the row and keeps the open ones", async () => {
  const life: Record<number, PrLifecycle> = { 8062: "open", 8081: "open", 8083: "open" };
  const h = deps({
    blockedInfo: async () => ({ blocked: true, headSha: "abc" }),
    unresolvedInfo: async () => info(0, null),
    blockReason: async () => queueConflict("t1", [8062, 8081, 8083]),
    prLifecycle: async (n) => life[n],
  });
  const state = freshReviewState();
  await reviewOnce(state, h.deps);
  life[8062] = "merged";
  life[8081] = "closed";
  await reviewOnce(state, h.deps);
  await reviewOnce(state, h.deps);
  assert.deepEqual(h.waiting.map((w) => w.waitingOn), [[8062, 8081, 8083], [8083]]);
  assert.deepEqual(h.waitingHold.map((w) => w.kind), ["landing", "landing"]);
});

test("a queue-conflict wait carries the open sibling's needs-approval note", async () => {
  const h = deps({
    blockedInfo: async () => ({ blocked: true, headSha: "abc" }),
    unresolvedInfo: async () => info(0, null),
    blockReason: async () => queueConflict("t1", [8062]),
    holderNote: (n) => (n === 8062 ? "needs approval" : undefined),
  });
  await reviewOnce(freshReviewState(), h.deps);
  assert.deepEqual(h.waitingHold, [{ kind: "landing", note: "needs approval" }]);
});

test("an overlap hold shows only the overlapping PR, with its note", async () => {
  const life: Record<number, PrLifecycle> = { 8062: "merged", 8081: "merged" };
  const h = deps({
    blockedInfo: async () => ({ blocked: true, headSha: "abc" }),
    unresolvedInfo: async () => info(0, null),
    blockReason: async () => queueConflict(),
    prLifecycle: async (n) => life[n] ?? "open",
    requeue: async () => 8090,
    holderNote: (n) => (n === 8090 ? "needs approval" : undefined),
  });
  const state = freshReviewState();
  await reviewOnce(state, h.deps);
  await reviewOnce(state, h.deps);
  assert.deepEqual(h.waiting.at(-1), { prNumber: 4706, waitingOn: [8090] });
  assert.deepEqual(h.waitingHold.at(-1), { kind: "overlap", note: "needs approval" });
});

test("once every sibling landed and the PR is mergeable it is re-queued with no session", async () => {
  const life: Record<number, PrLifecycle> = { 8062: "open", 8081: "open" };
  const h = deps({
    blockedInfo: async () => ({ blocked: true, headSha: "abc" }),
    unresolvedInfo: async () => info(0, null),
    blockReason: async () => queueConflict(),
    prLifecycle: async (n) => life[n],
  });
  const state = freshReviewState();
  await reviewOnce(state, h.deps);
  life[8062] = "merged";
  life[8081] = "closed";
  await reviewOnce(state, h.deps);
  assert.deepEqual(h.requeued, [4706]);
  assert.equal(h.blockedSpawned.length, 0);
});

test("once every sibling landed and the PR conflicts with main the conflict path takes over", async () => {
  let state = "mergeable" as MergeableState;
  const life: Record<number, PrLifecycle> = { 8062: "open", 8081: "open" };
  const h = deps({
    blockedInfo: async () => ({ blocked: true, headSha: "abc" }),
    unresolvedInfo: async () => info(0, null),
    mergeableInfo: async () => merge(state, "abc"),
    blockReason: async () => queueConflict(),
    prLifecycle: async (n) => life[n],
  });
  const rs = freshReviewState();
  await reviewOnce(rs, h.deps);
  life[8062] = "merged";
  life[8081] = "merged";
  state = "conflicting";
  await reviewOnce(rs, h.deps);
  assert.equal(h.requeued.length, 0);
  assert.equal(h.conflictSpawned.length, 1);
});

test("a re-block at the same head with a new failure comment re-enters waiting", async () => {
  let at = "t1";
  const h = deps({
    blockedInfo: async () => ({ blocked: true, headSha: "abc" }),
    unresolvedInfo: async () => info(0, null),
    blockReason: async () => queueConflict(at, at === "t1" ? [8062] : [9000]),
    prLifecycle: async (n) => (n === 8062 ? "merged" : "open"),
  });
  const state = freshReviewState();
  await reviewOnce(state, h.deps); // waits, sees 8062 landed on the same tick, re-queues
  assert.deepEqual(h.requeued, [4706]);
  at = "t2";
  await reviewOnce(state, h.deps);
  assert.deepEqual(h.waiting.map((w) => w.waitingOn), [[8062], [9000]]);
  assert.equal(h.blockedSpawned.length, 0);
});

test("a re-block showing the already-handled failure comment goes to a session", async () => {
  const h = deps({
    blockedInfo: async () => ({ blocked: true, headSha: "abc" }),
    unresolvedInfo: async () => info(0, null),
    blockReason: async () => queueConflict("t1", [8062]),
    prLifecycle: async () => "merged",
  });
  const state = freshReviewState();
  await reviewOnce(state, h.deps);
  await reviewOnce(state, h.deps);
  assert.equal(h.requeued.length, 1);
  assert.equal(h.blockedSpawned.length, 1);
});

test("a non-conflict block or an unreadable comment still goes to the blocked fix session", async () => {
  const other = deps({
    blockedInfo: async () => ({ blocked: true, headSha: "abc" }),
    unresolvedInfo: async () => info(0, null),
  });
  await reviewOnce(freshReviewState(), other.deps);
  assert.equal(other.blockedSpawned.length, 1);
  const failing = deps({
    blockedInfo: async () => ({ blocked: true, headSha: "abc" }),
    unresolvedInfo: async () => info(0, null),
    blockReason: async () => {
      throw new Error("gh down");
    },
  });
  await reviewOnce(freshReviewState(), failing.deps);
  assert.equal(failing.blockedSpawned.length, 1);
});

test("a re-queue that overlaps a queued PR waits on it, then re-queues once it lands", async () => {
  let holder: number | null = 8082;
  const life: Record<number, PrLifecycle> = { 8062: "merged", 8082: "open" };
  const h = deps({
    blockedInfo: async () => ({ blocked: true, headSha: "abc" }),
    unresolvedInfo: async () => info(0, null),
    blockReason: async () => queueConflict("t1", [8062]),
    prLifecycle: async (n) => life[n],
    requeue: async (n) => {
      h.requeued.push(n);
      return holder;
    },
  });
  const state = freshReviewState();
  await reviewOnce(state, h.deps); // siblings landed, but 8082 holds the queue
  assert.deepEqual(h.waiting.map((w) => w.waitingOn), [[8062], [8082]]);
  await reviewOnce(state, h.deps); // still waiting on 8082
  assert.equal(h.requeued.length, 1);
  life[8082] = "merged";
  holder = null;
  await reviewOnce(state, h.deps);
  assert.equal(h.requeued.length, 2);
  assert.equal(h.blockedSpawned.length, 0);
});

const NUDGE_MS = 20 * 60 * 1000;

type MissingRead = Omit<MissingChecks, "queued"> & { queued?: boolean };

function nudgeHarness(readMissing: () => MissingRead, overrides: Partial<PrReviewDeps> = {}) {
  let clock = 0;
  const nudged: number[] = [];
  const h = deps({
    unresolvedInfo: async () => noComments,
    checksInfo: async () => ci("pending"),
    missingRequiredChecks: async () => ({ queued: false, ...readMissing() }),
    nudgeChecks: async (prNumber) => void nudged.push(prNumber),
    missingChecksNudgeMs: NUDGE_MS,
    now: () => clock,
    ...overrides,
  });
  const tickAt = async (state: ReturnType<typeof freshReviewState>, ms: number) => {
    clock = ms;
    await reviewOnce(state, h.deps);
  };
  return { h, nudged, tickAt };
}

for (const rollup of ["pending", "passing", "none"] as const) {
  test(`nudges once when a required check stays missing on one head for the window (rollup ${rollup})`, async () => {
    const { h, nudged, tickAt } = nudgeHarness(() => ({ missing: ["ci", "pr-size"], headSha: "head1" }), {
      checksInfo: async () => ci(rollup, "head1"),
    });
    const state = freshReviewState();
    await tickAt(state, 0);
    await tickAt(state, NUDGE_MS - 1);
    assert.deepEqual(nudged, []);
    await tickAt(state, NUDGE_MS);
    assert.deepEqual(nudged, [4706]);
    await tickAt(state, 3 * NUDGE_MS);
    assert.deepEqual(nudged, [4706]);
    assert.ok(h.logs.some((line) => line.includes("#4706") && line.includes("ci, pr-size")));
  });
}

test("the missing-check clock restarts when the checks appear or the head moves", async () => {
  let current: MissingRead = { missing: ["ci"], headSha: "head1" };
  const { nudged, tickAt } = nudgeHarness(() => current);
  const state = freshReviewState();
  await tickAt(state, 0);
  current = { missing: [], headSha: "head1" };
  await tickAt(state, NUDGE_MS / 2);
  current = { missing: ["ci"], headSha: "head1" };
  await tickAt(state, NUDGE_MS);
  assert.deepEqual(nudged, []);
  current = { missing: ["ci"], headSha: "head2" };
  await tickAt(state, 2 * NUDGE_MS);
  assert.deepEqual(nudged, []);
  await tickAt(state, 3 * NUDGE_MS);
  assert.deepEqual(nudged, [4706]);
});

test("a draft PR is never nudged, its CI may legitimately not run", async () => {
  const { nudged, tickAt } = nudgeHarness(() => ({ missing: ["ci"], headSha: "head1" }), {
    listOpenPRs: async () => [pr(4706, { isDraft: true })],
  });
  const state = freshReviewState();
  await tickAt(state, 0);
  await tickAt(state, 2 * NUDGE_MS);
  assert.deepEqual(nudged, []);
});

test("a failing build goes to the CI fix, not the nudge", async () => {
  const { h, nudged, tickAt } = nudgeHarness(() => ({ missing: ["pr-size"], headSha: "head1" }), {
    checksInfo: async () => ci("failing", "head1"),
  });
  const state = freshReviewState();
  await tickAt(state, 0);
  await tickAt(state, 2 * NUDGE_MS);
  assert.equal(h.ciSpawned.length, 1);
  assert.deepEqual(nudged, []);
});

test("a failed nudge flags the PR and is not retried on the same head", async () => {
  let attempts = 0;
  const { h, tickAt } = nudgeHarness(() => ({ missing: ["ci"], headSha: "head1" }), {
    nudgeChecks: async () => {
      attempts++;
      throw new Error("reopen failed");
    },
  });
  const state = freshReviewState();
  await tickAt(state, 0);
  await tickAt(state, NUDGE_MS);
  assert.deepEqual(h.flagRaised.map((flag) => flag.reason), ["checks-missing"]);
  await tickAt(state, 3 * NUDGE_MS);
  assert.equal(attempts, 1);
});

test("checks still missing a full window after the nudge flag the PR for a human", async () => {
  const { h, nudged, tickAt } = nudgeHarness(() => ({ missing: ["ci"], headSha: "head1" }));
  const state = freshReviewState();
  await tickAt(state, 0);
  await tickAt(state, NUDGE_MS);
  assert.deepEqual(nudged, [4706]);
  await tickAt(state, 2 * NUDGE_MS - 1);
  assert.equal(h.flagRaised.length, 0);
  await tickAt(state, 2 * NUDGE_MS);
  assert.deepEqual(h.flagRaised.map((flag) => ({ reason: flag.reason, signalTs: flag.signalTs })), [
    { reason: "checks-missing", signalTs: NUDGE_MS },
  ]);
  assert.deepEqual(nudged, [4706]);
});

test("a PR in the merge queue is never nudged and its clock restarts", async () => {
  let queued = true;
  const { nudged, tickAt } = nudgeHarness(() => ({ missing: ["ci"], headSha: "head1", queued }));
  const state = freshReviewState();
  await tickAt(state, 0);
  await tickAt(state, 2 * NUDGE_MS);
  assert.deepEqual(nudged, []);
  assert.equal(state.missingChecksSince.size, 0);
  queued = false;
  await tickAt(state, 3 * NUDGE_MS);
  await tickAt(state, 3 * NUDGE_MS + NUDGE_MS - 1);
  assert.deepEqual(nudged, []);
  await tickAt(state, 4 * NUDGE_MS);
  assert.deepEqual(nudged, [4706]);
});

test("a nudge that leaves the PR closed raises a flag saying so", async () => {
  const { h, tickAt } = nudgeHarness(() => ({ missing: ["ci"], headSha: "head1" }), {
    nudgeChecks: async () => {
      throw new PrLeftClosedError(4706, new Error("502"));
    },
  });
  const state = freshReviewState();
  await tickAt(state, 0);
  await tickAt(state, NUDGE_MS);
  assert.deepEqual(h.flagRaised.map((flag) => flag.reason), ["pr-closed-reopen"]);
});

test("the checks-missing flag is raised once per head however many ticks follow", async () => {
  const { h, tickAt } = nudgeHarness(() => ({ missing: ["ci"], headSha: "head1" }));
  const state = freshReviewState();
  await tickAt(state, 0);
  await tickAt(state, NUDGE_MS);
  await tickAt(state, 2 * NUDGE_MS);
  await tickAt(state, 3 * NUDGE_MS);
  await tickAt(state, 4 * NUDGE_MS);
  assert.equal(h.flagRaised.length, 1);
});

test("a nudge recorded before a restart is not repeated on the same head", async () => {
  const { h, nudged, tickAt } = nudgeHarness(() => ({ missing: ["ci"], headSha: "head1" }));
  const state = freshReviewState();
  state.nudgedChecks.set(4706, { sha: "head1", flagged: false });
  await tickAt(state, 0);
  await tickAt(state, NUDGE_MS);
  assert.deepEqual(nudged, []);
  assert.equal(h.flagRaised.length, 1);
  assert.deepEqual(state.nudgedChecks.get(4706), { sha: "head1", flagged: true });
});

test("a flag recorded before a restart is not raised again", async () => {
  const { h, tickAt } = nudgeHarness(() => ({ missing: ["ci"], headSha: "head1" }));
  const state = freshReviewState();
  state.nudgedChecks.set(4706, { sha: "head1", flagged: true });
  await tickAt(state, 0);
  await tickAt(state, NUDGE_MS);
  assert.equal(h.flagRaised.length, 0);
});

test("entries for PRs that are no longer open are dropped", async () => {
  const { tickAt } = nudgeHarness(() => ({ missing: ["ci"], headSha: "head1" }), {
    listOpenPRs: async () => [pr(4706)],
  });
  const state = freshReviewState();
  state.missingChecksSince.set(9999, { headSha: "old", at: 0 });
  state.nudgedChecks.set(9999, { sha: "old", flagged: true });
  await tickAt(state, 0);
  assert.equal(state.missingChecksSince.has(9999), false);
  assert.equal(state.nudgedChecks.has(9999), false);
  assert.equal(state.missingChecksSince.has(4706), true);
});

test("the clock restarts after a tick the PR spent failing", async () => {
  let rollup: "pending" | "failing" = "pending";
  const { nudged, tickAt } = nudgeHarness(() => ({ missing: ["ci"], headSha: "head1" }), {
    checksInfo: async () => ci(rollup, "head1"),
  });
  const state = freshReviewState();
  await tickAt(state, 0);
  rollup = "failing";
  await tickAt(state, NUDGE_MS / 2);
  assert.equal(state.missingChecksSince.has(4706), false);
  rollup = "pending";
  await tickAt(state, NUDGE_MS);
  await tickAt(state, NUDGE_MS + NUDGE_MS - 1);
  assert.deepEqual(nudged, []);
  await tickAt(state, 2 * NUDGE_MS);
  assert.deepEqual(nudged, [4706]);
});

test("a failed missing-check read logs and nudges nothing", async () => {
  const { h, nudged, tickAt } = nudgeHarness(() => {
    throw new Error("rules 404");
  });
  const state = freshReviewState();
  await tickAt(state, 0);
  await tickAt(state, 2 * NUDGE_MS);
  assert.deepEqual(nudged, []);
  assert.ok(h.logs.some((line) => line.includes("rules 404")));
});
