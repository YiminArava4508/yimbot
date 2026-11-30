import assert from "node:assert/strict";
import { test } from "node:test";
import type { BoardRow } from "./events.ts";
import { bindDetailKey, detailHeader, detailHeaderText, detailItems, detailKeyAction } from "./tui-detail.ts";

const EXTRA = "MatthewsREIS/hyperion-ai";

const row = (over: Partial<BoardRow> = {}): BoardRow => ({
  key: "ENG-3938",
  label: "ENG-3938",
  title: "hyperion candidate zip codes lose their leading zero",
  status: "working (+1)",
  terminal: false,
  section: "tasks",
  ts: 0,
  startTs: 0,
  flagged: false,
  flagReasons: [],
  pr: 8227,
  prs: [
    { pr: 364, repo: EXTRA, status: "working", terminal: false, order: 1 },
    { pr: 8227, status: "draft pr", terminal: false, order: 2, after: [{ pr: 364, repo: EXTRA }] },
  ],
  ...over,
});

test("detailItems aligns one line per PR with repo, status, order and what it waits for", () => {
  assert.deepEqual(detailItems(row(), "gemini"), [
    { pr: 364, repo: EXTRA, text: "#364   hyperion-ai  working   1st" },
    { pr: 8227, repo: undefined, text: "#8227  gemini       draft pr  2nd  {grey-fg}after #364{/grey-fg}" },
  ]);
});

test("detailItems reads a single-PR row as one plain line", () => {
  const single = row({ prs: undefined, status: "working" });
  assert.deepEqual(detailItems(single, "gemini"), [{ pr: 8227, repo: undefined, text: "#8227  gemini  working" }]);
});

test("detailItems is empty for a row without a PR", () => {
  assert.deepEqual(detailItems(row({ pr: undefined, prs: undefined }), "gemini"), []);
});

test("detailHeader leads with the ticket and its title", () => {
  assert.equal(detailHeader(row()), "ENG-3938  hyperion candidate zip codes lose their leading zero");
  assert.equal(detailHeader(row({ title: undefined })), "ENG-3938");
});

test("bindDetailKey opens on i and stays shut while another overlay is open", () => {
  let handler: (() => void) | undefined;
  const screen = {
    key: (keys: string[], fn: () => void) => {
      assert.deepEqual(keys, ["i"]);
      handler = fn;
    },
  };
  let opened = 0;
  let overlay = false;
  bindDetailKey(screen, () => overlay, () => (opened += 1));
  handler!();
  overlay = true;
  handler!();
  assert.equal(opened, 1);
});

test("detailKeyAction maps r to ready, R to review, and i, q or esc to close", () => {
  assert.equal(detailKeyAction("r", { name: "r" }), "ready");
  assert.equal(detailKeyAction("R", { name: "r" }), "review");
  assert.equal(detailKeyAction("i", { name: "i" }), "close");
  assert.equal(detailKeyAction("q", { name: "q" }), "close");
  assert.equal(detailKeyAction("", { name: "escape" }), "close");
  assert.equal(detailKeyAction("j", { name: "j" }), undefined);
});

test("detailHeaderText escapes tag-like words and fits the title to the box", () => {
  const text = detailHeaderText(row({ title: "Handle {user} placeholder" }), 80);
  assert.ok(!text.includes("{user}"));
  assert.ok(text.includes("{open}user{close}") || text.includes("{open}user"));
  const long = detailHeaderText(row({ title: "x".repeat(200) }), 40);
  assert.ok(long.length < 80);
  assert.ok(long.endsWith("…"));
});
