import assert from "node:assert/strict";
import { test } from "node:test";
import {
  freshPreviewState,
  planPreviewSlots,
  type PreviewCandidate,
  type PreviewDeps,
  previewEligibility,
  previewOnce,
} from "./preview.ts";

test("eligibility: UI and API changes can be previewed", () => {
  assert.deepEqual(previewEligibility(["react-ui/src/forms/lease.tsx"]), { eligible: true });
  assert.deepEqual(previewEligibility(["models/schema/escrow_hooks.go", "docs/x.md"]), { eligible: true });
  assert.deepEqual(previewEligibility(["api/v1/graphql_schema/ent_escrow.graphql"], true), { eligible: true });
});

test("eligibility: tests, docs and undeployed services cannot", () => {
  assert.deepEqual(previewEligibility(["api-tests/tests/escrow/x.test.ts"]), { eligible: false, reason: "tests or docs only" });
  assert.deepEqual(previewEligibility(["models/schema/escrow_test.go", "react-ui/tests/a.spec.ts"]), {
    eligible: false,
    reason: "tests or docs only",
  });
  assert.deepEqual(previewEligibility(["hyperion/main.go", ".github/workflows/ci.yaml"]), {
    eligible: false,
    reason: "nothing a preview deploys",
  });
  assert.deepEqual(previewEligibility([]), { eligible: false, reason: "nothing a preview deploys" });
});

test("eligibility: a branch without the seed template must merge main first", () => {
  assert.deepEqual(previewEligibility(["react-ui/src/a.tsx"], false), {
    eligible: false,
    reason: "branch behind main (merge main first)",
  });
  assert.deepEqual(previewEligibility(["react-ui/src/a.tsx"], undefined), { eligible: true });
});

function cand(number: number, o: Partial<PreviewCandidate> = {}): PreviewCandidate {
  return {
    number,
    labeled: false,
    isDraft: false,
    approved: false,
    changesRequested: false,
    eligibility: { eligible: true },
    ...o,
  };
}

test("plan: grants only the free slots, counting everyone's labels", () => {
  const plan = planPreviewSlots([cand(10), cand(11), cand(12)], [1, 2], 3);
  assert.deepEqual(plan, { release: [], grant: [10], queued: [11, 12], inUse: 2 });
});

test("plan: a full repo grants nothing", () => {
  assert.deepEqual(planPreviewSlots([cand(10)], [1, 2, 3], 3).grant, []);
  assert.deepEqual(planPreviewSlots([cand(10)], [1, 2, 3, 4], 3).grant, []);
});

test("plan: an approved PR gives its slot to the next in line", () => {
  const plan = planPreviewSlots([cand(5, { labeled: true, approved: true }), cand(10)], [1, 2, 5], 3);
  assert.deepEqual(plan, { release: [5], grant: [10], queued: [], inUse: 2 });
});

test("plan: changes-requested first, then ready before drafts, then oldest", () => {
  const plan = planPreviewSlots(
    [cand(9, { isDraft: true }), cand(12), cand(11, { changesRequested: true }), cand(10)],
    [],
    3,
  );
  assert.deepEqual(plan.grant, [11, 10, 12]);
  assert.deepEqual(plan.queued, [9]);
});

test("plan: skips ineligible, approved, already labeled and blocked PRs", () => {
  const plan = planPreviewSlots(
    [
      cand(1, { eligibility: { eligible: false, reason: "tests or docs only" } }),
      cand(2, { approved: true }),
      cand(3, { labeled: true }),
      cand(4),
      cand(5),
    ],
    [3],
    3,
    new Set([4]),
  );
  assert.deepEqual(plan, { release: [], grant: [5], queued: [], inUse: 1 });
});

type Live = { labels: string[]; isDraft: boolean; approved: boolean; changesRequested: boolean };

function harness(prs: Record<number, Partial<Live> & { files?: string[] }>, others: number[] = []) {
  const live = new Map<number, Live & { files: string[] }>();
  for (const [n, p] of Object.entries(prs)) {
    live.set(Number(n), {
      labels: [],
      isDraft: false,
      approved: false,
      changesRequested: false,
      files: ["react-ui/src/a.tsx"],
      ...p,
    });
  }
  const calls: string[] = [];
  const deps: PreviewDeps = {
    listOpenPRs: async () => [...live.keys()].map((number) => ({ number, isDraft: live.get(number)!.isDraft })),
    listRepoLabeled: async () => [...others, ...[...live].filter(([, p]) => p.labels.includes("preview")).map(([n]) => n)],
    prState: async (n) => live.get(n)!,
    prFiles: async (n) => ({ headSha: `sha${n}`, files: live.get(n)!.files }),
    hasPath: async () => true,
    addLabel: async (n, l) => {
      calls.push(`add ${n}`);
      live.get(n)!.labels.push(l);
    },
    removeLabel: async (n, l) => {
      calls.push(`remove ${n}`);
      live.get(n)!.labels = live.get(n)!.labels.filter((x) => x !== l);
    },
    label: "preview",
    cap: 3,
    log: () => {},
  };
  return { deps, live, calls };
}

test("previewOnce: fills free slots and releases approved ones", async () => {
  const h = harness({ 7: { labels: ["preview"], approved: true }, 8: {}, 9: { files: ["docs/a.md"] } }, [1, 2]);
  const state = freshPreviewState();
  const plan = await previewOnce(state, h.deps);
  assert.deepEqual(h.calls, ["remove 7", "add 8"]);
  assert.deepEqual(plan?.queued, []);
});

test("previewOnce: a label someone else removed is never put back", async () => {
  const h = harness({ 8: { labels: ["preview"] } });
  const state = freshPreviewState();
  await previewOnce(state, h.deps);
  h.live.get(8)!.labels = [];
  await previewOnce(state, h.deps);
  await previewOnce(state, h.deps);
  assert.deepEqual(h.calls, []);
  assert.ok(state.blocked.has(8));
});

test("previewOnce: a PR whose approval is dismissed can queue again", async () => {
  const h = harness({ 8: { labels: ["preview"], approved: true } });
  const state = freshPreviewState();
  await previewOnce(state, h.deps);
  h.live.get(8)!.approved = false;
  await previewOnce(state, h.deps);
  assert.deepEqual(h.calls, ["remove 8", "add 8"]);
});

test("previewOnce: reads files once per head", async () => {
  const h = harness({ 8: {} }, [1, 2, 3]);
  let reads = 0;
  const prFiles = h.deps.prFiles;
  h.deps.prFiles = async (n) => {
    reads++;
    return prFiles(n);
  };
  let pathReads = 0;
  h.deps.hasPath = async () => {
    pathReads++;
    return true;
  };
  const state = freshPreviewState();
  await previewOnce(state, h.deps);
  await previewOnce(state, h.deps);
  assert.equal(reads, 2);
  assert.equal(pathReads, 1);
});

test("previewOnce: a failed list does nothing", async () => {
  const h = harness({ 8: {} });
  h.deps.listRepoLabeled = async () => {
    throw new Error("boom");
  };
  assert.equal(await previewOnce(freshPreviewState(), h.deps), null);
  assert.deepEqual(h.calls, []);
});

test("previewEligibility: a file list cut at 100 cannot rule a PR out", () => {
  const docs = Array.from({ length: 100 }, (_, i) => `docs/page${i}.md`);
  assert.deepEqual(previewEligibility(docs), { eligible: true });
  assert.deepEqual(previewEligibility(docs, false), { eligible: false, reason: "branch behind main (merge main first)" });
});

test("plan: a PR the live read shows unlabeled does not count as in use", () => {
  const plan = planPreviewSlots([cand(10), cand(5, { eligibility: { eligible: false, reason: "x" } })], [1, 2, 5], 3);
  assert.equal(plan.inUse, 2);
  assert.deepEqual(plan.grant, [10]);
});

test("plan: a PR the live read shows labeled counts even when the snapshot missed it", () => {
  const plan = planPreviewSlots([cand(10), cand(6, { labeled: true })], [1, 2], 3);
  assert.equal(plan.inUse, 3);
  assert.deepEqual(plan.grant, []);
});

test("previewOnce: a pushed head clears a block so the PR can queue again", async () => {
  const h = harness({ 8: { labels: ["preview"] } });
  const state = freshPreviewState();
  await previewOnce(state, h.deps);
  h.live.get(8)!.labels = [];
  await previewOnce(state, h.deps);
  assert.ok(state.blocked.has(8));
  h.deps.prFiles = async () => ({ headSha: "newsha", files: ["react-ui/src/a.tsx"] });
  await previewOnce(state, h.deps);
  assert.ok(!state.blocked.has(8));
  assert.deepEqual(h.calls, ["add 8"]);
});

test("previewOnce: reads the repo label list after the per-PR reads", async () => {
  const h = harness({ 8: {} });
  const order: string[] = [];
  const prState = h.deps.prState;
  h.deps.prState = async (n) => {
    order.push("prState");
    return prState(n);
  };
  const listRepoLabeled = h.deps.listRepoLabeled;
  h.deps.listRepoLabeled = async () => {
    order.push("listRepoLabeled");
    return listRepoLabeled();
  };
  await previewOnce(freshPreviewState(), h.deps);
  assert.deepEqual(order, ["prState", "listRepoLabeled"]);
});
