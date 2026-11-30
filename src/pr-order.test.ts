import assert from "node:assert/strict";
import { test } from "node:test";
import type { PrRef } from "./events.ts";
import { depKey, orderPrs, parseMergeAfter } from "./pr-order.ts";

const ref = (pr: number, repo?: string): PrRef => ({ pr, repo, status: "working", terminal: false });

test("parseMergeAfter reads owner/repo#N and bare #N lines", () => {
  const body = "Fixes zip codes.\n\nMerge-after: MatthewsREIS/hyperion-ai#364\nmerge-after: #12\n";
  assert.deepEqual(parseMergeAfter(body, "acme/gemini"), [
    { pr: 364, repo: "MatthewsREIS/hyperion-ai" },
    { pr: 12, repo: "acme/gemini" },
  ]);
});

test("parseMergeAfter leaves a bare #N repoless when the PR is in the codebase repo", () => {
  assert.deepEqual(parseMergeAfter("Merge-after: #7"), [{ pr: 7, repo: undefined }]);
});

test("parseMergeAfter ignores prose that only mentions merging", () => {
  assert.deepEqual(parseMergeAfter("Do not merge after #5 lands, see Merge-after docs"), []);
  assert.deepEqual(parseMergeAfter(""), []);
});

test("orderPrs puts a dependency before its dependent", () => {
  const prs = [ref(8227), ref(364, "acme/hyperion-ai")];
  const deps = new Map([[depKey(8227), [{ pr: 364, repo: "acme/hyperion-ai" }]]]);
  assert.deepEqual(orderPrs(prs, deps).map((p) => p.pr), [364, 8227]);
});

test("orderPrs is stable when nothing declares a dependency", () => {
  const prs = [ref(8227), ref(364, "acme/hyperion-ai")];
  assert.deepEqual(orderPrs(prs, new Map()).map((p) => p.pr), [8227, 364]);
});

test("orderPrs keeps input order on a cycle and ignores deps outside the row", () => {
  const prs = [ref(1), ref(2, "acme/x")];
  const cycle = new Map([
    [depKey(1), [{ pr: 2, repo: "acme/x" }]],
    [depKey(2, "acme/x"), [{ pr: 1, repo: undefined }]],
  ]);
  assert.deepEqual(orderPrs(prs, cycle).map((p) => p.pr), [1, 2]);
  const outside = new Map([[depKey(1), [{ pr: 99, repo: "acme/y" }]]]);
  assert.deepEqual(orderPrs(prs, outside).map((p) => p.pr), [1, 2]);
});

test("orderPrs resolves a dependency on the codebase PR named by its slug", () => {
  const prs = [ref(364, "acme/hyperion-ai"), ref(8227)];
  const deps = new Map([[depKey(364, "acme/hyperion-ai"), [{ pr: 8227, repo: "acme/gemini" }]]]);
  assert.deepEqual(orderPrs(prs, deps).map((p) => p.pr), [8227, 364]);
});

test("orderPrs matches repo slugs case-insensitively", () => {
  const prs = [ref(8227), ref(364, "acme/Hyperion-AI")];
  const deps = new Map([[depKey(8227), [{ pr: 364, repo: "ACME/hyperion-ai" }]]]);
  assert.deepEqual(orderPrs(prs, deps).map((p) => p.pr), [364, 8227]);
});
