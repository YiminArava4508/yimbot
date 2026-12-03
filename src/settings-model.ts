import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { describeLabelFilter, parseLabelFilter } from "./labels.ts";
import { AGENTS, agentOr, type Agent } from "./agent.ts";
import { isOn, type MasterAccess } from "./master.ts";

// The full set of settings the daemon reads from the environment. The wizard
// collects these; the daemon reads them back via envOr() at startup.
export type YimbotConfig = {
  apiKey: string;
  teamName: string;
  deployStateName: string;
  reviewStateName: string;
  todoStateName: string;
  heartbeatIntervalMinutes: number;
  codebasePath: string;
  planModel: string;
  implModel: string;
  autoClaim: boolean;
  riskLabels: string[];
  maxInProgress: number;
  claimsPerHeartbeat: number;
  autoCleanup: boolean;
  autoContinue: boolean;
  maxContinuations: number;
  acJudgeModel: string;
  labelFilter: string;
  // Inclusive claim-step estimate ceiling, "" for no cap.
  maxEstimate: string;
  autoRefine: boolean;
  refineUsers: string;
  refineLabelFilter: string;
  maxRefining: number;
  splitTickets: boolean;
  autoSelfImprove: boolean;
  autoSelfImproveDeadCodeScan: boolean;
  selfImproveHour: number;
  agent: Agent;
  yimbotMaster: boolean;
  autoMasterMerge: boolean;
  masterMergeAuthors: string;
};

// Where the daemon's --env-file points (relative to the project root, which is
// pnpm's cwd for `pnpm start` / `pnpm onboard`).
export const envPath = join(process.cwd(), ".env");

// True once the one required setting is present. LINEAR_API_KEY is the only
// hard requirement; everything else has a default, so its absence is what marks
// a fresh, never-configured install that should be walked through setup.
export function isConfigured(env: NodeJS.ProcessEnv): boolean {
  return Boolean(env.LINEAR_API_KEY?.trim());
}

// Expand a leading ~ to the home directory. The daemon does no tilde expansion,
// so paths must be absolute in .env; the wizard expands before writing.
export function expandTilde(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return join(homedir(), path.slice(2));
  return path;
}

// Whether a path is an existing git repository — the CODEBASE_PATH invariant the
// daemon enforces at startup, checked here so the wizard catches it up front.
export function isGitRepo(path: string): boolean {
  const dir = expandTilde(path);
  if (!existsSync(dir)) return false;
  try {
    execFileSync("git", ["-C", dir, "rev-parse", "--git-dir"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

// The config as an ordered KEY→value map. Single source of truth for both the
// .env file text and the in-process env applied on an auto-run first launch.
export function configToEnvRecord(c: YimbotConfig): Record<string, string> {
  return {
    LINEAR_API_KEY: c.apiKey,
    LINEAR_TEAM_NAME: c.teamName,
    DEPLOY_STATE_NAME: c.deployStateName,
    REVIEW_STATE_NAME: c.reviewStateName,
    HEARTBEAT_INTERVAL_MINUTES: String(c.heartbeatIntervalMinutes),
    CODEBASE_PATH: c.codebasePath,
    PLAN_MODEL: c.planModel,
    IMPL_MODEL: c.implModel,
    AUTO_CLAIM: String(c.autoClaim),
    TODO_STATE_NAME: c.todoStateName,
    RISK_LABELS: c.riskLabels.join(","),
    MAX_IN_PROGRESS: String(c.maxInProgress),
    CLAIMS_PER_HEARTBEAT: String(c.claimsPerHeartbeat),
    LABEL_FILTER: c.labelFilter,
    MAX_ESTIMATE: c.maxEstimate,
    AUTO_CLEANUP: String(c.autoCleanup),
    AUTO_CONTINUE: String(c.autoContinue),
    MAX_CONTINUATIONS: String(c.maxContinuations),
    AC_JUDGE_MODEL: c.acJudgeModel,
    AUTO_REFINE: String(c.autoRefine),
    REFINE_USERS: c.refineUsers,
    REFINE_LABEL_FILTER: c.refineLabelFilter,
    MAX_REFINING: String(c.maxRefining),
    SPLIT_TICKETS: String(c.splitTickets),
    AUTO_SELF_IMPROVE: String(c.autoSelfImprove),
    AUTO_SELF_IMPROVE_DEAD_CODE_SCAN: String(c.autoSelfImproveDeadCodeScan),
    SELF_IMPROVE_HOUR: String(c.selfImproveHour),
    AGENT: c.agent,
    YIMBOT_MASTER: String(c.yimbotMaster),
    AUTO_MASTER_MERGE: String(c.autoMasterMerge),
    MASTER_MERGE_AUTHORS: c.masterMergeAuthors,
  };
}

// The generated keys this file's generated sections own. Anything else found in an
// existing .env is a hand-edited setting (BLOCKED_LABEL, TUI_*, ...) that a
// regenerated file must not drop.
const OWNED_ENV_KEYS = new Set([
  "LINEAR_API_KEY",
  "LINEAR_TEAM_NAME",
  "DEPLOY_STATE_NAME",
  "REVIEW_STATE_NAME",
  "HEARTBEAT_INTERVAL_MINUTES",
  "CODEBASE_PATH",
  "PLAN_MODEL",
  "IMPL_MODEL",
  "AUTO_CLAIM",
  "TODO_STATE_NAME",
  "RISK_LABELS",
  "MAX_IN_PROGRESS",
  "CLAIMS_PER_HEARTBEAT",
  "LABEL_FILTER",
  "MAX_ESTIMATE",
  "AUTO_CLEANUP",
  "AUTO_CONTINUE",
  "MAX_CONTINUATIONS",
  "AC_JUDGE_MODEL",
  "AUTO_REFINE",
  "REFINE_USERS",
  "REFINE_LABEL_FILTER",
  "MAX_REFINING",
  "SPLIT_TICKETS",
  "AUTO_SELF_IMPROVE",
  "AUTO_SELF_IMPROVE_DEAD_CODE_SCAN",
  "SELF_IMPROVE_HOUR",
  "AGENT",
  "YIMBOT_MASTER",
  "AUTO_MASTER_MERGE",
  "MASTER_MERGE_AUTHORS",
]);

// The KEY=value lines of an existing .env that this file's generated sections
// do not own, so a regenerated file can carry them forward instead of losing
// them. Comments and blank lines are not preserved; only settings matter.
export function extractPassthroughLines(existing: string): string[] {
  return existing.split("\n").filter((line) => {
    const key = line.trim().match(/^([A-Za-z_][A-Za-z0-9_]*)=/)?.[1];
    return key !== undefined && !OWNED_ENV_KEYS.has(key);
  });
}

// Render .env with section comments, grouped the same way as .env.example.
// passthroughLines carries forward settings the generated sections above
// don't own, so a save never drops a hand-edited value.
export function serializeEnvFile(c: YimbotConfig, passthroughLines: string[] = []): string {
  const r = configToEnvRecord(c);
  const lines = [
    "# yimbot configuration — generated by `pnpm onboard`. Re-run it to change these.",
    "",
    `LINEAR_API_KEY=${r.LINEAR_API_KEY}`,
    `LINEAR_TEAM_NAME=${r.LINEAR_TEAM_NAME}`,
    `DEPLOY_STATE_NAME=${r.DEPLOY_STATE_NAME}`,
    `REVIEW_STATE_NAME=${r.REVIEW_STATE_NAME}`,
    `HEARTBEAT_INTERVAL_MINUTES=${r.HEARTBEAT_INTERVAL_MINUTES}`,
    `CODEBASE_PATH=${r.CODEBASE_PATH}`,
    "",
    "# --- Coding agent (claude or codex) ---",
    `AGENT=${r.AGENT}`,
    "",
    "# --- Session models (model alias or id for the agent) ---",
    `PLAN_MODEL=${r.PLAN_MODEL}`,
    `IMPL_MODEL=${r.IMPL_MODEL}`,
    "",
    "# --- Autonomous claim step ---",
    `AUTO_CLAIM=${r.AUTO_CLAIM}`,
    `TODO_STATE_NAME=${r.TODO_STATE_NAME}`,
    `RISK_LABELS=${r.RISK_LABELS}`,
    `MAX_IN_PROGRESS=${r.MAX_IN_PROGRESS}`,
    `CLAIMS_PER_HEARTBEAT=${r.CLAIMS_PER_HEARTBEAT}`,
    `LABEL_FILTER=${r.LABEL_FILTER}`,
    `MAX_ESTIMATE=${r.MAX_ESTIMATE}`,
    "",
    "# --- Cleanup step ---",
    `AUTO_CLEANUP=${r.AUTO_CLEANUP}`,
    "",
    "# --- Advance step ---",
    `AUTO_CONTINUE=${r.AUTO_CONTINUE}`,
    `MAX_CONTINUATIONS=${r.MAX_CONTINUATIONS}`,
    `AC_JUDGE_MODEL=${r.AC_JUDGE_MODEL}`,
    "",
    "# --- Refine step ---",
    `AUTO_REFINE=${r.AUTO_REFINE}`,
    `REFINE_USERS=${r.REFINE_USERS}`,
    `REFINE_LABEL_FILTER=${r.REFINE_LABEL_FILTER}`,
    `MAX_REFINING=${r.MAX_REFINING}`,
    `SPLIT_TICKETS=${r.SPLIT_TICKETS}`,
    "",
    "# --- Self-improvement ---",
    `AUTO_SELF_IMPROVE=${r.AUTO_SELF_IMPROVE}`,
    `AUTO_SELF_IMPROVE_DEAD_CODE_SCAN=${r.AUTO_SELF_IMPROVE_DEAD_CODE_SCAN}`,
    `SELF_IMPROVE_HOUR=${r.SELF_IMPROVE_HOUR}`,
    "",
    "# --- Master mode ---",
    `YIMBOT_MASTER=${r.YIMBOT_MASTER}`,
    `AUTO_MASTER_MERGE=${r.AUTO_MASTER_MERGE}`,
    `MASTER_MERGE_AUTHORS=${r.MASTER_MERGE_AUTHORS}`,
  ];
  if (passthroughLines.length > 0) {
    lines.push("", "# --- Hand-edited settings this file's writer doesn't manage (preserved) ---", ...passthroughLines);
  }
  lines.push("");
  return lines.join("\n");
}

// Write .env, backing up any existing file to .env.bak first. Mode 0600 because
// it holds the Linear API key.
export function writeEnvFile(contents: string, path: string = envPath): void {
  // rename keeps the old mode, and a hand-made .env is often 0644.
  if (existsSync(path)) {
    renameSync(path, `${path}.bak`);
    chmodSync(`${path}.bak`, 0o600);
  }
  writeFileSync(path, contents, { mode: 0o600 });
}

// The off-values a boolean setting recognizes. Shared so the wizard, the daemon
// and the settings panel cannot disagree about what "off" means.
export function isOff(value: string): boolean {
  return ["false", "off", "no", "0"].includes(value.trim().toLowerCase());
}

export function isPositiveInt(raw: string): boolean {
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1;
}

export function isPositiveNumber(raw: string): boolean {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0;
}

export function parseCommaList(raw: string): string[] {
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

// Read the config the daemon would run with, defaults and legacy names included.
// The inverse of configToEnvRecord, and the single source of truth for defaults:
// the wizard reads it for its initial values and the settings panel for its rows.
export function configFromEnv(env: NodeJS.ProcessEnv): YimbotConfig {
  const or = (name: string, fallback: string): string => {
    const v = env[name]?.trim();
    return v ? v : fallback;
  };
  return {
    apiKey: or("LINEAR_API_KEY", ""),
    teamName: or("LINEAR_TEAM_NAME", "Engineering"),
    deployStateName: or("DEPLOY_STATE_NAME", or("TRIGGER_STATE_NAME", "In Progress")),
    reviewStateName: or("REVIEW_STATE_NAME", "In Review"),
    todoStateName: or("TODO_STATE_NAME", "Todo"),
    heartbeatIntervalMinutes: Number(or("HEARTBEAT_INTERVAL_MINUTES", or("POLL_INTERVAL_MINUTES", "3"))),
    codebasePath: or("CODEBASE_PATH", ""),
    planModel: or("PLAN_MODEL", "opus"),
    implModel: or("IMPL_MODEL", "sonnet"),
    autoClaim: !isOff(or("AUTO_CLAIM", or("AUTO_PICK", "true"))),
    riskLabels: parseCommaList(or("RISK_LABELS", "migration,infra,security,breaking")),
    maxInProgress: Number(or("MAX_IN_PROGRESS", "3")),
    claimsPerHeartbeat: Number(or("CLAIMS_PER_HEARTBEAT", "1")),
    autoCleanup: !isOff(or("AUTO_CLEANUP", "true")),
    autoContinue: !isOff(or("AUTO_CONTINUE", "true")),
    maxContinuations: Number(or("MAX_CONTINUATIONS", "5")),
    acJudgeModel: or("AC_JUDGE_MODEL", ""),
    labelFilter: or("LABEL_FILTER", ""),
    maxEstimate: or("MAX_ESTIMATE", ""),
    autoRefine: !isOff(or("AUTO_REFINE", "true")),
    refineUsers: or("REFINE_USERS", ""),
    refineLabelFilter: or("REFINE_LABEL_FILTER", ""),
    maxRefining: Number(or("MAX_REFINING", "1")),
    splitTickets: !isOff(or("SPLIT_TICKETS", "false")),
    autoSelfImprove: !isOff(or("AUTO_SELF_IMPROVE", "false")),
    autoSelfImproveDeadCodeScan: !isOff(or("AUTO_SELF_IMPROVE_DEAD_CODE_SCAN", "true")),
    selfImproveHour: Number(or("SELF_IMPROVE_HOUR", "0")),
    agent: agentOr(or("AGENT", "claude")),
    yimbotMaster: isOn(or("YIMBOT_MASTER", "false")),
    autoMasterMerge: isOn(or("AUTO_MASTER_MERGE", "false")),
    masterMergeAuthors: or("MASTER_MERGE_AUTHORS", ""),
  };
}

export type EditorKind =
  | "text"
  | "secret"
  | "number"
  | "toggle"
  | "choice"
  | "list"
  | "pickTeam"
  | "pickState"
  | "labelFilter"
  | "readonly";

export const SETTING_CATEGORIES = ["Linear", "Claim", "Refine", "Advance", "Models", "System", "Master"] as const;
export type SettingCategory = (typeof SETTING_CATEGORIES)[number];

export type SettingRow = {
  envKey: string;
  label: string;
  editor: EditorKind;
  category: SettingCategory;
  help: string;
  value: string;
  display: string;
};

function maskKey(key: string): string {
  if (!key) return "(not set)";
  if (key.length < 14) return "*".repeat(8);
  const head = key.slice(0, 4);
  return `${head}${"*".repeat(6)}${key.slice(-4)}`;
}

type RowSpec = Pick<SettingRow, "envKey" | "label" | "editor" | "category" | "help">;

const ROW_SPECS: RowSpec[] = [
  { envKey: "LINEAR_API_KEY", label: "linear api key", editor: "secret", category: "Linear", help: "Personal API key yimbot uses to read and move tickets." },
  { envKey: "ASSIGNEE", label: "assignee", editor: "readonly", category: "Linear", help: "The Linear user behind the API key. Tickets assigned to them are yimbot's." },
  { envKey: "LINEAR_TEAM_NAME", label: "team", editor: "pickTeam", category: "Linear", help: "Linear team yimbot watches. Changing it resets which states you can pick." },
  { envKey: "DEPLOY_STATE_NAME", label: "deploy state", editor: "pickState", category: "Linear", help: "State a ticket sits in while a session works on it." },
  { envKey: "TODO_STATE_NAME", label: "todo state", editor: "pickState", category: "Linear", help: "State auto-claim pulls tickets from." },
  { envKey: "REVIEW_STATE_NAME", label: "review state", editor: "pickState", category: "Linear", help: "State a ticket moves to once its PR is open." },
  { envKey: "LABEL_FILTER", label: "tickets", editor: "labelFilter", category: "Claim", help: "Which tickets auto-claim may take: all, only a label, or all except a label." },
  { envKey: "MAX_ESTIMATE", label: "max estimate", editor: "number", category: "Claim", help: "Skip tickets estimated above this. Empty means no cap." },
  { envKey: "MAX_IN_PROGRESS", label: "wip cap", editor: "number", category: "Claim", help: "Most tickets yimbot works at once." },
  { envKey: "CLAIMS_PER_HEARTBEAT", label: "claims per beat", editor: "number", category: "Claim", help: "Most tickets auto-claim takes in one heartbeat. The wip cap still applies." },
  { envKey: "AUTO_CLAIM", label: "auto-claim", editor: "toggle", category: "Claim", help: "Pick up Todo tickets on each heartbeat without being asked." },
  { envKey: "RISK_LABELS", label: "risk labels", editor: "list", category: "Claim", help: "Comma-separated labels that make a ticket wait for a human." },
  { envKey: "AUTO_REFINE", label: "auto-refine", editor: "toggle", category: "Refine", help: "Size unestimated tickets and split large ones on their own." },
  { envKey: "REFINE_USERS", label: "refine users", editor: "text", category: "Refine", help: "Comma-separated users whose tickets get refined. Empty uses the API key's user." },
  { envKey: "REFINE_LABEL_FILTER", label: "refine tickets", editor: "labelFilter", category: "Refine", help: "Label filter for refinement. Empty inherits the claim filter." },
  { envKey: "MAX_REFINING", label: "refine cap", editor: "number", category: "Refine", help: "Most tickets refined at once." },
  { envKey: "SPLIT_TICKETS", label: "split tickets", editor: "toggle", category: "Refine", help: "Off: one PR per ticket, so a preview covers the whole feature. On: refine decomposes big tickets and pickup splits PRs over 500 LOC." },
  { envKey: "AUTO_CONTINUE", label: "auto-continue", editor: "toggle", category: "Advance", help: "Nudge a session forward when it stops before its acceptance criteria pass." },
  { envKey: "MAX_CONTINUATIONS", label: "max continuations", editor: "number", category: "Advance", help: "Nudges per ticket before yimbot gives up and flags it." },
  { envKey: "AC_JUDGE_MODEL", label: "judge model", editor: "text", category: "Advance", help: "Model that judges acceptance criteria. Empty uses the agent's default." },
  { envKey: "AUTO_CLEANUP", label: "auto-cleanup", editor: "toggle", category: "Advance", help: "Remove worktrees and sessions once a ticket is merged." },
  { envKey: "AGENT", label: "agent", editor: "choice", category: "Models", help: "Coding agent CLI yimbot runs: claude or codex. Set the model rows below to names that agent accepts." },
  { envKey: "PLAN_MODEL", label: "plan model", editor: "text", category: "Models", help: "Model alias or id for planning sessions." },
  { envKey: "IMPL_MODEL", label: "impl model", editor: "text", category: "Models", help: "Model alias or id for implementation sessions." },
  { envKey: "HEARTBEAT_INTERVAL_MINUTES", label: "heartbeat minutes", editor: "number", category: "System", help: "Minutes between daemon passes over the board." },
  { envKey: "AUTO_SELF_IMPROVE", label: "self-improve", editor: "toggle", category: "System", help: "Run nightly self-improvement jobs that open draft PRs on yimbot itself. Off by default." },
  { envKey: "AUTO_SELF_IMPROVE_DEAD_CODE_SCAN", label: "dead code scan", editor: "toggle", category: "System", help: "Self-improvement job that removes provably dead code. Needs self-improve on." },
  { envKey: "SELF_IMPROVE_HOUR", label: "self-improve hour", editor: "number", category: "System", help: "Local hour (0 to 23) at or after which the day's jobs may start." },
  { envKey: "CODEBASE_PATH", label: "codebase path", editor: "text", category: "System", help: "Git repo that worktrees are cut from. Must exist." },
  { envKey: "YIMBOT_MASTER", label: "master mode", editor: "toggle", category: "Master", help: "Make this machine the master: it also handles yimbot's own PRs." },
  { envKey: "AUTO_MASTER_MERGE", label: "auto-merge", editor: "toggle", category: "Master", help: "Merge reviewed, green yimbot PRs from allowed authors on each heartbeat." },
  { envKey: "MASTER_MERGE_AUTHORS", label: "merge authors", editor: "list", category: "Master", help: "Comma-separated GitHub logins whose PRs may auto-merge. Empty means only the gh viewer." },
  { envKey: "MASTER_ACCESS", label: "gh access", editor: "readonly", category: "Master", help: "Your GitHub permission on the yimbot repo. Master settings need write access to it." },
];

const MASTER_KEYS = new Set(["YIMBOT_MASTER", "AUTO_MASTER_MERGE", "MASTER_MERGE_AUTHORS"]);
const MASTER_READONLY_HELP = "Master settings need write access to the yimbot repo.";

export function rowsInCategory(rows: SettingRow[], category: SettingCategory): SettingRow[] {
  return rows.filter((r) => r.category === category);
}

function displayValue(envKey: string, value: string): string {
  switch (envKey) {
    case "LINEAR_API_KEY":
      return maskKey(value);
    case "LABEL_FILTER":
      return describeLabelFilter(parseLabelFilter(value));
    case "RISK_LABELS":
      return parseCommaList(value).join(", ") || "(none)";
    case "AUTO_CLAIM":
    case "AUTO_CLEANUP":
    case "AUTO_CONTINUE":
    case "AUTO_REFINE":
    case "SPLIT_TICKETS":
    case "AUTO_SELF_IMPROVE":
    case "AUTO_SELF_IMPROVE_DEAD_CODE_SCAN":
      return isOff(value) ? "off" : "on";
    case "YIMBOT_MASTER":
    case "AUTO_MASTER_MERGE":
      return isOn(value) ? "on" : "off";
    case "MASTER_MERGE_AUTHORS":
      return value || "(viewer only)";
    case "AC_JUDGE_MODEL":
      return value || "(agent default)";
    case "REFINE_USERS":
      return value || "(this API key)";
    case "MAX_ESTIMATE":
      return value || "(no cap)";
    case "REFINE_LABEL_FILTER":
      return value ? describeLabelFilter(parseLabelFilter(value)) : "(inherits tickets filter)";
    default:
      return value;
  }
}

function rowsFrom(record: Record<string, string>, assignee: string, access?: MasterAccess | null): SettingRow[] {
  return ROW_SPECS.map((spec) => {
    if (spec.envKey === "MASTER_ACCESS") {
      const display = access ? `${access.login} (${access.permission})` : "unknown";
      return { ...spec, value: display, display };
    }
    const value = spec.envKey === "ASSIGNEE" ? assignee : (record[spec.envKey] ?? "");
    const display =
      spec.envKey === "ASSIGNEE" ? `${assignee || "unknown"} (this API key)` : displayValue(spec.envKey, value);
    if (MASTER_KEYS.has(spec.envKey) && access?.canEdit !== true) {
      return { ...spec, editor: "readonly", help: `${spec.help} ${MASTER_READONLY_HELP}`, value, display };
    }
    return { ...spec, value, display };
  });
}

export function settingRows(config: YimbotConfig, assignee: string, access?: MasterAccess | null): SettingRow[] {
  return rowsFrom(configToEnvRecord(config), assignee, access);
}

export type Draft = { base: YimbotConfig; edits: Record<string, string> };

export function newDraft(base: YimbotConfig): Draft {
  return { base, edits: {} };
}

export function setEdit(draft: Draft, envKey: string, raw: string): Draft {
  const edits = { ...draft.edits };
  if (raw === configToEnvRecord(draft.base)[envKey]) delete edits[envKey];
  else edits[envKey] = raw;
  return { base: draft.base, edits };
}

export function dirtyKeys(draft: Draft): string[] {
  return Object.keys(draft.edits);
}

export function draftRows(draft: Draft, assignee: string, access?: MasterAccess | null): SettingRow[] {
  return rowsFrom({ ...configToEnvRecord(draft.base), ...draft.edits }, assignee, access);
}

export function validateDraft(draft: Draft): Record<string, string> {
  const errors: Record<string, string> = {};
  for (const [envKey, raw] of Object.entries(draft.edits)) {
    switch (envKey) {
      case "MAX_IN_PROGRESS":
      case "CLAIMS_PER_HEARTBEAT":
      case "MAX_CONTINUATIONS":
      case "MAX_REFINING":
        if (!isPositiveInt(raw)) errors[envKey] = "must be a positive integer";
        break;
      case "SELF_IMPROVE_HOUR":
        if (!/^(\d|1\d|2[0-3])$/.test(raw.trim())) errors[envKey] = "must be a whole hour from 0 to 23";
        break;
      case "HEARTBEAT_INTERVAL_MINUTES":
        if (!isPositiveNumber(raw)) errors[envKey] = "must be a positive number";
        break;
      case "MAX_ESTIMATE":
        if (raw.trim() && !isPositiveInt(raw)) errors[envKey] = "must be a positive integer or empty";
        break;
      case "CODEBASE_PATH":
        if (!isAbsolute(expandTilde(raw.trim()))) errors[envKey] = "must be an absolute path";
        else if (!isGitRepo(raw)) errors[envKey] = "must be an existing git repository";
        break;
      case "AGENT":
        if (!AGENTS.includes(raw as Agent)) errors[envKey] = `must be ${AGENTS.join(" or ")}`;
        break;
      // These non-empty rules match the wizard's Required validators.
      case "LINEAR_API_KEY":
      case "LINEAR_TEAM_NAME":
      case "DEPLOY_STATE_NAME":
      case "TODO_STATE_NAME":
      case "REVIEW_STATE_NAME":
      case "PLAN_MODEL":
      case "IMPL_MODEL":
        if (!raw.trim()) errors[envKey] = "cannot be empty";
        break;
    }
  }
  return errors;
}

export function commitDraft(draft: Draft): YimbotConfig {
  const errors = validateDraft(draft);
  const first = Object.entries(errors)[0];
  if (first) throw new Error(`${first[0]} ${first[1]}`);
  const edits = { ...draft.edits };
  // Validated tilde-expanded via isGitRepo, but the daemon does no expansion
  // itself, so a literal "~/..." must not reach .env.
  if ("CODEBASE_PATH" in edits) edits.CODEBASE_PATH = expandTilde(edits.CODEBASE_PATH);
  return configFromEnv({ ...configToEnvRecord(draft.base), ...edits });
}

export function categoryDirtyCounts(draft: Draft, assignee: string): Record<SettingCategory, number> {
  const dirty = new Set(dirtyKeys(draft));
  const rows = draftRows(draft, assignee);
  const counts = {} as Record<SettingCategory, number>;
  for (const c of SETTING_CATEGORIES) counts[c] = rowsInCategory(rows, c).filter((r) => dirty.has(r.envKey)).length;
  return counts;
}
