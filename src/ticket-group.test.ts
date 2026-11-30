import assert from "node:assert/strict";
import { test } from "node:test";
import type { BoardRow } from "./events.ts";
import { depKey } from "./pr-order.ts";
import { baseStatus, groupTicketRows } from "./ticket-group.ts";

const EXTRA = "MatthewsREIS/hyperion-ai";

function row(over: Partial<BoardRow> & { key: string }): BoardRow {
  return {
    label: over.key.split("@")[0],
    status: "working",
    terminal: false,
    section: "tasks",
    ts: 100,
    startTs: 100,
    flagged: false,
    flagReasons: [],
    ...over,
  };
}

const plain = (over: Partial<BoardRow> = {}) => row({ key: "ENG-3938", pr: 8227, ...over });
const extra = (over: Partial<BoardRow> = {}) => row({ key: `ENG-3938@${EXTRA}`, pr: 364, repo: EXTRA, ...over });

test("groups the plain row and an extra-repo row into one row listing both PRs", () => {
  const [g, ...rest] = groupTicketRows([plain(), extra()]);
  assert.equal(rest.length, 0);
  assert.equal(g.key, "ENG-3938");
  assert.equal(g.pr, 8227);
  assert.deepEqual(
    g.prs?.map((p) => [p.pr, p.repo]),
    [
      [8227, undefined],
      [364, EXTRA],
    ],
  );
});

test("returns a single-PR row unchanged and without prs", () => {
  const only = plain();
  const out = groupTicketRows([only]);
  assert.equal(out.length, 1);
  assert.equal(out[0], only);
  assert.equal(out[0].prs, undefined);
});

test("uses the earliest extra-repo row as primary when the plain row is absent", () => {
  const late = extra({ pr: 365, startTs: 300 });
  const early = extra({ key: "ENG-3938@MatthewsREIS/other", pr: 12, repo: "MatthewsREIS/other", startTs: 200 });
  const [g] = groupTicketRows([late, early]);
  assert.equal(g.key, early.key);
  assert.deepEqual(
    g.prs?.map((p) => p.pr),
    [12, 365],
  );
});

test("takes the highest-ranked status and counts the PRs in a different status", () => {
  const [g] = groupTicketRows([plain({ status: "ready to merge" }), extra({ status: "CI failing" })]);
  assert.equal(g.status, "CI failing (+1)");
  const [same] = groupTicketRows([plain({ status: "working" }), extra({ status: "working" })]);
  assert.equal(same.status, "working");
});

test("terminal is true only when every member is terminal", () => {
  const [open] = groupTicketRows([plain({ status: "merged", terminal: true }), extra()]);
  assert.equal(open.terminal, false);
  const [done] = groupTicketRows([
    plain({ status: "merged", terminal: true }),
    extra({ status: "merged", terminal: true }),
  ]);
  assert.equal(done.terminal, true);
  assert.equal(done.status, "merged");
});

test("flagged and flagReasons union across members", () => {
  const [g] = groupTicketRows([
    plain({ flagged: true, flagReasons: ["decision"] }),
    extra({ flagged: true, flagReasons: ["stuck", "decision"] }),
  ]);
  assert.equal(g.flagged, true);
  assert.deepEqual(g.flagReasons, ["decision", "stuck"]);
});

test("never groups pr:<n> rows or parent rows", () => {
  const a = row({ key: `pr:7@${EXTRA}`, pr: 7, repo: EXTRA });
  const b = row({ key: "pr:7", pr: 7 });
  const parent = plain({ status: "waiting on slices" });
  const out = groupTicketRows([a, b, parent, extra()]);
  assert.equal(out.length, 4);
  assert.ok(out.every((r) => r.prs === undefined));
});

test("startTs is the earliest member and ts the latest", () => {
  const [g] = groupTicketRows([plain({ startTs: 50, ts: 400 }), extra({ startTs: 80, ts: 900 })]);
  assert.equal(g.startTs, 50);
  assert.equal(g.ts, 900);
});

test("a non-tasks member section wins and the row keeps its place in the input order", () => {
  const other = row({ key: "ENG-1", pr: 1 });
  const out = groupTicketRows([other, plain(), extra({ section: "merge" })]);
  assert.deepEqual(
    out.map((r) => r.key),
    ["ENG-1", "ENG-3938"],
  );
  assert.equal(out[1].section, "merge");
});

test("a stuck member outranks working and queue-waiting members", () => {
  const [a] = groupTicketRows([plain({ status: "waiting on queue" }), extra({ status: "stuck" })]);
  assert.equal(a.status, "stuck (+1)");
  const [b] = groupTicketRows([plain({ status: "merged", terminal: true }), extra({ status: "stuck" })]);
  assert.equal(b.status, "stuck (+1)");
});

test("baseStatus strips the grouped (+n) suffix", () => {
  assert.equal(baseStatus("CI failing (+2)"), "CI failing");
  assert.equal(baseStatus("working"), "working");
});

test("section comes from live members, not a merged one", () => {
  const [g] = groupTicketRows([
    plain({ status: "merged", terminal: true, section: "merge" }),
    extra({ status: "working", section: "tasks" }),
  ]);
  assert.equal(g.section, "tasks");
  const [done] = groupTicketRows([
    plain({ status: "merged", terminal: true, section: "merge" }),
    extra({ status: "merged", terminal: true, section: "merge" }),
  ]);
  assert.equal(done.section, "merge");
});

test("a declared Merge-after reorders the PRs and numbers them", () => {
  const deps = new Map([[depKey(8227), [{ pr: 364, repo: EXTRA }]]]);
  const [g] = groupTicketRows([plain(), extra()], deps);
  assert.deepEqual(g.prs?.map((p) => [p.pr, p.order]), [
    [364, 1],
    [8227, 2],
  ]);
});

test("PRs are not numbered when no dependency touches the row", () => {
  const [g] = groupTicketRows([plain(), extra()], new Map([[depKey(1), [{ pr: 2 }]]]));
  assert.ok(g.prs?.every((p) => p.order === undefined));
});

test("a PR that declares Merge-after records the row PRs it must follow", () => {
  const deps = new Map([[depKey(8227), [{ pr: 364, repo: EXTRA }]]]);
  const [g] = groupTicketRows([plain(), extra()], deps);
  const dependent = g.prs!.find((p) => p.pr === 8227)!;
  const first = g.prs!.find((p) => p.pr === 364)!;
  assert.deepEqual(dependent.after, [{ pr: 364, repo: EXTRA }]);
  assert.equal(first.after, undefined);
});

test("a grouped row takes its pr and repo from the first listed PR when the primary has none", () => {
  const [g] = groupTicketRows([plain({ pr: undefined, flagged: true, flagReasons: ["manual"] }), extra()]);
  assert.equal(g.pr, 364);
  assert.equal(g.repo, EXTRA);
});

test("statuses that need the operator outrank working", () => {
  for (const waiting of ["needs approval", "ready: r to queue", "ready: merge manually"]) {
    const [g] = groupTicketRows([plain({ status: "working" }), extra({ status: waiting })]);
    assert.equal(g.status, `${waiting} (+1)`);
  }
});

test("PRs are not numbered when every declared dependency points outside the row", () => {
  const deps = new Map([[depKey(8227), [{ pr: 99, repo: "acme/elsewhere" }]]]);
  const [g] = groupTicketRows([plain(), extra()], deps);
  assert.ok(g.prs?.every((p) => p.order === undefined));
});

test("the row lands in the pane of its most urgent live member", () => {
  const [g] = groupTicketRows([
    plain({ status: "ready to merge", section: "merge" }),
    extra({ status: "needs approval", section: "review" }),
  ]);
  assert.equal(g.section, "review");
});
