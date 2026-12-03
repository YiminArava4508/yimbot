// The heads the missing-checks nudge already closed and reopened (and flagged), persisted
// next to the events log so a daemon restart cannot nudge or flag the same head twice.
// reviewOnce drops entries for PRs no longer open, so the file prunes itself.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { eventsLogPath } from "./events.ts";

export type NudgedChecks = Map<number, { sha: string; flagged: boolean }>;

export function nudgedChecksFilePath(): string {
  return join(dirname(eventsLogPath()), "nudged-checks.json");
}

export function parseNudgedChecks(raw: string): NudgedChecks {
  const out: NudgedChecks = new Map();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return out;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return out;
  for (const [key, value] of Object.entries(parsed)) {
    const pr = Number(key);
    const entry = value as { sha?: unknown; flagged?: unknown } | null;
    if (!Number.isInteger(pr) || typeof entry?.sha !== "string" || typeof entry.flagged !== "boolean") continue;
    out.set(pr, { sha: entry.sha, flagged: entry.flagged });
  }
  return out;
}

export function loadNudgedChecks(): NudgedChecks {
  try {
    return parseNudgedChecks(readFileSync(nudgedChecksFilePath(), "utf8"));
  } catch {
    return new Map();
  }
}

export function saveNudgedChecks(entries: NudgedChecks): void {
  try {
    writeFileSync(nudgedChecksFilePath(), JSON.stringify(Object.fromEntries(entries)) + "\n");
  } catch {
    // Best-effort, like fix-timers.json: the in-memory entries still work.
  }
}
