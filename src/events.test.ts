import assert from "node:assert/strict";
import { test } from "node:test";
import { AWAITING_SLICES_STATUS, TRACKING_STATUS, mergedRowKeys, prRowKey, ticketKeyOf, currentStatus, isHoldStatus, deriveKey, titleFromBranch, statusFor, sectionFor, sectionKind, bus, emitEvent, emitFlagged, emitQueuedToMerge, emitSection, emitStatus, foldAttention, foldSections, foldStuck, STUCK_STATUS, readEvents, eventsLogPath, reduceRows, filterToLiveRows, fixStartKind, isFlagged, isWorkingStatus, isFixerStatus, isParentRow, pinEventsLog, yieldsToVerdict, type BoardRow, type YimbotEvent } from "./events.ts";
import { writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tempDir } from "./test-temp.ts";

test("deriveKey: identifier wins and is uppercased", () => {
  assert.deepEqual(deriveKey({ identifier: "eng-42" }), { key: "ENG-42", label: "ENG-42" });
});

test("prRowKey: codebase repo PR folds into the ticket row", () => {
  assert.deepEqual(prRowKey({ branch: "eng-2063-enable-pdf", pr: 5970 }), { key: "ENG-2063", label: "ENG-2063" });
});

test("prRowKey: extra-repo PR gets its own row keyed by ticket and repo, same label", () => {
  assert.deepEqual(prRowKey({ branch: "eng-2063-enable-pdf", pr: 1507, repo: "acme/tf" }), {
    key: "ENG-2063@acme/tf",
    label: "ENG-2063",
  });
});

test("prRowKey: no ticket slug falls back to the pr key, suffixed for an extra repo", () => {
  assert.deepEqual(prRowKey({ branch: "spike-thing", pr: 9 }), { key: "pr:9", label: "PR #9" });
  assert.deepEqual(prRowKey({ branch: "spike-thing", pr: 9, repo: "acme/tf" }), { key: "pr:9@acme/tf", label: "PR #9" });
});

test("ticketKeyOf: strips the repo suffix of an extra-repo row key, leaves other keys alone", () => {
  assert.equal(ticketKeyOf("ENG-2063@acme/tf"), "ENG-2063");
  assert.equal(ticketKeyOf("ENG-2063"), "ENG-2063");
  assert.equal(ticketKeyOf("pr:9@acme/tf"), "pr:9");
});

test("reduceRows: a legacy extra-repo event keyed by ticket alone folds into the repo row, not the ticket row", () => {
  const rows = reduceRows(
    [
      ev({ ts: 1, kind: "task_started", key: "ENG-2063", label: "ENG-2063" }),
      ev({ ts: 2, kind: "ready_to_merge", key: "ENG-2063", label: "ENG-2063", pr: 1507, repo: "acme/tf" }),
      ev({ ts: 3, kind: "section_review", key: "ENG-2063", label: "ENG-2063", pr: 1507, repo: "acme/tf" }),
    ],
    100,
  );
  const byKey = new Map(rows.map((r) => [r.key, r]));
  assert.equal(byKey.get("ENG-2063")?.pr, undefined);
  assert.equal(byKey.get("ENG-2063")?.repo, undefined);
  assert.equal(byKey.get("ENG-2063")?.section, "tasks");
  assert.equal(byKey.get("ENG-2063@acme/tf")?.pr, 1507);
  assert.equal(byKey.get("ENG-2063@acme/tf")?.section, "review");
});

test("reduceRows: a section event's pr fills the row without changing its status or timestamps", () => {
  const rows = reduceRows(
    [
      ev({ ts: 1, kind: "task_started", key: "ENG-7", label: "ENG-7" }),
      ev({ ts: 2, kind: "section_review", key: "ENG-7", label: "ENG-7", pr: 123 }),
    ],
    100,
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].pr, 123);
  assert.equal(rows[0].section, "review");
  assert.equal(rows[0].status, statusFor("task_started")?.status);
  assert.equal(rows[0].ts, 1);
  assert.equal(rows[0].startTs, 1);
});

test("reduceRows: a later section event's pr replaces an older one", () => {
  const rows = reduceRows(
    [
      ev({ ts: 1, kind: "task_started", key: "ENG-7", label: "ENG-7" }),
      ev({ ts: 2, kind: "section_review", key: "ENG-7", label: "ENG-7", pr: 123 }),
      ev({ ts: 3, kind: "section_review", key: "ENG-7", label: "ENG-7", pr: 456 }),
    ],
    100,
  );
  assert.equal(rows[0].pr, 456);
});

test("reduceRows: a PR title wins over a session's branch-slug title, even when the session event is newer", () => {
  const rows = reduceRows(
    [
      ev({ ts: 1, kind: "task_started", key: "ENG-7", label: "ENG-7", title: "7 fix the thi" }),
      ev({ ts: 2, kind: "section_review", key: "ENG-7", label: "ENG-7", pr: 123, prTitle: "Fix the thing" }),
      ev({ ts: 3, kind: "review_started", key: "ENG-7", label: "ENG-7", title: "7 fix the thi", pr: 123 }),
    ],
    100,
  );
  assert.equal(rows[0].title, "Fix the thing");
});

test("reduceRows: a row only the PR poller ever reported takes its title from the PR", () => {
  const rows = reduceRows(
    [
      ev({ ts: 1, kind: "needs_approval", key: "ENG-8", label: "ENG-8", pr: 9, prTitle: "[2/2] Second half" }),
      ev({ ts: 2, kind: "section_review", key: "ENG-8", label: "ENG-8", pr: 9 }),
    ],
    100,
  );
  assert.equal(rows[0].title, "[2/2] Second half");
});

test("reduceRows: a row with no PR title keeps its session title", () => {
  const rows = reduceRows([ev({ ts: 1, kind: "task_started", key: "ENG-7", label: "ENG-7", title: "7 fix the thi" })], 100);
  assert.equal(rows[0].title, "7 fix the thi");
});

test("reduceRows: a section event for a key with no row creates no row", () => {
  const rows = reduceRows([ev({ ts: 1, kind: "section_review", key: "ENG-8", label: "ENG-8", pr: 9 })], 100);
  assert.equal(rows.length, 0);
});

test("mergedRowKeys: a codebase branch is merged once no codebase PR on its ticket is open; extra-repo PRs have their own rows", () => {
  const merged = [{ number: 5970, headRefName: "eng-2063-a" }];
  const openCodebaseSibling = [{ number: 6000, headRefName: "eng-2063-b", isDraft: false }];
  const openExtra = [{ number: 1507, headRefName: "eng-2063-a", isDraft: false, repo: "acme/tf" }];
  assert.deepEqual(mergedRowKeys(merged, openCodebaseSibling), []);
  assert.deepEqual(mergedRowKeys(merged, openExtra), [{ key: "ENG-2063", label: "ENG-2063" }]);
  assert.deepEqual(mergedRowKeys(merged, []), [{ key: "ENG-2063", label: "ENG-2063" }]);
});

test("mergedRowKeys: an extra-repo row is held by any open PR of its ticket in the same repo, not only the same branch", () => {
  const merged = [{ number: 1507, headRefName: "eng-2063-a", repo: "acme/tf" }];
  const openSibling = [{ number: 1600, headRefName: "eng-2063-b", isDraft: false, repo: "acme/tf" }];
  assert.deepEqual(mergedRowKeys(merged, openSibling), []);
});

test("mergedRowKeys: an extra-repo branch is merged on its own row once its repo has no open PR on it", () => {
  const merged = [{ number: 1507, headRefName: "eng-2063-a", repo: "acme/tf" }];
  const openSameRepo = [{ number: 1600, headRefName: "eng-2063-a", isDraft: false, repo: "acme/tf" }];
  const openOtherRepo = [{ number: 5970, headRefName: "eng-2063-a", isDraft: false }];
  assert.deepEqual(mergedRowKeys(merged, openSameRepo), []);
  assert.deepEqual(mergedRowKeys(merged, openOtherRepo), [{ key: "ENG-2063@acme/tf", label: "ENG-2063" }]);
});

test("deriveKey: branch normalizes to ticket key", () => {
  assert.deepEqual(deriveKey({ branch: "eng-42-auth-guard" }), { key: "ENG-42", label: "ENG-42" });
  assert.deepEqual(deriveKey({ branch: "SC-7-thing" }), { key: "SC-7", label: "SC-7" });
});

test("deriveKey: branch+pr with ticket slug still unifies on the ticket", () => {
  assert.deepEqual(deriveKey({ branch: "eng-42-x", pr: 128 }), { key: "ENG-42", label: "ENG-42" });
});

test("deriveKey: pr fallback when branch has no ticket slug", () => {
  assert.deepEqual(deriveKey({ branch: "fix/wrike-shared-users", pr: 128 }), {
    key: "pr:128",
    label: "PR #128",
  });
});

test("deriveKey: bare pr", () => {
  assert.deepEqual(deriveKey({ pr: 5 }), { key: "pr:5", label: "PR #5" });
});

test("titleFromBranch strips ticket prefix and humanizes", () => {
  assert.equal(titleFromBranch("eng-42-auth-guard"), "auth guard");
  assert.equal(titleFromBranch("fix/wrike-shared-users"), "fix wrike shared users");
});

test("statusFor maps kinds; only merged is terminal", () => {
  assert.deepEqual(statusFor("ready_manual"), { status: "ready: merge manually", terminal: false });
  assert.deepEqual(statusFor("fix_ended"), { status: "fix done", terminal: false });
  assert.deepEqual(statusFor("task_started"), { status: "working", terminal: false });
  assert.deepEqual(statusFor("review_started"), { status: "addressing review", terminal: false });
  assert.deepEqual(statusFor("ci_fix_started"), { status: "fixing CI", terminal: false });
  assert.deepEqual(statusFor("conflict_fix_started"), { status: "resolving conflict", terminal: false });
  assert.deepEqual(statusFor("blocked_fix_started"), { status: "unblocking", terminal: false });
  assert.deepEqual(statusFor("merge_blocked"), { status: "merge queue blocked", terminal: false });
  assert.deepEqual(statusFor("ci_failing"), { status: "CI failing", terminal: false });
  assert.deepEqual(statusFor("review_unresolved"), { status: "unresolved threads", terminal: false });
  assert.deepEqual(statusFor("ready_to_merge"), { status: "ready to merge", terminal: false });
  assert.deepEqual(statusFor("draft_pr"), { status: "draft pr", terminal: false });
  assert.deepEqual(statusFor("ready_unqueued"), { status: "ready: r to queue", terminal: false });
  assert.deepEqual(statusFor("needs_approval"), { status: "needs approval", terminal: false });
  assert.deepEqual(statusFor("changes_requested"), { status: "changes requested", terminal: false });
  assert.deepEqual(statusFor("ready_regressed"), { status: "working", terminal: false });
  assert.deepEqual(statusFor("awaiting_slices"), { status: "waiting on slices", terminal: false });
  assert.deepEqual(statusFor("tracking"), { status: "tracker ticket", terminal: false });
  assert.deepEqual(statusFor("merged"), { status: "merged", terminal: true });
});

test("currentStatus reads the key's last status, ignoring non-status events", () => {
  const events: YimbotEvent[] = [
    { ts: 1, kind: "task_started", key: "ENG-1", label: "ENG-1" },
    { ts: 2, kind: "ready_to_merge", key: "ENG-1", label: "ENG-1" },
    { ts: 3, kind: "section_merge", key: "ENG-1", label: "ENG-1" },
    { ts: 4, kind: "flagged", key: "ENG-1", label: "ENG-1" },
    { ts: 5, kind: "task_started", key: "ENG-2", label: "ENG-2" },
  ];
  assert.equal(currentStatus("ENG-1", events), "ready to merge");
  assert.equal(currentStatus("ENG-2", events), "working");
  assert.equal(currentStatus("ENG-3", events), undefined);
});

test("statusFor returns undefined for a kind retired in a newer build", () => {
  // events.jsonl persists across versions, so it can hold kinds this build no
  // longer knows (e.g. the removed ready_to_test). statusFor must not throw.
  assert.equal(statusFor("ready_to_test"), undefined);
  assert.equal(statusFor("totally_unknown"), undefined);
});

test("reduceRows skips a retired-kind event instead of crashing on it", () => {
  const ev = (kind: string, ts: number): YimbotEvent => ({
    ts,
    kind: kind as YimbotEvent["kind"],
    key: "ENG-9",
    label: "ENG-9",
  });
  // A known event alongside a retired one: the known status wins, no crash.
  const rows = reduceRows([ev("ready_to_test", 1), ev("task_started", 2)], 1000);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, "working");
  // A lone retired-kind event yields no row at all.
  assert.deepEqual(reduceRows([ev("ready_to_test", 1)], 1000), []);
});

function withTmpLog(fn: (path: string) => void): void {
  const dir = tempDir("yimbot-events-");
  const path = join(dir, "events.jsonl");
  const prev = process.env.EVENTS_LOG;
  process.env.EVENTS_LOG = path;
  try {
    fn(path);
  } finally {
    if (prev === undefined) delete process.env.EVENTS_LOG;
    else process.env.EVENTS_LOG = prev;
  }
}

test("emitEvent appends a line and stamps ts", () => {
  withTmpLog((path) => {
    emitEvent({ kind: "task_started", key: "ENG-1", label: "ENG-1" });
    const rows = readEvents(path);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].kind, "task_started");
    assert.equal(typeof rows[0].ts, "number");
  });
});

test("emitEvent truncates to EVENTS_LOG_MAX_LINES", () => {
  withTmpLog((path) => {
    const prev = process.env.EVENTS_LOG_MAX_LINES;
    process.env.EVENTS_LOG_MAX_LINES = "3";
    try {
      // merged rows carry no standing state, so nothing rides above the cap.
      for (let i = 0; i < 10; i++) emitEvent({ kind: "merged", key: `ENG-${i}`, label: `ENG-${i}` });
      assert.equal(readEvents(path).length, 3);
      assert.equal(readEvents(path)[2].key, "ENG-9");
    } finally {
      if (prev === undefined) delete process.env.EVENTS_LOG_MAX_LINES;
      else process.env.EVENTS_LOG_MAX_LINES = prev;
    }
  });
});

test("emitStatus appends the first observation for a key", () => {
  withTmpLog((path) => {
    emitStatus({ kind: "ready_to_merge", key: "ENG-9", label: "ENG-9" });
    assert.equal(readEvents(path).length, 1);
    assert.equal(readEvents(path)[0].kind, "ready_to_merge");
  });
});

test("emitStatus skips an observation that does not change the derived status", () => {
  withTmpLog((path) => {
    emitStatus({ kind: "ci_fix_started", key: "ENG-1", label: "ENG-1" });
    emitStatus({ kind: "ci_fix_started", key: "ENG-1", label: "ENG-1" });
    assert.equal(readEvents(path).length, 1);
  });
});

test("emitStatus skips a waiting row whose waitingOn is the same set in any order", () => {
  withTmpLog((path) => {
    emitStatus({ kind: "blocked_waiting", key: "ENG-1", label: "ENG-1", pr: 5, waitingOn: [8062, 8081] });
    emitStatus({ kind: "blocked_waiting", key: "ENG-1", label: "ENG-1", pr: 5, waitingOn: [8081, 8062] });
    assert.equal(readEvents(path).length, 1);
  });
});

test("emitStatus writes a waiting row again when waitingOn changes, and the board shows the newest list", () => {
  withTmpLog((path) => {
    emitStatus({ kind: "blocked_waiting", key: "ENG-1", label: "ENG-1", pr: 5, waitingOn: [8062, 8081] });
    emitStatus({ kind: "blocked_waiting", key: "ENG-1", label: "ENG-1", pr: 5, waitingOn: [8090] });
    emitStatus({ kind: "queue_held", key: "ENG-1", label: "ENG-1", pr: 5, waitingOn: [8090] });
    assert.equal(readEvents(path).length, 3);
    const [row] = reduceRows(readEvents(path), Date.now());
    assert.deepEqual(row.waitingOn, [8090]);
    assert.equal(row.waitingKind, "overlap");
  });
});

test("emitStatus writes a waiting row again when the holder note changes", () => {
  withTmpLog((path) => {
    emitStatus({ kind: "blocked_waiting", key: "ENG-1", label: "ENG-1", pr: 5, waitingOn: [8090] });
    emitStatus({ kind: "blocked_waiting", key: "ENG-1", label: "ENG-1", pr: 5, waitingOn: [8090], waitNote: "needs approval" });
    emitStatus({ kind: "blocked_waiting", key: "ENG-1", label: "ENG-1", pr: 5, waitingOn: [8090], waitNote: "needs approval" });
    assert.equal(readEvents(path).length, 2);
    const [row] = reduceRows(readEvents(path), Date.now());
    assert.equal(row.waitingNote, "needs approval");
    assert.equal(row.waitingKind, "landing");
  });
});

test("emitStatus dedupes by derived status string, not by kind", () => {
  withTmpLog((path) => {
    // task_started and ready_regressed both derive to "working".
    emitStatus({ kind: "task_started", key: "ENG-1", label: "ENG-1" });
    emitStatus({ kind: "ready_regressed", key: "ENG-1", label: "ENG-1" });
    assert.equal(readEvents(path).length, 1);
  });
});

test("emitStatus emits when the last logged kind is one this build no longer knows", () => {
  withTmpLog((path) => {
    // A retired kind persisted by an older build must not make the dedupe throw
    // or wrongly suppress the new observation.
    writeFileSync(path, JSON.stringify({ ts: 1, kind: "ready_to_test", key: "ENG-9", label: "ENG-9" }) + "\n");
    emitStatus({ kind: "ready_to_merge", key: "ENG-9", label: "ENG-9" });
    assert.deepEqual(
      readEvents(path).map((e) => e.kind),
      ["ready_to_test", "ready_to_merge"],
    );
  });
});

test("emitStatus appends when the derived status changes", () => {
  withTmpLog((path) => {
    emitStatus({ kind: "ci_fix_started", key: "ENG-1", label: "ENG-1" });
    emitStatus({ kind: "ready_to_merge", key: "ENG-1", label: "ENG-1" });
    assert.deepEqual(
      readEvents(path).map((e) => e.kind),
      ["ci_fix_started", "ready_to_merge"],
    );
  });
});

test("emitStatus tracks the last status per key independently", () => {
  withTmpLog((path) => {
    emitStatus({ kind: "ci_fix_started", key: "A", label: "A" });
    emitStatus({ kind: "ci_fix_started", key: "B", label: "B" });
    assert.equal(readEvents(path).length, 2);
  });
});

test("emitFlagged raises the flag with its reason for an unflagged key", () => {
  withTmpLog((path) => {
    emitFlagged({ key: "ENG-1", label: "ENG-1", reason: "changes-requested" });
    const rows = readEvents(path);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].kind, "flagged");
    assert.equal(rows[0].reason, "changes-requested");
  });
});

test("emitFlagged is a no-op while the same reason is already raised", () => {
  withTmpLog((path) => {
    emitFlagged({ key: "ENG-1", label: "ENG-1", reason: "changes-requested" });
    emitFlagged({ key: "ENG-1", label: "ENG-1", reason: "changes-requested" });
    assert.equal(readEvents(path).length, 1);
  });
});

test("emitFlagged appends a second distinct reason on an already-flagged key", () => {
  withTmpLog((path) => {
    emitEvent({ kind: "needs_input", key: "ENG-1", label: "ENG-1" });
    emitFlagged({ key: "ENG-1", label: "ENG-1", reason: "changes-requested" });
    assert.deepEqual(
      readEvents(path).map((e) => e.kind),
      ["needs_input", "flagged"],
    );
  });
});

test("emitFlagged dedupes against a legacy needs_input via its default reason", () => {
  withTmpLog((path) => {
    emitEvent({ kind: "needs_input", key: "ENG-1", label: "ENG-1" });
    emitFlagged({ key: "ENG-1", label: "ENG-1", reason: "input" });
    assert.equal(readEvents(path).length, 1);
  });
});

test("emitFlagged re-raises after a manual unflag", () => {
  withTmpLog((path) => {
    emitFlagged({ key: "ENG-1", label: "ENG-1", reason: "changes-requested" });
    emitEvent({ kind: "unflagged", key: "ENG-1", label: "ENG-1" });
    emitFlagged({ key: "ENG-1", label: "ENG-1", reason: "changes-requested" });
    assert.deepEqual(
      readEvents(path).map((e) => e.kind),
      ["flagged", "unflagged", "flagged"],
    );
  });
});

test("trimming the log preserves each key's newest clear event", () => {
  withTmpLog((path) => {
    const prev = process.env.EVENTS_LOG_MAX_LINES;
    process.env.EVENTS_LOG_MAX_LINES = "3";
    try {
      emitEvent({ kind: "flagged", key: "ENG-1", label: "ENG-1", reason: "human-comment", ts: 100 });
      emitEvent({ kind: "unflagged", key: "ENG-1", label: "ENG-1", ts: 200 });
      emitEvent({ kind: "task_started", key: "A", label: "A", ts: 300 });
      emitEvent({ kind: "task_started", key: "B", label: "B", ts: 400 });
      emitEvent({ kind: "task_started", key: "C", label: "C", ts: 500 });
      // The unflagged line at ts 200 fell past the 3-line cap, but the trim
      // must keep it: it is ENG-1's acknowledgment, and losing it would let an
      // already-acknowledged signal re-raise the flag.
      assert.equal(foldAttention(readEvents(path)).get("ENG-1")?.clearedAt, 200);
      emitFlagged({ key: "ENG-1", label: "ENG-1", reason: "human-comment", signalTs: 150 });
      assert.equal(readEvents(path).filter((e) => e.kind === "flagged").length, 0);
    } finally {
      if (prev === undefined) delete process.env.EVENTS_LOG_MAX_LINES;
      else process.env.EVENTS_LOG_MAX_LINES = prev;
    }
  });
});

test("trimming keeps a live row's status, pane and stuck mark", () => {
  withTmpLog((path) => {
    const prev = process.env.EVENTS_LOG_MAX_LINES;
    process.env.EVENTS_LOG_MAX_LINES = "3";
    try {
      emitEvent({ kind: "task_started", key: "ENG-306", label: "ENG-306", ts: 100 });
      emitEvent({ kind: "turn_ended", key: "ENG-306", label: "ENG-306", ts: 200, pane: "%12", transcript: "/t.jsonl" });
      emitEvent({ kind: "session_stuck", key: "ENG-306", label: "ENG-306", reason: "no activity 31m", ts: 300 });
      for (let i = 0; i < 6; i++) emitEvent({ kind: "merged", key: `X-${i}`, label: `X-${i}`, ts: 400 + i });
      // A pre-PR session's task_started fires once; trimming it used to drop
      // the row, and with it the stuck detector's idle nudge.
      const events = readEvents(path);
      const row = reduceRows(events, 1000).find((r) => r.key === "ENG-306");
      assert.equal(row?.status, STUCK_STATUS);
      assert.equal(row?.stuckReason, "no activity 31m");
      const turn = events.find((e) => e.key === "ENG-306" && e.kind === "turn_ended");
      assert.equal(turn?.pane, "%12");
      assert.equal(turn?.transcript, "/t.jsonl");
      assert.equal(events.filter((e) => e.key === "ENG-306").length, 3);
    } finally {
      if (prev === undefined) delete process.env.EVENTS_LOG_MAX_LINES;
      else process.env.EVENTS_LOG_MAX_LINES = prev;
    }
  });
});

test("trimming lets a finished row's status, pane and stuck mark go", () => {
  withTmpLog((path) => {
    const prev = process.env.EVENTS_LOG_MAX_LINES;
    process.env.EVENTS_LOG_MAX_LINES = "3";
    try {
      emitEvent({ kind: "task_started", key: "ENG-1", label: "ENG-1", ts: 100, pane: "%1" });
      emitEvent({ kind: "session_stuck", key: "ENG-1", label: "ENG-1", reason: "session ended", ts: 150 });
      emitEvent({ kind: "merged", key: "ENG-1", label: "ENG-1", ts: 200 });
      for (let i = 0; i < 6; i++) emitEvent({ kind: "merged", key: `X-${i}`, label: `X-${i}`, ts: 300 + i });
      assert.equal(readEvents(path).filter((e) => e.key === "ENG-1").length, 0);
    } finally {
      if (prev === undefined) delete process.env.EVENTS_LOG_MAX_LINES;
      else process.env.EVENTS_LOG_MAX_LINES = prev;
    }
  });
});

test("trimming writes an event standing for several kinds once", () => {
  withTmpLog((path) => {
    const prev = process.env.EVENTS_LOG_MAX_LINES;
    process.env.EVENTS_LOG_MAX_LINES = "3";
    try {
      emitEvent({ kind: "task_started", key: "ENG-1", label: "ENG-1", ts: 100 });
      emitEvent({ kind: "input_received", key: "ENG-1", label: "ENG-1", ts: 200, pane: "%1" });
      for (let i = 0; i < 6; i++) emitEvent({ kind: "merged", key: `X-${i}`, label: `X-${i}`, ts: 300 + i });
      const mine = readEvents(path).filter((e) => e.key === "ENG-1");
      assert.deepEqual(mine.map((e) => e.kind), ["task_started", "input_received"]);
    } finally {
      if (prev === undefined) delete process.env.EVENTS_LOG_MAX_LINES;
      else process.env.EVENTS_LOG_MAX_LINES = prev;
    }
  });
});

test("trimming drops a key's older clear once a newer one is retained", () => {
  withTmpLog((path) => {
    const prev = process.env.EVENTS_LOG_MAX_LINES;
    process.env.EVENTS_LOG_MAX_LINES = "3";
    try {
      emitEvent({ kind: "unflagged", key: "ENG-1", label: "ENG-1", ts: 100 });
      emitEvent({ kind: "task_started", key: "A", label: "A", ts: 200 });
      emitEvent({ kind: "unflagged", key: "ENG-1", label: "ENG-1", ts: 300 });
      emitEvent({ kind: "task_started", key: "B", label: "B", ts: 400 });
      emitEvent({ kind: "task_started", key: "C", label: "C", ts: 500 });
      const clears = readEvents(path).filter((e) => e.kind === "unflagged");
      assert.deepEqual(clears.map((e) => e.ts), [300]);
    } finally {
      if (prev === undefined) delete process.env.EVENTS_LOG_MAX_LINES;
      else process.env.EVENTS_LOG_MAX_LINES = prev;
    }
  });
});

test("foldAttention records the last clear timestamp per key", () => {
  withTmpLog(() => {
    emitEvent({ kind: "flagged", key: "ENG-1", label: "ENG-1", reason: "manual", ts: 100 });
    emitEvent({ kind: "unflagged", key: "ENG-1", label: "ENG-1", ts: 200 });
    emitEvent({ kind: "needs_input", key: "ENG-2", label: "ENG-2", ts: 300 });
    const att = foldAttention(readEvents());
    assert.equal(att.get("ENG-1")?.clearedAt, 200);
    assert.equal(att.get("ENG-1")?.reasons.size, 0);
    assert.equal(att.get("ENG-2")?.clearedAt, null);
    assert.deepEqual([...(att.get("ENG-2")?.reasons ?? [])], ["input"]);
  });
});

test("foldAttention remembers the raising pane per reason", () => {
  withTmpLog(() => {
    emitEvent({ kind: "needs_input", key: "ENG-1", label: "ENG-1", ts: 100, pane: "%3" });
    emitEvent({ kind: "flagged", key: "ENG-1", label: "ENG-1", reason: "decision", ts: 110, pane: "%4" });
    emitEvent({ kind: "flagged", key: "ENG-1", label: "ENG-1", reason: "human-comment", ts: 120 });
    emitEvent({ kind: "needs_input", key: "ENG-1", label: "ENG-1", ts: 130, pane: "%5" });
    const a = foldAttention(readEvents()).get("ENG-1");
    assert.deepEqual([...(a?.panes.get("input") ?? [])], ["%3", "%5"]);
    assert.deepEqual([...(a?.panes.get("decision") ?? [])], ["%4"]);
    assert.equal(a?.panes.has("human-comment"), false);
  });
});

test("trimming keeps the reason-less clear when a reason-scoped unflag lands later", () => {
  withTmpLog((path) => {
    const prev = process.env.EVENTS_LOG_MAX_LINES;
    process.env.EVENTS_LOG_MAX_LINES = "3";
    try {
      emitEvent({ kind: "flagged", key: "ENG-1", label: "ENG-1", reason: "human-comment", ts: 100 });
      emitEvent({ kind: "unflagged", key: "ENG-1", label: "ENG-1", ts: 200 });
      emitEvent({ kind: "needs_input", key: "ENG-1", label: "ENG-1", ts: 300, pane: "%3" });
      emitEvent({ kind: "unflagged", key: "ENG-1", label: "ENG-1", reason: "input", ts: 400 });
      emitEvent({ kind: "task_started", key: "A", label: "A", ts: 500 });
      emitEvent({ kind: "task_started", key: "B", label: "B", ts: 600 });
      assert.equal(foldAttention(readEvents(path)).get("ENG-1")?.clearedAt, 200);
    } finally {
      if (prev === undefined) delete process.env.EVENTS_LOG_MAX_LINES;
      else process.env.EVENTS_LOG_MAX_LINES = prev;
    }
  });
});

test("foldAttention: an unflagged with a reason clears only that reason and keeps clearedAt", () => {
  withTmpLog(() => {
    emitEvent({ kind: "needs_input", key: "ENG-1", label: "ENG-1", ts: 100, pane: "%3" });
    emitEvent({ kind: "flagged", key: "ENG-1", label: "ENG-1", reason: "human-comment", ts: 110 });
    emitEvent({ kind: "unflagged", key: "ENG-1", label: "ENG-1", reason: "input", ts: 200 });
    const a = foldAttention(readEvents()).get("ENG-1");
    assert.deepEqual([...(a?.reasons ?? [])], ["human-comment"]);
    assert.equal(a?.panes.has("input"), false);
    assert.equal(a?.clearedAt, null);
  });
});

test("foldAttention: a reason-less unflagged still clears every reason and pane", () => {
  withTmpLog(() => {
    emitEvent({ kind: "needs_input", key: "ENG-1", label: "ENG-1", ts: 100, pane: "%3" });
    emitEvent({ kind: "flagged", key: "ENG-1", label: "ENG-1", reason: "human-comment", ts: 110 });
    emitEvent({ kind: "unflagged", key: "ENG-1", label: "ENG-1", ts: 200 });
    const a = foldAttention(readEvents()).get("ENG-1");
    assert.equal(a?.reasons.size, 0);
    assert.equal(a?.panes.size, 0);
    assert.equal(a?.clearedAt, 200);
  });
});

test("emitFlagged with a signal at or before the last clear stays down", () => {
  withTmpLog((path) => {
    emitEvent({ kind: "flagged", key: "ENG-1", label: "ENG-1", reason: "human-comment", ts: 100 });
    emitEvent({ kind: "unflagged", key: "ENG-1", label: "ENG-1", ts: 200 });
    emitFlagged({ key: "ENG-1", label: "ENG-1", reason: "human-comment", signalTs: 150 });
    emitFlagged({ key: "ENG-1", label: "ENG-1", reason: "human-comment", signalTs: 200 });
    assert.deepEqual(
      readEvents(path).map((e) => e.kind),
      ["flagged", "unflagged"],
    );
  });
});

test("emitFlagged with a signal newer than the last clear re-raises", () => {
  withTmpLog((path) => {
    emitEvent({ kind: "flagged", key: "ENG-1", label: "ENG-1", reason: "human-comment", ts: 100 });
    emitEvent({ kind: "unflagged", key: "ENG-1", label: "ENG-1", ts: 200 });
    emitFlagged({ key: "ENG-1", label: "ENG-1", reason: "human-comment", signalTs: 250 });
    assert.deepEqual(
      readEvents(path).map((e) => e.kind),
      ["flagged", "unflagged", "flagged"],
    );
  });
});

test("emitFlagged with a signal and no prior clear raises normally", () => {
  withTmpLog((path) => {
    emitFlagged({ key: "ENG-1", label: "ENG-1", reason: "human-comment", signalTs: 50 });
    assert.equal(readEvents(path).length, 1);
  });
});

test("emitFlagged tracks flag state per key independently", () => {
  withTmpLog((path) => {
    emitEvent({ kind: "flagged", key: "A", label: "A", reason: "manual" });
    emitFlagged({ key: "B", label: "B", reason: "manual" });
    assert.equal(readEvents(path).length, 2);
  });
});

test("emitEvent emits on the bus", () => {
  withTmpLog(() => {
    let got: unknown = null;
    const onEvent = (ev: unknown) => (got = ev);
    bus.on("event", onEvent);
    try {
      emitEvent({ kind: "merged", key: "ENG-2", label: "ENG-2" });
      assert.equal((got as { key: string }).key, "ENG-2");
    } finally {
      bus.off("event", onEvent);
    }
  });
});

test("readEvents: missing file -> [] and malformed lines skipped", () => {
  assert.deepEqual(readEvents(join(tmpdir(), "yimbot-nope-does-not-exist.jsonl")), []);
  withTmpLog((path) => {
    writeFileSync(path, '{"ts":1,"kind":"merged","key":"A","label":"A"}\nnot json\n\n');
    const rows = readEvents(path);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].key, "A");
  });
});

const ev = (over: Partial<YimbotEvent>): YimbotEvent => ({
  ts: 0,
  kind: "task_started",
  key: "ENG-1",
  label: "ENG-1",
  ...over,
});

test("reduceRows: last-write-wins per key, keeps prior title", () => {
  const rows = reduceRows(
    [
      ev({ ts: 1, kind: "task_started", title: "auth guard" }),
      ev({ ts: 2, kind: "review_started" }),
    ],
    100,
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, "addressing review");
  assert.equal(rows[0].title, "auth guard");
  assert.equal(rows[0].ts, 2);
});

test("reduceRows: carries pr forward when a later event omits it", () => {
  const rows = reduceRows(
    [
      ev({ ts: 1, kind: "ci_fix_started", pr: 481 }),
      ev({ ts: 2, kind: "merged" }),
    ],
    100,
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].pr, 481);
});

test("reduceRows: a later event with a new pr overwrites the earlier one", () => {
  const rows = reduceRows(
    [
      ev({ ts: 1, kind: "task_started", pr: 100 }),
      ev({ ts: 2, kind: "review_started", pr: 200 }),
    ],
    100,
  );
  assert.equal(rows[0].pr, 200);
});

test("reduceRows: carries repo forward on the extra-repo row", () => {
  const rows = reduceRows(
    [
      ev({ ts: 1, kind: "draft_pr", key: "ENG-1@acme/tf", pr: 5, repo: "acme/tf" }),
      ev({ ts: 2, kind: "review_started", key: "ENG-1@acme/tf" }),
    ],
    100,
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].repo, "acme/tf");
  assert.equal(rows[0].pr, 5);
  assert.equal(reduceRows([ev({ ts: 1, kind: "task_started" })], 100)[0].repo, undefined);
});

test("reduceRows: pr is undefined for a key that never carried one", () => {
  const rows = reduceRows([ev({ ts: 1, kind: "task_started" })], 100);
  assert.equal(rows[0].pr, undefined);
});

test("reduceRows: sorts newest activity first", () => {
  const rows = reduceRows(
    [ev({ key: "A", label: "A", ts: 1 }), ev({ key: "B", label: "B", ts: 5 })],
    100,
  );
  assert.deepEqual(rows.map((r) => r.key), ["B", "A"]);
});

test("reduceRows: terminal rows age out past keepMergedMs", () => {
  const rows = reduceRows([ev({ key: "A", label: "A", kind: "merged", ts: 10 })], 1000, {
    keepMergedMs: 100,
  });
  assert.equal(rows.length, 0);
});

test("reduceRows: non-terminal rows never age out", () => {
  const rows = reduceRows([ev({ key: "A", label: "A", kind: "task_started", ts: 10 })], 1_000_000, {
    keepMergedMs: 100,
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, "working");
});

test("reduceRows: a merged key with live manual work shows working (manual) instead of aging out", () => {
  const rows = reduceRows([ev({ key: "A", label: "A", kind: "merged", ts: 10 })], 1000, {
    keepMergedMs: 100,
    manualLiveKeys: new Set(["A"]),
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, "working (manual)");
  assert.equal(rows[0].terminal, false);
});

test("reduceRows: manual conversion applies inside the merged linger window too", () => {
  const rows = reduceRows([ev({ key: "A", label: "A", kind: "merged", ts: 10 })], 50, {
    keepMergedMs: 100,
    manualLiveKeys: new Set(["A"]),
  });
  assert.equal(rows[0].status, "working (manual)");
});

test("reduceRows: a merged row whose worktree cleanup holds for its ticket says so instead of working (manual)", () => {
  const rows = reduceRows([ev({ key: "A", label: "A", kind: "merged", ts: 10 })], 1000, {
    keepMergedMs: 100,
    manualLiveKeys: new Set(["A"]),
    heldMergedKeys: new Set(["A"]),
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, "merged, waiting on ticket");
  assert.equal(rows[0].terminal, false);
  assert.equal(rows[0].section, "merge");
});

test("reduceRows: a merged split slice held for its group says so instead of working (manual)", () => {
  const rows = reduceRows([ev({ key: "A", label: "A", kind: "merged", ts: 10 })], 1000, {
    keepMergedMs: 100,
    manualLiveKeys: new Set(["A"]),
    heldSliceKeys: new Set(["A"]),
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, "merged, waiting on slices");
  assert.equal(rows[0].terminal, false);
  assert.equal(rows[0].section, "merge");
});

test("reduceRows: a held slice stays on the board past the linger window even without a session", () => {
  const rows = reduceRows([ev({ key: "A", label: "A", kind: "merged", ts: 10 })], 1000, {
    keepMergedMs: 100,
    heldSliceKeys: new Set(["A"]),
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, "merged, waiting on slices");
});

test("reduceRows: held slice keys leave non-merged rows untouched", () => {
  const rows = reduceRows([ev({ key: "A", label: "A", kind: "task_started", ts: 10 })], 50, {
    heldSliceKeys: new Set(["A"]),
  });
  assert.equal(rows[0].status, "working");
});

test("reduceRows: manual live keys leave non-terminal rows untouched", () => {
  const rows = reduceRows([ev({ key: "A", label: "A", kind: "task_started", ts: 10 })], 50, {
    manualLiveKeys: new Set(["A"]),
  });
  assert.equal(rows[0].status, "working");
});

test("reduceRows: maxRows drops oldest terminal first", () => {
  const events = [
    ev({ key: "OLD-MERGED", label: "OLD-MERGED", kind: "merged", ts: 1 }),
    ev({ key: "OLD-WORK", label: "OLD-WORK", kind: "task_started", ts: 2 }),
    ev({ key: "NEW", label: "NEW", kind: "task_started", ts: 3 }),
  ];
  const rows = reduceRows(events, 3, { keepMergedMs: 1_000_000, maxRows: 2 });
  assert.deepEqual(rows.map((r) => r.key).sort(), ["NEW", "OLD-WORK"]);
});

const liveRow = (over: Partial<BoardRow>): BoardRow => ({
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

test("filterToLiveRows: non-terminal row kept only when its key is live", () => {
  const rows = [liveRow({ key: "ENG-1" }), liveRow({ key: "ENG-2" })];
  const kept = filterToLiveRows(rows, new Set(["ENG-1"]));
  assert.deepEqual(kept.map((r) => r.key), ["ENG-1"]);
});

test("filterToLiveRows: worktree-less row kept when its PR is still open", () => {
  const rows = [
    liveRow({ key: "ENG-2099", pr: 5828, section: "review", status: "draft pr" }),
    liveRow({ key: "ENG-7", section: "tasks" }),
  ];
  const kept = filterToLiveRows(rows, new Set(), new Set(["ENG-2099"]));
  assert.deepEqual(
    kept.map((r) => r.key),
    ["ENG-2099"],
    "an open PR is live work even with no worktree; a row in neither set is not",
  );
});

test("filterToLiveRows: a PR-less ticket row is hidden when its extra-repo PR row exists", () => {
  const rows = [
    liveRow({ key: "ENG-2906" }),
    liveRow({ key: "ENG-2906@acme/tf", pr: 357, repo: "acme/tf", section: "review" }),
  ];
  const kept = filterToLiveRows(rows, new Set(["ENG-2906"]), new Set(["ENG-2906@acme/tf"]));
  assert.deepEqual(kept.map((r) => r.key), ["ENG-2906@acme/tf"]);
});

test("filterToLiveRows: a ticket row with its own codebase PR stays beside the extra-repo row", () => {
  const rows = [
    liveRow({ key: "ENG-2906", pr: 12 }),
    liveRow({ key: "ENG-2906@acme/tf", pr: 357, repo: "acme/tf", section: "review" }),
  ];
  const kept = filterToLiveRows(rows, new Set(["ENG-2906"]), new Set(["ENG-2906@acme/tf"]));
  assert.deepEqual(kept.map((r) => r.key).sort(), ["ENG-2906", "ENG-2906@acme/tf"]);
});

test("filterToLiveRows: a PR-less ticket row stays when no extra-repo row shares its ticket", () => {
  const rows = [
    liveRow({ key: "ENG-2906" }),
    liveRow({ key: "ENG-3000@acme/tf", pr: 8, repo: "acme/tf", section: "review" }),
  ];
  const kept = filterToLiveRows(rows, new Set(["ENG-2906"]), new Set(["ENG-3000@acme/tf"]));
  assert.deepEqual(kept.map((r) => r.key).sort(), ["ENG-2906", "ENG-3000@acme/tf"]);
});

test("filterToLiveRows: a PR-less ticket row stays when its extra-repo row is itself filtered out", () => {
  const rows = [
    liveRow({ key: "ENG-2906" }),
    liveRow({ key: "ENG-2906@acme/tf", pr: 357, repo: "acme/tf", section: "review" }),
  ];
  const kept = filterToLiveRows(rows, new Set(["ENG-2906"]), new Set());
  assert.deepEqual(kept.map((r) => r.key), ["ENG-2906"]);
});

test("filterToLiveRows: a merged extra-repo row does not hide an in-progress ticket row", () => {
  const rows = [
    liveRow({ key: "ENG-2906" }),
    liveRow({ key: "ENG-2906@acme/tf", pr: 357, repo: "acme/tf", status: "merged", terminal: true, section: "merge" }),
  ];
  const kept = filterToLiveRows(rows, new Set(["ENG-2906"]), new Set());
  assert.deepEqual(kept.map((r) => r.key).sort(), ["ENG-2906", "ENG-2906@acme/tf"]);
});

test("filterToLiveRows: a flagged, held or parent ticket row is never folded away", () => {
  const repoRow = liveRow({ key: "ENG-2906@acme/tf", pr: 357, repo: "acme/tf", section: "review" });
  const open = new Set(["ENG-2906@acme/tf"]);
  const live = new Set(["ENG-2906"]);
  for (const over of [
    { flagged: true, flagReasons: ["needs input"] },
    { status: "needs decision" },
    { status: "review findings" },
    { status: AWAITING_SLICES_STATUS },
    { status: TRACKING_STATUS },
  ]) {
    const kept = filterToLiveRows([liveRow({ key: "ENG-2906", ...over }), repoRow], live, open);
    assert.deepEqual(kept.map((r) => r.key).sort(), ["ENG-2906", "ENG-2906@acme/tf"], JSON.stringify(over));
  }
});

test("filterToLiveRows: an empty open-PR cache leaves the worktree rule alone", () => {
  const rows = [liveRow({ key: "ENG-1" }), liveRow({ key: "ENG-2", pr: 42 })];
  const kept = filterToLiveRows(rows, new Set(["ENG-1"]), new Set());
  assert.deepEqual(kept.map((r) => r.key), ["ENG-1"]);
});

test("filterToLiveRows: terminal row kept even with no live worktree", () => {
  const merged: BoardRow = {
    key: "ENG-9",
    label: "ENG-9",
    status: "merged",
    terminal: true,
    section: "merge",
    ts: 0,
    startTs: 0,
    flagged: false,
    flagReasons: [],
  };
  assert.deepEqual(filterToLiveRows([merged], new Set()), [merged]);
});

test("reduceRows: maxRows of 0 returns empty and does not hang", () => {
  const rows = reduceRows(
    [ev({ key: "A", label: "A", ts: 1 }), ev({ key: "B", label: "B", ts: 2 })],
    100,
    { keepMergedMs: 1_000_000, maxRows: 0 },
  );
  assert.deepEqual(rows, []);
});

test("reduceRows sets startTs to the earliest event of the spell", () => {
  const rows = reduceRows(
    [
      { ts: 1000, kind: "task_started", key: "ENG-1", label: "ENG-1" },
      { ts: 5000, kind: "ci_fix_started", key: "ENG-1", label: "ENG-1" },
    ],
    9000,
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].startTs, 1000);
  assert.equal(rows[0].ts, 5000);
});

test("reduceRows resets startTs after a merged event", () => {
  const rows = reduceRows(
    [
      { ts: 1000, kind: "task_started", key: "ENG-1", label: "ENG-1" },
      { ts: 2000, kind: "merged", key: "ENG-1", label: "ENG-1" },
      { ts: 8000, kind: "task_started", key: "ENG-1", label: "ENG-1" },
    ],
    9000,
    { keepMergedMs: 0 },
  );
  assert.equal(rows[0].startTs, 8000);
  assert.equal(rows[0].terminal, false);
});

test("manual flag folds to flagged; a later unflag clears it", () => {
  const flag = reduceRows(
    [
      { ts: 1000, kind: "task_started", key: "ENG-1", label: "ENG-1" },
      { ts: 2000, kind: "flagged", key: "ENG-1", label: "ENG-1" },
    ],
    4000,
  );
  assert.equal(flag[0].flagged, true);
  const cleared = reduceRows(
    [
      { ts: 1000, kind: "task_started", key: "ENG-1", label: "ENG-1" },
      { ts: 2000, kind: "flagged", key: "ENG-1", label: "ENG-1" },
      { ts: 3000, kind: "unflagged", key: "ENG-1", label: "ENG-1" },
    ],
    4000,
  );
  assert.equal(cleared[0].flagged, false);
});

test("a status event after a manual flag does not clear it", () => {
  const rows = reduceRows(
    [
      { ts: 1000, kind: "task_started", key: "ENG-1", label: "ENG-1" },
      { ts: 2000, kind: "flagged", key: "ENG-1", label: "ENG-1" },
      { ts: 3000, kind: "ci_fix_started", key: "ENG-1", label: "ENG-1" },
    ],
    4000,
  );
  assert.equal(rows[0].flagged, true);
});

test("needs_input raises the flag and never changes status or duration", () => {
  const rows = reduceRows(
    [
      { ts: 1000, kind: "task_started", key: "ENG-1", label: "ENG-1" },
      { ts: 2000, kind: "needs_input", key: "ENG-1", label: "ENG-1" },
    ],
    5000,
  );
  assert.equal(rows[0].flagged, true);
  assert.equal(rows[0].status, "working");
  assert.equal(rows[0].startTs, 1000);
  assert.equal(rows[0].ts, 1000); // needs_input is not a status; last status ts stands
  assert.equal(isFlagged(rows[0]), true);
});

test("needs_input clears only on input or manual unflag, never on a status", () => {
  const clears = (clearer: YimbotEvent) =>
    reduceRows(
      [
        { ts: 1000, kind: "task_started", key: "ENG-1", label: "ENG-1" },
        { ts: 2000, kind: "needs_input", key: "ENG-1", label: "ENG-1" },
        clearer,
      ],
      5000,
    )[0].flagged;
  assert.equal(clears({ ts: 3000, kind: "input_received", key: "ENG-1", label: "ENG-1" }), false);
  assert.equal(clears({ ts: 3000, kind: "unflagged", key: "ENG-1", label: "ENG-1" }), false);
  assert.equal(clears({ ts: 3000, kind: "ci_fix_started", key: "ENG-1", label: "ENG-1" }), true);
  assert.equal(clears({ ts: 3000, kind: "conflict_fix_started", key: "ENG-1", label: "ENG-1" }), true);
});

test("a needs_input after a clear re-raises the flag", () => {
  const rows = reduceRows(
    [
      { ts: 1000, kind: "task_started", key: "ENG-1", label: "ENG-1" },
      { ts: 2000, kind: "needs_input", key: "ENG-1", label: "ENG-1" },
      { ts: 3000, kind: "input_received", key: "ENG-1", label: "ENG-1" },
      { ts: 4000, kind: "needs_input", key: "ENG-1", label: "ENG-1" },
    ],
    5000,
  );
  assert.equal(rows[0].flagged, true);
});

test("reduceRows collects flag reasons in raise order", () => {
  const rows = reduceRows(
    [
      { ts: 1000, kind: "task_started", key: "ENG-1", label: "ENG-1" },
      { ts: 2000, kind: "needs_input", key: "ENG-1", label: "ENG-1", reason: "input" },
      { ts: 3000, kind: "flagged", key: "ENG-1", label: "ENG-1", reason: "changes-requested" },
    ],
    5000,
  );
  assert.equal(rows[0].flagged, true);
  assert.deepEqual(rows[0].flagReasons, ["input", "changes-requested"]);
});

test("reduceRows defaults legacy reason-less raises by kind", () => {
  const rows = reduceRows(
    [
      { ts: 1000, kind: "task_started", key: "ENG-1", label: "ENG-1" },
      { ts: 2000, kind: "needs_input", key: "ENG-1", label: "ENG-1" },
      { ts: 3000, kind: "flagged", key: "ENG-1", label: "ENG-1" },
    ],
    5000,
  );
  assert.deepEqual(rows[0].flagReasons, ["input", "manual"]);
});

test("reduceRows does not repeat a reason raised twice", () => {
  const rows = reduceRows(
    [
      { ts: 1000, kind: "task_started", key: "ENG-1", label: "ENG-1" },
      { ts: 2000, kind: "flagged", key: "ENG-1", label: "ENG-1", reason: "decision" },
      { ts: 3000, kind: "flagged", key: "ENG-1", label: "ENG-1", reason: "decision" },
    ],
    5000,
  );
  assert.deepEqual(rows[0].flagReasons, ["decision"]);
});

test("reduceRows clears every reason on input_received or unflag", () => {
  for (const clearer of ["input_received", "unflagged"] as const) {
    const rows = reduceRows(
      [
        { ts: 1000, kind: "task_started", key: "ENG-1", label: "ENG-1" },
        { ts: 2000, kind: "needs_input", key: "ENG-1", label: "ENG-1", reason: "input" },
        { ts: 3000, kind: "flagged", key: "ENG-1", label: "ENG-1", reason: "decision" },
        { ts: 4000, kind: clearer, key: "ENG-1", label: "ENG-1" },
      ],
      5000,
    );
    assert.equal(rows[0].flagged, false, clearer);
    assert.deepEqual(rows[0].flagReasons, [], clearer);
  }
});

test("pinEventsLog sets an absolute EVENTS_LOG in the environment", () => {
  const dir = tempDir("yimbot-pin-");
  const prev = process.env.EVENTS_LOG;
  try {
    process.env.EVENTS_LOG = join(dir, "events.jsonl");
    const abs = pinEventsLog();
    assert.ok(abs.startsWith("/"));
    assert.equal(process.env.EVENTS_LOG, abs);
  } finally {
    if (prev === undefined) delete process.env.EVENTS_LOG;
    else process.env.EVENTS_LOG = prev;
  }
});

test("needs_decision then flagged folds to the status plus a raised flag", () => {
  const rows = reduceRows(
    [
      { ts: 1000, kind: "review_started", key: "ENG-1", label: "ENG-1" },
      { ts: 2000, kind: "needs_decision", key: "ENG-1", label: "ENG-1" },
      { ts: 2001, kind: "flagged", key: "ENG-1", label: "ENG-1" },
    ],
    5000,
  );
  assert.equal(rows[0].status, "needs decision");
  assert.equal(rows[0].terminal, false);
  assert.equal(rows[0].flagged, true);
});

test("flagged before needs_decision keeps the flag raised (order no longer matters)", () => {
  const rows = reduceRows(
    [
      { ts: 1000, kind: "review_started", key: "ENG-1", label: "ENG-1" },
      { ts: 2000, kind: "flagged", key: "ENG-1", label: "ENG-1" },
      { ts: 2001, kind: "needs_decision", key: "ENG-1", label: "ENG-1" },
    ],
    5000,
  );
  assert.equal(rows[0].status, "needs decision");
  assert.equal(rows[0].flagged, true);
});

test("review_findings then flagged folds to the status plus a raised flag", () => {
  const rows = reduceRows(
    [
      { ts: 1000, kind: "review_started", key: "ENG-1", label: "ENG-1" },
      { ts: 2000, kind: "review_findings", key: "ENG-1", label: "ENG-1" },
      { ts: 2001, kind: "flagged", key: "ENG-1", label: "ENG-1" },
    ],
    5000,
  );
  assert.equal(rows[0].status, "review findings");
  assert.equal(rows[0].flagged, true);
});

test("a clearing event after a hand-back drops the flag but keeps the status", () => {
  const rows = reduceRows(
    [
      { ts: 1000, kind: "review_started", key: "ENG-1", label: "ENG-1" },
      { ts: 2000, kind: "needs_decision", key: "ENG-1", label: "ENG-1" },
      { ts: 2001, kind: "flagged", key: "ENG-1", label: "ENG-1" },
      { ts: 3000, kind: "input_received", key: "ENG-1", label: "ENG-1" },
    ],
    5000,
  );
  assert.equal(rows[0].status, "needs decision");
  assert.equal(rows[0].flagged, false);
});

test("statusFor maps the two hand-back kinds", () => {
  assert.deepEqual(statusFor("needs_decision"), { status: "needs decision", terminal: false });
  assert.deepEqual(statusFor("review_findings"), { status: "review findings", terminal: false });
});

test("spike event kinds map to board statuses, and awaiting approval is not working", () => {
  assert.deepEqual(statusFor("spike_awaiting_approval"), { status: "awaiting approval", terminal: false });
  assert.deepEqual(statusFor("spike_closed"), { status: "spike closed", terminal: true });
  assert.equal(isWorkingStatus("awaiting approval"), false);
});

test("refine event kinds map to board statuses", () => {
  assert.deepEqual(statusFor("refine_started"), { status: "refining", terminal: false });
  assert.deepEqual(statusFor("refined"), { status: "refined", terminal: true });
});

test("sectionFor maps only the section kinds", () => {
  assert.equal(sectionFor("section_tasks"), "tasks");
  assert.equal(sectionFor("section_review"), "review");
  assert.equal(sectionFor("section_merge"), "merge");
  assert.equal(sectionFor("ready_to_merge"), undefined);
  assert.equal(sectionFor("totally_unknown"), undefined);
});

test("sectionKind is sectionFor's inverse", () => {
  assert.equal(sectionKind("tasks"), "section_tasks");
  assert.equal(sectionKind("review"), "section_review");
  assert.equal(sectionKind("merge"), "section_merge");
});

test("a section event carries no status, so it never becomes a row on its own", () => {
  assert.equal(statusFor("section_merge"), undefined);
  const ev: YimbotEvent = { ts: 1, kind: "section_merge", key: "ENG-9", label: "ENG-9" };
  assert.deepEqual(reduceRows([ev], 1000), []);
});

test("foldSections takes the newest section event per key", () => {
  const ev = (kind: YimbotEvent["kind"], key: string, ts: number): YimbotEvent => ({ ts, kind, key, label: key });
  const folded = foldSections([
    ev("section_merge", "ENG-1", 1),
    ev("section_review", "ENG-2", 2),
    ev("section_tasks", "ENG-1", 3),
    ev("ci_fix_started", "ENG-1", 4),
  ]);
  assert.equal(folded.get("ENG-1"), "tasks");
  assert.equal(folded.get("ENG-2"), "review");
  assert.equal(folded.get("ENG-3"), undefined);
});

test("a fresh task start clears the section a closed PR left behind", () => {
  const rows = reduceRows(
    [
      { ts: 1, kind: "section_review", key: "ENG-1", label: "ENG-1", pr: 6645 },
      { ts: 2, kind: "task_started", key: "ENG-1", label: "ENG-1" },
    ],
    1000,
  );
  assert.equal(rows[0].section, "tasks");
});

test("a task start that carries its PR keeps the row's section", () => {
  const folded = foldSections([
    { ts: 1, kind: "section_review", key: "ENG-1", label: "ENG-1", pr: 9 },
    { ts: 2, kind: "task_started", key: "ENG-1", label: "ENG-1", pr: 9, repo: "acme/x" },
  ]);
  assert.equal(folded.get("ENG-1"), "review");
});

test("emitSection reports review again after a fresh task start", () => {
  withTmpLog((path) => {
    emitSection({ kind: "section_review", key: "ENG-9", label: "ENG-9", pr: 12 });
    emitEvent({ kind: "task_started", key: "ENG-9", label: "ENG-9" });
    emitSection({ kind: "section_review", key: "ENG-9", label: "ENG-9", pr: 13 });
    assert.deepEqual(readEvents(path).map((e) => e.kind), ["section_review", "task_started", "section_review"]);
  });
});

test("reduceRows defaults a row with no section event to tasks", () => {
  const rows = reduceRows([{ ts: 1, kind: "ci_fix_started", key: "ENG-1", label: "ENG-1" }], 1000);
  assert.equal(rows[0].section, "tasks");
});

test("reduceRows keeps the folded section while the status moves on", () => {
  // The whole point: a labeled PR whose CI breaks stays in the merge section
  // and only its STATUS changes.
  const rows = reduceRows(
    [
      { ts: 1, kind: "section_merge", key: "ENG-1", label: "ENG-1" },
      { ts: 2, kind: "ready_to_merge", key: "ENG-1", label: "ENG-1" },
      { ts: 3, kind: "ci_fix_started", key: "ENG-1", label: "ENG-1" },
    ],
    1000,
  );
  assert.equal(rows[0].section, "merge");
  assert.equal(rows[0].status, "fixing CI");
});

test("reduceRows moves a row out of merge when the section event says so", () => {
  const rows = reduceRows(
    [
      { ts: 1, kind: "section_merge", key: "ENG-1", label: "ENG-1" },
      { ts: 2, kind: "ready_to_merge", key: "ENG-1", label: "ENG-1" },
      { ts: 3, kind: "section_tasks", key: "ENG-1", label: "ENG-1" },
    ],
    1000,
  );
  assert.equal(rows[0].section, "tasks");
  assert.equal(rows[0].status, "ready to merge");
});

test("reduceRows forces a merged row into the merge section", () => {
  const rows = reduceRows(
    [
      { ts: 1, kind: "section_tasks", key: "ENG-1", label: "ENG-1" },
      { ts: 2, kind: "merged", key: "ENG-1", label: "ENG-1" },
    ],
    1000,
  );
  assert.equal(rows[0].section, "merge");
});

test("reduceRows leaves a manual-live merged row in its folded section", () => {
  const rows = reduceRows(
    [
      { ts: 1, kind: "section_tasks", key: "ENG-1", label: "ENG-1" },
      { ts: 2, kind: "merged", key: "ENG-1", label: "ENG-1" },
    ],
    1000,
    { manualLiveKeys: new Set(["ENG-1"]) },
  );
  assert.equal(rows[0].section, "tasks");
  assert.equal(rows[0].status, "working (manual)");
});

test("a section event does not disturb the row's ts or duration", () => {
  const rows = reduceRows(
    [
      { ts: 100, kind: "task_started", key: "ENG-1", label: "ENG-1" },
      { ts: 900, kind: "section_merge", key: "ENG-1", label: "ENG-1" },
    ],
    1000,
  );
  assert.equal(rows[0].ts, 100);
  assert.equal(rows[0].startTs, 100);
});

test("emitSection appends the first section for a key", () => {
  withTmpLog((path) => {
    emitSection({ kind: "section_merge", key: "ENG-9", label: "ENG-9" });
    assert.deepEqual(readEvents(path).map((e) => e.kind), ["section_merge"]);
  });
});

test("emitSection skips a section that has not changed", () => {
  withTmpLog((path) => {
    emitSection({ kind: "section_merge", key: "ENG-9", label: "ENG-9" });
    emitSection({ kind: "section_merge", key: "ENG-9", label: "ENG-9" });
    assert.equal(readEvents(path).length, 1);
  });
});

test("emitSection re-reports an unchanged section when the PR title is new or changed, not when it repeats", () => {
  withTmpLog((path) => {
    emitSection({ kind: "section_review", key: "ENG-9", label: "ENG-9", pr: 4 });
    emitSection({ kind: "section_review", key: "ENG-9", label: "ENG-9", pr: 4, prTitle: "First" });
    emitSection({ kind: "section_review", key: "ENG-9", label: "ENG-9", pr: 4, prTitle: "First" });
    emitSection({ kind: "section_review", key: "ENG-9", label: "ENG-9", pr: 4, prTitle: "Renamed" });
    emitSection({ kind: "section_review", key: "ENG-9", label: "ENG-9", pr: 4 });
    assert.deepEqual(readEvents(path).map((e) => e.prTitle), [undefined, "First", "Renamed"]);
  });
});

test("emitSection appends when the section changes, ignoring interleaved statuses", () => {
  withTmpLog((path) => {
    emitSection({ kind: "section_merge", key: "ENG-9", label: "ENG-9" });
    emitStatus({ kind: "ci_fix_started", key: "ENG-9", label: "ENG-9" });
    emitSection({ kind: "section_merge", key: "ENG-9", label: "ENG-9" });
    emitSection({ kind: "section_tasks", key: "ENG-9", label: "ENG-9" });
    assert.deepEqual(readEvents(path).map((e) => e.kind), ["section_merge", "ci_fix_started", "section_tasks"]);
  });
});

test("emitSection tracks each key independently", () => {
  withTmpLog((path) => {
    emitSection({ kind: "section_merge", key: "A", label: "A" });
    emitSection({ kind: "section_merge", key: "B", label: "B" });
    assert.equal(readEvents(path).length, 2);
  });
});

test("emitStatus dedupes past a trailing section event", () => {
  // emitStatus used to read the key's newest event of ANY kind, so a section
  // (or flag) event landing after the status defeated the dedupe and the same
  // status re-appended every heartbeat.
  withTmpLog((path) => {
    emitStatus({ kind: "ci_fix_started", key: "ENG-1", label: "ENG-1" });
    emitSection({ kind: "section_merge", key: "ENG-1", label: "ENG-1" });
    emitStatus({ kind: "ci_fix_started", key: "ENG-1", label: "ENG-1" });
    assert.deepEqual(readEvents(path).map((e) => e.kind), ["ci_fix_started", "section_merge"]);
  });
});

test("emitStatus dedupes past a trailing flag event", () => {
  withTmpLog((path) => {
    emitStatus({ kind: "ci_fix_started", key: "ENG-1", label: "ENG-1" });
    emitFlagged({ key: "ENG-1", label: "ENG-1", reason: "stuck" });
    emitStatus({ kind: "ci_fix_started", key: "ENG-1", label: "ENG-1" });
    assert.deepEqual(readEvents(path).map((e) => e.kind), ["ci_fix_started", "flagged"]);
  });
});

test("reduceRows leaves a refined row in the tasks section", () => {
  // `refined` is terminal too, but a refined ticket has no PR and never entered
  // the queue: only a merge belongs in the merge pane.
  const rows = reduceRows(
    [
      { ts: 1, kind: "refine_started", key: "ENG-1", label: "ENG-1" },
      { ts: 2, kind: "refined", key: "ENG-1", label: "ENG-1" },
    ],
    1000,
  );
  assert.equal(rows[0].status, "refined");
  assert.equal(rows[0].section, "tasks");
});

test("emitEvent preserves a key's newest section event past the line cap", () => {
  // A queued PR's section event is older than its status lines, so the cap
  // trims it first; without preserving it the row drops into the tasks pane
  // until the next heartbeat re-reports it.
  withTmpLog((path) => {
    const prev = process.env.EVENTS_LOG_MAX_LINES;
    process.env.EVENTS_LOG_MAX_LINES = "3";
    try {
      emitSection({ kind: "section_merge", key: "ENG-1", label: "ENG-1" });
      for (let i = 0; i < 5; i++) emitEvent({ kind: "task_started", key: `OTHER-${i}`, label: `OTHER-${i}` });
      const kinds = readEvents(path).map((e) => e.kind);
      assert.equal(kinds[0], "section_merge");
      assert.equal(foldSections(readEvents(path)).get("ENG-1"), "merge");
    } finally {
      if (prev === undefined) delete process.env.EVENTS_LOG_MAX_LINES;
      else process.env.EVENTS_LOG_MAX_LINES = prev;
    }
  });
});

test("emitEvent keeps only the newest section per key past the cap", () => {
  withTmpLog((path) => {
    const prev = process.env.EVENTS_LOG_MAX_LINES;
    process.env.EVENTS_LOG_MAX_LINES = "2";
    try {
      emitSection({ kind: "section_merge", key: "ENG-1", label: "ENG-1" });
      emitSection({ kind: "section_tasks", key: "ENG-1", label: "ENG-1" });
      for (let i = 0; i < 4; i++) emitEvent({ kind: "task_started", key: `OTHER-${i}`, label: `OTHER-${i}` });
      assert.deepEqual(
        readEvents(path).filter((e) => e.key === "ENG-1").map((e) => e.kind),
        ["section_tasks"],
      );
    } finally {
      if (prev === undefined) delete process.env.EVENTS_LOG_MAX_LINES;
      else process.env.EVENTS_LOG_MAX_LINES = prev;
    }
  });
});

test("emitEvent does not re-preserve a section the kept window still holds", () => {
  withTmpLog((path) => {
    const prev = process.env.EVENTS_LOG_MAX_LINES;
    process.env.EVENTS_LOG_MAX_LINES = "3";
    try {
      emitSection({ kind: "section_merge", key: "ENG-1", label: "ENG-1" });
      emitEvent({ kind: "task_started", key: "A", label: "A" });
      emitSection({ kind: "section_tasks", key: "ENG-1", label: "ENG-1" });
      emitEvent({ kind: "task_started", key: "B", label: "B" });
      assert.deepEqual(
        readEvents(path).filter((e) => e.key === "ENG-1").map((e) => e.kind),
        ["section_tasks"],
      );
    } finally {
      if (prev === undefined) delete process.env.EVENTS_LOG_MAX_LINES;
      else process.env.EVENTS_LOG_MAX_LINES = prev;
    }
  });
});

test("emitQueuedToMerge records both the status and the move to the merge pane", () => {
  withTmpLog((path) => {
    emitQueuedToMerge({ key: "ENG-9", label: "ENG-9", pr: 12 });
    const rows = readEvents(path);
    assert.deepEqual(rows.map((e) => e.kind), ["ready_to_merge", "section_merge"]);
    assert.deepEqual(rows.map((e) => e.pr), [12, 12]);
  });
});

test("emitQueuedToMerge moves the row immediately, without waiting for a heartbeat", () => {
  withTmpLog((path) => {
    emitStatus({ kind: "draft_pr", key: "ENG-9", label: "ENG-9", pr: 12 });
    emitSection({ kind: "section_review", key: "ENG-9", label: "ENG-9", pr: 12 });
    emitQueuedToMerge({ key: "ENG-9", label: "ENG-9", pr: 12 });
    const [row] = reduceRows(readEvents(path), Date.now());
    assert.equal(row.section, "merge");
    assert.equal(row.status, "ready to merge");
  });
});

test("emitQueuedToMerge is idempotent, so a repeat keypress logs nothing", () => {
  withTmpLog((path) => {
    emitQueuedToMerge({ key: "ENG-9", label: "ENG-9", pr: 12 });
    emitQueuedToMerge({ key: "ENG-9", label: "ENG-9", pr: 12 });
    assert.equal(readEvents(path).length, 2);
  });
});

test("isHoldStatus covers the statuses a human is already waiting on", () => {
  assert.equal(isHoldStatus("needs decision"), true);
  assert.equal(isHoldStatus("review findings"), true);
  assert.equal(isHoldStatus("working"), false);
  assert.equal(isHoldStatus("ready to merge"), false);
  assert.equal(isHoldStatus(undefined), false);
});

test("qa kinds map to statuses; posted and failed are terminal", () => {
  assert.deepEqual(statusFor("qa_waiting"), { status: "qa: waiting on children", terminal: false });
  assert.deepEqual(statusFor("qa_awaiting_deploy"), { status: "qa: awaiting deploy", terminal: false });
  assert.deepEqual(statusFor("qa_started"), { status: "qa: in session", terminal: false });
  assert.deepEqual(statusFor("qa_posted"), { status: "qa posted", terminal: true });
  assert.deepEqual(statusFor("qa_failed"), { status: "qa failed", terminal: true });
});

test("isParentRow is true for the tracker and waiting-on-slices statuses only", () => {
  assert.equal(isParentRow({ status: TRACKING_STATUS }), true);
  assert.equal(isParentRow({ status: AWAITING_SLICES_STATUS }), true);
  assert.equal(isParentRow({ status: "needs decision" }), false);
  assert.equal(isParentRow({ status: "working" }), false);
});

test("foldStuck: session_stuck marks a key and session_resumed clears it", () => {
  const stuck = ev({ ts: 2, kind: "session_stuck", key: "ENG-1", label: "ENG-1", reason: "claude exited" });
  assert.equal(foldStuck([ev({ ts: 1, kind: "task_started", key: "ENG-1", label: "ENG-1" }), stuck]).get("ENG-1"), "claude exited");
  const resumed = ev({ ts: 3, kind: "session_resumed", key: "ENG-1", label: "ENG-1" });
  assert.equal(foldStuck([stuck, resumed]).has("ENG-1"), false);
});

test("foldStuck: input_received or a later status event clears it", () => {
  const stuck = ev({ ts: 2, kind: "session_stuck", key: "ENG-1", label: "ENG-1" });
  assert.equal(foldStuck([stuck]).get("ENG-1"), "session ended");
  assert.equal(foldStuck([stuck, ev({ ts: 3, kind: "input_received", key: "ENG-1", label: "ENG-1" })]).has("ENG-1"), false);
  assert.equal(foldStuck([stuck, ev({ ts: 3, kind: "draft_pr", key: "ENG-1", label: "ENG-1" })]).has("ENG-1"), false);
});

test("reduceRows: a stuck working row shows the stuck status and reason", () => {
  const rows = reduceRows(
    [
      ev({ ts: 1, kind: "task_started", key: "ENG-1", label: "ENG-1" }),
      ev({ ts: 2, kind: "session_stuck", key: "ENG-1", label: "ENG-1", reason: "no activity 45m" }),
    ],
    100,
  );
  assert.equal(rows[0].status, STUCK_STATUS);
  assert.equal(rows[0].stuckReason, "no activity 45m");
});

test("reduceRows: a terminal row is never shown as stuck", () => {
  const rows = reduceRows(
    [
      ev({ ts: 1, kind: "merged", key: "ENG-1", label: "ENG-1" }),
      ev({ ts: 2, kind: "session_stuck", key: "ENG-1", label: "ENG-1" }),
    ],
    100,
  );
  assert.equal(rows[0].status, "merged");
  assert.equal(rows[0].stuckReason, undefined);
});

test("reduceRows: a non-working status (draft pr) is not overridden by stuck", () => {
  const rows = reduceRows(
    [
      ev({ ts: 1, kind: "draft_pr", key: "ENG-1", label: "ENG-1" }),
      ev({ ts: 2, kind: "session_stuck", key: "ENG-1", label: "ENG-1" }),
    ],
    100,
  );
  assert.equal(rows[0].status, "draft pr");
});

test("isFixerStatus: true only for the statuses a fix session sets", () => {
  for (const kind of ["review_started", "ci_fix_started", "conflict_fix_started", "blocked_fix_started"]) {
    assert.equal(isFixerStatus(statusFor(kind)!.status), true, kind);
  }
  for (const kind of ["task_started", "ready_to_merge", "ci_failing", "fix_ended", "needs_decision"]) {
    assert.equal(isFixerStatus(statusFor(kind)!.status), false, kind);
  }
  assert.equal(isFixerStatus(undefined), false);
});

test("yieldsToVerdict: ready claims and a finished fix give way to a regressed verdict, live fixes do not", () => {
  assert.equal(yieldsToVerdict(statusFor("ready_to_merge")!.status), true);
  assert.equal(yieldsToVerdict(statusFor("fix_ended")!.status), true);
  assert.equal(yieldsToVerdict(statusFor("needs_approval")!.status), true);
  assert.equal(yieldsToVerdict(statusFor("changes_requested")!.status), true);
  assert.equal(yieldsToVerdict(statusFor("ci_fix_started")!.status), false);
  assert.equal(yieldsToVerdict(undefined), false);
});

test("fixStartKind maps each fix kind to the event its session starts with", () => {
  assert.equal(fixStartKind("fix"), "review_started");
  assert.equal(fixStartKind("ci"), "ci_fix_started");
  assert.equal(fixStartKind("conflict"), "conflict_fix_started");
  assert.equal(fixStartKind("blocked"), "blocked_fix_started");
});

test("statusFor maps the self-improvement kinds", () => {
  assert.deepEqual(statusFor("self_improve_started"), { status: "self-improving", terminal: false });
  assert.deepEqual(statusFor("self_improve_done"), { status: "self-improved", terminal: true });
});

test("master merge kinds carry no status and leave the fold alone", () => {
  assert.equal(statusFor("master_merged"), undefined);
  assert.equal(statusFor("master_review_findings"), undefined);
  const rows = reduceRows(
    [
      ev({ ts: 1, kind: "task_started", title: "auth guard" }),
      ev({ ts: 2, kind: "master_merged", key: "yimbot-pr:7", label: "yimbot PR #7" }),
      ev({ ts: 3, kind: "master_review_findings", key: "yimbot-pr:8", label: "yimbot PR #8" }),
    ],
    100,
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, "working");
});
