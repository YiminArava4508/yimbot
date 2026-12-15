// src/owner-confirm-state.ts
// Per-PR state for the owner confirmation step (PR number -> ping sha, nudge
// time, classified comments, fix head, walk/reap timers), persisted next to
// the events log so a restart does not re-ping or re-remind.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { eventsLogPath } from "./events.ts";

export type OwnerEntry = {
  identifier: string;
  pingSha: string | null;
  lastNudgeAt: number;
  classified: string[];
  pendingChanges: string[];
  fixHead: string | null;
  liveSince: { sha: string; at: number } | null;
  reap: { retries: number; nextAt: number; head: string } | null;
  confirmDone: boolean;
  // Open when the step first ran: never pinged and never gated.
  exempt?: boolean;
  // The owner's approving reply was read; only the confirm steps remain.
  approved?: boolean;
  // Consecutive ticks the PR was missing from the open list.
  missedTicks?: number;
};

export type OwnerConfirmState = Record<string, OwnerEntry>;

export function ownerConfirmStatePath(): string {
  return join(dirname(eventsLogPath()), "owner-confirm.json");
}

// Whether the daemon runs the step, written at startup so sessions gate their
// PRs the same way the daemon does.
export function ownerConfirmStatusPath(): string {
  return join(dirname(eventsLogPath()), "owner-confirm");
}

export function writeOwnerConfirmStatus(on: boolean): void {
  try {
    writeFileSync(ownerConfirmStatusPath(), on ? "on\n" : "off\n");
  } catch {
    // Best-effort, like the mode file: a missing file reads as off.
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === "string");
}

function isStringOrNull(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function parseLiveSince(value: unknown): OwnerEntry["liveSince"] | undefined {
  if (value === null) return null;
  if (!isRecord(value)) return undefined;
  if (typeof value.sha !== "string" || !isNumber(value.at)) return undefined;
  return { sha: value.sha, at: value.at };
}

function parseReap(value: unknown): OwnerEntry["reap"] | undefined {
  if (value === null) return null;
  if (!isRecord(value)) return undefined;
  if (!isNumber(value.retries) || !isNumber(value.nextAt) || typeof value.head !== "string") return undefined;
  return { retries: value.retries, nextAt: value.nextAt, head: value.head };
}

function parseEntry(value: unknown): OwnerEntry | null {
  if (!isRecord(value)) return null;
  if (typeof value.identifier !== "string") return null;
  if (!isStringOrNull(value.pingSha) || !isStringOrNull(value.fixHead)) return null;
  if (!isNumber(value.lastNudgeAt)) return null;
  if (!isStringArray(value.classified) || !isStringArray(value.pendingChanges)) return null;
  if (typeof value.confirmDone !== "boolean") return null;
  if (value.exempt !== undefined && typeof value.exempt !== "boolean") return null;
  if (value.approved !== undefined && typeof value.approved !== "boolean") return null;
  if (value.missedTicks !== undefined && !isNumber(value.missedTicks)) return null;
  const liveSince = parseLiveSince(value.liveSince);
  const reap = parseReap(value.reap);
  if (liveSince === undefined || reap === undefined) return null;
  const entry: OwnerEntry = {
    identifier: value.identifier,
    pingSha: value.pingSha,
    lastNudgeAt: value.lastNudgeAt,
    classified: value.classified,
    pendingChanges: value.pendingChanges,
    fixHead: value.fixHead,
    liveSince,
    reap,
    confirmDone: value.confirmDone,
  };
  if (value.exempt !== undefined) entry.exempt = value.exempt;
  if (value.approved !== undefined) entry.approved = value.approved;
  if (value.missedTicks !== undefined) entry.missedTicks = value.missedTicks;
  return entry;
}

export function parseOwnerConfirmState(raw: string): OwnerConfirmState {
  const out: OwnerConfirmState = {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return out;
  }
  if (!isRecord(parsed)) return out;
  for (const [key, value] of Object.entries(parsed)) {
    const entry = parseEntry(value);
    if (entry) out[key] = entry;
  }
  return out;
}

export function loadOwnerConfirmState(): OwnerConfirmState {
  try {
    return parseOwnerConfirmState(readFileSync(ownerConfirmStatePath(), "utf8"));
  } catch {
    return {};
  }
}

export function saveOwnerConfirmState(state: OwnerConfirmState): void {
  try {
    writeFileSync(ownerConfirmStatePath(), JSON.stringify(state) + "\n");
  } catch {
    // Best-effort, like master-merge.json: a lost write means one re-ping.
  }
}
