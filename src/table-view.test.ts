import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import blessed from "neo-blessed";
import { cellWidth } from "./board-format.ts";
import type { BoardRow } from "./events.ts";
import { QUEUE_PANE_WIDTH } from "./heavy-queue.ts";
import {
  alignTables,
  titleBudget,
  COLUMN_WIDTH,
  COLUMN_PAD,
  applyOrder,
  BOARD_HEADER,
  boardTable,
  columnAt,
  needsAttention,
  partitionTable,
  tableBoxes,
  tableFocusOrder,
} from "./table-view.ts";

const row = (over: Partial<BoardRow>): BoardRow => ({
  key: "ENG-1",
  label: "ENG-1",
  status: "working",
  terminal: false,
  section: "tasks",
  ts: 0,
  startTs: 0,
  flagged: false,
  flagReasons: [],
  ...over,
});

const col = (name: string): number => BOARD_HEADER.indexOf(name);
const t = (cell: string): string => cell.trimEnd();

test("every pane shares one header, in one order", () => {
  assert.deepEqual(BOARD_HEADER, ["TICKET", "TITLE", "STATUS", "PR", "DUR", "REASON"]);
  assert.deepEqual(boardTable([])[0].map(t), BOARD_HEADER);
});

test("boardTable shows the PR number and the title", () => {
  const [, body] = boardTable([{ row: row({ pr: 481, title: "add column" }) }], 0, "gemini");
  assert.equal(t(body[col("PR")]), "#481");
  assert.equal(t(boardTable([{ row: row({}) }], 0)[1][col("PR")]), "");
  assert.equal(t(body[col("TITLE")]), "add column");
});

test("boardTable counts the PRs of a grouped row and colors its status", () => {
  const prs = [
    { pr: 8227, status: "CI failing", terminal: false },
    { pr: 364, repo: "MatthewsREIS/hyperion-ai", status: "working", terminal: false },
  ];
  const [, body] = boardTable([{ row: row({ pr: 8227, prs, status: "CI failing (+1)" }) }], 0, "gemini");
  assert.equal(t(body[col("PR")]), "2 PRs");
  assert.match(t(body[col("STATUS")]), /^\{red-fg\}CI failing \(\+1\)/);
});

test("boardTable chips a typed row's title and leaves a code row's title bare", () => {
  const [, research, release, plain, pr] = boardTable(
    [
      { row: row({ title: "Decide retention for exports" }) },
      { row: row({ title: "Release checklist: flags" }) },
      { row: row({ title: "add column" }) },
      { row: row({ key: "pr:7117", label: "PR #7117", pr: 7117, title: "test extract coverage" }) },
    ],
    0,
  );
  assert.equal(t(research[col("TITLE")]), "{magenta-fg}[research]{/magenta-fg} Decide retention for exports");
  assert.equal(t(release[col("TITLE")]), "{yellow-fg}[release]{/yellow-fg} Release checklist: flags");
  assert.equal(t(plain[col("TITLE")]), "add column");
  assert.equal(t(pr[col("TITLE")]), "{cyan-fg}[pr]{/cyan-fg} test extract coverage");
});

test("boardTable truncates a long title so it cannot push the other columns off the pane", () => {
  const long = "a very long ticket title that keeps going well past any reasonable column width";
  const [, body] = boardTable([{ row: row({ title: long }) }], 0);
  assert.ok(cellWidth(t(body[col("TITLE")])) <= 40);
  assert.ok(t(body[col("TITLE")]).endsWith("…"));
});

test("columnAt maps an x offset onto the listtable's columns, gaps included", () => {
  // Each column is its max width followed by one separator space.
  const maxes = [4, 6, 3];
  assert.equal(columnAt(maxes, 0), 0);
  assert.equal(columnAt(maxes, 3), 0);
  assert.equal(columnAt(maxes, 4), 0);
  assert.equal(columnAt(maxes, 5), 1);
  assert.equal(columnAt(maxes, 11), 1);
  assert.equal(columnAt(maxes, 12), 2);
  assert.equal(columnAt(maxes, 99), -1);
  assert.equal(columnAt(maxes, -1), -1);
});

test("boardTable DUR uses now - startTs for an active row", () => {
  const [, body] = boardTable([{ row: row({ startTs: 0, ts: 0 }) }], 65_000);
  assert.equal(t(body[col("DUR")]), "1m");
});

test("boardTable DUR is frozen at ts - startTs for a terminal row", () => {
  const [, body] = boardTable([{ row: row({ terminal: true, startTs: 0, ts: 60_000 }) }], 999_999);
  assert.equal(t(body[col("DUR")]), "{grey-fg}1m{/grey-fg}");
});

test("boardTable puts the flag marker after the ticket and leaves unflagged rows without padding", () => {
  const [, flagged, plain] = boardTable(
    [{ row: row({ label: "ENG-7", flagged: true, flagReasons: ["manual"] }) }, { row: row({ label: "ENG-7" }) }],
    0,
  );
  assert.ok(t(flagged[col("TICKET")]).endsWith(" {red-fg}⚑{/red-fg}"));
  assert.ok(!t(plain[col("TICKET")]).startsWith(" "));
  assert.ok(!t(plain[col("TICKET")]).includes("⚑"));
});

test("boardTable joins the flag reasons in the REASON cell", () => {
  const [, body] = boardTable(
    [{ row: row({ flagged: true, flagReasons: ["input", "changes-requested"] }) }],
    0,
  );
  assert.equal(t(body[col("REASON")]), "{red-fg}input,changes-requested{/red-fg}");
});

test("boardTable leaves the REASON cell blank when unflagged", () => {
  const [, body] = boardTable([{ row: row({}) }], 0);
  assert.equal(t(body[col("REASON")]), "");
});

test("boardTable words a queue-conflict wait as PRs to land", () => {
  const [, body] = boardTable([{ row: row({ waitingOn: [8062, 8081], waitingKind: "landing" }) }], 0);
  assert.equal(t(body[col("REASON")]), "waiting on #8062, #8081 to land");
});

test("boardTable words an overlap hold as held behind the PR (same files)", () => {
  const [, body] = boardTable([{ row: row({ waitingOn: [8090], waitingKind: "overlap" }) }], 0);
  assert.equal(t(body[col("REASON")]), "held behind #8090 (same files)");
});

test("boardTable adds the holder's note to the wait text", () => {
  const [, held] = boardTable([{ row: row({ waitingOn: [8090], waitingKind: "overlap", waitingNote: "needs approval" }) }], 0);
  assert.equal(t(held[col("REASON")]), "held behind #8090 (same files, needs approval)");
  const [, landing] = boardTable([{ row: row({ waitingOn: [8062], waitingKind: "landing", waitingNote: "needs approval" }) }], 0);
  assert.equal(t(landing[col("REASON")]), "waiting on #8062 to land (needs approval)");
});

test("boardTable dims a terminal row's status", () => {
  const [, body] = boardTable([{ row: row({ status: "merged", terminal: true }) }], 0);
  assert.equal(t(body[col("STATUS")]), "{grey-fg}merged{/grey-fg}");
});

const STATUS_COLORS: [string, string][] = [
  ["working", "cyan"],
  ["addressing review", "cyan"],
  ["fixing CI", "cyan"],
  ["resolving conflict", "cyan"],
  ["unblocking", "cyan"],
  ["refining", "cyan"],
  ["CI failing", "red"],
  ["merge queue blocked", "red"],
  ["unresolved threads", "red"],
  ["needs decision", "red"],
  ["review findings", "yellow"],
  ["ready to merge", "green"],
  ["ready: r to queue", "green"],
  ["draft pr", "green"],
  ["waiting on slices", "yellow"],
  ["tracker ticket", "yellow"],
];

for (const [status, color] of STATUS_COLORS) {
  test(`boardTable colors the "${status}" status ${color}`, () => {
    const [, body] = boardTable([{ row: row({ status }) }], 0);
    assert.equal(t(body[col("STATUS")]), `{${color}-fg}${status}{/${color}-fg}`);
  });
}

test("boardTable leaves an unmapped status uncolored", () => {
  const [, body] = boardTable([{ row: row({ status: "something new" }) }], 0);
  assert.equal(t(body[col("STATUS")]), "something new");
});

test("boardTable has no column past REASON", () => {
  const [, body] = boardTable([{ row: row({ pr: 11 }) }], 0);
  assert.equal(body.length, BOARD_HEADER.length);
  assert.equal(body.at(-1), "");
});

test("partitionTable splits on the row's section, preserving order", () => {
  const a = row({ key: "ENG-1", section: "review", pr: 11 });
  const b = row({ key: "ENG-2", section: "tasks" });
  const c = row({ key: "ENG-3", section: "review", pr: 12 });
  const d = row({ key: "ENG-4", section: "merge", pr: 13 });
  const e = row({ key: "ENG-5", section: "merge", pr: 14, terminal: true });
  const { review, merge, tasks } = partitionTable([a, b, c, d, e]);
  assert.deepEqual(review.map((r) => r.key), ["ENG-1", "ENG-3"]);
  assert.deepEqual(merge.map((r) => r.key), ["ENG-4", "ENG-5"]);
  assert.deepEqual(tasks.map((r) => r.key), ["ENG-2"]);
});

test("partitionTable lifts split parents out of tasks into their own pane", () => {
  const a = row({ key: "ENG-1", status: "tracker ticket" });
  const b = row({ key: "ENG-2", status: "working" });
  const c = row({ key: "ENG-3", status: "waiting on slices" });
  const d = row({ key: "ENG-4", status: "needs decision" });
  const { attention, tasks, parents, review, merge } = partitionTable([a, b, c, d]);
  assert.deepEqual(parents.map((r) => r.key), ["ENG-1", "ENG-3"]);
  assert.deepEqual(tasks.map((r) => r.key), ["ENG-2"]);
  // A parent on hold owes a human an answer: attention, not the parents pane.
  assert.deepEqual(attention.map((r) => r.key), ["ENG-4"]);
  assert.deepEqual(review, []);
  assert.deepEqual(merge, []);
});


test("partitionTable puts a parent in its pane over a section its pre-split PR left behind", () => {
  const a = row({ key: "ENG-1", status: "waiting on slices", section: "merge", pr: 7 });
  const { parents, merge } = partitionTable([a]);
  assert.deepEqual(parents.map((r) => r.key), ["ENG-1"]);
  assert.deepEqual(merge, []);
});

test("partitionTable ignores status: a queued PR being fixed stays in the merge pane", () => {
  const a = row({ key: "ENG-1", section: "merge", status: "fixing CI", pr: 13 });
  const b = row({ key: "ENG-2", section: "review", status: "addressing review", pr: 14 });
  const { review, merge, tasks } = partitionTable([a, b]);
  assert.deepEqual(merge.map((r) => r.key), ["ENG-1"]);
  assert.deepEqual(review.map((r) => r.key), ["ENG-2"]);
  assert.deepEqual(tasks, []);
});

test("applyOrder sorts rows by the order entries and carries their reasons", () => {
  const a = row({ key: "ENG-1", status: "draft pr", pr: 11 });
  const c = row({ key: "ENG-3", status: "draft pr", pr: 12 });
  const out = applyOrder([a, c], [{ pr: 12, reason: "base" }, { pr: 11, reason: "on top" }]);
  assert.deepEqual(out.map((e) => e.row.pr), [12, 11]);
  assert.deepEqual(out.map((e) => e.reason), ["base", "on top"]);
});

test("applyOrder with no order yet keeps board order and shows a pending reason", () => {
  const a = row({ key: "ENG-1", status: "draft pr", pr: 11 });
  const c = row({ key: "ENG-3", status: "draft pr", pr: 12 });
  const out = applyOrder([a, c], null);
  assert.deepEqual(out.map((e) => e.row.pr), [11, 12]);
  assert.deepEqual(out.map((e) => e.reason), ["…", "…"]);
});

test("applyOrder appends rows the order forgot, in board order", () => {
  const a = row({ key: "ENG-1", status: "draft pr", pr: 11 });
  const c = row({ key: "ENG-3", status: "draft pr", pr: 12 });
  const d = row({ key: "ENG-4", status: "draft pr", pr: 13 });
  const out = applyOrder([a, c, d], [{ pr: 13, reason: "r" }]);
  assert.deepEqual(out.map((e) => e.row.pr), [13, 11, 12]);
  assert.deepEqual(out.map((e) => e.reason), ["r", "…", "…"]);
});

test("applyOrder keeps a row without a PR at the end rather than dropping it", () => {
  const a = row({ key: "ENG-1", status: "draft pr", pr: 11 });
  const weird = row({ key: "ENG-9", status: "draft pr", pr: undefined });
  const out = applyOrder([a, weird], [{ pr: 11, reason: "r" }]);
  assert.deepEqual(out.map((e) => e.row.key), ["ENG-1", "ENG-9"]);
});


function fakeTty(columns: number, rows: number) {
  class FakeStream extends EventEmitter {
    columns = columns;
    rows = rows;
    isTTY = true;
    writable = true;
    write() {
      return true;
    }
    setRawMode() {}
    pause() {}
    resume() {}
    ref() {}
    unref() {}
    end() {}
  }
  return { input: new FakeStream(), output: new FakeStream() };
}

test("alignTables pads every cell to the widest in its column across all tables", () => {
  const [a, b] = alignTables([
    [["TIME", "STATUS"], ["09:14", "working"]],
    [["TIME", "STATUS"], ["10:02", "ready to merge"]],
  ]);
  assert.deepEqual(a, [["TIME ", "STATUS        "], ["09:14", "working       "]]);
  assert.deepEqual(b, [["TIME ", "STATUS        "], ["10:02", "ready to merge"]]);
});

test("alignTables pads by visible width so tagged cells line up with plain ones", () => {
  const [a] = alignTables([[["{grey-fg}merged{/grey-fg}"], ["ready to merge"]]]);
  assert.equal(cellWidth(a[0][0]), 14);
  assert.equal(cellWidth(a[1][0]), 14);
});

test("alignTables gives an empty pane the same widths as a busy one", () => {
  // A pane with no rows still renders its header, and that header has to sit on
  // the same grid as the panes that do have rows.
  const [empty, busy] = alignTables([
    [BOARD_HEADER],
    boardTable([{ row: row({ status: "resolving conflict", title: "a long branch title" }) }], 0),
  ]);
  assert.deepEqual(empty[0].map(cellWidth), busy[0].map(cellWidth));
});

// The alignment claim, checked against blessed itself rather than against the
// padded strings: render three panes carrying very different content and assert
// every column starts at the same screen offset in all three.
test("the three panes render their columns on identical offsets", () => {
  const { input, output } = fakeTty(200, 30);
  const screen = blessed.screen({ input, output, terminal: "xterm", smartCSR: true, fullUnicode: true });
  const make = (top: number) =>
    blessed.listtable({
      parent: screen, top, left: 0, right: 0, height: 6,
      tags: true, align: "left", keys: true, vi: true, mouse: true,
      border: { type: "line" }, noCellBorders: true,
      style: { header: { bold: true }, cell: { selected: { inverse: true } } },
    });
  const panes = [make(0), make(6), make(12)];
  const data = alignTables([
    boardTable([{ row: row({ label: "ENG-1", status: "resolving conflict", title: "a much longer branch title" }) }], 0),
    boardTable([{ row: row({ label: "SC-22", pr: 4712, status: "draft pr" }) }], 0),
    boardTable([], 0),
  ]);
  panes.forEach((p, i) => p.setData(data[i]));
  screen.render();
  const lines: string[] = screen.lines.map((line: [number, string][]) => line.map((c) => c[1]).join(""));
  // Header row of each pane: one row below its border.
  const headers = [lines[1], lines[7], lines[13]];
  const offsets = headers.map((h) => BOARD_HEADER.map((col) => h.indexOf(col)));
  assert.ok(offsets[0].every((o) => o > 0), `header not rendered: ${headers[0]}`);
  assert.deepEqual(offsets[1], offsets[0]);
  assert.deepEqual(offsets[2], offsets[0]);
  screen.destroy();
});

test("alignTables keeps wide-character titles on the shared grid", () => {
  const [a, b] = alignTables([
    boardTable([{ row: row({ title: "需要审核" }) }], 0),
    boardTable([{ row: row({ title: "ok" }) }], 0),
  ]);
  const titleIdx = BOARD_HEADER.indexOf("TITLE");
  assert.equal(cellWidth(a[1][titleIdx]), cellWidth(b[1][titleIdx]));
});

test("tableBoxes reserves an equal quarter of the body for every pane, attention on top", () => {
  const l = tableBoxes(24, 200);
  assert.deepEqual(l.attention, { top: 1, left: QUEUE_PANE_WIDTH, right: 0, height: 5 });
  assert.deepEqual(l.tasks, { top: 6, left: QUEUE_PANE_WIDTH, right: 0, bottom: 11 });
  assert.equal(l.review.height, 5);
  assert.equal(l.review.bottom, 6);
  assert.equal(l.merge.height, 5);
  assert.equal(l.merge.bottom, 1);
});

test("tableBoxes drops the queue inset on a narrow screen", () => {
  const l = tableBoxes(24, 79);
  assert.equal(l.attention.left, 0);
  assert.equal(l.tasks.left, 0);
  assert.equal(l.review.left, 0);
  assert.equal(l.merge.left, 0);
});

test("tableBoxes keeps one data row visible per pane on a tiny screen", () => {
  assert.equal(tableBoxes(8, 200).review.height, 4);
});

test("tableFocusOrder skips empty panes and appends parents only when present", () => {
  assert.deepEqual(tableFocusOrder({ attention: 0, tasks: 2, review: 0, merge: 1 }, false), ["tasks", "merge"]);
  assert.deepEqual(tableFocusOrder({ attention: 0, tasks: 0, review: 3, merge: 0 }, true), ["review", "parents"]);
  assert.deepEqual(tableFocusOrder({ attention: 0, tasks: 0, review: 0, merge: 0 }, false), []);
  assert.deepEqual(tableFocusOrder({ attention: 1, tasks: 1, review: 1, merge: 1 }, true), [
    "attention",
    "tasks",
    "review",
    "merge",
    "parents",
  ]);
});

test("boardTable: a stuck row shows its stuck reason in the REASON column", () => {
  const [, stuck] = boardTable([{ row: row({ status: "stuck", stuckReason: "claude exited" }) }], 0);
  assert.match(stuck[stuck.length - 1], /claude exited/);
});

test("partitionTable lifts needs-decision, review-findings and stuck rows into attention, wherever their PR sits", () => {
  const decision = row({ key: "ENG-1", status: "needs decision" });
  const findings = row({ key: "ENG-2", status: "review findings", section: "merge", pr: 21 });
  const stuck = row({ key: "ENG-3", status: "stuck", stuckReason: "no activity 45m" });
  const working = row({ key: "ENG-4", status: "working" });
  const review = row({ key: "ENG-5", status: "draft pr", section: "review", pr: 22 });
  const out = partitionTable([decision, findings, stuck, working, review]);
  assert.deepEqual(out.attention.map((r) => r.key), ["ENG-1", "ENG-2", "ENG-3"]);
  assert.deepEqual(out.tasks.map((r) => r.key), ["ENG-4"]);
  assert.deepEqual(out.review.map((r) => r.key), ["ENG-5"]);
  assert.deepEqual(out.merge, []);
});

test("needsAttention also catches a row flagged decision, findings or stuck, but not input or a terminal row", () => {
  assert.equal(needsAttention(row({ status: "working", flagReasons: ["stuck"] })), true);
  assert.equal(needsAttention(row({ status: "fixing CI", flagReasons: ["findings"] })), true);
  assert.equal(needsAttention(row({ status: "working", flagReasons: ["decision"] })), true);
  assert.equal(needsAttention(row({ status: "working", flagReasons: ["input"] })), false);
  assert.equal(needsAttention(row({ status: "working" })), false);
  assert.equal(needsAttention(row({ status: "needs decision", terminal: true })), false);
});

test("partitionTable drops a keyless row instead of pinning a blank row in attention", () => {
  const out = partitionTable([row({ key: "", label: "", status: "needs decision" }), row({ key: "ENG-9", status: "working" })]);
  assert.deepEqual(out.attention, []);
  assert.deepEqual(out.tasks.map((r) => r.key), ["ENG-9"]);
});

test("needsAttention reads through the grouped (+n) status suffix", () => {
  assert.equal(needsAttention(row({ status: "stuck (+1)" })), true);
  assert.equal(needsAttention(row({ status: "needs decision (+1)" })), true);
  assert.equal(needsAttention(row({ status: "working (+1)" })), false);
});

test("boardTable tints the TICKET cell so rows of one ticket match", () => {
  const [, a, b] = boardTable([{ row: row({ key: "ENG-7", label: "ENG-7" }) }, { row: row({ key: `ENG-7@acme/x`, label: "ENG-7" }) }], 0);
  assert.match(t(a[col("TICKET")]), /^\{#[0-9a-f]{6}-fg\}ENG-7\{\/#[0-9a-f]{6}-fg\}$/);
  assert.equal(t(a[col("TICKET")]), t(b[col("TICKET")]));
});

test("titleBudget gives the title what the fixed columns and gaps leave of the pane", () => {
  const fixed = COLUMN_WIDTH.TICKET + COLUMN_WIDTH.STATUS + COLUMN_WIDTH.PR + COLUMN_WIDTH.DUR;
  const gaps = (BOARD_HEADER.length - 1) * (COLUMN_PAD + 1);
  assert.equal(titleBudget(100), 100 - fixed - gaps);
});

test("titleBudget never goes below a readable minimum or above the cap", () => {
  assert.equal(titleBudget(20), 12);
  assert.equal(titleBudget(400), 60);
});

test("every column keeps one width whatever the row holds, so a status change cannot shift the layout", () => {
  const widthsOf = (r: Partial<BoardRow>) =>
    boardTable([{ row: row(r) }], 0, "gemini", undefined, 30)[1].map(cellWidth);
  const calm = widthsOf({ label: "ENG-1", status: "working", title: "x", pr: 5 });
  const busy = widthsOf({
    label: "ENG-3938",
    status: "merge queue blocked",
    title: "a title that is quite a bit longer than the column",
    pr: 8227,
    flagged: true,
    flagReasons: ["manual"],
    prs: [
      { pr: 8227, status: "working", terminal: false },
      { pr: 364, repo: "acme/x", status: "working", terminal: false },
    ],
  });
  const fixedCols = ["TICKET", "TITLE", "STATUS", "PR", "DUR"].map((c) => BOARD_HEADER.indexOf(c));
  for (const i of fixedCols) assert.equal(calm[i], busy[i], `${BOARD_HEADER[i]} width changed`);
});

test("boardTable cuts a status longer than its column with an ellipsis", () => {
  const [, body] = boardTable([{ row: row({ status: "a status that is far too long for its column" }) }], 0);
  assert.ok(cellWidth(body[col("STATUS")]) === COLUMN_WIDTH.STATUS);
  assert.ok(t(body[col("STATUS")]).endsWith("…"));
});

test("boardTable fits titles to the given width", () => {
  const [, body] = boardTable([{ row: row({ title: "a title that is longer than twenty" }) }], 0, "gemini", undefined, 20);
  assert.ok(cellWidth(t(body[col("TITLE")])) <= 20);
});

test("boardTable counts a type chip inside the title width", () => {
  const [, body] = boardTable(
    [{ row: row({ title: "Decide retention for exports and archives" }) }],
    0,
    "gemini",
    undefined,
    24,
  );
  assert.ok(cellWidth(t(body[col("TITLE")])) <= 24, t(body[col("TITLE")]));
  assert.match(t(body[col("TITLE")]), /^\{magenta-fg\}\[research\]/);
});

test("boardTable keeps the (+N) suffix when a long grouped status is cut", () => {
  for (const status of ["merge queue blocked (+1)", "unresolved threads (+1)", "changes requested (+1)"]) {
    const [, body] = boardTable([{ row: row({ status }) }], 0);
    const plain = t(body[col("STATUS")]).replace(/\{[^}]*\}/g, "");
    assert.ok(plain.endsWith("(+1)"), plain);
    assert.equal(cellWidth(body[col("STATUS")]), COLUMN_WIDTH.STATUS);
  }
});
