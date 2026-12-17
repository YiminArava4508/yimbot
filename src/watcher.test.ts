import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "./test-temp.ts";
import { clearedStateNames } from "./blocked.ts";
import { filterByLabel, parseLabelFilter } from "./labels.ts";
import type { CycleTodoIssue, LinearIssue, StateIssue } from "./linear-api.ts";
import type { QaPhase, QaUnit } from "./qa-state.ts";
import {
  bindReturnKey,
  buildSessionName,
  claimOnce,
  type ClaimDeps,
  continuationSessionName,
  heartbeatRunning,
  currentTmuxPane,
  type DependencyScanDeps,
  type DeployDeps,
  deployOnce,
  MAX_LAUNCH_ATTEMPTS,
  releaseLaunch,
  tailBuffer,
  detectNewIssues,
  findExistingSession,
  freshClaimState,
  freshDeployState,
  hasSessionForWorktree,
  isLaunchMarkerActive,
  liveQaKeys,
  QA_SESSION_RE,
  liveRefineKeys,
  liveTrackerKeys,
  manuallyLiveKeys,
  qaScriptPath,
  qaSessionArgs,
  reportLinearTrackerRow,
  markFeatureReady,
  notifyReview,
  parseWorktreePorcelain,
  pruneSeen,
  reviewNoticeBody,
  pollOnce,
  porcelainHasNonMarkerChanges,
  reconcileBlockedInProgress,
  type ReconcileDeps,
  resolveSessionForKey,
  detachedSessionEnv,
  assertCredentialsOk,
  launchEnvFor,
  currentCredentialBlock,
  refreshCredentialGate,
  resetCredentialGate,
  launchSession,
  spawnFixSession,
  returnKeyBindArgs,
  returnKeyUnbindArgs,
  sanitizeBranchToSession,
  unbindReturnKey,
  type WatchState,
  worktreeFullyPushed,
  worktreeHasNoCode,
  isCodelessSpike,
  type CodelessSpikeDeps,
  spikeDoneBody,
  SPIKE_DONE_MARKER,
  closeCodelessSpikes,
  isFindingsComment,
  freshSpikeSweepState,
  type SpikeSweepDeps,
  worktreeKeysUnder,
  parsePaneInfo,
  resumeClaudeInPane,
  runMasterMergeStep,
} from "./watcher.ts";
import type { MasterMergeDeps } from "./master-merge.ts";

function issue(id: string, identifier: string, title: string): LinearIssue {
  return { id, identifier, title };
}

function freshState(): WatchState {
  return { seen: new Set<string>(), initialized: false };
}

test("buildSessionName slugifies identifier and title", () => {
  assert.equal(buildSessionName("ENG-42", "Fix login flow!"), "eng-42-fix-login-flow");
});

test("buildSessionName caps length at 50 with no trailing dash", () => {
  const name = buildSessionName("ENG-123", "a very long title ".repeat(10));
  assert.ok(name.length <= 50);
  assert.match(name, /^[a-z0-9][a-z0-9-]*[a-z0-9]$/);
});

test("continuationSessionName is keyed by issue number and round", () => {
  assert.equal(continuationSessionName("949", 2), "eng-949-cont-2");
});

test("detectNewIssues baselines on first call", () => {
  const state = freshState();
  const result = detectNewIssues(state, [issue("a", "ENG-1", "One")]);
  assert.deepEqual(result, []);
  assert.ok(state.seen.has("a"));
  assert.equal(state.initialized, true);
});

test("detectNewIssues returns only unseen issues after baseline", () => {
  const state = freshState();
  detectNewIssues(state, [issue("a", "ENG-1", "One")]);
  const result = detectNewIssues(state, [issue("a", "ENG-1", "One"), issue("b", "ENG-2", "Two")]);
  assert.deepEqual(result.map((i) => i.id), ["b"]);
  assert.ok(!state.seen.has("b"), "detectNewIssues must not mark seen; pollOnce does after launch");
});

test("worktreeKeysUnder derives ticket keys for worktrees under the dir only", () => {
  const keys = worktreeKeysUnder(
    [
      { path: "/home/u/Work/worktrees/eng-1417-polish", branch: "eng-1417-polish" },
      { path: "/home/u/Work/worktrees/release-thing", branch: "release-thing" },
      { path: "/home/u/Work/gemini", branch: "main" }, // main checkout, outside dir
      { path: "/home/u/Work/worktrees/readme-diagrams", branch: "docs/readme-diagrams" },
    ],
    "/home/u/Work/worktrees",
  );
  assert.deepEqual([...keys].sort(), ["ENG-1417", "docs/readme-diagrams", "release-thing"]);
});

test("manuallyLiveKeys keeps only worktrees under the dir that have a live session", () => {
  const keys = manuallyLiveKeys(
    [
      { path: "/home/u/Work/worktrees/eng-1383-phase-1-agent-profile", branch: "eng-1383-profile-bio-dialog" },
      { path: "/home/u/Work/worktrees/eng-1417-polish", branch: "eng-1417-polish" }, // no session
      { path: "/home/u/Work/gemini", branch: "main" }, // outside dir
    ],
    ["eng-1383-phase-1-agent-profile", "unrelated-session"],
    "/home/u/Work/worktrees",
  );
  assert.deepEqual([...keys], ["ENG-1383"]);
});

test("pollOnce launches new issues and marks them seen", async () => {
  const state = freshState();
  const launched: string[] = [];
  const deps = {
    fetchIssues: async () => [issue("a", "ENG-1", "Fix bug")],
    launch: (name: string) => void launched.push(name),
    log: () => {},
  };
  await pollOnce(state, { ...deps, fetchIssues: async () => [] }); // baseline: empty board
  await pollOnce(state, deps);
  assert.deepEqual(launched, ["eng-1-fix-bug"]);
  assert.ok(state.seen.has("a"));
  await pollOnce(state, deps); // same issue again: no relaunch
  assert.deepEqual(launched, ["eng-1-fix-bug"]);
});

test("pollOnce retries an issue whose launch failed", async () => {
  const state = freshState();
  const launched: string[] = [];
  let fail = true;
  const deps = {
    fetchIssues: async () => [issue("a", "ENG-1", "Fix bug")],
    launch: (name: string) => {
      if (fail) throw new Error("tmux exploded");
      launched.push(name);
    },
    log: () => {},
  };
  await pollOnce(state, { ...deps, fetchIssues: async () => [] }); // baseline
  await pollOnce(state, deps); // launch fails
  assert.ok(!state.seen.has("a"));
  assert.deepEqual(launched, []);
  fail = false;
  await pollOnce(state, deps); // retried and succeeds
  assert.deepEqual(launched, ["eng-1-fix-bug"]);
  assert.ok(state.seen.has("a"));
});

test("pollOnce retries an issue whose async launch rejected", async () => {
  const state = freshState();
  const launched: string[] = [];
  let fail = true;
  const deps = {
    fetchIssues: async () => [issue("a", "ENG-1", "Fix bug")],
    launch: async (name: string) => {
      if (fail) throw new Error("spawn failed");
      launched.push(name);
    },
    log: () => {},
  };
  await pollOnce(state, { ...deps, fetchIssues: async () => [] }); // baseline
  await pollOnce(state, deps); // launch rejects
  assert.ok(!state.seen.has("a"), "rejected launch must not be marked seen");
  assert.deepEqual(launched, []);
  fail = false;
  await pollOnce(state, deps); // retried and succeeds
  assert.deepEqual(launched, ["eng-1-fix-bug"]);
  assert.ok(state.seen.has("a"));
});

test("pollOnce survives fetch failure without touching state", async () => {
  const state = freshState();
  await pollOnce(state, { fetchIssues: async () => [issue("a", "ENG-1", "One")], launch: () => {}, log: () => {} }); // baseline
  const logs: string[] = [];
  await pollOnce(state, {
    fetchIssues: async () => {
      throw new Error("network down");
    },
    launch: () => {
      throw new Error("must not launch");
    },
    log: (msg: string) => void logs.push(msg),
  });
  assert.ok(state.seen.has("a"), "seen-set must survive fetch failures");
  assert.ok(logs.some((l) => l.includes("network down")));
});

function deployDeps(overrides: Partial<DeployDeps> = {}): {
  deps: DeployDeps;
  launched: string[];
  logs: string[];
} {
  const launched: string[] = [];
  const logs: string[] = [];
  const deps: DeployDeps = {
    fetchIssues: async () => [issue("a", "ENG-1", "Fix bug")],
    listSessions: () => [],
    listWorktrees: () => [],
    launch: (name) => void launched.push(name),
    log: (m) => void logs.push(m),
    ...overrides,
  };
  return { deps, launched, logs };
}

test("deployOnce launches an orphaned In-Progress issue and latches it (no relaunch)", async () => {
  const state = freshDeployState();
  const { deps, launched } = deployDeps();
  await deployOnce(state, deps);
  await deployOnce(state, deps);
  assert.deepEqual(launched, ["eng-1-fix-bug"]);
  assert.ok(state.launched.has("a"));
});

function trackerIssue(id: string, identifier: string, title: string) {
  return { ...issue(id, identifier, title), estimate: 0, hasChildren: true };
}

test("deployOnce gives a Linear tracker a row, not a session, and never latches it", async () => {
  const state = freshDeployState();
  const reported: string[] = [];
  const saved: Set<string>[] = [];
  const { deps, launched } = deployDeps({
    fetchIssues: async () => [trackerIssue("p", "ENG-1325", "Export"), issue("a", "ENG-1", "Fix bug")],
    reportTracker: (i) => void reported.push(i.identifier),
    saveTrackers: (ids) => void saved.push(new Set(ids)),
  });
  await deployOnce(state, deps);
  assert.deepEqual(launched, ["eng-1-fix-bug"], "only the leaf launches");
  assert.equal(state.launched.has("p"), false, "a tracker is never latched");
  assert.deepEqual(state.trackers, new Set(["ENG-1325"]));
  assert.deepEqual(reported, ["ENG-1325"]);
  assert.deepEqual(saved, [new Set(["ENG-1325"])]);
});

test("deployOnce does not adopt a tracker's stale session; the tracker check comes first", async () => {
  const state = freshDeployState();
  const { deps, launched } = deployDeps({
    fetchIssues: async () => [trackerIssue("p", "ENG-1325", "Export")],
    listSessions: () => ["eng-1325-export-shareable"],
  });
  await deployOnce(state, deps);
  assert.deepEqual(launched, []);
  assert.equal(state.launched.has("p"), false);
  assert.deepEqual(state.trackers, new Set(["ENG-1325"]));
});

test("deployOnce drops a tracker that left In Progress and saves only on change", async () => {
  const state = freshDeployState();
  const saved: Set<string>[] = [];
  let issues = [trackerIssue("p", "ENG-1325", "Export")];
  const { deps } = deployDeps({
    fetchIssues: async () => issues,
    saveTrackers: (ids) => void saved.push(new Set(ids)),
  });
  await deployOnce(state, deps);
  await deployOnce(state, deps);
  assert.equal(saved.length, 1, "an unchanged set is not re-saved");
  issues = [];
  await deployOnce(state, deps);
  assert.deepEqual(state.trackers, new Set());
  assert.deepEqual(saved.at(-1), new Set());
});

test("deployOnce launches a parent with children but a nonzero estimate as dev work", async () => {
  const state = freshDeployState();
  const { deps, launched } = deployDeps({
    fetchIssues: async () => [{ ...issue("a", "ENG-1", "Fix bug"), estimate: 3, hasChildren: true }],
  });
  await deployOnce(state, deps);
  assert.deepEqual(launched, ["eng-1-fix-bug"]);
  assert.deepEqual(state.trackers, new Set());
});

test("deployOnce adopts an existing session without launching (restart-safe)", async () => {
  const state = freshDeployState();
  const { deps, launched } = deployDeps({ listSessions: () => ["eng-1-existing"] });
  await deployOnce(state, deps);
  assert.deepEqual(launched, [], "a live session means the ticket is already handled");
  assert.ok(state.launched.has("a"), "adopted issues are latched too");
});

test("deployOnce adopts an existing worktree despite a title change (restart-safe)", async () => {
  const state = freshDeployState();
  const { deps, launched } = deployDeps({ listWorktrees: () => ["eng-1-old-slug"] });
  await deployOnce(state, deps);
  assert.deepEqual(launched, []);
  assert.ok(state.launched.has("a"));
});

test("deployOnce does not relaunch after cleanup removes the worktree (latched)", async () => {
  const state = freshDeployState();
  let worktrees: string[] = [];
  const { deps, launched } = deployDeps({ listWorktrees: () => worktrees });
  await deployOnce(state, deps); // orphaned → launch, latched
  assert.deepEqual(launched, ["eng-1-fix-bug"]);
  worktrees = []; // cleanup removed the worktree; ticket still In Progress
  await deployOnce(state, deps); // latched → must not relaunch
  assert.deepEqual(launched, ["eng-1-fix-bug"]);
});

test("deployOnce launches only issues its fetch passes through", async () => {
  const launched: string[] = [];
  const state = freshDeployState();
  await deployOnce(state, {
    fetchIssues: async () =>
      filterByLabel(parseLabelFilter("bot"), [
        { id: "1", identifier: "ENG-1", title: "One", labels: ["bot"] },
        { id: "2", identifier: "ENG-2", title: "Two", labels: [] },
      ]),
    listSessions: () => [],
    listWorktrees: () => [],
    launch: (name) => void launched.push(name),
    log: () => {},
  });
  assert.deepEqual(launched, ["eng-1-one"]);
});

test("deployOnce retries an issue whose launch failed (not latched on failure)", async () => {
  const state = freshDeployState();
  const launched: string[] = [];
  let fail = true;
  const { deps } = deployDeps({
    launch: (name) => {
      if (fail) throw new Error("tmux exploded");
      launched.push(name);
    },
  });
  await deployOnce(state, deps);
  assert.ok(!state.launched.has("a"), "a failed launch must not be latched");
  assert.deepEqual(launched, []);
  fail = false;
  await deployOnce(state, deps);
  assert.deepEqual(launched, ["eng-1-fix-bug"]);
  assert.ok(state.launched.has("a"));
});

test("tailBuffer keeps everything while under the limit", () => {
  const tail = tailBuffer(10);
  tail.push("abc");
  tail.push("de");
  assert.equal(tail.text(), "abcde");
});

test("tailBuffer drops the head so the failure at the end survives", () => {
  const tail = tailBuffer(5);
  tail.push("aaaaaaa");
  tail.push("die: git worktree add failed");
  assert.equal(tail.text(), "ailed");
});

test("tailBuffer truncates a single oversized push", () => {
  const tail = tailBuffer(4);
  tail.push("0123456789");
  assert.equal(tail.text(), "6789");
});

test("tailBuffer of an empty stream is empty", () => {
  assert.equal(tailBuffer(10).text(), "");
});

test("releaseLaunch un-latches a failed launch so the next heartbeat retries it", () => {
  const state = freshDeployState();
  const logs: string[] = [];
  state.launched.add("a");
  releaseLaunch(state, "a", "ENG-1", (m) => void logs.push(m));
  assert.ok(!state.launched.has("a"), "an exit-non-zero launch must not stay latched");
  assert.equal(state.attempts.get("a"), 1);
  assert.deepEqual(logs, [], "one failure is not worth a give-up line");
});

test("releaseLaunch gives up at the attempt cap instead of relaunching forever", () => {
  const state = freshDeployState();
  const logs: string[] = [];
  const log = (m: string) => void logs.push(m);
  for (let i = 0; i < MAX_LAUNCH_ATTEMPTS; i++) {
    state.launched.add("a");
    releaseLaunch(state, "a", "ENG-1", log);
  }
  assert.ok(state.launched.has("a"), "at the cap the latch stays so the retry loop ends");
  assert.equal(logs.length, 1, "the give-up is reported once, not every heartbeat");
  assert.ok(logs[0].includes("ENG-1"));
  // A later exit for the same issue must not re-log or un-latch.
  releaseLaunch(state, "a", "ENG-1", log);
  assert.ok(state.launched.has("a"));
  assert.equal(logs.length, 1);
});

test("releaseLaunch tracks attempts per issue", () => {
  const state = freshDeployState();
  state.launched.add("a");
  state.launched.add("b");
  releaseLaunch(state, "a", "ENG-1", () => {});
  assert.equal(state.attempts.get("a"), 1);
  assert.equal(state.attempts.get("b"), undefined);
  assert.ok(!state.launched.has("a"));
  assert.ok(state.launched.has("b"), "one issue's failure must not un-latch another");
});

test("deployOnce relaunches an issue releaseLaunch un-latched", async () => {
  const state = freshDeployState();
  const { deps, launched } = deployDeps();
  await deployOnce(state, deps);
  assert.deepEqual(launched, ["eng-1-fix-bug"]);
  releaseLaunch(state, "a", "ENG-1", () => {}); // new-session.sh exited non-zero
  await deployOnce(state, deps);
  assert.deepEqual(launched, ["eng-1-fix-bug", "eng-1-fix-bug"], "the retry actually happens");
});

test("deployOnce survives a fetch failure without launching or latching", async () => {
  const state = freshDeployState();
  const logs: string[] = [];
  await deployOnce(state, {
    fetchIssues: async () => {
      throw new Error("network down");
    },
    listSessions: () => [],
    listWorktrees: () => [],
    launch: () => {
      throw new Error("must not launch");
    },
    log: (m) => void logs.push(m),
  });
  assert.equal(state.launched.size, 0);
  assert.ok(logs.some((l) => l.includes("network down")));
});

test("findExistingSession matches a tmux session by identifier prefix", () => {
  const match = findExistingSession("ENG-42", ["eng-42-fix-login", "eng-7-other"], []);
  assert.equal(match, "eng-42-fix-login");
});

test("findExistingSession ignores yimbot-review sessions", () => {
  assert.equal(findExistingSession("ENG-123", ["yimbot-review-123"], []), null);
});

test("findExistingSession falls back to a worktree dir when no session matches", () => {
  const match = findExistingSession("ENG-42", ["eng-7-other"], ["eng-42-old-slug", "eng-99-x"]);
  assert.equal(match, "eng-42-old-slug");
});

test("findExistingSession matches despite a title change (identifier prefix only)", () => {
  // Worktree was created as eng-42-original-title; the issue title is now different.
  const match = findExistingSession("ENG-42", [], ["eng-42-original-title"]);
  assert.equal(match, "eng-42-original-title");
});

test("findExistingSession returns null when nothing matches", () => {
  assert.equal(findExistingSession("ENG-42", ["eng-7-a"], ["eng-9-b"]), null);
});

test("hasSessionForWorktree matches a full-length session against a 50-char-truncated worktree name", () => {
  // new-session.sh names the session with the full title but truncates the
  // worktree dir to 50 chars; they must still be recognized as the same ticket.
  const worktreeName = "eng-1104-spike-validate-data-sources-for-personali"; // 50 chars
  const session = "eng-1104-spike-validate-data-sources-for-personalized-digest-content";
  assert.equal(hasSessionForWorktree(worktreeName, [session]), true);
});

test("hasSessionForWorktree is false when no session shares the ticket", () => {
  assert.equal(hasSessionForWorktree("eng-42-fix-login", ["eng-7-other"]), false);
  assert.equal(hasSessionForWorktree("eng-42-fix-login", []), false);
});

test("hasSessionForWorktree spares (true) a worktree name with no parseable identifier", () => {
  assert.equal(hasSessionForWorktree("some-random-dir", []), true);
});

const TTL = 30 * 60_000;
const NOW = 1_000_000_000_000;

test("isLaunchMarkerActive is true for a marker written within the TTL", () => {
  assert.equal(isLaunchMarkerActive(NOW - 60_000, NOW, TTL), true);
});

test("isLaunchMarkerActive is false for a stale (leaked) marker past the TTL", () => {
  // e.g. new-session.sh was SIGKILL/OOM-killed mid-launch, leaking the marker;
  // past the ceiling the worktree falls back to the normal sweep guards.
  assert.equal(isLaunchMarkerActive(NOW - TTL - 1, NOW, TTL), false);
});

test("isLaunchMarkerActive is false when the marker is absent", () => {
  assert.equal(isLaunchMarkerActive(null, NOW, TTL), false);
});

test("parseWorktreePorcelain returns path+branch for each branched worktree", () => {
  const out = [
    "worktree /home/ymbo/Work/gemini",
    "HEAD abc123",
    "branch refs/heads/main",
    "",
    "worktree /home/ymbo/Work/worktrees/eng-42-foo",
    "HEAD def456",
    "branch refs/heads/eng-42-foo",
    "",
  ].join("\n");
  assert.deepEqual(parseWorktreePorcelain(out), [
    { path: "/home/ymbo/Work/gemini", branch: "main" },
    { path: "/home/ymbo/Work/worktrees/eng-42-foo", branch: "eng-42-foo" },
  ]);
});

test("parseWorktreePorcelain skips detached-HEAD and bare worktrees (no branch)", () => {
  const out = [
    "worktree /home/ymbo/Work/worktrees/eng-1-a",
    "HEAD abc",
    "branch refs/heads/eng-1-a",
    "",
    "worktree /home/ymbo/Work/worktrees/detached",
    "HEAD def",
    "detached",
    "",
    "worktree /home/ymbo/Work/gemini/.bare",
    "bare",
    "",
  ].join("\n");
  assert.deepEqual(parseWorktreePorcelain(out), [
    { path: "/home/ymbo/Work/worktrees/eng-1-a", branch: "eng-1-a" },
  ]);
});

test("parseWorktreePorcelain skips prunable worktrees (dir gone, would die-loop)", () => {
  const out = [
    "worktree /home/ymbo/Work/worktrees/eng-1-a",
    "HEAD abc",
    "branch refs/heads/eng-1-a",
    "",
    "worktree /home/ymbo/Work/worktrees/eng-2-gone",
    "HEAD def",
    "branch refs/heads/eng-2-gone",
    "prunable gitdir file points to non-existent location",
    "",
  ].join("\n");
  assert.deepEqual(parseWorktreePorcelain(out), [
    { path: "/home/ymbo/Work/worktrees/eng-1-a", branch: "eng-1-a" },
  ]);
});

test("parseWorktreePorcelain handles a trailing entry with no final blank line", () => {
  const out = ["worktree /wt/eng-7-g", "HEAD a", "branch refs/heads/eng-7-g"].join("\n");
  assert.deepEqual(parseWorktreePorcelain(out), [{ path: "/wt/eng-7-g", branch: "eng-7-g" }]);
});

test("sanitizeBranchToSession matches new-session.sh's rule (no-op on a clean slug)", () => {
  assert.equal(sanitizeBranchToSession("eng-4706-add-foo"), "eng-4706-add-foo");
});

test("sanitizeBranchToSession replaces disallowed chars and caps at 50", () => {
  assert.equal(sanitizeBranchToSession("feat/ENG-42_fix bar"), "feat-ENG-42-fix-bar");
  assert.equal(sanitizeBranchToSession("x".repeat(60)).length, 50);
});

function gitIn(cwd: string, args: string[]): void {
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

// A real temp repo pair: a bare "origin" and a clone with one pushed commit on
// main. Returns the clone path; callers mutate it per case.
function tempClone(): string {
  const root = tempDir("yimbot-push-test-");
  const bare = join(root, "origin.git");
  const clone = join(root, "clone");
  gitIn(root, ["init", "--bare", "-b", "main", bare]);
  gitIn(root, ["clone", bare, clone]);
  gitIn(clone, ["config", "user.email", "t@t"]);
  gitIn(clone, ["config", "user.name", "t"]);
  gitIn(clone, ["commit", "--allow-empty", "-m", "init"]);
  gitIn(clone, ["push", "origin", "main"]);
  return clone;
}

test("worktreeFullyPushed accepts a clean never-pushed branch with no local-only commits", () => {
  // A spike's branch: created off main, never pushed, no upstream. Everything on
  // it is reachable from origin/main, so nothing would be lost.
  const clone = tempClone();
  gitIn(clone, ["checkout", "-b", "eng-1104-spike"]);
  assert.equal(worktreeFullyPushed(clone), true);
});

test("worktreeFullyPushed rejects a branch with a local-only commit", () => {
  const clone = tempClone();
  gitIn(clone, ["checkout", "-b", "eng-1104-spike"]);
  gitIn(clone, ["commit", "--allow-empty", "-m", "local scaffolding"]);
  assert.equal(worktreeFullyPushed(clone), false);
});

test("worktreeFullyPushed accepts a branch whose commits are all pushed to its origin branch", () => {
  const clone = tempClone();
  gitIn(clone, ["checkout", "-b", "eng-1104-spike"]);
  gitIn(clone, ["commit", "--allow-empty", "-m", "kept for reference"]);
  gitIn(clone, ["push", "-u", "origin", "eng-1104-spike"]);
  assert.equal(worktreeFullyPushed(clone), true);
});

test("worktreeHasNoCode accepts a clean branch sitting on main", () => {
  const clone = tempClone();
  gitIn(clone, ["checkout", "-b", "eng-1104-spike"]);
  assert.equal(worktreeHasNoCode(clone), true);
});

test("worktreeHasNoCode rejects a branch whose commits are pushed only to its own origin branch", () => {
  const clone = tempClone();
  gitIn(clone, ["checkout", "-b", "eng-1104-spike"]);
  gitIn(clone, ["commit", "--allow-empty", "-m", "kept for reference"]);
  gitIn(clone, ["push", "-u", "origin", "eng-1104-spike"]);
  assert.equal(worktreeHasNoCode(clone), false);
});

test("worktreeHasNoCode rejects a detached HEAD", () => {
  const clone = tempClone();
  gitIn(clone, ["checkout", "--detach"]);
  assert.equal(worktreeHasNoCode(clone), false);
});

test("worktreeHasNoCode rejects a dirty tree and a missing path", () => {
  const clone = tempClone();
  writeFileSync(join(clone, "scratch.txt"), "wip");
  assert.equal(worktreeHasNoCode(clone), false);
  assert.equal(worktreeHasNoCode(join(clone, "nope")), false);
});

test("worktreeFullyPushed rejects a dirty working tree", () => {
  const clone = tempClone();
  writeFileSync(join(clone, "scratch.txt"), "wip");
  assert.equal(worktreeFullyPushed(clone), false);
});

test("porcelainHasNonMarkerChanges ignores yimbot marker files", () => {
  // A worktree dirty only with its own daemon markers is clean for reap purposes.
  assert.equal(porcelainHasNonMarkerChanges("?? .yimbot-parent-session\n"), false);
  assert.equal(porcelainHasNonMarkerChanges("?? .yimbot-split-parent\n?? .yimbot-launching\n"), false);
  assert.equal(porcelainHasNonMarkerChanges(""), false);
});

test("porcelainHasNonMarkerChanges reports real changes even alongside markers", () => {
  assert.equal(porcelainHasNonMarkerChanges("?? .yimbot-split-parent\n M src/foo.ts\n"), true);
  assert.equal(porcelainHasNonMarkerChanges("?? newfile.txt\n"), true);
  assert.equal(porcelainHasNonMarkerChanges(" M src/a.ts\n"), true);
});

test("findExistingSession does not match a numeric-prefix neighbour", () => {
  // ENG-4 must not match eng-42-... — the boundary dash prevents it.
  assert.equal(findExistingSession("ENG-4", ["eng-42-fix-login"], []), null);
});

test("findExistingSession prefers a session over a worktree and picks deterministically", () => {
  const match = findExistingSession("ENG-42", ["eng-42-b", "eng-42-a"], ["eng-42-c"]);
  assert.equal(match, "eng-42-a");
});

test("resolveSessionForKey returns the live session whose branch maps to the key", () => {
  const worktrees = [{ path: "/wt/eng-42-fix-login", branch: "eng-42-fix-login" }];
  const session = resolveSessionForKey("ENG-42", worktrees, ["eng-42-fix-login", "eng-7-other"]);
  assert.equal(session, "eng-42-fix-login");
});

test("resolveSessionForKey matches despite a title change since launch", () => {
  const worktrees = [{ path: "/wt/eng-42-new-title", branch: "eng-42-new-title" }];
  const session = resolveSessionForKey("ENG-42", worktrees, ["eng-42-old-title"]);
  assert.equal(session, "eng-42-old-title");
});

test("resolveSessionForKey falls back to the worktree dir slug when the branch is off-ticket", () => {
  // A reroot/rebase parks the worktree on a temp branch; the dir still names the ticket.
  const worktrees = [{ path: "/wt/eng-42-fix-login", branch: "tmp-reroot-42" }];
  const session = resolveSessionForKey("ENG-42", worktrees, ["eng-42-fix-login"]);
  assert.equal(session, "eng-42-fix-login");
});

test("resolveSessionForKey resolves an extra-repo PR row to its ticket's session", () => {
  const worktrees = [{ path: "/wt/eng-42-fix-login", branch: "eng-42-fix-login" }];
  const session = resolveSessionForKey("ENG-42@acme/tf", worktrees, ["eng-42-fix-login"]);
  assert.equal(session, "eng-42-fix-login");
});

test("resolveSessionForKey returns null when no worktree backs the key", () => {
  const worktrees = [{ path: "/wt/eng-7-other", branch: "eng-7-other" }];
  assert.equal(resolveSessionForKey("ENG-42", worktrees, ["eng-7-other"]), null);
});

test("resolveSessionForKey returns null when the worktree has no live session", () => {
  const worktrees = [{ path: "/wt/eng-42-fix-login", branch: "eng-42-fix-login" }];
  assert.equal(resolveSessionForKey("ENG-42", worktrees, []), null);
});

test("worktreeKeysUnder keys a worktree by its dir slug when the branch is off-ticket", () => {
  const keys = worktreeKeysUnder([{ path: "/wt/eng-42-fix-login", branch: "tmp-reroot-42" }], "/wt");
  assert.deepEqual([...keys], ["ENG-42"]);
});

test("worktreeKeysUnder keeps the branch key when neither branch nor dir names a ticket", () => {
  const keys = worktreeKeysUnder([{ path: "/wt/readme-diagrams", branch: "docs/readme-diagrams" }], "/wt");
  assert.deepEqual([...keys], ["docs/readme-diagrams"]);
});

test("liveRefineKeys maps refine sessions to board keys", () => {
  const keys = liveRefineKeys(["refine-eng-9", "eng-12-some-ticket", "refine-sc-4", "refine-plat-12"]);
  assert.deepEqual(keys, new Set(["ENG-9", "SC-4", "PLAT-12"]));
});

test("liveQaKeys maps qa sessions to board keys", () => {
  const keys = liveQaKeys(["qa-eng-90", "eng-12-some-ticket", "refine-sc-4", "qa-sc-7", "qa-123-title"], []);
  assert.deepEqual(keys, new Set(["ENG-90", "SC-7"]));
});

test("liveQaKeys keeps pre-session units and drops terminal ones", () => {
  const unit = (identifier: string, phase: QaPhase): QaUnit => ({
    identifier,
    id: `id-${identifier}`,
    phase,
    lastPr: 1,
    prs: [],
  });
  const keys = liveQaKeys(
    [],
    [
      unit("ENG-90", "awaiting-deploy"),
      unit("ENG-91", "waiting-children"),
      unit("ENG-92", "in-session"),
      unit("ENG-93", "posted"),
      unit("ENG-94", "failed"),
    ],
  );
  assert.deepEqual(keys, new Set(["ENG-90", "ENG-91", "ENG-92"]));
});

test("QA_SESSION_RE matches only qa session names", () => {
  assert.equal(QA_SESSION_RE.test("qa-eng-90"), true);
  assert.equal(QA_SESSION_RE.test("qa-123-title"), false);
  assert.equal(QA_SESSION_RE.test("refine-eng-90"), false);
  assert.equal(QA_SESSION_RE.test("eng-90-qa"), false);
});

test("qaSessionArgs builds the qa-session.sh argv", () => {
  assert.deepEqual(qaSessionArgs("ENG-90", "https://np", ["ENG-101", "ENG-102"], ["acme/app#12", "#7"]), [
    qaScriptPath,
    "ENG-90",
    "https://np",
    "ENG-101,ENG-102",
    "acme/app#12,#7",
  ]);
});

test("resolveSessionForKey falls back to a live refine session when no worktree matches", () => {
  const session = resolveSessionForKey("ENG-9", [], ["refine-eng-9"]);
  assert.equal(session, "refine-eng-9");
});

test("markFeatureReady flags the matched session and logs", () => {
  const flagged: string[] = [];
  const logs: string[] = [];
  markFeatureReady(issue("i", "ENG-42", "New title"), {
    listSessions: () => ["eng-42-old-title"],
    listWorktrees: () => ["eng-42-old-title"],
    markReady: (name) => void flagged.push(name),
    log: (msg) => void logs.push(msg),
  });
  assert.deepEqual(flagged, ["eng-42-old-title"]);
  assert.ok(logs.some((l) => l.includes("ENG-42") && l.includes("eng-42-old-title")));
});

test("markFeatureReady skips (no flag) when nothing matches", () => {
  const flagged: string[] = [];
  const logs: string[] = [];
  markFeatureReady(issue("i", "ENG-42", "New title"), {
    listSessions: () => ["eng-7-x"],
    listWorktrees: () => ["eng-9-y"],
    markReady: (name) => void flagged.push(name),
    log: (msg) => void logs.push(msg),
  });
  assert.deepEqual(flagged, []);
  assert.ok(logs.some((l) => l.includes("ENG-42") && /skip/i.test(l)));
});

function spikeDeps(over: Partial<CodelessSpikeDeps> = {}): CodelessSpikeDeps {
  return {
    worktreeDirs: () => ["eng-7-spike", "eng-70-other"],
    worktreesDir: "/w",
    prBranches: async () => new Set(["eng-70-other"]),
    hasNoCode: () => true,
    ...over,
  };
}

test("isCodelessSpike is true for clean ticket worktrees with no PR", async () => {
  const checked: string[] = [];
  const ok = await isCodelessSpike("ENG-7", spikeDeps({ hasNoCode: (p) => (checked.push(p), true) }));
  assert.equal(ok, true);
  assert.deepEqual(checked, ["/w/eng-7-spike"]);
});

test("isCodelessSpike is false when any PR branch belongs to the ticket", async () => {
  for (const branch of ["eng-7-part-2", "yimin/eng-7-other", "ENG-7"]) {
    assert.equal(await isCodelessSpike("ENG-7", spikeDeps({ prBranches: async () => new Set([branch]) })), false, branch);
  }
});

test("isCodelessSpike checks code before calling gh", async () => {
  let ghCalls = 0;
  const deps = spikeDeps({ hasNoCode: () => false, prBranches: async () => (ghCalls++, new Set()) });
  assert.equal(await isCodelessSpike("ENG-7", deps), false);
  assert.equal(ghCalls, 0);
});

test("isCodelessSpike is false with no worktree or a failed PR lookup", async () => {
  assert.equal(await isCodelessSpike("ENG-7", spikeDeps({ worktreeDirs: () => ["eng-70-other"] })), false);
  const failing = spikeDeps({ prBranches: async () => { throw new Error("gh down"); } });
  assert.equal(await isCodelessSpike("ENG-7", failing), false);
});

test("spikeDoneBody carries the marker, mentions only the creator, and has no em dash", () => {
  const body = spikeDoneBody("sam");
  assert.ok(body.includes(SPIKE_DONE_MARKER));
  assert.match(body, /@sam /);
  assert.match(body, /Done/);
  assert.ok(!body.includes("\u2014"));
  assert.doesNotMatch(spikeDoneBody(null), /@/);
});

function stateIssue(id: string, identifier: string, creator: string | null): StateIssue {
  return { id, identifier, title: "T", labels: [], people: creator ? [creator] : [], creator, estimate: null, hasChildren: false, hasPrLink: false };
}

function sweepDeps(over: Partial<SpikeSweepDeps> = {}) {
  const calls: string[] = [];
  const rows: string[] = [];
  const deps: SpikeSweepDeps = {
    isCodeless: async () => true,
    hasFindings: async () => true,
    upsertComment: async (id, body) => void calls.push(`comment ${id} ${body}`),
    moveToDone: async (identifier) => void calls.push(`move ${identifier}`),
    markRow: (identifier, kind) => void rows.push(`${identifier} ${kind}`),
    log: () => {},
    ...over,
  };
  return { calls, rows, deps };
}

test("closeCodelessSpikes shows the row awaiting approval, then closed once Done", async () => {
  const { rows, deps } = sweepDeps();
  await closeCodelessSpikes([stateIssue("i-1", "ENG-7", "sam")], freshSpikeSweepState(), deps);
  assert.deepEqual(rows, ["ENG-7 spike_awaiting_approval", "ENG-7 spike_closed"]);
});

test("closeCodelessSpikes leaves the row awaiting approval when the move to Done fails", async () => {
  const { rows, deps } = sweepDeps({ moveToDone: async () => { throw new Error("no state Done"); } });
  await closeCodelessSpikes([stateIssue("i-1", "ENG-7", "sam")], freshSpikeSweepState(), deps);
  assert.deepEqual(rows, ["ENG-7 spike_awaiting_approval"]);
});

test("closeCodelessSpikes leaves the row of a ticket with code alone", async () => {
  const { rows, deps } = sweepDeps({ isCodeless: async () => false });
  await closeCodelessSpikes([stateIssue("i-1", "ENG-7", "sam")], freshSpikeSweepState(), deps);
  assert.deepEqual(rows, []);
});

test("closeCodelessSpikes pings the creator, then moves the ticket to Done", async () => {
  const { calls, deps } = sweepDeps();
  const handled = await closeCodelessSpikes([stateIssue("i-1", "ENG-7", "sam")], freshSpikeSweepState(), deps);
  assert.deepEqual([...handled], ["i-1"]);
  assert.match(calls[0], /^comment i-1 .*@sam /s);
  assert.equal(calls[1], "move ENG-7");
});

test("isFindingsComment ignores yimbot's own review notice and marked comments", () => {
  assert.equal(isFindingsComment(reviewNoticeBody(["sam"]) as string), false);
  assert.equal(isFindingsComment("this ticket moved to review."), false);
  assert.equal(isFindingsComment(spikeDoneBody("sam")), false);
  assert.equal(isFindingsComment("<!-- yimbot:qa -->\nhow to test"), false);
  assert.equal(isFindingsComment("<!-- yimbot-ac-tracker -->\n- [ ] criterion"), false);
  assert.equal(isFindingsComment("<!-- yimbot-dependency-scan -->\nno blockers"), false);
  assert.equal(isFindingsComment("The answer is X.\n\nNext steps: write a follow-up ticket."), true);
});

test("closeCodelessSpikes leaves a ticket with a linked PR alone, even when its PR is in an unwatched repo", async () => {
  let lookups = 0;
  const { calls, rows, deps } = sweepDeps({ isCodeless: async () => { lookups++; return true; } });
  const linked = { ...stateIssue("i-1", "ENG-7", "sam"), hasPrLink: true };
  const handled = await closeCodelessSpikes([linked], freshSpikeSweepState(), deps);
  assert.deepEqual([...handled], []);
  assert.deepEqual(calls, []);
  assert.deepEqual(rows, []);
  assert.equal(lookups, 0);
});

test("closeCodelessSpikes leaves a codeless ticket with no findings in review, untouched", async () => {
  const { calls, rows, deps } = sweepDeps({ hasFindings: async () => false });
  const handled = await closeCodelessSpikes([stateIssue("i-1", "ENG-7", "sam")], freshSpikeSweepState(), deps);
  assert.deepEqual([...handled], []);
  assert.deepEqual(calls, []);
  assert.deepEqual(rows, []);
});

test("closeCodelessSpikes does not look for findings on tickets with code", async () => {
  let lookups = 0;
  const { deps } = sweepDeps({ isCodeless: async () => false, hasFindings: async () => { lookups++; return true; } });
  await closeCodelessSpikes([stateIssue("i-1", "ENG-7", "sam")], freshSpikeSweepState(), deps);
  assert.equal(lookups, 0);
});

test("closeCodelessSpikes retries next sweep when the findings lookup fails", async () => {
  const { calls, deps } = sweepDeps({ hasFindings: async () => { throw new Error("rate limited"); } });
  const handled = await closeCodelessSpikes([stateIssue("i-1", "ENG-7", "sam")], freshSpikeSweepState(), deps);
  assert.deepEqual([...handled], ["i-1"]);
  assert.deepEqual(calls, []);
});

test("closeCodelessSpikes leaves tickets with code alone", async () => {
  const { calls, deps } = sweepDeps({ isCodeless: async () => false });
  const handled = await closeCodelessSpikes([stateIssue("i-1", "ENG-7", "sam")], freshSpikeSweepState(), deps);
  assert.deepEqual([...handled], []);
  assert.deepEqual(calls, []);
});

test("closeCodelessSpikes retries next sweep when the comment fails, without moving", async () => {
  const { calls, deps } = sweepDeps({ upsertComment: async () => { throw new Error("rate limited"); } });
  const state = freshSpikeSweepState();
  const handled = await closeCodelessSpikes([stateIssue("i-1", "ENG-7", "sam")], state, deps);
  assert.deepEqual([...handled], ["i-1"]);
  assert.deepEqual(calls, []);
  assert.equal(state.fellBack.size, 0);
});

test("closeCodelessSpikes rewrites the comment as a review notice when the move fails, once", async () => {
  const { calls, deps } = sweepDeps({ moveToDone: async () => { throw new Error("no state Done"); } });
  const state = freshSpikeSweepState();
  const issues = [stateIssue("i-1", "ENG-7", "sam")];
  await closeCodelessSpikes(issues, state, deps);
  assert.equal(calls.length, 2);
  assert.match(calls[1], /@sam this ticket moved to review/);
  assert.ok(calls[1].includes(SPIKE_DONE_MARKER));
  const again = await closeCodelessSpikes(issues, state, deps);
  assert.deepEqual([...again], ["i-1"]);
  assert.equal(calls.length, 2);
});

test("closeCodelessSpikes forgets fallbacks for tickets that left review", async () => {
  const { deps } = sweepDeps({ moveToDone: async () => { throw new Error("x"); } });
  const state = freshSpikeSweepState();
  await closeCodelessSpikes([stateIssue("i-1", "ENG-7", "sam")], state, deps);
  await closeCodelessSpikes([], state, deps);
  assert.equal(state.fellBack.size, 0);
});

function cycleTodo(overrides: Partial<CycleTodoIssue> & { id: string }): CycleTodoIssue {
  return {
    identifier: `ENG-${overrides.id}`,
    title: `Issue ${overrides.id}`,
    description: "",
    priority: 0,
    sortOrder: 0,
    estimate: 2,
    labels: [],
    blockedBy: [],
    parent: null,
    ...overrides,
  };
}

// A blocker still in flight: short of the merge state, so it blocks.
const blocker = (identifier: string, stateName = "In Review") => ({
  identifier,
  stateName,
  stateType: "started",
});

const cleared = clearedStateNames("Merged", "Deployed To Nonprod");

function claimDeps(overrides: Partial<ClaimDeps> = {}): {
  deps: ClaimDeps;
  moved: CycleTodoIssue[];
  logs: string[];
} {
  const moved: CycleTodoIssue[] = [];
  const logs: string[] = [];
  const deps: ClaimDeps = {
    autoClaim: true,
    riskLabels: ["migration"],
    rejectLabel: "reject",
    afterReleaseLabel: "after-release",
    doneStateName: "Done",
    labelFilter: null,
    requireEstimate: () => false,
    maxEstimate: null,
    maxInProgress: 3,
    claimsPerHeartbeat: 1,
    countInProgress: async () => 0,
    fetchCycleTodos: async () => [cycleTodo({ id: "1", priority: 1 })],
    clearedStates: cleared,
    moveToInProgress: async (issue) => void moved.push(issue),
    log: (msg) => void logs.push(msg),
    ...overrides,
  };
  return { deps, moved, logs };
}

function scanDeps(overrides: Partial<DependencyScanDeps> = {}): {
  scan: DependencyScanDeps;
  relations: [string, string][];
  markers: [string, string][];
} {
  const relations: [string, string][] = [];
  const markers: [string, string][] = [];
  const scan: DependencyScanDeps = {
    fetchMarker: async () => "",
    scan: async () => ["ENG-1319"],
    resolveId: async (identifier) => `uuid-${identifier}`,
    createRelation: async (blockerId, blockedId) => void relations.push([blockerId, blockedId]),
    writeMarker: async (issueId, body) => void markers.push([issueId, body]),
    ...overrides,
  };
  return { scan, relations, markers };
}

test("claimOnce does nothing when autoClaim is off", async () => {
  let counted = false;
  const { deps, moved } = claimDeps({
    autoClaim: false,
    countInProgress: async () => {
      counted = true;
      return 0;
    },
  });
  await claimOnce(freshClaimState(), deps);
  assert.equal(moved.length, 0);
  assert.equal(counted, false, "must not even query counts when disabled");
});

test("claimOnce still claims when In-Progress count is below the cap", async () => {
  const { deps, moved } = claimDeps({ maxInProgress: 3, countInProgress: async () => 1 });
  await claimOnce(freshClaimState(), deps);
  assert.equal(moved.length, 1);
});

test("claimOnce skips (no pick) when In-Progress count is at the cap", async () => {
  const { deps, moved } = claimDeps({ maxInProgress: 2, countInProgress: async () => 2 });
  await claimOnce(freshClaimState(), deps);
  assert.equal(moved.length, 0);
});

test("claimOnce claims up to claimsPerHeartbeat tickets in priority order", async () => {
  const { deps, moved } = claimDeps({
    maxInProgress: 6,
    claimsPerHeartbeat: 2,
    fetchCycleTodos: async () => [
      cycleTodo({ id: "1", priority: 3 }),
      cycleTodo({ id: "2", priority: 1 }),
      cycleTodo({ id: "3", priority: 2 }),
    ],
  });
  await claimOnce(freshClaimState(), deps);
  assert.deepEqual(moved.map((m) => m.id), ["2", "3"]);
});

test("claimOnce never claims past the WIP cap even when claimsPerHeartbeat is higher", async () => {
  const { deps, moved } = claimDeps({
    maxInProgress: 3,
    claimsPerHeartbeat: 5,
    countInProgress: async () => 2,
    fetchCycleTodos: async () => [cycleTodo({ id: "1" }), cycleTodo({ id: "2" }), cycleTodo({ id: "3" })],
  });
  await claimOnce(freshClaimState(), deps);
  assert.equal(moved.length, 1);
});

test("claimOnce claims what is eligible when fewer todos than claimsPerHeartbeat qualify", async () => {
  const { deps, moved } = claimDeps({
    maxInProgress: 6,
    claimsPerHeartbeat: 4,
    fetchCycleTodos: async () => [cycleTodo({ id: "1" }), cycleTodo({ id: "2", labels: ["migration"] })],
  });
  await claimOnce(freshClaimState(), deps);
  assert.deepEqual(moved.map((m) => m.id), ["1"]);
});

test("claimOnce stops the batch when a move fails", async () => {
  const attempted: string[] = [];
  const { deps, logs } = claimDeps({
    maxInProgress: 6,
    claimsPerHeartbeat: 3,
    fetchCycleTodos: async () => [cycleTodo({ id: "1" }), cycleTodo({ id: "2" }), cycleTodo({ id: "3" })],
    moveToInProgress: async (issue) => {
      attempted.push(issue.id);
      throw new Error("linear down");
    },
  });
  await claimOnce(freshClaimState(), deps);
  assert.deepEqual(attempted, ["1"]);
  assert.ok(logs.some((l) => l.includes("failed to move ENG-1")));
});

test("claimOnce defers a blocked todo and logs its blocker's state", async () => {
  const { deps, moved, logs } = claimDeps({
    fetchCycleTodos: async () => [cycleTodo({ id: "5", priority: 1, blockedBy: [blocker("ENG-4")] })],
    fetchMergedIdentifiers: async () => new Set<string>(),
  });
  await claimOnce(freshClaimState(), deps);
  assert.equal(moved.length, 0);
  assert.ok(logs.some((l) => l.includes("deferring ENG-5") && l.includes("ENG-4 (In Review)")));
});

test("claimOnce defers a slice whose parent ticket is in progress (split in flight)", async () => {
  // A pickup-ticket split creates its slices in Todo and the active cycle while
  // the parent session is still carving them: claiming one would launch a second
  // session on the same work.
  const { deps, moved, logs } = claimDeps({
    fetchCycleTodos: async () => [
      cycleTodo({ id: "5", priority: 1, parent: { identifier: "ENG-4", stateName: "In Progress", stateType: "started" } }),
    ],
  });
  await claimOnce(freshClaimState(), deps);
  assert.equal(moved.length, 0);
  assert.ok(logs.some((l) => l.includes("deferring ENG-5") && l.includes("ENG-4")));
});

test("claimOnce claims a sub-issue whose in-progress parent is a Linear tracker (decomposed in Linear, no session)", async () => {
  const { deps, moved } = claimDeps({
    fetchCycleTodos: async () => [
      cycleTodo({ id: "5", priority: 1, parent: { identifier: "ENG-4", stateName: "In Progress", stateType: "started" } }),
    ],
    isLinearTracker: (identifier) => identifier === "ENG-4",
  });
  await claimOnce(freshClaimState(), deps);
  assert.equal(moved.length, 1);
});

test("claimOnce claims a late follow-up whose parent already reached the merged state", async () => {
  const { deps, moved } = claimDeps({
    fetchCycleTodos: async () => [
      cycleTodo({ id: "5", priority: 1, parent: { identifier: "ENG-4", stateName: "Merged", stateType: "started" } }),
    ],
  });
  await claimOnce(freshClaimState(), deps);
  assert.equal(moved.length, 1);
});

test("claimOnce matches the parent's cleared state name ignoring case and padding", async () => {
  for (const stateName of [" merged ", "DEPLOYED TO NONPROD"]) {
    const { deps, moved } = claimDeps({
      fetchCycleTodos: async () => [
        cycleTodo({ id: "5", priority: 1, parent: { identifier: "ENG-4", stateName, stateType: "started" } }),
      ],
    });
    await claimOnce(freshClaimState(), deps);
    assert.equal(moved.length, 1, stateName);
  }
});

test("claimOnce claims a slice whose parent ticket is not started", async () => {
  const { deps, moved } = claimDeps({
    fetchCycleTodos: async () => [
      cycleTodo({ id: "5", priority: 1, parent: { identifier: "ENG-4", stateName: "Todo", stateType: "unstarted" } }),
    ],
  });
  await claimOnce(freshClaimState(), deps);
  assert.equal(moved.length, 1);
});

test("claimOnce logs unestimated todos it defers to the refine step", async () => {
  const { deps, moved, logs } = claimDeps({
    requireEstimate: () => true,
    fetchCycleTodos: async () => [cycleTodo({ id: "5", priority: 1, estimate: null })],
  });
  await claimOnce(freshClaimState(), deps);
  assert.equal(moved.length, 0);
  assert.ok(logs.some((l) => l === "deferring ENG-5: no estimate (waiting for refine)"));
});

test("claimOnce reads requireEstimate live: unestimated claims once refine is toggled off", async () => {
  let refineOn = true;
  const { deps, moved } = claimDeps({
    requireEstimate: () => refineOn,
    fetchCycleTodos: async () => [cycleTodo({ id: "5", priority: 1, estimate: null })],
  });
  const state = freshClaimState();
  await claimOnce(state, deps);
  assert.equal(moved.length, 0);
  refineOn = false;
  await claimOnce(state, deps);
  assert.equal(moved.length, 1);
});

test("claimOnce says nothing about unestimated todos while the refine step is off", async () => {
  const { deps, logs } = claimDeps({
    fetchCycleTodos: async () => [cycleTodo({ id: "5", priority: 1, estimate: null })],
  });
  await claimOnce(freshClaimState(), deps);
  assert.ok(!logs.some((l) => l.includes("no estimate")));
});

test("claimOnce claims a blocked todo once its blocker reaches the merge state", async () => {
  const { deps, moved } = claimDeps({
    fetchCycleTodos: async () => [
      cycleTodo({ id: "5", priority: 1, blockedBy: [blocker("ENG-4", "Merged")] }),
    ],
    fetchMergedIdentifiers: async () => new Set<string>(),
  });
  await claimOnce(freshClaimState(), deps);
  assert.deepEqual(moved.map((i) => i.id), ["5"]);
});

test("claimOnce still claims when the blocker's PR merged before its ticket moved", async () => {
  const { deps, moved } = claimDeps({
    fetchCycleTodos: async () => [cycleTodo({ id: "5", priority: 1, blockedBy: [blocker("ENG-4")] })],
    fetchMergedIdentifiers: async () => new Set(["ENG-4"]),
  });
  await claimOnce(freshClaimState(), deps);
  assert.deepEqual(moved.map((i) => i.id), ["5"]);
});

test("claimOnce only logs deferrals for todos in this instance's LABEL_FILTER slice", async () => {
  const { deps, logs } = claimDeps({
    labelFilter: parseLabelFilter("!bot"),
    fetchCycleTodos: async () => [
      cycleTodo({ id: "5", priority: 1, blockedBy: [blocker("ENG-4")], labels: ["bot"] }),
      cycleTodo({ id: "6", priority: 2, blockedBy: [blocker("ENG-4")] }),
    ],
    fetchMergedIdentifiers: async () => new Set<string>(),
  });
  await claimOnce(freshClaimState(), deps);
  assert.ok(!logs.some((l) => l.includes("ENG-5")), "must not log about a ticket outside this instance's slice");
  assert.ok(logs.some((l) => l.includes("deferring ENG-6")));
});

test("claimOnce skips the claim tick if the merged fetch fails", async () => {
  const { deps, moved, logs } = claimDeps({
    fetchMergedIdentifiers: async () => {
      throw new Error("gh boom");
    },
  });
  await claimOnce(freshClaimState(), deps); // must not throw
  assert.equal(moved.length, 0);
  assert.ok(logs.some((l) => l.includes("claim failed")));
});

test("claimOnce moves the selected top-priority ticket to In Progress", async () => {
  const { deps, moved, logs } = claimDeps({
    fetchCycleTodos: async () => [
      cycleTodo({ id: "low", priority: 3 }),
      cycleTodo({ id: "urgent", priority: 1 }),
    ],
  });
  await claimOnce(freshClaimState(), deps);
  assert.deepEqual(moved.map((i) => i.id), ["urgent"]);
  assert.ok(logs.some((l) => l.includes("ENG-urgent")));
});

test("claimOnce picks nothing when no eligible Todo exists", async () => {
  const { deps, moved } = claimDeps({
    fetchCycleTodos: async () => [cycleTodo({ id: "risky", labels: ["migration"] })],
  });
  await claimOnce(freshClaimState(), deps);
  assert.equal(moved.length, 0);
});

test("claimOnce logs and swallows a move failure without throwing", async () => {
  const { deps, logs } = claimDeps({
    moveToInProgress: async () => {
      throw new Error("linear 500");
    },
  });
  await claimOnce(freshClaimState(), deps);
  assert.ok(logs.some((l) => /linear 500/.test(l)));
});

test("claimOnce swallows a count failure without throwing or moving", async () => {
  const { deps, moved, logs } = claimDeps({
    countInProgress: async () => {
      throw new Error("count 503");
    },
  });
  await claimOnce(freshClaimState(), deps); // must not throw
  assert.equal(moved.length, 0);
  assert.ok(logs.some((l) => /count 503/.test(l)));
});

test("claimOnce swallows a fetchCycleTodos failure without throwing or moving", async () => {
  const { deps, moved, logs } = claimDeps({
    fetchCycleTodos: async () => {
      throw new Error("todos 503");
    },
  });
  await claimOnce(freshClaimState(), deps); // must not throw
  assert.equal(moved.length, 0);
  assert.ok(logs.some((l) => /todos 503/.test(l)));
});

function reconcileDeps(overrides: Partial<ReconcileDeps> = {}): {
  deps: ReconcileDeps;
  movedBack: string[];
  unlatched: string[];
  logs: string[];
} {
  const movedBack: string[] = [];
  const unlatched: string[] = [];
  const logs: string[] = [];
  const deps: ReconcileDeps = {
    fetchInProgress: async () => [],
    fetchMergedIdentifiers: async () => new Set<string>(),
    clearedStates: cleared,
    afterReleaseLabel: "after-release",
    doneStateName: "Done",
    moveToTodo: async (id) => void movedBack.push(id),
    unlatchDeploy: (id) => void unlatched.push(id),
    log: (msg) => void logs.push(msg),
    ...overrides,
  };
  return { deps, movedBack, unlatched, logs };
}

test("reconcile moves a blocked In-Progress ticket back and unlatches, never tearing down", async () => {
  const { deps, movedBack, unlatched, logs } = reconcileDeps({
    fetchInProgress: async () => [
      { id: "i-5", identifier: "ENG-5", title: "t", labels: [], blockedBy: [blocker("ENG-4")] },
    ],
    fetchMergedIdentifiers: async () => new Set<string>(),
  });
  await reconcileBlockedInProgress(deps);
  assert.deepEqual(movedBack, ["i-5"]);
  assert.deepEqual(unlatched, ["i-5"]);
  assert.ok(
    logs.some((l) => l.includes("moved ENG-5 back to Todo") && l.includes("ENG-4 (In Review)")),
  );
});

test("reconcile moves an In-Progress after-release ticket back while its parent has not shipped", async () => {
  const { deps, movedBack, logs } = reconcileDeps({
    fetchInProgress: async () => [
      {
        id: "i-5",
        identifier: "ENG-5",
        title: "t",
        labels: ["after-release"],
        blockedBy: [blocker("ENG-4", "Merged")],
      },
    ],
    fetchMergedIdentifiers: async () => new Set(["ENG-4"]),
  });
  await reconcileBlockedInProgress(deps);
  assert.deepEqual(movedBack, ["i-5"]);
  assert.ok(logs.some((l) => l.includes("ENG-4 (Merged, waiting for release)")));
});

test("reconcile moves an after-release ticket back while its parent is Ready To Release", async () => {
  const { deps, movedBack } = reconcileDeps({
    fetchInProgress: async () => [
      {
        id: "i-5",
        identifier: "ENG-5",
        title: "t",
        labels: ["after-release"],
        blockedBy: [{ identifier: "ENG-4", stateName: "Ready To Release", stateType: "completed" }],
      },
    ],
  });
  await reconcileBlockedInProgress(deps);
  assert.deepEqual(movedBack, ["i-5"]);
});

test("reconcile leaves an after-release ticket alone once its parent is Done", async () => {
  const { deps, movedBack } = reconcileDeps({
    fetchInProgress: async () => [
      {
        id: "i-5",
        identifier: "ENG-5",
        title: "t",
        labels: ["after-release"],
        blockedBy: [{ identifier: "ENG-4", stateName: "Done", stateType: "completed" }],
      },
    ],
  });
  await reconcileBlockedInProgress(deps);
  assert.equal(movedBack.length, 0);
});

test("claimOnce defers an after-release ticket with the waiting-for-release log and skips it", async () => {
  const { deps, moved, logs } = claimDeps({
    fetchCycleTodos: async () => [
      cycleTodo({ id: "1", labels: ["after-release"], blockedBy: [blocker("ENG-9")] }),
    ],
    fetchMergedIdentifiers: async () => new Set(["ENG-9"]),
  });
  await claimOnce(freshClaimState(), deps);
  assert.equal(moved.length, 0);
  assert.ok(logs.some((l) => l.includes("ENG-9 (In Review, waiting for release)")));
});

test("claimOnce logs an after-release ticket with no blockers once per ticket", async () => {
  const { deps, moved, logs } = claimDeps({
    fetchCycleTodos: async () => [cycleTodo({ id: "1", labels: ["after-release"] })],
  });
  const state = freshClaimState();
  await claimOnce(state, deps);
  await claimOnce(state, deps);
  assert.equal(moved.length, 0);
  assert.equal(logs.filter((l) => /after-release.*no blockers/.test(l)).length, 1);
});

test("reconcile leaves unblocked and no-blocker tickets alone", async () => {
  const { deps, movedBack } = reconcileDeps({
    fetchInProgress: async () => [
      { id: "i-5", identifier: "ENG-5", title: "t", labels: [], blockedBy: [blocker("ENG-4", "Merged")] },
      { id: "i-6", identifier: "ENG-6", title: "t", labels: [], blockedBy: [] },
    ],
  });
  await reconcileBlockedInProgress(deps);
  assert.equal(movedBack.length, 0);
});

test("reconcile swallows a fetch failure without throwing", async () => {
  const { deps, movedBack, logs } = reconcileDeps({
    fetchInProgress: async () => {
      throw new Error("boom");
    },
  });
  await reconcileBlockedInProgress(deps); // must not throw
  assert.equal(movedBack.length, 0);
  assert.ok(logs.some((l) => l.includes("reconcile failed")));
});

test("reconcile does not unlatch when the move fails", async () => {
  const { deps, unlatched, logs } = reconcileDeps({
    fetchInProgress: async () => [
      { id: "i-5", identifier: "ENG-5", title: "t", labels: [], blockedBy: [blocker("ENG-4")] },
    ],
    moveToTodo: async () => {
      throw new Error("move boom");
    },
  });
  await reconcileBlockedInProgress(deps);
  assert.equal(unlatched.length, 0);
  assert.ok(logs.some((l) => l.includes("failed to move ENG-5 back")));
});

test("detachedSessionEnv flags the launch as detached so new-session.sh never switches the client", () => {
  const env = detachedSessionEnv({ PATH: "/usr/bin", TMUX: "/tmp/tmux-1000/default,9,0" });
  assert.equal(env.SESSION_DETACH, "1");
  assert.equal(env.PATH, "/usr/bin");
  assert.equal(env.TMUX, "/tmp/tmux-1000/default,9,0");
});
test("detachedSessionEnv merges extra vars alongside the flag", () => {
  const env = detachedSessionEnv({ PATH: "/usr/bin" }, { SESSION_RESUME: "1" });
  assert.equal(env.SESSION_DETACH, "1");
  assert.equal(env.SESSION_RESUME, "1");
});
test("returnKeyBindArgs targets the board pane so the window and pane are selected too", () => {
  assert.deepEqual(returnKeyBindArgs("%36", "Y"), [
    "bind-key", "-T", "prefix", "Y", "switch-client", "-t", "%36",
  ]);
});

test("returnKeyBindArgs carries a custom key through unchanged", () => {
  assert.deepEqual(returnKeyBindArgs("%7", "F12"), [
    "bind-key", "-T", "prefix", "F12", "switch-client", "-t", "%7",
  ]);
});

test("currentTmuxPane is the pane id when under tmux", () => {
  const prevTmux = process.env.TMUX;
  const prevPane = process.env.TMUX_PANE;
  process.env.TMUX = "/tmp/tmux-1000/default,123,0";
  process.env.TMUX_PANE = "%36";
  try {
    assert.equal(currentTmuxPane(), "%36");
  } finally {
    if (prevTmux === undefined) delete process.env.TMUX;
    else process.env.TMUX = prevTmux;
    if (prevPane === undefined) delete process.env.TMUX_PANE;
    else process.env.TMUX_PANE = prevPane;
  }
});

test("currentTmuxPane is null outside tmux or without a pane id", () => {
  const prevTmux = process.env.TMUX;
  const prevPane = process.env.TMUX_PANE;
  try {
    delete process.env.TMUX;
    process.env.TMUX_PANE = "%36";
    assert.equal(currentTmuxPane(), null);
    process.env.TMUX = "/tmp/tmux-1000/default,123,0";
    delete process.env.TMUX_PANE;
    assert.equal(currentTmuxPane(), null);
  } finally {
    if (prevTmux === undefined) delete process.env.TMUX;
    else process.env.TMUX = prevTmux;
    if (prevPane === undefined) delete process.env.TMUX_PANE;
    else process.env.TMUX_PANE = prevPane;
  }
});

test("returnKeyUnbindArgs removes the binding from the prefix table", () => {
  assert.deepEqual(returnKeyUnbindArgs("Y"), ["unbind-key", "-T", "prefix", "Y"]);
});

test("bindReturnKey returns false when TMUX is unset, without shelling out", () => {
  const prevTmux = process.env.TMUX;
  delete process.env.TMUX;
  try {
    assert.equal(bindReturnKey("%36", "Y"), false);
  } finally {
    if (prevTmux === undefined) delete process.env.TMUX;
    else process.env.TMUX = prevTmux;
  }
});

test("unbindReturnKey is a no-op when TMUX is unset, without shelling out", () => {
  const prevTmux = process.env.TMUX;
  delete process.env.TMUX;
  try {
    assert.equal(unbindReturnKey("Y"), undefined);
  } finally {
    if (prevTmux === undefined) delete process.env.TMUX;
    else process.env.TMUX = prevTmux;
  }
});

test("claimOnce skips the scan and claims when the marker comment is already present", async () => {
  let scanned = false;
  const { scan, relations } = scanDeps({
    fetchMarker: async () => "<!-- yimbot-dependency-scan --> already done",
    scan: async () => {
      scanned = true;
      return ["ENG-1319"];
    },
  });
  const { deps, moved } = claimDeps({
    fetchCycleTodos: async () => [cycleTodo({ id: "1", priority: 1, description: "blocked by ENG-1319" })],
    dependencyScan: scan,
  });
  await claimOnce(freshClaimState(), deps);
  assert.equal(scanned, false, "a scanned ticket must never be re-adjudicated");
  assert.deepEqual(relations, []);
  assert.equal(moved.length, 1);
});

test("claimOnce does not fetch the marker when the description has no candidate lines", async () => {
  let markerFetched = false;
  const { scan } = scanDeps({
    fetchMarker: async () => {
      markerFetched = true;
      return "";
    },
  });
  const { deps, moved } = claimDeps({
    fetchCycleTodos: async () => [cycleTodo({ id: "1", priority: 1, description: "Just a plain description." })],
    dependencyScan: scan,
  });
  await claimOnce(freshClaimState(), deps);
  assert.equal(markerFetched, false, "no candidate lines means nothing to scan, so skip the network call");
  assert.equal(moved.length, 1);
});

test("claimOnce claims when the scan finds no blockers", async () => {
  const { scan, relations, markers } = scanDeps({ scan: async () => [] });
  const { deps, moved } = claimDeps({
    fetchCycleTodos: async () => [cycleTodo({ id: "1", priority: 1, description: "Follow-up to ENG-1434." })],
    dependencyScan: scan,
  });
  await claimOnce(freshClaimState(), deps);
  assert.deepEqual(relations, []);
  assert.deepEqual(markers, []);
  assert.equal(moved.length, 1);
});

test("claimOnce writes the relation and the marker and does not claim when blockers are found", async () => {
  const { scan, relations, markers } = scanDeps();
  const { deps, moved, logs } = claimDeps({
    fetchCycleTodos: async () => [
      cycleTodo({ id: "1", priority: 1, identifier: "ENG-1320", description: "Must land after ENG-1319." }),
    ],
    dependencyScan: scan,
  });
  await claimOnce(freshClaimState(), deps);
  assert.deepEqual(relations, [["uuid-ENG-1319", "1"]], "blocker uuid first, blocked issue id second");
  assert.equal(markers.length, 1);
  assert.equal(markers[0][0], "1");
  assert.ok(markers[0][1].includes("ENG-1319"));
  assert.equal(moved.length, 0, "a ticket just found to be blocked must not be claimed");
  assert.ok(logs.some((l) => l.includes("ENG-1320") && l.includes("ENG-1319")));
});

test("claimOnce cites only the lines for blockers actually recorded in the marker", async () => {
  const { scan, markers } = scanDeps();
  const { deps, moved } = claimDeps({
    fetchCycleTodos: async () => [
      cycleTodo({
        id: "1",
        priority: 1,
        identifier: "ENG-1320",
        description: "Blocks ENG-1132 downstream.\nBlocked by ENG-1319 first.",
      }),
    ],
    dependencyScan: scan,
  });
  await claimOnce(freshClaimState(), deps);
  assert.equal(moved.length, 0);
  assert.equal(markers.length, 1);
  assert.ok(markers[0][1].includes("ENG-1319"), "must cite the accepted blocker's line");
  assert.ok(!markers[0][1].includes("ENG-1132"), "must not cite the rejected line as a source");
});

test("claimOnce falls open and claims when the scan itself errors", async () => {
  const { scan, relations } = scanDeps({
    scan: async () => {
      throw new Error("claude exploded");
    },
  });
  const { deps, moved, logs } = claimDeps({
    fetchCycleTodos: async () => [cycleTodo({ id: "1", priority: 1, description: "blocked by ENG-1319" })],
    dependencyScan: scan,
  });
  await claimOnce(freshClaimState(), deps);
  assert.deepEqual(relations, []);
  assert.equal(moved.length, 1, "a broken scanner must never halt the claim step");
  assert.ok(logs.some((l) => /dependency scan failed/.test(l)));
});

test("claimOnce falls open and claims when every blocker fails to resolve", async () => {
  const { scan, relations } = scanDeps({
    resolveId: async () => {
      throw new Error("no such issue");
    },
  });
  const { deps, moved, logs } = claimDeps({
    fetchCycleTodos: async () => [cycleTodo({ id: "1", priority: 1, description: "blocked by RFC-005" })],
    dependencyScan: scan,
  });
  await claimOnce(freshClaimState(), deps);
  assert.deepEqual(relations, []);
  assert.equal(moved.length, 1);
  assert.ok(logs.some((l) => /did not resolve/.test(l)));
});

test("claimOnce fails closed and does not claim when the relation write errors", async () => {
  const { scan } = scanDeps({
    createRelation: async () => {
      throw new Error("linear 500");
    },
  });
  const { deps, moved, logs } = claimDeps({
    fetchCycleTodos: async () => [cycleTodo({ id: "1", priority: 1, description: "blocked by ENG-1319" })],
    dependencyScan: scan,
  });
  await claimOnce(freshClaimState(), deps);
  assert.equal(moved.length, 0, "the ticket is known blocked, so claiming anyway is the bug this prevents");
  assert.ok(logs.some((l) => /failed to record blockers/.test(l)));
});

test("claimOnce moves on to the next ticket in the batch when the scan skips one", async () => {
  const { scan } = scanDeps({
    scan: async (identifier) => (identifier === "ENG-1320" ? ["ENG-1319"] : []),
    createRelation: async () => {
      throw new Error("linear 500");
    },
  });
  const { deps, moved } = claimDeps({
    maxInProgress: 6,
    claimsPerHeartbeat: 2,
    fetchCycleTodos: async () => [
      cycleTodo({ id: "1", priority: 1, identifier: "ENG-1320", description: "Must land after ENG-1319." }),
      cycleTodo({ id: "2", priority: 2, identifier: "ENG-1321" }),
    ],
    dependencyScan: scan,
  });
  await claimOnce(freshClaimState(), deps);
  assert.deepEqual(moved.map((m) => m.identifier), ["ENG-1321"]);
});

test("claimOnce latches a write-failed ticket into the skip set so a later tick claims the next one instead", async () => {
  const state = freshClaimState();
  let scansOfTicket1 = 0;
  const { scan } = scanDeps({
    scan: async (identifier) => {
      if (identifier === "ENG-1320") scansOfTicket1++;
      return identifier === "ENG-1320" ? ["ENG-1319"] : [];
    },
    createRelation: async () => {
      throw new Error("linear 500");
    },
  });
  const todos = [
    cycleTodo({ id: "1", priority: 1, identifier: "ENG-1320", description: "Must land after ENG-1319." }),
    cycleTodo({ id: "2", priority: 2, identifier: "ENG-1321" }),
  ];
  const { deps, moved } = claimDeps({
    fetchCycleTodos: async () => todos,
    dependencyScan: scan,
  });

  await claimOnce(state, deps);
  assert.equal(moved.length, 0, "write failure fails closed on tick 1");
  assert.equal(scansOfTicket1, 1);

  await claimOnce(state, deps);
  assert.deepEqual(moved.map((i) => i.id), ["2"], "tick 2 picks the next-priority ticket instead of stalling");
  assert.equal(scansOfTicket1, 1, "the write-failed ticket must not be rescanned every tick");

  await claimOnce(state, deps);
  assert.ok(!moved.some((i) => i.id === "1"), "the write-failed ticket must never be claimed");
});

test("claimOnce claims normally when no dependency scan is configured", async () => {
  const { deps, moved } = claimDeps({
    fetchCycleTodos: async () => [cycleTodo({ id: "1", priority: 1, description: "blocked by ENG-1319" })],
  });
  await claimOnce(freshClaimState(), deps);
  assert.equal(moved.length, 1);
});

function trackerReporter(current: Record<string, string | undefined>) {
  const emitted: { kind: string; key: string; label: string; title?: string }[] = [];
  const report = (identifier: string, title: string) =>
    reportLinearTrackerRow(
      { identifier, title },
      {
        currentStatus: (key) => current[key],
        emitStatus: (ev) => void emitted.push({ kind: ev.kind, key: ev.key, label: ev.label, title: ev.title }),
      },
    );
  return { report, emitted };
}

test("reportLinearTrackerRow: a fresh row gets tracker ticket keyed by identifier, with the title", () => {
  const { report, emitted } = trackerReporter({});
  report("ENG-1325", "Export & shareable delivery");
  assert.deepEqual(emitted, [
    { kind: "tracking", key: "ENG-1325", label: "ENG-1325", title: "Export & shareable delivery" },
  ]);
});

test("reportLinearTrackerRow: replaces the working a stale dev session left behind", () => {
  const { report, emitted } = trackerReporter({ "ENG-1325": "working" });
  report("ENG-1325", "Export");
  assert.deepEqual(emitted.map((e) => e.kind), ["tracking"]);
});

test("reportLinearTrackerRow: never writes over a hold or any other status", () => {
  const { report, emitted } = trackerReporter({ "ENG-1": "needs decision", "ENG-2": "ready to merge" });
  report("ENG-1", "One");
  report("ENG-2", "Two");
  assert.deepEqual(emitted, []);
});

test("liveTrackerKeys maps persisted tracker identifiers to board keys", () => {
  assert.deepEqual(liveTrackerKeys(new Set(["ENG-1325", "sc-42"])), new Set(["ENG-1325", "SC-42"]));
  assert.deepEqual(liveTrackerKeys(new Set()), new Set());
});

test("parsePaneInfo reads pane id, foreground command and activity seconds as ms", () => {
  const out = "%1\tclaude\t1700000000\teng-1-task\n%2\tzsh\t1700000100\tmain\n\n";
  assert.deepEqual([...parsePaneInfo(out)], [
    ["%1", { cmd: "claude", activityMs: 1700000000000, session: "eng-1-task" }],
    ["%2", { cmd: "zsh", activityMs: 1700000100000, session: "main" }],
  ]);
});

test("resumeClaudeInPane types the resume command into a pane whose foreground is a shell", () => {
  const calls: string[][] = [];
  const exec = (file: string, args: string[]) => {
    calls.push([file, ...args]);
    if (file === "tmux" && args[0] === "display") return "zsh\n";
    if (file === "bash") return "claude --permission-mode auto --continue";
    return "";
  };
  assert.equal(resumeClaudeInPane("%3", exec), true);
  const sent = calls.find((c) => c[0] === "tmux" && c[1] === "send-keys");
  assert.deepEqual(sent, ["tmux", "send-keys", "-t", "%3", "claude --permission-mode auto --continue", "C-m"]);
});

test("resumeClaudeInPane types nothing when the pane is running claude or something else", () => {
  for (const fg of ["claude", "node", "vim"]) {
    const calls: string[][] = [];
    const exec = (file: string, args: string[]) => {
      calls.push([file, ...args]);
      return file === "tmux" && args[0] === "display" ? `${fg}\n` : "";
    };
    assert.equal(resumeClaudeInPane("%3", exec), false, fg);
    assert.equal(calls.some((c) => c[1] === "send-keys"), false, fg);
  }
});

test("resumeClaudeInPane returns false when the pane is gone", () => {
  const exec = () => {
    throw new Error("can't find pane");
  };
  assert.equal(resumeClaudeInPane("%9", exec), false);
});

test("heartbeatRunning is false outside a heartbeat", () => {
  assert.equal(heartbeatRunning(), false);
});

const blockerDone = (identifier: string) => ({ identifier, stateName: "Done", stateType: "completed" });

test("claimOnce skips an archive-flag ticket whose reference precheck fails and claims the next ticket", async () => {
  const checked: string[] = [];
  const { deps, moved, logs } = claimDeps({
    fetchCycleTodos: async () => [
      cycleTodo({
        id: "1",
        priority: 1,
        title: "Archive `old-flag` flag in prod",
        labels: ["after-release"],
        blockedBy: [blockerDone("ENG-90")],
      }),
      cycleTodo({ id: "2", priority: 2 }),
    ],
    flagArchivePrecheck: async (key) => {
      checked.push(key);
      return { pass: false, detail: "prod-commits: key found in deployed builds" };
    },
  });
  const state = freshClaimState();
  await claimOnce(state, deps);
  await state.archivePrecheck.running;
  assert.deepEqual(checked, ["old-flag"]);
  assert.deepEqual(moved.map((m) => m.identifier), ["ENG-2"]);
  assert.ok(logs.some((l) => /deferring ENG-1: flag-archive precheck for old-flag failed/.test(l)));
  // Cached: the next heartbeat does not re-run the check.
  await claimOnce(state, deps);
  assert.deepEqual(checked, ["old-flag"]);
});

test("claimOnce claims an archive-flag ticket on the heartbeat after its reference precheck passes", async () => {
  const { deps, moved } = claimDeps({
    fetchCycleTodos: async () => [
      cycleTodo({
        id: "1",
        priority: 1,
        title: "Archive `gone-flag` flag in prod",
        labels: ["after-release"],
        blockedBy: [blockerDone("ENG-90")],
      }),
    ],
    flagArchivePrecheck: async () => ({ pass: true, detail: "reference checks pass" }),
  });
  const state = freshClaimState();
  await claimOnce(state, deps);
  assert.equal(moved.length, 0);
  await state.archivePrecheck.running;
  await claimOnce(state, deps);
  assert.deepEqual(moved.map((m) => m.identifier), ["ENG-1"]);
});

test("claimOnce without a precheck claims archive-flag tickets as before", async () => {
  const { deps, moved } = claimDeps({
    fetchCycleTodos: async () => [
      cycleTodo({ id: "1", priority: 1, title: "Archive `x` flag in prod", labels: ["after-release"], blockedBy: [blockerDone("ENG-90")] }),
    ],
  });
  await claimOnce(freshClaimState(), deps);
  assert.deepEqual(moved.map((m) => m.identifier), ["ENG-1"]);
});

test("runMasterMergeStep runs the step only when master merge is wired", async () => {
  const deps = {} as MasterMergeDeps;
  const seen: MasterMergeDeps[] = [];
  const step = async (d: MasterMergeDeps) => {
    seen.push(d);
  };
  await runMasterMergeStep(null, step);
  assert.equal(seen.length, 0);
  await runMasterMergeStep({ deps }, step);
  await runMasterMergeStep({ deps }, step);
  assert.deepEqual(seen, [deps, deps]);
});

test("runMasterMergeStep swallows a throwing step so the claim step still runs", async () => {
  const logs: string[] = [];
  await runMasterMergeStep(
    { deps: {} as MasterMergeDeps },
    async () => {
      throw new Error("state file unreadable");
    },
    (m: string) => logs.push(m),
  );
  assert.deepEqual(logs, ["[master-merge] step failed: Error: state file unreadable"]);
});

const atlasCred = { name: "atlas", env: "ATLAS_TOKEN", check: "atlas whoami", hint: "add ATLAS_TOKEN" };

function launchDeps(opts: { code: number; secrets?: string; manifest?: () => unknown[] }) {
  const dir = tempDir("launch-env-");
  const secretsPath = join(dir, "secrets.env");
  writeFileSync(secretsPath, opts.secrets ?? "ATLAS_TOKEN=tok_abcdef\n", { mode: 0o600 });
  const emitted: string[] = [];
  const logs: string[] = [];
  return {
    envDir: join(dir, "session-env"),
    deps: {
      manifest: (opts.manifest ?? (() => [atlasCred])) as () => never,
      repo: () => "acme/api",
      secretsPath,
      envDir: join(dir, "session-env"),
      run: async () => ({ code: opts.code, output: "nope" }),
      emitBlocked: (name: string) => emitted.push(name),
      log: (m: string) => logs.push(m),
    },
    emitted,
    logs,
  };
}

test("launchEnvFor blocks on a failed check, emits once, and writes no env file", async () => {
  const { deps, emitted, envDir, logs } = launchDeps({ code: 1 });
  const result = await launchEnvFor("eng-1-x", { block: true }, deps);
  assert.ok("blocked" in result);
  assert.equal(result.blocked[0]!.name, "atlas");
  assert.deepEqual(emitted, ["eng-1-x"]);
  assert.equal(existsSync(envDir) ? readdirSync(envDir).length : 0, 0);
  assert.ok(logs.some((l) => l.includes("atlas") && l.includes("add ATLAS_TOKEN")));
  assert.ok(!logs.some((l) => l.includes("tok_abcdef")));
});

test("launchEnvFor passes: env carries SESSION_ENV_FILE and SESSION_DETACH", async () => {
  const { deps } = launchDeps({ code: 0 });
  const result = await launchEnvFor("eng-1-x", { block: true }, deps);
  assert.ok("env" in result);
  assert.equal(result.env.SESSION_DETACH, "1");
  assert.ok(existsSync(result.env.SESSION_ENV_FILE!));
});

test("launchEnvFor with block false still injects env after a failed check", async () => {
  const { deps, emitted } = launchDeps({ code: 1 });
  const result = await launchEnvFor("eng-1-x", { block: false, extra: { SESSION_RESUME: "1" } }, deps);
  assert.ok("env" in result);
  assert.equal(result.env.SESSION_RESUME, "1");
  assert.deepEqual(emitted, []);
});

test("launchEnvFor fails closed on a malformed manifest", async () => {
  const { deps } = launchDeps({
    code: 0,
    manifest: () => {
      throw new Error("bad manifest");
    },
  });
  const result = await launchEnvFor("eng-1-x", { block: true }, deps);
  assert.ok("blocked" in result);
  assert.match(result.blocked[0]!.detail, /bad manifest/);
});

test("launchSession rejects without spawning when a credential is blocked", async () => {
  let failed = false;
  await assert.rejects(
    launchSession("eng-1-x", () => {
      failed = true;
    }, async () => ({ blocked: [{ name: "atlas", env: "ATLAS_TOKEN", hint: "h", detail: "d" }] })),
    /needs credential: atlas/,
  );
  assert.equal(failed, false);
});

test("spawnFixSession does not spawn when a credential is blocked", async () => {
  let spawned = 0;
  await spawnFixSession(
    "pr-1-fix",
    "feat/x",
    async () => ({ blocked: [{ name: "atlas", env: "ATLAS_TOKEN", hint: "h", detail: "d" }] }),
    (() => {
      spawned++;
      return { unref() {}, once() {} };
    }) as never,
  );
  assert.equal(spawned, 0);
});

test("spawnFixSession releases the worktree lock when a credential blocks the spawn", async () => {
  const released: string[] = [];
  await spawnFixSession(
    "pr-1-fix",
    "feat/x",
    async () => ({ blocked: [{ name: "atlas", env: "ATLAS_TOKEN", hint: "h", detail: "d" }] }),
    (() => ({ unref() {}, once() {} })) as never,
    (branch) => released.push(branch),
  );
  assert.deepEqual(released, ["feat/x"]);
});

test("spawnFixSession swallows a synchronous spawn throw and releases the lock", async () => {
  const released: string[] = [];
  await spawnFixSession(
    "pr-1-fix",
    "feat/x",
    async () => ({ env: {} }),
    (() => {
      throw new Error("EAGAIN");
    }) as never,
    (branch) => released.push(branch),
  );
  assert.deepEqual(released, ["feat/x"]);
});

const blockedAtlas = [{ name: "atlas", env: "ATLAS_TOKEN", hint: "h", detail: "d" }];

test("claimOnce leaves tickets in Todo while a credential is blocked", async () => {
  const { deps, moved, logs } = claimDeps({ credentialsBlocked: () => blockedAtlas });
  await claimOnce(freshClaimState(), deps);
  assert.equal(moved.length, 0);
  assert.ok(logs.some((l) => l.includes("atlas")));
});

test("claimOnce claims normally when no credential is blocked", async () => {
  const { deps, moved } = claimDeps({ credentialsBlocked: () => [] });
  await claimOnce(freshClaimState(), deps);
  assert.equal(moved.length, 1);
});

test("assertCredentialsOk throws while blocked and passes when clear", () => {
  assert.throws(() => assertCredentialsOk(() => blockedAtlas), /needs credential: atlas/);
  assert.doesNotThrow(() => assertCredentialsOk(() => []));
});

test("refreshCredentialGate runs the preflight once per TTL window and exposes the result", async () => {
  const { deps } = launchDeps({ code: 1 });
  let runs = 0;
  const run = async () => {
    runs++;
    return { code: 1, output: "nope" };
  };
  let now = 1_000_000;
  const first = await refreshCredentialGate({ ...deps, run }, () => now);
  await refreshCredentialGate({ ...deps, run }, () => now + 30_000);
  assert.equal(runs, 1);
  assert.equal(first.failures[0]!.name, "atlas");
  await refreshCredentialGate({ ...deps, run }, () => now + 61_000);
  assert.equal(runs, 2);
});

test("resetCredentialGate makes the next refresh re-run the preflight inside the TTL", async () => {
  const { deps } = launchDeps({ code: 1 });
  let runs = 0;
  const run = async () => {
    runs++;
    return { code: 1, output: "nope" };
  };
  const now = 5_000_000;
  await refreshCredentialGate({ ...deps, run }, () => now);
  resetCredentialGate();
  await refreshCredentialGate({ ...deps, run }, () => now + 1_000);
  assert.equal(runs, 2);
});

test("a preflight already running when the gate is reset does not repopulate it", async () => {
  const { deps } = launchDeps({ code: 1 });
  resetCredentialGate();
  let release: () => void = () => {};
  const held = new Promise<void>((r) => {
    release = r;
  });
  const slow = async () => {
    await held;
    return { code: 1, output: "nope" };
  };
  const pending = refreshCredentialGate({ ...deps, run: slow }, () => 9_000_000);
  resetCredentialGate();
  release();
  await pending;
  assert.deepEqual(currentCredentialBlock(), []);
});
