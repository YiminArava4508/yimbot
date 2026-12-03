import assert from "node:assert/strict";
import { test } from "node:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "./test-temp.ts";
import type { TicketState } from "./linear-api.ts";
import {
  type CleanupDeps,
  cleanupOnce,
  ticketWorkLanded,
  type OrphanFacts,
  type OrphanSweepDeps,
  sanitizeBranchToSession,
  selectMergedFixSessions,
  selectMergedWorktrees,
  selectOrphanWorktrees,
  sweepOrphanWorktrees,
  type Worktree,
} from "./cleanup.ts";
import type { MergedPR, OpenPR } from "./gh.ts";

const WT = "/home/ymbo/Work/worktrees";

const CLEARED = new Set(["merged", "deployed to nonprod"]);

// Cleanup gates on the state name as well as its type, so tests name a state
// whose type matches unless they are exercising the name rule.
function st(type: string, name = type): TicketState {
  return { name, type };
}

function wt(branch: string, path = `${WT}/${branch}`): Worktree {
  return { path, branch };
}

test("selectMergedWorktrees keeps only worktrees whose branch merged", () => {
  const worktrees = [wt("eng-1-a"), wt("eng-2-b"), wt("eng-3-c")];
  const merged = new Set(["eng-1-a", "eng-3-c"]);
  assert.deepEqual(
    selectMergedWorktrees(worktrees, merged, WT).map((w) => w.branch),
    ["eng-1-a", "eng-3-c"],
  );
});

test("selectMergedWorktrees excludes worktrees outside the worktrees dir (e.g. the main checkout)", () => {
  const worktrees = [
    { path: "/home/ymbo/Work/gemini", branch: "main" },
    wt("eng-9-x"),
  ];
  const merged = new Set(["main", "eng-9-x"]);
  assert.deepEqual(
    selectMergedWorktrees(worktrees, merged, WT).map((w) => w.branch),
    ["eng-9-x"],
  );
});

test("selectMergedWorktrees tolerates a trailing slash on the worktrees dir", () => {
  const worktrees = [wt("eng-9-x")];
  const merged = new Set(["eng-9-x"]);
  assert.equal(selectMergedWorktrees(worktrees, merged, `${WT}/`).length, 1);
});

test("selectMergedFixSessions keeps only pr-<n>-fix sessions whose PR merged", () => {
  const sessions = ["pr-4730-fix", "pr-4731-fix", "eng-1-a", "work-session"];
  assert.deepEqual(selectMergedFixSessions(sessions, new Set([4730])), ["pr-4730-fix"]);
});

test("selectMergedFixSessions ignores non-fix session names", () => {
  const sessions = ["pr-4730-fixup", "xpr-4730-fix", "pr-fix", "pr--fix"];
  assert.deepEqual(selectMergedFixSessions(sessions, new Set([4730])), []);
});

test("selectMergedFixSessions also reaps merged pr-<n>-ci sessions", () => {
  const sessions = ["pr-4730-ci", "pr-4731-ci", "pr-4730-fix"];
  assert.deepEqual(selectMergedFixSessions(sessions, new Set([4730])), ["pr-4730-ci", "pr-4730-fix"]);
});

// A reattachable orphan: session-less, old enough. Overrides flip one guard.
function facts(over: Partial<OrphanFacts> & { branch: string }): OrphanFacts {
  return {
    worktree: wt(over.branch),
    hasSession: false,
    launching: false,
    ageMs: 10 * 60_000,
    ...over,
    ...(over.worktree ? { worktree: over.worktree } : {}),
  };
}

const SWEEP_OPTS = { resolved: new Set<string>(), minAgeMs: 5 * 60_000 };

test("selectOrphanWorktrees returns a session-less, old worktree", () => {
  const result = selectOrphanWorktrees([facts({ branch: "eng-1-a" })], SWEEP_OPTS);
  assert.deepEqual(result.map((w) => w.branch), ["eng-1-a"]);
});

test("selectOrphanWorktrees spares a worktree that has a live session", () => {
  const result = selectOrphanWorktrees([facts({ branch: "eng-1-a", hasSession: true })], SWEEP_OPTS);
  assert.deepEqual(result, []);
});

test("selectOrphanWorktrees reattaches a worktree with unsaved work (no inert gate)", () => {
  // A dirty / commits-ahead worktree is exactly the one we want re-coupled so its
  // in-progress work resumes; it is no longer spared.
  const result = selectOrphanWorktrees([facts({ branch: "eng-1-a" })], SWEEP_OPTS);
  assert.deepEqual(result.map((w) => w.branch), ["eng-1-a"]);
});

test("selectOrphanWorktrees spares a worktree younger than minAgeMs", () => {
  const result = selectOrphanWorktrees([facts({ branch: "eng-1-a", ageMs: 60_000 })], SWEEP_OPTS);
  assert.deepEqual(result, []);
});

test("selectOrphanWorktrees spares a worktree with a launch in progress", () => {
  const result = selectOrphanWorktrees([facts({ branch: "eng-1-a", launching: true })], SWEEP_OPTS);
  assert.deepEqual(result, []);
});

test("selectOrphanWorktrees spares a resolved (merged/closed) worktree", () => {
  const opts = { ...SWEEP_OPTS, resolved: new Set(["eng-1-a"]) };
  assert.deepEqual(selectOrphanWorktrees([facts({ branch: "eng-1-a" })], opts), []);
});

test("selectOrphanWorktrees keeps only the orphans out of a mixed list", () => {
  const result = selectOrphanWorktrees(
    [
      facts({ branch: "eng-1-orphan" }),
      facts({ branch: "eng-2-active", hasSession: true }),
      facts({ branch: "eng-3-resolved" }),
      facts({ branch: "eng-4-orphan" }),
    ],
    { ...SWEEP_OPTS, resolved: new Set(["eng-3-resolved"]) },
  );
  assert.deepEqual(result.map((w) => w.branch), ["eng-1-orphan", "eng-4-orphan"]);
});

// Orchestrator deps: a session-less, old, unresolved set of worktrees by default.
// `sessioned`/`young`/`launching`/`resolved` name branches that flip one guard.
function sweepDeps(over: {
  worktrees: Worktree[];
  sessioned?: Set<string>;
  young?: Set<string>;
  launching?: Set<string>;
  resolved?: Set<string>;
  resolvedBranches?: () => Promise<Set<string>>;
  minAgeMs?: number;
  reattach?: (branch: string) => void;
}): { deps: OrphanSweepDeps; reattached: string[]; ageChecked: string[]; logs: string[] } {
  const reattached: string[] = [];
  const ageChecked: string[] = [];
  const logs: string[] = [];
  const base = (p: string) => p.slice(p.lastIndexOf("/") + 1);
  const deps: OrphanSweepDeps = {
    listWorktrees: () => over.worktrees,
    listSessions: () => [],
    worktreesDir: WT,
    resolvedBranches: over.resolvedBranches ?? (async () => over.resolved ?? new Set<string>()),
    hasSessionFor: (name) => over.sessioned?.has(name) ?? false,
    isLaunching: (p) => over.launching?.has(base(p)) ?? false,
    ageMs: (p) => {
      ageChecked.push(base(p));
      return (over.young?.has(base(p)) ?? false) ? 60_000 : 10 * 60_000;
    },
    minAgeMs: over.minAgeMs ?? 5 * 60_000,
    reattach: over.reattach ?? ((b) => void reattached.push(b)),
    log: (m) => void logs.push(m),
  };
  return { deps, reattached, ageChecked, logs };
}

test("sweepOrphanWorktrees re-couples a true orphan", async () => {
  const { deps, reattached } = sweepDeps({ worktrees: [wt("eng-1-a")] });
  await sweepOrphanWorktrees(deps);
  assert.deepEqual(reattached, ["eng-1-a"]);
});

test("sweepOrphanWorktrees spares a worktree with a live session (and skips the age check)", async () => {
  const { deps, reattached, ageChecked } = sweepDeps({
    worktrees: [wt("eng-1-a")],
    sessioned: new Set(["eng-1-a"]),
  });
  await sweepOrphanWorktrees(deps);
  assert.deepEqual(reattached, []);
  assert.deepEqual(ageChecked, [], "no mtime stat on a session-backed worktree");
});

test("sweepOrphanWorktrees spares a worktree with a launch in progress (and skips the age check)", async () => {
  const { deps, reattached, ageChecked } = sweepDeps({
    worktrees: [wt("eng-1-a")],
    launching: new Set(["eng-1-a"]),
  });
  await sweepOrphanWorktrees(deps);
  assert.deepEqual(reattached, []);
  assert.deepEqual(ageChecked, [], "no mtime stat on a launching worktree");
});

test("sweepOrphanWorktrees spares a resolved (merged/closed) worktree", async () => {
  const { deps, reattached } = sweepDeps({
    worktrees: [wt("eng-1-a")],
    resolved: new Set(["eng-1-a"]),
  });
  await sweepOrphanWorktrees(deps);
  assert.deepEqual(reattached, []);
});

test("sweepOrphanWorktrees spares a worktree younger than minAgeMs", async () => {
  const { deps, reattached } = sweepDeps({ worktrees: [wt("eng-1-a")], young: new Set(["eng-1-a"]) });
  await sweepOrphanWorktrees(deps);
  assert.deepEqual(reattached, []);
});

test("sweepOrphanWorktrees ignores worktrees outside the worktrees dir", async () => {
  const { deps, reattached } = sweepDeps({
    worktrees: [{ path: "/home/ymbo/Work/gemini", branch: "main" }],
  });
  await sweepOrphanWorktrees(deps);
  assert.deepEqual(reattached, []);
});

test("sweepOrphanWorktrees continues to other worktrees when one relaunch throws", async () => {
  const attempted: string[] = [];
  const { deps, logs } = sweepDeps({
    worktrees: [wt("eng-1-a"), wt("eng-2-b")],
    reattach: (b) => {
      attempted.push(b);
      if (b === "eng-1-a") throw new Error("relaunch failed");
    },
  });
  await sweepOrphanWorktrees(deps);
  assert.deepEqual(attempted, ["eng-1-a", "eng-2-b"]);
  assert.ok(logs.some((l) => /relaunch failed/.test(l)));
});

test("sweepOrphanWorktrees swallows a listWorktrees failure without reattaching", async () => {
  const { deps, reattached, logs } = sweepDeps({ worktrees: [] });
  deps.listWorktrees = () => {
    throw new Error("git 128");
  };
  await sweepOrphanWorktrees(deps);
  assert.deepEqual(reattached, []);
  assert.ok(logs.some((l) => /git 128/.test(l)));
});

test("sweepOrphanWorktrees defers (no reattach) when the resolved-PR fetch fails", async () => {
  const { deps, reattached, logs } = sweepDeps({
    worktrees: [wt("eng-1-a")],
    resolvedBranches: async () => {
      throw new Error("gh down");
    },
  });
  await sweepOrphanWorktrees(deps);
  assert.deepEqual(reattached, [], "a resolved worktree must never be resurrected on a fetch error");
  assert.ok(logs.some((l) => /gh down/.test(l)));
});

test("sweepOrphanWorktrees is a no-op on an empty worktree list", async () => {
  const { deps, reattached } = sweepDeps({ worktrees: [] });
  await sweepOrphanWorktrees(deps);
  assert.deepEqual(reattached, []);
});

function opr(number: number, headRefName = `eng-${number}-x`): OpenPR {
  return { number, headRefName, isDraft: false };
}

function mpr(number: number, headRefName = `eng-${number}-x`): MergedPR {
  return { number, headRefName };
}

function deps(overrides: Partial<CleanupDeps> = {}): {
  deps: CleanupDeps;
  torn: string[];
  killed: string[];
  logs: string[];
} {
  const torn: string[] = [];
  const killed: string[] = [];
  const logs: string[] = [];
  const d: CleanupDeps = {
    listWorktrees: () => [wt("eng-1-a"), wt("eng-2-b")],
    listMergedPRs: async () => [mpr(2, "eng-2-b")],
    listClosedUnmergedPRs: async () => [],
    listOpenPRs: async () => [],
    issueState: async () => null,
    clearedStates: CLEARED,
    hasNoUnpushedWork: () => true,
    worktreesDir: WT,
    teardown: (branch) => void torn.push(branch),
    listSessions: () => [],
    killSession: (s) => void killed.push(s),
    log: (m) => void logs.push(m),
    ...overrides,
  };
  return { deps: d, torn, killed, logs };
}

test("cleanupOnce hands the merged branch set to reconcileMerged, even with no worktree present", async () => {
  let seen: MergedPR[] | null = null;
  const { deps: d } = deps({
    listWorktrees: () => [], // worktree already gone
    listMergedPRs: async () => [mpr(2, "eng-2-b"), mpr(3, "eng-3-c")],
    reconcileMerged: (merged) => void (seen = merged),
  });
  await cleanupOnce(d);
  assert.ok(seen, "reconcileMerged was called");
  assert.deepEqual((seen as unknown as MergedPR[]).map((p) => p.headRefName).sort(), ["eng-2-b", "eng-3-c"]);
});

test("cleanupOnce hands the open branch set to reconcileMerged, so a shared row is not marked merged early", async () => {
  let openSeen: OpenPR[] | null = null;
  const { deps: d } = deps({
    listWorktrees: () => [],
    listMergedPRs: async () => [mpr(2, "sc-9-x-part-1")],
    listOpenPRs: async () => [opr(3, "sc-9-x-part-2")],
    reconcileMerged: (_merged, open) => void (openSeen = open),
  });
  await cleanupOnce(d);
  assert.ok(openSeen, "reconcileMerged was called");
  assert.deepEqual((openSeen as unknown as OpenPR[]).map((p) => p.headRefName), ["sc-9-x-part-2"]);
});

test("cleanupOnce skips reconcileMerged when the open PR list fails", async () => {
  // With the open set unknown, a merged branch would mark its whole ticket row
  // merged while another PR on that row is still open; sit the tick out.
  let called = false;
  const { deps: d, logs } = deps({
    listWorktrees: () => [],
    listOpenPRs: async () => {
      throw new Error("gh 503");
    },
    reconcileMerged: () => void (called = true),
  });
  await cleanupOnce(d);
  assert.equal(called, false);
  assert.ok(logs.some((l) => /gh 503/.test(l)));
});

test("cleanupOnce still reconciles merged branches when a later teardown throws", async () => {
  let seen: MergedPR[] | null = null;
  const { deps: d } = deps({
    reconcileMerged: (merged) => void (seen = merged),
    teardown: () => {
      throw new Error("boom");
    },
  });
  await cleanupOnce(d);
  assert.deepEqual((seen as unknown as MergedPR[]).map((p) => p.headRefName), ["eng-2-b"]);
});

test("merged teardown waits while another repo still has an open PR on the branch", async () => {
  const { deps: d, torn, logs } = deps({
    listWorktrees: () => [wt("eng-2-b")],
    listMergedPRs: async () => [mpr(2, "eng-2-b")],
    listOpenPRs: async () => [{ ...opr(9, "eng-2-b"), repo: "acme/tf" }],
    issueState: async () => ({ name: "Merged", type: "started" }),
  });
  await cleanupOnce(d);
  assert.deepEqual(torn, []);
  assert.ok(logs.some((l) => l.includes("kept eng-2-b (PR merged but branch has an open PR)")));
});

test("merged teardown waits until the ticket has landed", async () => {
  const { deps: d, torn, logs } = deps({
    listWorktrees: () => [wt("eng-2-b")],
    listMergedPRs: async () => [mpr(2, "eng-2-b")],
    issueState: async () => ({ name: "In Progress", type: "started" }),
  });
  await cleanupOnce(d);
  assert.deepEqual(torn, []);
  assert.ok(logs.some((l) => l.includes("kept eng-2-b (PR merged but ticket ENG-2 not landed: In Progress)")));
});

test("merged teardown fires once no PR is open and the ticket landed", async () => {
  const { deps: d, torn } = deps({
    listWorktrees: () => [wt("eng-2-b")],
    listMergedPRs: async () => [mpr(2, "eng-2-b")],
    issueState: async () => ({ name: "Deployed To Nonprod", type: "started" }),
  });
  await cleanupOnce(d);
  assert.deepEqual(torn, ["eng-2-b"]);
});

test("merged teardown skips the Linear gate for a branch with no ticket slug", async () => {
  const { deps: d, torn } = deps({
    listWorktrees: () => [wt("spike-x")],
    listMergedPRs: async () => [mpr(2, "spike-x")],
    issueState: async () => {
      throw new Error("should not be asked");
    },
  });
  await cleanupOnce(d);
  assert.deepEqual(torn, ["spike-x"]);
});

test("merged teardown sits the tick out when the open PR list failed", async () => {
  const { deps: d, torn, logs } = deps({
    listWorktrees: () => [wt("eng-2-b")],
    listMergedPRs: async () => [mpr(2, "eng-2-b")],
    listOpenPRs: async () => {
      throw new Error("gh down");
    },
    issueState: async () => ({ name: "Done", type: "completed" }),
  });
  await cleanupOnce(d);
  assert.deepEqual(torn, []);
  assert.ok(logs.some((l) => l.includes("merged teardown deferred (open PR list unavailable)")));
});

test("cleanupOnce does not kill a codebase fix session when an extra-repo PR with the same number merges", async () => {
  const { deps: d, killed } = deps({
    listWorktrees: () => [],
    listMergedPRs: async () => [{ ...mpr(42, "eng-42-x"), repo: "acme/tf" }],
    listSessions: () => ["pr-42-ci"],
  });
  await cleanupOnce(d);
  assert.deepEqual(killed, []);
});

test("cleanupOnce reports the merged worktrees it held, by branch", async () => {
  let held: string[] | null = null;
  const { deps: d } = deps({
    listWorktrees: () => [wt("eng-2-b"), wt("eng-3-c"), wt("eng-4-d")],
    listMergedPRs: async () => [mpr(2, "eng-2-b"), mpr(3, "eng-3-c"), mpr(4, "eng-4-d")],
    listOpenPRs: async () => [{ ...opr(9, "eng-3-c"), repo: "acme/tf" }],
    issueState: async (id) => {
      if (id === "ENG-2") return st("started", "In Progress");
      if (id === "ENG-4") return st("completed");
      throw new Error("lookup boom");
    },
    reportHeldMerged: (branches) => void (held = branches),
  });
  await cleanupOnce(d);
  assert.deepEqual((held as unknown as string[]).sort(), ["eng-2-b", "eng-3-c"]);
});

test("cleanupOnce tears down each merged worktree", async () => {
  const { deps: d, torn } = deps({ issueState: async (id) => (id === "ENG-2" ? st("completed") : null) });
  await cleanupOnce(d);
  assert.deepEqual(torn, ["eng-2-b"]);
});

test("cleanupOnce tears down nothing when no branch merged", async () => {
  const { deps: d, torn } = deps({ listMergedPRs: async () => [] });
  await cleanupOnce(d);
  assert.equal(torn.length, 0);
});

test("cleanupOnce kills a merged PR's pr-<n>-fix session even when its worktree is gone", async () => {
  const { deps: d, torn, killed } = deps({
    listWorktrees: () => [], // worktree already removed
    listMergedPRs: async () => [mpr(4730, "fix/flaky-comments-and-recommendations-test")],
    listSessions: () => ["pr-4730-fix", "work-session"],
  });
  await cleanupOnce(d);
  assert.deepEqual(torn, [], "no worktree to tear down");
  assert.deepEqual(killed, ["pr-4730-fix"], "the fix session is killed directly");
});

test("cleanupOnce tears down the worktree AND kills the fix session when both present", async () => {
  const { deps: d, torn, killed } = deps({
    listWorktrees: () => [wt("fix-flaky", "/home/ymbo/Work/worktrees/fix-flaky")],
    listMergedPRs: async () => [mpr(4730, "fix-flaky")],
    listSessions: () => ["pr-4730-fix"],
  });
  await cleanupOnce(d);
  assert.deepEqual(torn, ["fix-flaky"]);
  assert.deepEqual(killed, ["pr-4730-fix"]);
});

test("cleanupOnce leaves fix sessions of unmerged PRs running", async () => {
  const { deps: d, killed } = deps({
    listWorktrees: () => [],
    listMergedPRs: async () => [mpr(4730, "eng-x")],
    listSessions: () => ["pr-9999-fix"], // 9999 not merged
  });
  await cleanupOnce(d);
  assert.deepEqual(killed, []);
});

test("cleanupOnce swallows a listWorktrees failure without tearing down", async () => {
  const { deps: d, torn, logs } = deps({
    listWorktrees: () => {
      throw new Error("git 128");
    },
  });
  await cleanupOnce(d);
  assert.equal(torn.length, 0);
  assert.ok(logs.some((l) => /git 128/.test(l)));
});

test("cleanupOnce swallows a listMergedPRs failure without tearing down", async () => {
  const { deps: d, torn, logs } = deps({
    listMergedPRs: async () => {
      throw new Error("gh 500");
    },
  });
  await cleanupOnce(d);
  assert.equal(torn.length, 0);
  assert.ok(logs.some((l) => /gh 500/.test(l)));
});

test("cleanupOnce swallows a listSessions failure without killing", async () => {
  const { deps: d, killed, logs } = deps({
    listSessions: () => {
      throw new Error("tmux gone");
    },
  });
  await cleanupOnce(d);
  assert.equal(killed.length, 0);
  assert.ok(logs.some((l) => /tmux gone/.test(l)));
});

test("cleanupOnce continues to other worktrees when one teardown throws", async () => {
  const attempted: string[] = [];
  const { deps: d, logs } = deps({
    listMergedPRs: async () => [mpr(1, "eng-1-a"), mpr(2, "eng-2-b")],
    issueState: async () => st("completed"),
    teardown: (branch) => {
      attempted.push(branch);
      if (branch === "eng-1-a") throw new Error("docker down failed");
    },
  });
  await cleanupOnce(d);
  assert.deepEqual(attempted, ["eng-1-a", "eng-2-b"]);
  assert.ok(logs.some((l) => /docker down failed/.test(l)));
});

test("cleanupOnce continues to other fix sessions when one kill throws", async () => {
  const attempted: string[] = [];
  const { deps: d, logs } = deps({
    listWorktrees: () => [],
    listMergedPRs: async () => [mpr(1), mpr(2)],
    listSessions: () => ["pr-1-fix", "pr-2-fix"],
    killSession: (s) => {
      attempted.push(s);
      if (s === "pr-1-fix") throw new Error("kill failed");
    },
  });
  await cleanupOnce(d);
  assert.deepEqual(attempted, ["pr-1-fix", "pr-2-fix"]);
  assert.ok(logs.some((l) => /kill failed/.test(l)));
});

test("cleanupOnce tears down a closed-unmerged worktree when it is fully pushed", async () => {
  const { deps: d, torn } = deps({
    listWorktrees: () => [wt("eng-1104-spike")],
    listMergedPRs: async () => [],
    listClosedUnmergedPRs: async () => [mpr(4880, "eng-1104-spike")],
    issueState: async () => st("completed"),
    hasNoUnpushedWork: () => true,
  });
  await cleanupOnce(d);
  assert.deepEqual(torn, ["eng-1104-spike"]);
});

test("cleanupOnce keeps a closed-unmerged worktree that has unpushed work", async () => {
  const { deps: d, torn, logs } = deps({
    listWorktrees: () => [wt("eng-1104-spike")],
    listMergedPRs: async () => [],
    listClosedUnmergedPRs: async () => [mpr(4880, "eng-1104-spike")],
    issueState: async () => st("completed"),
    hasNoUnpushedWork: () => false,
  });
  await cleanupOnce(d);
  assert.deepEqual(torn, []);
  assert.ok(logs.some((l) => /eng-1104-spike/.test(l) && /unsaved work/.test(l)));
});

test("cleanupOnce only runs the unpushed-work check on closed-unmerged branches", async () => {
  const checked: string[] = [];
  const { deps: d } = deps({
    listWorktrees: () => [wt("eng-1-a"), wt("eng-2-b"), wt("eng-1104-spike")],
    listMergedPRs: async () => [mpr(2, "eng-2-b")],
    listClosedUnmergedPRs: async () => [mpr(4880, "eng-1104-spike")],
    issueState: async (id: string) => (id === "ENG-1104" ? st("completed") : null),
    hasNoUnpushedWork: (path) => {
      checked.push(path.slice(path.lastIndexOf("/") + 1));
      return true;
    },
  });
  await cleanupOnce(d);
  assert.deepEqual(checked, ["eng-1104-spike"]);
});

test("cleanupOnce still reaps a plain closed-unmerged spike (not a split parent)", async () => {
  const { deps: d, torn } = deps({
    listWorktrees: () => [wt("eng-1104-spike")],
    listMergedPRs: async () => [],
    listClosedUnmergedPRs: async () => [mpr(4880, "eng-1104-spike")],
    issueState: async () => st("completed"),
    hasNoUnpushedWork: () => true,
  });
  await cleanupOnce(d);
  assert.deepEqual(torn, ["eng-1104-spike"]);
});

test("cleanupOnce keeps a closed-unmerged worktree whose branch has an open successor PR", async () => {
  // A mid-review refactor: the old PR is closed and a new one opened from the
  // same branch. The open PR must hold the worktree even with the ticket done.
  const { deps: d, torn, logs } = deps({
    listWorktrees: () => [wt("eng-50-refactor")],
    listMergedPRs: async () => [],
    listClosedUnmergedPRs: async () => [mpr(100, "eng-50-refactor")],
    listOpenPRs: async () => [opr(101, "eng-50-refactor")],
    issueState: async () => st("completed"),
    hasNoUnpushedWork: () => true,
  });
  await cleanupOnce(d);
  assert.deepEqual(torn, []);
  assert.ok(logs.some((l) => /eng-50-refactor/.test(l) && /open/.test(l)));
});

test("cleanupOnce defers the closed-unmerged reap when the open PR list fails", async () => {
  // Without the open set, an open successor PR on the branch is invisible;
  // reaping could kill a live session, so the path sits the tick out.
  const { deps: d, torn, logs } = deps({
    listWorktrees: () => [wt("eng-1104-spike")],
    listMergedPRs: async () => [],
    listClosedUnmergedPRs: async () => [mpr(4880, "eng-1104-spike")],
    listOpenPRs: async () => {
      throw new Error("gh 503");
    },
    issueState: async () => st("completed"),
    hasNoUnpushedWork: () => true,
  });
  await cleanupOnce(d);
  assert.deepEqual(torn, []);
  assert.ok(logs.some((l) => /closed-unmerged teardown deferred/.test(l)));
});

test("cleanupOnce holds a closed-unmerged worktree until its ticket lands", async () => {
  // The old PR was closed but the ticket is still in progress: the session may
  // be mid-refactor toward a successor PR that does not exist yet.
  const { deps: d, torn, logs } = deps({
    listWorktrees: () => [wt("eng-1104-spike")],
    listMergedPRs: async () => [],
    listClosedUnmergedPRs: async () => [mpr(4880, "eng-1104-spike")],
    issueState: async () => st("started"),
    hasNoUnpushedWork: () => true,
  });
  await cleanupOnce(d);
  assert.deepEqual(torn, []);
  assert.ok(logs.some((l) => /eng-1104-spike/.test(l) && /not landed/.test(l)));
});

test("cleanupOnce reaps a closed-unmerged worktree once its ticket is canceled", async () => {
  const { deps: d, torn } = deps({
    listWorktrees: () => [wt("eng-1104-spike")],
    listMergedPRs: async () => [],
    listClosedUnmergedPRs: async () => [mpr(4880, "eng-1104-spike")],
    issueState: async () => st("canceled"),
    hasNoUnpushedWork: () => true,
  });
  await cleanupOnce(d);
  assert.deepEqual(torn, ["eng-1104-spike"]);
});

test("cleanupOnce defers a closed-unmerged worktree when the issue state lookup fails", async () => {
  const { deps: d, torn, logs } = deps({
    listWorktrees: () => [wt("eng-1104-spike")],
    listMergedPRs: async () => [],
    listClosedUnmergedPRs: async () => [mpr(4880, "eng-1104-spike")],
    issueState: async () => {
      throw new Error("linear down");
    },
    hasNoUnpushedWork: () => true,
  });
  await cleanupOnce(d);
  assert.deepEqual(torn, []);
  assert.ok(logs.some((l) => /linear down/.test(l)));
});

test("cleanupOnce reaps a closed-unmerged worktree with no Linear identifier by PR state alone", async () => {
  // A branch with no eng-<n> prefix (Shortcut, ad-hoc) cannot be looked up;
  // readiness alone decides for it, as in the split-group path.
  const { deps: d, torn } = deps({
    listWorktrees: () => [wt("spike-experiment")],
    listMergedPRs: async () => [],
    listClosedUnmergedPRs: async () => [mpr(4880, "spike-experiment")],
    issueState: async () => {
      throw new Error("must not be called");
    },
    hasNoUnpushedWork: () => true,
  });
  await cleanupOnce(d);
  assert.deepEqual(torn, ["spike-experiment"]);
});

test("cleanupOnce still reaps merged worktrees when the closed-PR list fails", async () => {
  const { deps: d, torn, logs } = deps({
    listWorktrees: () => [wt("eng-2-b")],
    listMergedPRs: async () => [mpr(2, "eng-2-b")],
    listClosedUnmergedPRs: async () => {
      throw new Error("gh 503");
    },
    issueState: async () => st("completed"),
  });
  await cleanupOnce(d);
  assert.deepEqual(torn, ["eng-2-b"]);
  assert.ok(logs.some((l) => /gh 503/.test(l)));
});

test("cleanupOnce reaps a no-PR worktree once its ticket completes", async () => {
  const { deps: d, torn, logs } = deps({
    listWorktrees: () => [wt("eng-1104-spike")],
    listMergedPRs: async () => [],
    issueState: async (id: string) => (id === "ENG-1104" ? st("completed") : null),
  });
  await cleanupOnce(d);
  assert.deepEqual(torn, ["eng-1104-spike"]);
  assert.ok(logs.some((l) => /eng-1104-spike/.test(l) && /no PR/.test(l)));
});

test("cleanupOnce reaps a no-PR worktree once its ticket is canceled", async () => {
  const { deps: d, torn } = deps({
    listWorktrees: () => [wt("eng-1104-spike")],
    listMergedPRs: async () => [],
    issueState: async () => st("canceled"),
  });
  await cleanupOnce(d);
  assert.deepEqual(torn, ["eng-1104-spike"]);
});

test("cleanupOnce leaves a no-PR worktree alone while its ticket is non-terminal", async () => {
  const { deps: d, torn } = deps({
    listWorktrees: () => [wt("eng-1104-spike")],
    listMergedPRs: async () => [],
    issueState: async () => st("started"),
  });
  await cleanupOnce(d);
  assert.deepEqual(torn, []);
});

test("cleanupOnce spares a completed ticket's worktree while its PR is still open", async () => {
  const { deps: d, torn } = deps({
    listWorktrees: () => [wt("eng-1104-spike")],
    listMergedPRs: async () => [],
    listOpenPRs: async () => [opr(4880, "eng-1104-spike")],
    issueState: async () => st("completed"),
  });
  await cleanupOnce(d);
  assert.deepEqual(torn, []);
});

test("cleanupOnce keeps a completed no-PR worktree that has unpushed work", async () => {
  const { deps: d, torn, logs } = deps({
    listWorktrees: () => [wt("eng-1104-spike")],
    listMergedPRs: async () => [],
    issueState: async () => st("completed"),
    hasNoUnpushedWork: () => false,
  });
  await cleanupOnce(d);
  assert.deepEqual(torn, []);
  assert.ok(logs.some((l) => /eng-1104-spike/.test(l) && /unsaved work/.test(l)));
});

test("cleanupOnce never looks up a branch that maps to no issue", async () => {
  const looked: string[] = [];
  const { deps: d, torn } = deps({
    listWorktrees: () => [wt("experiment-scratch")],
    listMergedPRs: async () => [],
    issueState: async (id: string) => {
      looked.push(id);
      return st("completed", "Done");
    },
  });
  await cleanupOnce(d);
  assert.deepEqual(looked, []);
  assert.deepEqual(torn, []);
});

test("cleanupOnce skips the no-PR reap when the open PR list fails", async () => {
  const { deps: d, torn, logs } = deps({
    listWorktrees: () => [wt("eng-1104-spike")],
    listMergedPRs: async () => [],
    listOpenPRs: async () => {
      throw new Error("gh 503");
    },
    issueState: async () => st("completed"),
  });
  await cleanupOnce(d);
  assert.deepEqual(torn, []);
  assert.ok(logs.some((l) => /gh 503/.test(l)));
});

test("cleanupOnce skips the no-PR reap when the closed PR list fails", async () => {
  // With the closed set unknown, a closed-PR worktree would masquerade as no-PR;
  // the merged path still runs, but the no-PR reap must sit the tick out.
  const { deps: d, torn } = deps({
    listWorktrees: () => [wt("eng-1104-spike")],
    listMergedPRs: async () => [],
    listClosedUnmergedPRs: async () => {
      throw new Error("gh 503");
    },
    issueState: async () => st("completed"),
  });
  await cleanupOnce(d);
  assert.deepEqual(torn, []);
});

test("cleanupOnce keeps a no-PR worktree when the issue state lookup fails", async () => {
  const { deps: d, torn, logs } = deps({
    listWorktrees: () => [wt("eng-1104-spike")],
    listMergedPRs: async () => [],
    issueState: async () => {
      throw new Error("linear 500");
    },
  });
  await cleanupOnce(d);
  assert.deepEqual(torn, []);
  assert.ok(logs.some((l) => /ENG-1104/.test(l) && /linear 500/.test(l)));
});

test("cleanupOnce never reaps an AC-continuation worktree, even with its issue completed", async () => {
  // The advance step spawns eng-<n>-cont-<k> continuations for an issue whose PR
  // already merged; the issue may be Done (auto-transitioned on merge, or closed
  // by a human) while the continuation is still working with a clean tree. Its
  // branch maps to the same ENG-<n>, so without a guard the no-PR reap would
  // kill it mid-work.
  const looked: string[] = [];
  const { deps: d, torn } = deps({
    listWorktrees: () => [wt("eng-42-cont-1")],
    listMergedPRs: async () => [],
    issueState: async (id: string) => {
      looked.push(id);
      return st("completed", "Done");
    },
  });
  await cleanupOnce(d);
  assert.deepEqual(torn, []);
  assert.deepEqual(looked, []);
});

// parentOf map helper: slice worktree path -> parent session name.
function parentOfMap(m: Record<string, string>) {
  return (path: string): string | null => m[path] ?? null;
}

function recorderDeps(over: Partial<CleanupDeps> & {
  worktrees: Worktree[];
  merged: MergedPR[];
  sessions?: string[];
}): { deps: CleanupDeps; tornDown: string[]; killed: string[] } {
  const { worktrees, merged, sessions, ...rest } = over;
  const tornDown: string[] = [];
  const killed: string[] = [];
  const deps: CleanupDeps = {
    listWorktrees: () => worktrees,
    listMergedPRs: async () => merged,
    listClosedUnmergedPRs: async () => [],
    listOpenPRs: async () => [],
    issueState: async () => null,
    clearedStates: CLEARED,
    hasNoUnpushedWork: () => true,
    worktreesDir: WT,
    teardown: (b) => tornDown.push(b),
    listSessions: () => sessions ?? [],
    killSession: (s) => killed.push(s),
    log: () => {},
    ...rest,
  };
  return { deps, tornDown, killed };
}

test("cleanupOnce tears down a merged worktree", async () => {
  const { deps, tornDown } = recorderDeps({
    worktrees: [{ path: `${WT}/eng-9`, branch: "eng-9" }],
    merged: [mpr(9, "eng-9")],
    issueState: async () => st("completed"),
  });
  await cleanupOnce(deps);
  assert.deepEqual(tornDown, ["eng-9"]);
});

const keyOf = (branch: string) => {
  const m = /^(eng|sc)-(\d+)/i.exec(branch);
  return m ? `${m[1].toUpperCase()}-${m[2]}` : branch;
};

test("ticketWorkLanded: completed and canceled land by type", () => {
  assert.equal(ticketWorkLanded({ name: "Done", type: "completed" }, CLEARED), true);
  assert.equal(ticketWorkLanded({ name: "Ready To Release", type: "completed" }, CLEARED), true);
  assert.equal(ticketWorkLanded({ name: "Canceled", type: "canceled" }, CLEARED), true);
});

test("ticketWorkLanded: a cleared state name lands even though its type is started", () => {
  assert.equal(ticketWorkLanded({ name: "Merged", type: "started" }, CLEARED), true);
  assert.equal(ticketWorkLanded({ name: "Deployed To Nonprod", type: "started" }, CLEARED), true);
  // Matching is case- and whitespace-insensitive, like the blocker rule.
  assert.equal(ticketWorkLanded({ name: "  deployed to NONPROD ", type: "started" }, CLEARED), true);
});

test("ticketWorkLanded: work still in flight has not landed", () => {
  assert.equal(ticketWorkLanded({ name: "In Progress", type: "started" }, CLEARED), false);
  assert.equal(ticketWorkLanded({ name: "In Review", type: "started" }, CLEARED), false);
  assert.equal(ticketWorkLanded({ name: "Todo", type: "unstarted" }, CLEARED), false);
  assert.equal(ticketWorkLanded({ name: "Duplicate", type: "duplicate" }, CLEARED), false);
});

test("ticketWorkLanded: an unreadable state has not landed", () => {
  assert.equal(ticketWorkLanded(null, CLEARED), false);
});

test("cleanupOnce defers merged teardown when the open PR list fails", async () => {
  // A sibling PR on the same branch in another repo would be invisible without
  // the open set, so a merged worktree waits for it.
  const { deps, tornDown } = recorderDeps({
    worktrees: [{ path: `${WT}/eng-9`, branch: "eng-9" }],
    merged: [mpr(9, "eng-9")],
    listOpenPRs: async () => {
      throw new Error("gh 503");
    },
    issueState: async () => st("completed"),
  });
  await cleanupOnce(deps);
  assert.deepEqual(tornDown, []);
});
