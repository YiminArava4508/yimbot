import { test } from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { tempDir } from "./test-temp.ts";
import { loadNudgedChecks, nudgedChecksFilePath, parseNudgedChecks, saveNudgedChecks } from "./nudged-checks.ts";

function withTempEventsLog<T>(fn: (dir: string) => T): T {
  const prevEnv = process.env.EVENTS_LOG;
  try {
    const dir = tempDir("yimbot-nudged-checks-");
    process.env.EVENTS_LOG = join(dir, "events.jsonl");
    return fn(dir);
  } finally {
    if (prevEnv === undefined) delete process.env.EVENTS_LOG;
    else process.env.EVENTS_LOG = prevEnv;
  }
}

test("nudgedChecksFilePath sits next to the events log", () => {
  withTempEventsLog((dir) => {
    assert.equal(dirname(nudgedChecksFilePath()), dir);
    assert.equal(nudgedChecksFilePath(), join(dir, "nudged-checks.json"));
  });
});

test("parseNudgedChecks tolerates junk and keeps only well-formed entries", () => {
  assert.deepEqual(parseNudgedChecks("not json"), new Map());
  assert.deepEqual(parseNudgedChecks("[1]"), new Map());
  assert.deepEqual(
    parseNudgedChecks('{"4706":{"sha":"abc","flagged":true},"x":{"sha":"abc","flagged":false},"5":{"sha":1,"flagged":true},"6":null}'),
    new Map([[4706, { sha: "abc", flagged: true }]]),
  );
});

test("saveNudgedChecks then loadNudgedChecks round-trips, and a missing file loads empty", () => {
  withTempEventsLog(() => {
    assert.deepEqual(loadNudgedChecks(), new Map());
    const entries = new Map([[4706, { sha: "abc", flagged: false }]]);
    saveNudgedChecks(entries);
    assert.deepEqual(loadNudgedChecks(), entries);
  });
});
