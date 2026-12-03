import assert from "node:assert/strict";
import { mkdtempSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, relative } from "node:path";
import { test } from "node:test";
import {
  writeEnvFile,
  configFromEnv,
  configToEnvRecord,
  expandTilde,
  extractPassthroughLines,
  isOff,
  isPositiveInt,
  isPositiveNumber,
  parseCommaList,
  serializeEnvFile,
  settingRows,
  newDraft,
  setEdit,
  dirtyKeys,
  draftRows,
  validateDraft,
  commitDraft,
  SETTING_CATEGORIES,
  categoryDirtyCounts,
  rowsInCategory,
  type YimbotConfig,
} from "./settings-model.ts";

test("isOff recognizes only the documented off values", () => {
  for (const v of ["false", "off", "no", "0", "FALSE", "Off"]) assert.equal(isOff(v), true);
  for (const v of ["true", "on", "yes", "1", ""]) assert.equal(isOff(v), false);
});

test("isPositiveInt and isPositiveNumber guard their boundaries", () => {
  assert.equal(isPositiveInt("1"), true);
  assert.equal(isPositiveInt("0"), false);
  assert.equal(isPositiveInt("2.5"), false);
  assert.equal(isPositiveInt("x"), false);
  assert.equal(isPositiveNumber("0.5"), true);
  assert.equal(isPositiveNumber("0"), false);
  assert.equal(isPositiveNumber("x"), false);
});

test("parseCommaList trims and drops empties", () => {
  assert.deepEqual(parseCommaList(" a , b ,, c "), ["a", "b", "c"]);
  assert.deepEqual(parseCommaList(""), []);
});

test("configFromEnv falls back to every daemon default when nothing is set", () => {
  const c = configFromEnv({});
  assert.equal(c.apiKey, "");
  assert.equal(c.teamName, "Engineering");
  assert.equal(c.deployStateName, "In Progress");
  assert.equal(c.reviewStateName, "In Review");
  assert.equal(c.todoStateName, "Todo");
  assert.equal(c.heartbeatIntervalMinutes, 3);
  assert.equal(c.planModel, "opus");
  assert.equal(c.implModel, "sonnet");
  assert.equal(c.autoClaim, true);
  assert.deepEqual(c.riskLabels, ["migration", "infra", "security", "breaking"]);
  assert.equal(c.maxInProgress, 3);
  assert.equal(c.claimsPerHeartbeat, 1);
  assert.equal(c.autoCleanup, true);
  assert.equal(c.autoContinue, true);
  assert.equal(c.maxContinuations, 5);
  assert.equal(c.acJudgeModel, "");
  assert.equal(c.labelFilter, "");
  assert.equal(c.maxEstimate, "");
});

test("configFromEnv honors the legacy variable names the daemon still reads", () => {
  assert.equal(configFromEnv({ TRIGGER_STATE_NAME: "Doing" }).deployStateName, "Doing");
  assert.equal(configFromEnv({ POLL_INTERVAL_MINUTES: "7" }).heartbeatIntervalMinutes, 7);
  assert.equal(configFromEnv({ AUTO_PICK: "false" }).autoClaim, false);
  assert.equal(
    configFromEnv({ DEPLOY_STATE_NAME: "New", TRIGGER_STATE_NAME: "Old" }).deployStateName,
    "New",
  );
});

test("configFromEnv is the inverse of configToEnvRecord", () => {
  const config: YimbotConfig = {
    apiKey: "lin_api_x",
    teamName: "Platform",
    deployStateName: "In Progress",
    reviewStateName: "In Review",
    todoStateName: "Todo",
    heartbeatIntervalMinutes: 4,
    codebasePath: "/home/u/Work/repo",
    planModel: "opus",
    implModel: "sonnet",
    autoClaim: false,
    riskLabels: ["infra", "security"],
    maxInProgress: 2,
    claimsPerHeartbeat: 2,
    autoCleanup: false,
    autoContinue: false,
    maxContinuations: 9,
    acJudgeModel: "sonnet",
    labelFilter: "!bot",
    maxEstimate: "3",
    autoRefine: false,
    refineUsers: "Yimin Arava",
    refineLabelFilter: "bot",
    maxRefining: 2,
    splitTickets: false,
    autoSelfImprove: true,
    autoSelfImproveDeadCodeScan: false,
    selfImproveHour: 3,
    agent: "codex",
    yimbotMaster: true,
    autoMasterMerge: true,
    masterMergeAuthors: "a,b",
  };
  assert.deepEqual(configFromEnv(configToEnvRecord(config)), config);
});

const sample: YimbotConfig = {
  apiKey: "lin_api_secret1234",
  teamName: "Engineering",
  deployStateName: "In Progress",
  reviewStateName: "In Review",
  todoStateName: "Todo",
  heartbeatIntervalMinutes: 3,
  codebasePath: "/home/u/Work/repo",
  planModel: "opus",
  implModel: "sonnet",
  autoClaim: true,
  riskLabels: ["migration", "infra"],
  maxInProgress: 4,
  claimsPerHeartbeat: 1,
  autoCleanup: true,
  autoContinue: true,
  maxContinuations: 5,
  acJudgeModel: "",
  labelFilter: "!bot",
  maxEstimate: "",
  autoRefine: true,
  refineUsers: "",
  refineLabelFilter: "",
  maxRefining: 1,
  splitTickets: true,
  autoSelfImprove: false,
  autoSelfImproveDeadCodeScan: true,
  selfImproveHour: 0,
  agent: "claude",
  yimbotMaster: false,
  autoMasterMerge: false,
  masterMergeAuthors: "",
};

test("settingRows lists every setting once, in display order", () => {
  const rows = settingRows(sample, "Yimin Arava");
  assert.equal(rows.length, 33);
  assert.deepEqual(rows.slice(0, 3).map((r) => r.envKey), ["LINEAR_API_KEY", "ASSIGNEE", "LINEAR_TEAM_NAME"]);
  const keys = new Set(rows.map((r) => r.envKey));
  assert.equal(keys.size, 33);
  for (const k of Object.keys(configToEnvRecord(sample))) assert.equal(keys.has(k), true);
});

test("settingRows masks the api key and shows the assignee read-only", () => {
  const rows = settingRows(sample, "Yimin Arava");
  const key = rows.find((r) => r.envKey === "LINEAR_API_KEY")!;
  assert.equal(key.editor, "secret");
  assert.equal(key.display.includes("secret1234"), false);
  assert.match(key.display, /^lin_.*1234$/);
  const who = rows.find((r) => r.envKey === "ASSIGNEE")!;
  assert.equal(who.editor, "readonly");
  assert.equal(who.display, "Yimin Arava (this API key)");
});

test("settingRows masks short keys with only stars, never revealing input characters", () => {
  const display = (apiKey: string) =>
    settingRows({ ...sample, apiKey }, "x").find((r) => r.envKey === "LINEAR_API_KEY")!.display;
  assert.equal(display(""), "(not set)");
  const short4 = display("abcd");
  assert.equal(short4.includes("a"), false);
  assert.equal(short4.includes("b"), false);
  assert.equal(short4.includes("c"), false);
  assert.equal(short4.includes("d"), false);
  const short8 = display("abcdefgh");
  for (const c of "abcdefgh") assert.equal(short8.includes(c), false);
  const short9 = display("abcdefghi");
  for (const c of "abcdefghi") assert.equal(short9.includes(c), false);
  const long = display("abcdefghijklmnopqrst");
  assert.match(long, /^abcd.*qrst$/);
  assert.equal(long.includes("e"), false);
});

test("settingRows renders the label filter's three modes in words", () => {
  const display = (labelFilter: string) =>
    settingRows({ ...sample, labelFilter }, "x").find((r) => r.envKey === "LABEL_FILTER")!.display;
  assert.equal(display(""), "every ticket");
  assert.equal(display("bot"), 'only tickets labelled "bot"');
  assert.equal(display("!bot"), 'every ticket except those labelled "bot"');
});

test("settingRows renders toggles and lists readably", () => {
  const rows = settingRows({ ...sample, autoClaim: false }, "x");
  assert.equal(rows.find((r) => r.envKey === "AUTO_CLAIM")!.display, "off");
  assert.equal(rows.find((r) => r.envKey === "RISK_LABELS")!.display, "migration, infra");
  assert.equal(settingRows(sample, "x").find((r) => r.envKey === "AC_JUDGE_MODEL")!.display, "(agent default)");
});

test("settingRows renders the max-estimate cap, empty as no cap", () => {
  const display = (maxEstimate: string) =>
    settingRows({ ...sample, maxEstimate }, "x").find((r) => r.envKey === "MAX_ESTIMATE")!.display;
  assert.equal(display(""), "(no cap)");
  assert.equal(display("3"), "3");
});

test("validateDraft allows an empty max estimate but rejects non-positive values", () => {
  assert.deepEqual(validateDraft(setEdit(newDraft(sample), "MAX_ESTIMATE", "")), {});
  assert.deepEqual(validateDraft(setEdit(newDraft(sample), "MAX_ESTIMATE", "5")), {});
  assert.match(validateDraft(setEdit(newDraft(sample), "MAX_ESTIMATE", "0")).MAX_ESTIMATE, /positive integer/i);
  assert.match(validateDraft(setEdit(newDraft(sample), "MAX_ESTIMATE", "abc")).MAX_ESTIMATE, /positive integer/i);
});

test("a draft tracks only what changed and commits to a config", () => {
  let draft = newDraft(sample);
  assert.deepEqual(dirtyKeys(draft), []);
  draft = setEdit(draft, "MAX_IN_PROGRESS", "2");
  draft = setEdit(draft, "LABEL_FILTER", "bot");
  assert.deepEqual(dirtyKeys(draft).sort(), ["LABEL_FILTER", "MAX_IN_PROGRESS"]);
  const committed = commitDraft(draft);
  assert.equal(committed.maxInProgress, 2);
  assert.equal(committed.labelFilter, "bot");
  assert.equal(committed.teamName, sample.teamName);
});

test("an edit back to the current value is not dirty", () => {
  const draft = setEdit(newDraft(sample), "MAX_IN_PROGRESS", "4");
  assert.deepEqual(dirtyKeys(draft), []);
});

test("draftRows shows pending values, not the committed ones", () => {
  const draft = setEdit(newDraft(sample), "MAX_IN_PROGRESS", "9");
  const row = draftRows(draft, "x").find((r) => r.envKey === "MAX_IN_PROGRESS")!;
  assert.equal(row.display, "9");
});

test("validateDraft reports one message per invalid row and nothing when clean", () => {
  assert.deepEqual(validateDraft(newDraft(sample)), {});
  const bad = setEdit(
    setEdit(setEdit(newDraft(sample), "MAX_IN_PROGRESS", "0"), "HEARTBEAT_INTERVAL_MINUTES", "x"),
    "PLAN_MODEL",
    "  ",
  );
  const errors = validateDraft(bad);
  assert.deepEqual(Object.keys(errors).sort(), [
    "HEARTBEAT_INTERVAL_MINUTES",
    "MAX_IN_PROGRESS",
    "PLAN_MODEL",
  ]);
  assert.match(errors.MAX_IN_PROGRESS, /positive integer/i);
});

test("validateDraft requires CLAIMS_PER_HEARTBEAT to be a positive integer", () => {
  const errors = validateDraft(setEdit(newDraft(sample), "CLAIMS_PER_HEARTBEAT", "0"));
  assert.match(errors.CLAIMS_PER_HEARTBEAT, /positive integer/i);
});

test("validateDraft rejects a codebase path that is not a git repository", () => {
  const errors = validateDraft(setEdit(newDraft(sample), "CODEBASE_PATH", "/definitely/not/here"));
  assert.match(errors.CODEBASE_PATH, /git repository/i);
});

test("validateDraft rejects a relative codebase path even inside a git repository", () => {
  const errors = validateDraft(setEdit(newDraft(sample), "CODEBASE_PATH", "."));
  assert.equal(errors.CODEBASE_PATH, "must be an absolute path");
});

test("validateDraft accepts a tilde codebase path that expands to a git repository", () => {
  const errors = validateDraft(setEdit(newDraft(sample), "CODEBASE_PATH", `~/${relative(homedir(), process.cwd())}`));
  assert.equal(errors.CODEBASE_PATH, undefined);
});

test("commitDraft throws rather than committing an invalid draft", () => {
  assert.throws(() => commitDraft(setEdit(newDraft(sample), "MAX_IN_PROGRESS", "0")));
});

test("commitDraft expands a tilde codebase path before it reaches the config", () => {
  const tildePath = `~/${relative(homedir(), process.cwd())}`;
  const committed = commitDraft(setEdit(newDraft(sample), "CODEBASE_PATH", tildePath));
  assert.equal(committed.codebasePath, expandTilde(tildePath));
  assert.equal(committed.codebasePath.startsWith("~"), false);
});

test("extractPassthroughLines keeps only settings the template does not own", () => {
  const existing = [
    "# a comment",
    "",
    "LINEAR_API_KEY=lin_x",
    "BLOCKED_LABEL=needs-review",
    "IGNORE_CHECKS=aviator/checks",
    "TUI_REFRESH_MS=2000",
  ].join("\n");
  assert.deepEqual(extractPassthroughLines(existing), [
    "BLOCKED_LABEL=needs-review",
    "IGNORE_CHECKS=aviator/checks",
    "TUI_REFRESH_MS=2000",
  ]);
});

test("serializeEnvFile with no passthrough lines produces today's output unchanged", () => {
  const golden =
    "# yimbot configuration — generated by `pnpm onboard`. Re-run it to change these.\n\nLINEAR_API_KEY=lin_api_secret1234\nLINEAR_TEAM_NAME=Engineering\nDEPLOY_STATE_NAME=In Progress\nREVIEW_STATE_NAME=In Review\nHEARTBEAT_INTERVAL_MINUTES=3\nCODEBASE_PATH=/home/u/Work/repo\n\n# --- Coding agent (claude or codex) ---\nAGENT=claude\n\n# --- Session models (model alias or id for the agent) ---\nPLAN_MODEL=opus\nIMPL_MODEL=sonnet\n\n# --- Autonomous claim step ---\nAUTO_CLAIM=true\nTODO_STATE_NAME=Todo\nRISK_LABELS=migration,infra\nMAX_IN_PROGRESS=4\nCLAIMS_PER_HEARTBEAT=1\nLABEL_FILTER=!bot\nMAX_ESTIMATE=\n\n# --- Cleanup step ---\nAUTO_CLEANUP=true\n\n# --- Advance step ---\nAUTO_CONTINUE=true\nMAX_CONTINUATIONS=5\nAC_JUDGE_MODEL=\n\n# --- Refine step ---\nAUTO_REFINE=true\nREFINE_USERS=\nREFINE_LABEL_FILTER=\nMAX_REFINING=1\nSPLIT_TICKETS=true\n\n# --- Self-improvement ---\nAUTO_SELF_IMPROVE=false\nAUTO_SELF_IMPROVE_DEAD_CODE_SCAN=true\nSELF_IMPROVE_HOUR=0\n\n# --- Master mode ---\nYIMBOT_MASTER=false\nAUTO_MASTER_MERGE=false\nMASTER_MERGE_AUTHORS=\n";
  assert.equal(serializeEnvFile(sample), golden);
  assert.equal(serializeEnvFile(sample, []), golden);
});

test("serializeEnvFile round-trips unrecognized settings through a save", () => {
  const existing = serializeEnvFile(sample) + "BLOCKED_LABEL=needs-review\nEVENTS_LOG_MAX_LINES=500\n";
  const passthrough = extractPassthroughLines(existing);
  const saved = serializeEnvFile({ ...sample, maxInProgress: 9 }, passthrough);
  assert.match(saved, /BLOCKED_LABEL=needs-review/);
  assert.match(saved, /EVENTS_LOG_MAX_LINES=500/);
  assert.match(saved, /MAX_IN_PROGRESS=9/);
});

test("serializeEnvFile does not duplicate a key the template owns into the passthrough block", () => {
  const existing = serializeEnvFile(sample) + "BLOCKED_LABEL=needs-review\n";
  const passthrough = extractPassthroughLines(existing);
  const saved = serializeEnvFile(sample, passthrough);
  assert.equal(saved.match(/LINEAR_API_KEY=/g)?.length, 1);
  assert.equal(saved.match(/BLOCKED_LABEL=/g)?.length, 1);
});

test("refine settings round-trip through env record and back", () => {
  const config = configFromEnv({
    LINEAR_API_KEY: "k",
    AUTO_REFINE: "false",
    REFINE_USERS: "Yimin Arava, sam@x.com",
    REFINE_LABEL_FILTER: "bot",
    MAX_REFINING: "2",
  });
  assert.equal(config.autoRefine, false);
  assert.equal(config.refineUsers, "Yimin Arava, sam@x.com");
  assert.equal(config.refineLabelFilter, "bot");
  assert.equal(config.maxRefining, 2);
  const record = configToEnvRecord(config);
  assert.equal(record.AUTO_REFINE, "false");
  assert.equal(record.REFINE_USERS, "Yimin Arava, sam@x.com");
  assert.equal(record.REFINE_LABEL_FILTER, "bot");
  assert.equal(record.MAX_REFINING, "2");
});

test("refine settings default to on, viewer, inherited filter, one at a time", () => {
  const config = configFromEnv({ LINEAR_API_KEY: "k" });
  assert.equal(config.autoRefine, true);
  assert.equal(config.refineUsers, "");
  assert.equal(config.refineLabelFilter, "");
  assert.equal(config.maxRefining, 1);
});

test("settingRows includes the refine rows", () => {
  const rows = settingRows(configFromEnv({ LINEAR_API_KEY: "k" }), "me");
  const keys = rows.map((r) => r.envKey);
  assert.ok(keys.includes("AUTO_REFINE"));
  assert.ok(keys.includes("REFINE_USERS"));
  assert.ok(keys.includes("REFINE_LABEL_FILTER"));
  assert.ok(keys.includes("MAX_REFINING"));
});

test("validateDraft rejects a non-positive MAX_REFINING", () => {
  const draft = setEdit(newDraft(configFromEnv({ LINEAR_API_KEY: "k" })), "MAX_REFINING", "0");
  assert.equal(validateDraft(draft).MAX_REFINING, "must be a positive integer");
});

test("split tickets setting defaults off and round-trips through env record", () => {
  assert.equal(configFromEnv({ LINEAR_API_KEY: "k" }).splitTickets, false);
  const config = configFromEnv({ LINEAR_API_KEY: "k", SPLIT_TICKETS: "off" });
  assert.equal(config.splitTickets, false);
  assert.equal(configToEnvRecord(config).SPLIT_TICKETS, "false");
});

test("settingRows includes the split tickets toggle", () => {
  const rows = settingRows(configFromEnv({ LINEAR_API_KEY: "k", SPLIT_TICKETS: "false" }), "me");
  const row = rows.find((r) => r.envKey === "SPLIT_TICKETS");
  assert.equal(row?.editor, "toggle");
  assert.equal(row?.display, "off");
});

test("every row belongs to a category and carries help text", () => {
  const rows = settingRows(sample, "x");
  const names = new Set<string>(SETTING_CATEGORIES);
  for (const r of rows) {
    assert.equal(names.has(r.category), true, `${r.envKey} has an unknown category`);
    assert.equal(r.help.length > 0, true, `${r.envKey} has no help text`);
  }
});

test("rowsInCategory keeps only that category's rows, in display order", () => {
  const rows = settingRows(sample, "x");
  assert.deepEqual(
    rowsInCategory(rows, "Linear").map((r) => r.envKey),
    ["LINEAR_API_KEY", "ASSIGNEE", "LINEAR_TEAM_NAME", "DEPLOY_STATE_NAME", "TODO_STATE_NAME", "REVIEW_STATE_NAME"],
  );
  const total = SETTING_CATEGORIES.reduce((n, c) => n + rowsInCategory(rows, c).length, 0);
  assert.equal(total, rows.length);
});

test("categoryDirtyCounts counts edited rows per category", () => {
  let d = newDraft(sample);
  d = setEdit(d, "MAX_IN_PROGRESS", "7");
  d = setEdit(d, "AUTO_CLAIM", "false");
  d = setEdit(d, "PLAN_MODEL", "sonnet");
  const counts = categoryDirtyCounts(d, "x");
  assert.equal(counts.Claim, 2);
  assert.equal(counts.Models, 1);
  assert.equal(counts.Linear, 0);
});

test("writeEnvFile makes the .env.bak private even when the old .env was world-readable", () => {
  const dir = mkdtempSync(join(tmpdir(), "write-env-"));
  const path = join(dir, ".env");
  writeFileSync(path, "LINEAR_API_KEY=old\n", { mode: 0o644 });
  writeEnvFile("LINEAR_API_KEY=new\n", path);
  assert.equal(statSync(`${path}.bak`).mode & 0o777, 0o600);
  assert.equal(statSync(path).mode & 0o777, 0o600);
});

test("configFromEnv reads AGENT, defaulting to claude and ignoring an unknown value", () => {
  assert.equal(configFromEnv({ LINEAR_API_KEY: "k" }).agent, "claude");
  assert.equal(configFromEnv({ LINEAR_API_KEY: "k", AGENT: "codex" }).agent, "codex");
  assert.equal(configFromEnv({ LINEAR_API_KEY: "k", AGENT: "gemini" }).agent, "claude");
  assert.equal(configToEnvRecord({ ...sample, agent: "codex" }).AGENT, "codex");
});

test("settingRows offers the agent as a choice in the Models category", () => {
  const row = settingRows({ ...sample, agent: "codex" }, "x").find((r) => r.envKey === "AGENT");
  assert.equal(row?.editor, "choice");
  assert.equal(row?.category, "Models");
  assert.equal(row?.display, "codex");
});

test("validateDraft accepts claude and codex for the agent and rejects the rest", () => {
  assert.deepEqual(validateDraft(setEdit(newDraft(sample), "AGENT", "codex")), {});
  assert.match(validateDraft(setEdit(newDraft(sample), "AGENT", "gemini")).AGENT, /claude or codex/);
});

test("extractPassthroughLines treats AGENT as an owned key", () => {
  assert.deepEqual(extractPassthroughLines("AGENT=codex\nBLOCKED_LABEL=x"), ["BLOCKED_LABEL=x"]);
});

test("self-improve settings default to master off, dead-code scan on, hour 0", () => {
  const config = configFromEnv({ LINEAR_API_KEY: "k" });
  assert.equal(config.autoSelfImprove, false);
  assert.equal(config.autoSelfImproveDeadCodeScan, true);
  assert.equal(config.selfImproveHour, 0);
});

test("self-improve settings round-trip through env record and back", () => {
  const config = configFromEnv({
    LINEAR_API_KEY: "k",
    AUTO_SELF_IMPROVE: "true",
    AUTO_SELF_IMPROVE_DEAD_CODE_SCAN: "off",
    SELF_IMPROVE_HOUR: "4",
  });
  assert.equal(config.autoSelfImprove, true);
  assert.equal(config.autoSelfImproveDeadCodeScan, false);
  assert.equal(config.selfImproveHour, 4);
  const record = configToEnvRecord(config);
  assert.equal(record.AUTO_SELF_IMPROVE, "true");
  assert.equal(record.AUTO_SELF_IMPROVE_DEAD_CODE_SCAN, "false");
  assert.equal(record.SELF_IMPROVE_HOUR, "4");
});

test("validateDraft rejects SELF_IMPROVE_HOUR outside 0 to 23 or not a whole number", () => {
  const base = newDraft(configFromEnv({ LINEAR_API_KEY: "k" }));
  for (const bad of ["24", "-1", "1.5", "", "abc"]) {
    assert.equal(validateDraft(setEdit(base, "SELF_IMPROVE_HOUR", bad)).SELF_IMPROVE_HOUR, "must be a whole hour from 0 to 23", bad);
  }
  for (const good of ["0", "23", "12"]) {
    assert.equal(validateDraft(setEdit(base, "SELF_IMPROVE_HOUR", good)).SELF_IMPROVE_HOUR, undefined, good);
  }
});

test("settingRows includes the self-improve rows in System with on/off display", () => {
  const rows = settingRows(configFromEnv({ LINEAR_API_KEY: "k" }), "me");
  const byKey = new Map(rows.map((r) => [r.envKey, r]));
  assert.equal(byKey.get("AUTO_SELF_IMPROVE")?.category, "System");
  assert.equal(byKey.get("AUTO_SELF_IMPROVE")?.display, "off");
  assert.equal(byKey.get("AUTO_SELF_IMPROVE_DEAD_CODE_SCAN")?.display, "on");
  assert.equal(byKey.get("SELF_IMPROVE_HOUR")?.editor, "number");
});

test("the self-improve keys are owned, so a regenerated .env does not duplicate them as hand-edited lines", () => {
  const existing = "AUTO_SELF_IMPROVE=true\nSELF_IMPROVE_HOUR=9\nHAND_EDITED=1\n";
  const out = serializeEnvFile(sample, extractPassthroughLines(existing));
  assert.ok(out.includes("HAND_EDITED=1"));
  assert.ok(out.split("\n").includes("AUTO_SELF_IMPROVE=false"));
  assert.equal(out.split("\n").filter((l) => l.startsWith("AUTO_SELF_IMPROVE=")).length, 1);
  assert.equal(out.split("\n").filter((l) => l.startsWith("SELF_IMPROVE_HOUR=")).length, 1);
});

test("master keys round trip through env with defaults off and empty", () => {
  const base = configFromEnv({ LINEAR_API_KEY: "k" });
  assert.equal(base.yimbotMaster, false);
  assert.equal(base.autoMasterMerge, false);
  assert.equal(base.masterMergeAuthors, "");
  const on = { ...base, yimbotMaster: true, autoMasterMerge: true, masterMergeAuthors: "a,b" };
  const record = configToEnvRecord(on);
  assert.equal(record.YIMBOT_MASTER, "true");
  assert.equal(record.AUTO_MASTER_MERGE, "true");
  assert.equal(record.MASTER_MERGE_AUTHORS, "a,b");
  assert.deepEqual(configFromEnv(record), on);
  assert.match(serializeEnvFile(on), /^YIMBOT_MASTER=true$/m);
  assert.deepEqual(extractPassthroughLines("YIMBOT_MASTER=true\nAUTO_MASTER_MERGE=true\nMASTER_MERGE_AUTHORS=a\n"), []);
});

test("Master category has the three settings plus the access row", () => {
  assert.equal(SETTING_CATEGORIES.at(-1), "Master");
  const rows = rowsInCategory(settingRows(sample, "me", { login: "me", permission: "WRITE", canEdit: true }), "Master");
  assert.equal(rows.length, 4);
  const editors = Object.fromEntries(rows.map((r) => [r.envKey, r.editor]));
  assert.equal(editors.YIMBOT_MASTER, "toggle");
  assert.equal(editors.AUTO_MASTER_MERGE, "toggle");
  assert.equal(editors.MASTER_MERGE_AUTHORS, "list");
  assert.equal(editors.MASTER_ACCESS, "readonly");
  assert.equal(rows.find((r) => r.envKey === "MASTER_ACCESS")!.display, "me (WRITE)");
});

test("master rows are readonly without write access", () => {
  const noWrite = { login: "me", permission: "READ", canEdit: false };
  for (const access of [null, undefined, noWrite]) {
    const rows = rowsInCategory(settingRows(sample, "me", access), "Master");
    assert.equal(rows.length, 4);
    for (const r of rows) assert.equal(r.editor, "readonly");
  }
  const none = rowsInCategory(settingRows(sample, "me", null), "Master");
  assert.equal(none.find((r) => r.envKey === "MASTER_ACCESS")!.display, "unknown");
  const draft = rowsInCategory(draftRows(newDraft(sample), "me", null), "Master");
  for (const r of draft) assert.equal(r.editor, "readonly");
  assert.equal(draft.find((r) => r.envKey === "MASTER_MERGE_AUTHORS")!.display, "(viewer only)");
});

test("draftRows keeps the master editors with write access", () => {
  const access = { login: "me", permission: "WRITE", canEdit: true };
  const rows = rowsInCategory(draftRows(newDraft(sample), "me", access), "Master");
  const editors = Object.fromEntries(rows.map((r) => [r.envKey, r.editor]));
  assert.equal(editors.YIMBOT_MASTER, "toggle");
  assert.equal(editors.AUTO_MASTER_MERGE, "toggle");
  assert.equal(editors.MASTER_MERGE_AUTHORS, "list");
});

test("a mistyped master flag reads, shows and saves as off", () => {
  const c = configFromEnv({ LINEAR_API_KEY: "k", YIMBOT_MASTER: "flase", AUTO_MASTER_MERGE: "flase" });
  assert.equal(c.yimbotMaster, false);
  assert.equal(c.autoMasterMerge, false);
  assert.match(serializeEnvFile(c), /^YIMBOT_MASTER=false$/m);
  assert.match(serializeEnvFile(c), /^AUTO_MASTER_MERGE=false$/m);
  const draft = setEdit(setEdit(newDraft(c), "YIMBOT_MASTER", "flase"), "AUTO_MASTER_MERGE", "flase");
  const rows = draftRows(draft, "me", { login: "me", permission: "WRITE", canEdit: true });
  assert.equal(rows.find((r) => r.envKey === "YIMBOT_MASTER")!.display, "off");
  assert.equal(rows.find((r) => r.envKey === "AUTO_MASTER_MERGE")!.display, "off");
});
