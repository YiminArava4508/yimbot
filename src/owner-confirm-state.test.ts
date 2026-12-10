import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tempDir } from "./test-temp.ts";
import {
  loadOwnerConfirmState,
  ownerConfirmStatePath,
  ownerConfirmStatusPath,
  parseOwnerConfirmState,
  saveOwnerConfirmState,
  writeOwnerConfirmStatus,
  type OwnerEntry,
} from "./owner-confirm-state.ts";

function withTempEventsLog<T>(fn: (dir: string) => T): T {
  const prevEnv = process.env.EVENTS_LOG;
  try {
    const dir = tempDir("yimbot-owner-confirm-");
    process.env.EVENTS_LOG = join(dir, "events.jsonl");
    return fn(dir);
  } finally {
    if (prevEnv === undefined) delete process.env.EVENTS_LOG;
    else process.env.EVENTS_LOG = prevEnv;
  }
}

const full: OwnerEntry = {
  identifier: "ENG-1",
  pingSha: "abc",
  lastNudgeAt: 1000,
  classified: ["c1", "c2"],
  pendingChanges: ["c3"],
  fixHead: "def",
  liveSince: { sha: "abc", at: 2000 },
  reap: { retries: 2, nextAt: 3000, head: "abc" },
  confirmDone: false,
};

test("save then load round-trips a full entry next to the events log", () => {
  withTempEventsLog((dir) => {
    assert.equal(ownerConfirmStatePath(), join(dir, "owner-confirm.json"));
    assert.equal(dirname(ownerConfirmStatePath()), dir);
    const state = { "7": full, "8": { ...full, pingSha: null, fixHead: null, liveSince: null, reap: null, confirmDone: true } };
    saveOwnerConfirmState(state);
    assert.deepEqual(loadOwnerConfirmState(), state);
  });
});

test("load returns {} when the file is missing", () => {
  withTempEventsLog(() => {
    assert.deepEqual(loadOwnerConfirmState(), {});
  });
});

test("malformed JSON, empty and arrays give {}", () => {
  assert.deepEqual(parseOwnerConfirmState(""), {});
  assert.deepEqual(parseOwnerConfirmState("nope"), {});
  assert.deepEqual(parseOwnerConfirmState("[]"), {});
});

test("an entry with a wrong field type is dropped and valid siblings survive", () => {
  const bad = (patch: Record<string, unknown>) => ({ ...full, ...patch });
  const raw = JSON.stringify({
    "1": full,
    "2": bad({ lastNudgeAt: "1" }),
    "3": bad({ classified: [1] }),
    "4": bad({ pendingChanges: "x" }),
    "5": bad({ liveSince: { sha: "a" } }),
    "6": bad({ reap: { retries: "1", nextAt: 1, head: "h" } }),
    "7": bad({ confirmDone: "no" }),
    "8": bad({ identifier: 5 }),
    "9": bad({ pingSha: 5 }),
    "10": bad({ fixHead: 5 }),
    "11": null,
    "12": bad({ exempt: "yes" }),
  });
  assert.deepEqual(parseOwnerConfirmState(raw), { "1": full });
});

test("an exempt entry round-trips, and a missing exempt stays absent", () => {
  withTempEventsLog(() => {
    const state = { "7": { ...full, exempt: true }, "8": full };
    saveOwnerConfirmState(state);
    const loaded = loadOwnerConfirmState();
    assert.deepEqual(loaded, state);
    assert.equal("exempt" in loaded["8"], false);
  });
});

test("the status file next to the events log says on or off", () => {
  withTempEventsLog((dir) => {
    assert.equal(ownerConfirmStatusPath(), join(dir, "owner-confirm"));
    writeOwnerConfirmStatus(true);
    assert.equal(readFileSync(ownerConfirmStatusPath(), "utf8"), "on\n");
    writeOwnerConfirmStatus(false);
    assert.equal(readFileSync(ownerConfirmStatusPath(), "utf8"), "off\n");
  });
});
