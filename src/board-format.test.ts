import assert from "node:assert/strict";
import { test } from "node:test";
import { fmtDuration, TICKET_PALETTE, prCell, prCountCell, prDetails, repoCell, repoDisplayName, ticketColor, tintTicket, titleCell } from "./board-format.ts";

test("repoDisplayName is blank until the row has a PR", () => {
  assert.equal(repoDisplayName({ pr: undefined, repo: "owner/extra" }, "codebase"), "");
  assert.equal(repoDisplayName({}, "codebase"), "");
});

test("repoDisplayName names a codebase PR after the codebase checkout", () => {
  assert.equal(repoDisplayName({ pr: 12 }, "codebase"), "codebase");
});

test("repoDisplayName names an extra-repo PR by the name half of its slug", () => {
  assert.equal(repoDisplayName({ pr: 12, repo: "owner/extra-repo" }, "codebase"), "extra-repo");
});

test("titleCell passes a plain title through", () => {
  assert.equal(titleCell({ key: "ENG-1", title: "Fix the thing" }, ["research"]), "Fix the thing");
  assert.equal(titleCell({ key: "ENG-1" }, ["research"]), "");
});

test("titleCell puts the research chip ahead of a research title", () => {
  assert.equal(
    titleCell({ key: "ENG-1", title: "Research the cache" }, ["research"]),
    "{magenta-fg}[research]{/magenta-fg} Research the cache",
  );
});

test("titleCell puts the pr chip ahead of a row keyed by its PR, over any title word", () => {
  assert.equal(
    titleCell({ key: "pr:42", title: "Research the cache" }, ["research"]),
    "{cyan-fg}[pr]{/cyan-fg} Research the cache",
  );
});

test("titleCell puts the release chip ahead of a release title", () => {
  assert.equal(
    titleCell({ key: "ENG-1", title: "Release checklist: flags" }, ["research"]),
    "{yellow-fg}[release]{/yellow-fg} Release checklist: flags",
  );
});

const EXTRA = "MatthewsREIS/hyperion-ai";
const two = (second: { terminal: boolean }) => ({
  pr: 8227,
  prs: [
    { pr: 8227, status: "working", terminal: false },
    { pr: 364, repo: EXTRA, status: second.terminal ? "merged" : "working", terminal: second.terminal },
  ],
  terminal: false,
});

test("prCell renders #N for a row without prs and nothing without a PR", () => {
  assert.equal(prCell({ pr: 8227, terminal: false }), "#8227");
  assert.equal(prCell({ terminal: false }), "");
});

test("prCell lists every PR and collapses to +N when it overflows", () => {
  assert.equal(prCell(two({ terminal: false })), "#8227 #364");
  assert.equal(prCell(two({ terminal: false }), 9), "#8227 +1");
});

test("prCell greys a merged member while the row is still open", () => {
  assert.equal(prCell(two({ terminal: true })), "#8227 {grey-fg}#364{/grey-fg}");
});

test("repoCell names each PR's repo in PR order", () => {
  assert.equal(repoCell({ ...two({ terminal: false }), repo: undefined }, "gemini"), "gemini hyperion-ai");
  assert.equal(repoCell({ pr: 5 }, "gemini"), "gemini");
  assert.equal(repoCell({}, "gemini"), "");
});

test("prCell numbers the PRs when the row declares an order", () => {
  const row = {
    pr: 8227,
    terminal: false,
    prs: [
      { pr: 364, repo: EXTRA, status: "working", terminal: false, order: 1 },
      { pr: 8227, status: "working", terminal: false, order: 2 },
    ],
  };
  assert.equal(prCell(row), "1:#364 2:#8227");
  assert.equal(prCell(row, 10), "1:#364 +1");
});

test("ticketColor is stable per ticket and ignores the repo suffix", () => {
  assert.equal(ticketColor("ENG-3938"), ticketColor("ENG-3938"));
  assert.equal(ticketColor("ENG-3938"), ticketColor(`ENG-3938@${EXTRA}`));
  assert.ok(TICKET_PALETTE.includes(ticketColor("ENG-3938")));
});

test("ticketColor spreads neighbouring tickets across the palette", () => {
  const seen = new Set(Array.from({ length: 12 }, (_, i) => ticketColor(`ENG-${3930 + i}`)));
  assert.ok(seen.size >= 4);
});

test("tintTicket colors a live row's label and leaves a finished one plain", () => {
  const c = ticketColor("ENG-1");
  assert.equal(tintTicket("ENG-1", "ENG-1", false), `{${c}-fg}ENG-1{/${c}-fg}`);
  assert.equal(tintTicket("ENG-1", "ENG-1", true), "ENG-1");
});

test("fmtDuration reads in days once past 24h", () => {
  assert.equal(fmtDuration(23 * 3_600_000), "23h");
  assert.equal(fmtDuration((6 * 24 + 22) * 3_600_000 + 28 * 60_000), "6d 22h");
  assert.equal(fmtDuration(2 * 24 * 3_600_000), "2d");
});

test("prDetails lists each PR with its repo, status and merge order", () => {
  const row = {
    pr: 8227,
    status: "working",
    terminal: false,
    prs: [
      { pr: 364, repo: EXTRA, status: "working", terminal: false, order: 1 },
      { pr: 8227, status: "draft pr", terminal: false, order: 2, after: [{ pr: 364, repo: EXTRA }] },
    ],
  };
  assert.deepEqual(prDetails(row, "gemini"), [
    { pr: 364, repo: EXTRA, repoName: "hyperion-ai", status: "working", order: "1st", note: "" },
    { pr: 8227, repo: undefined, repoName: "gemini", status: "draft pr", order: "2nd", note: "after #364" },
  ]);
});

test("prDetails reads a single-PR row without order or notes", () => {
  assert.deepEqual(prDetails({ pr: 5, repo: undefined, status: "working", terminal: false }, "gemini"), [
    { pr: 5, repo: undefined, repoName: "gemini", status: "working", order: "", note: "" },
  ]);
  assert.deepEqual(prDetails({ status: "working", terminal: false }, "gemini"), []);
});

test("prCountCell shows the number for one PR and the count for several", () => {
  assert.equal(prCountCell({ pr: 8227 }), "#8227");
  assert.equal(prCountCell({}), "");
  const prs = (n: number) => Array.from({ length: n }, (_, i) => ({ pr: i + 1, status: "working", terminal: false }));
  assert.equal(prCountCell({ pr: 1, prs: prs(2) }), "2 PRs");
  assert.equal(prCountCell({ pr: 1, prs: prs(3) }), "3 PRs");
  assert.equal(prCountCell({ pr: 1, prs: prs(1) }), "#1");
});
