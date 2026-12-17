// index.ts
import { createWriteStream, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { format } from "node:util";
import { execFile } from "node:child_process";
import { codebasePath, envOr } from "./src/env.ts";
import { deriveKey, emitEvent, emitQueuedToMerge } from "./src/events.ts";
import { worktreeSyncStatus } from "./src/worktree-sync.ts";
import { applyReadyLabel, fetchMasterAccess, ghRunner, prDiff, prHeadSha, prReviewMeta } from "./src/gh.ts";
import { YIMBOT_REPO } from "./src/master.ts";
import { readMode, toggleMode } from "./src/mode.ts";
import { heldMergedKeys } from "./src/held-merged.ts";
import { openPrKeys, prDeps } from "./src/open-prs.ts";
import { loadQaState } from "./src/qa-state.ts";
import { loadTrackerState } from "./src/tracker-state.ts";
import { writeRefineEnabled } from "./src/refine-toggle.ts";
import { runSetup, configToEnvRecord } from "./src/setup.ts";
import { needsSetup, setupMode } from "./src/setup-core.ts";
import { linearSettingsDeps, reconfigureFinish, runTuiSetup, setupDeps, shouldRunCliSetup } from "./src/setup-boot.ts";
import { startDaemon } from "./src/daemon.ts";
import { defaultManifestPath, defaultSecretsPath, loadManifestFile, repoSlugOf } from "./src/credentials.ts";
import { makeCredentialsDeps } from "./src/tui-credentials.ts";
import { bootNotice, returnKey, runTui, type TuiHandle } from "./src/tui.ts";
import { fetchCycleBoard } from "./src/linear-api.ts";
import { yimbotRepoRoot } from "./src/self-improve-host.ts";
import { applySettings } from "./src/settings-apply.ts";
import { configFromEnv, envPath, writeEnvFile } from "./src/settings-model.ts";
import type { SettingsDeps } from "./src/tui-settings.ts";
import { archMapPath, readFlow, readGroups, readViewed, writeFlow, writeGroups, writeViewed } from "./src/review-state.ts";
import type { ReviewDeps } from "./src/tui-review.ts";
import { headlessInFlight, runHeadless, withoutApiKey } from "./src/headless.ts";
import { readBootSha, startSelfUpdate } from "./src/self-update-wiring.ts";
import { readLastUpdate, recordLastUpdate } from "./src/last-update.ts";
import { ensureContextScaffold, makeSessionRegistry, spawnClaudePty } from "./src/claude-sessions.ts";
import { contextFilePath } from "./src/review-context.ts";
import {
  bindReturnKey,
  currentTmuxPane,
  heartbeatRunning,
  listGitWorktrees,
  listTmuxSessions,
  liveQaKeys,
  liveRefineKeys,
  liveTrackerKeys,
  liveWorktreeKeys,
  manuallyLiveKeys,
  resetCredentialGate,
  resolveSessionForKey,
  switchToSession,
  unbindReturnKey,
} from "./src/watcher.ts";

process.env.MREIS_WORKTREE_LOCK_DISABLE = "1";

// Read before anything else runs, so a pull by another process during startup
// still shows up as an update.
const bootSha = readBootSha(import.meta.dirname);

const firstRun = setupMode({
  isTTY: Boolean(process.stdout.isTTY && process.stdin.isTTY),
  term: process.env.TERM,
  needed: (await needsSetup(process.env)).needed,
});
if (firstRun === "tui" || shouldRunCliSetup(firstRun, process.env)) {
  const config = firstRun === "tui" ? await runTuiSetup() : await runSetup();
  if (!config) process.exit(0);
  for (const [key, value] of Object.entries(configToEnvRecord(config))) {
    process.env[key] = value;
  }
}

function redirectConsoleToFile(): void {
  try {
    const path = envOr("DAEMON_LOG", join(process.cwd(), "daemon.log"));
    const stream = createWriteStream(path, { flags: "a" });
    const original = { log: console.log, warn: console.warn, error: console.error };
    stream.on("error", () => {
      // Stream failed to open or write (bad path, permissions): restore console so the
      // daemon keeps logging and the unhandled 'error' event cannot crash the process.
      console.log = original.log;
      console.warn = original.warn;
      console.error = original.error;
    });
    const write = (...args: unknown[]) => void stream.write(format(...args) + "\n");
    console.log = write;
    console.warn = write;
    console.error = write;
  } catch {
    // Keep console.* on stdout if the redirect cannot be set up; the TUI may show
    // stray lines but the daemon still runs.
  }
}

// Read fresh rather than captured once: the settings panel can restart the
// daemon on a new CODEBASE_PATH mid-session, and callers that closed over a
// stale value would keep filtering/opening sessions against the old repo.
const currentCodebasePath = () => codebasePath();

// Exit code scripts/run.sh treats as "relaunch me on the new code".
const UPDATE_EXIT = 75;
const daemonIdle = () => !heartbeatRunning() && headlessInFlight() === 0;

if (process.stdout.isTTY) {
  redirectConsoleToFile();
  let stop = await startDaemon();
  const returnKeyName = returnKey();
  const boardPane = currentTmuxPane();
  if (boardPane && !bindReturnKey(boardPane, returnKeyName)) {
    console.error(`[tui] could not bind prefix+${returnKeyName} to return to the board pane '${boardPane}'`);
  }
  const apiKey = () => process.env.LINEAR_API_KEY?.trim() ?? "";
  const settings: SettingsDeps = {
    loadConfig: () => configFromEnv(process.env),
    ...linearSettingsDeps(apiKey),
    masterAccess: () => fetchMasterAccess(ghRunner(yimbotRepoRoot()), YIMBOT_REPO),
    apply: async (next, prev) => {
      const result = await applySettings(next, prev, {
        readEnv: () => (existsSync(envPath) ? readFileSync(envPath, "utf8") : null),
        writeEnv: (contents) => writeEnvFile(contents),
        setProcessEnv: (record) => {
          for (const [k, v] of Object.entries(record)) process.env[k] = v;
        },
        restart: async () => {
          stop();
          stop = await startDaemon();
        },
      });
      // The panel's auto-refine choice must win over a toggle file left by an
      // older session, or it would silently override what the user just applied.
      if (result.ok) writeRefineEnabled(next.autoRefine);
      return result;
    },
  };
  // Same headless claude -p shape as the daemon's judgeRun; the given model env
  // overrides, falling back to the judge's model knob.
  const headless = (model: string) => runHeadless(model, currentCodebasePath(), undefined, undefined, withoutApiKey());
  const claudeRegistry = makeSessionRegistry(spawnClaudePty);
  // The claude session runs in the PR's worktree so it can read the actual
  // branch; a PR-only row with no worktree falls back to the main checkout.
  const worktreeFor = (key: string) =>
    listGitWorktrees(currentCodebasePath()).find((w) => deriveKey({ branch: w.branch }).key === key);
  const worktreeForKey = (key: string): string => worktreeFor(key)?.path ?? currentCodebasePath();
  // Queue a PR the operator signed off on by hand: promote it if it is still a
  // draft, label it, then move its row now rather than leaving it where it was
  // until the next heartbeat re-reports the section. Shared by the board's r
  // and the review overlay's y.
  // `repo` is the row's EXTRA_REPOS slug when its PR lives outside the
  // codebase repo; the runner then points gh there.
  const queueToMerge = async (pr: number, key: string, label: string, repo?: string): Promise<void> => {
    const readyLabel = envOr("READY_MERGE_LABEL", "ready-to-merge");
    await applyReadyLabel(ghRunner(currentCodebasePath(), repo), pr, readyLabel);
    emitQueuedToMerge({ key, label, pr, repo });
  };
  const reviewDeps = (pr: number, key: string, label: string, repo?: string): ReviewDeps => {
    const run = ghRunner(currentCodebasePath(), repo);
    const cwd = worktreeForKey(key);
    const hasWorktree = worktreeFor(key) !== undefined;
    return {
      pr,
      fetchDiff: () => prDiff(run, pr),
      fetchMeta: () => prReviewMeta(run, pr),
      fetchHeadSha: () => prHeadSha(run, pr),
      syncStatus: async () => (hasWorktree ? worktreeSyncStatus(cwd) : null),
      runGrouping: (prompt) => headless(envOr("REVIEW_GROUP_MODEL", envOr("AC_JUDGE_MODEL", "")))(prompt),
      queueToMerge: () => queueToMerge(pr, key, label, repo),
      loadViewed: (headSha) => readViewed(pr, headSha),
      saveViewed: (headSha, viewed) => writeViewed(pr, headSha, viewed),
      loadGroups: (headSha) => readGroups(pr, headSha),
      saveGroups: (headSha, groups) => writeGroups(pr, headSha, groups),
      loadArchMap: () => {
        try {
          return readFileSync(archMapPath(currentCodebasePath()), "utf8");
        } catch {
          return null;
        }
      },
      runAnnotation: (prompt) =>
        headless(envOr("ARCH_ANNOTATE_MODEL", envOr("REVIEW_GROUP_MODEL", envOr("AC_JUDGE_MODEL", ""))))(prompt),
      loadFlow: (headSha) => readFlow(pr, headSha),
      saveFlow: (headSha, flow) => writeFlow(pr, headSha, flow),
      regenerateArchMap: () =>
        new Promise<void>((resolve, reject) => {
          execFile(
            process.execPath,
            ["--import", "tsx/esm", join(import.meta.dirname, "scripts/arch-map.ts")],
            { env: { ...process.env, CODEBASE_PATH: currentCodebasePath() } },
            (err) => (err ? reject(err) : resolve()),
          );
        }),
      claudeSession: () => {
        try {
          return claudeRegistry.getOrSpawn(pr, cwd);
        } catch (err) {
          console.error(`[review] claude session for #${pr} failed:`, err);
          return null;
        }
      },
      sessionName: () =>
        resolveSessionForKey(key, listGitWorktrees(currentCodebasePath()), listTmuxSessions()),
      openSession: (session) => switchToSession(session),
      setPaneKeys: (on) => {
        const pane = process.env.TMUX_PANE;
        if (!pane) return;
        const args = on ? ["set-option", "-p", "-t", pane, "@yimbot_keys", "1"] : ["set-option", "-p", "-u", "-t", pane, "@yimbot_keys"];
        execFile("tmux", args, () => {});
      },
      writeContext: (content) => {
        try {
          ensureContextScaffold(cwd);
          writeFileSync(contextFilePath(cwd), content);
          return true;
        } catch (err) {
          console.error(`[review] context write for #${pr} failed:`, err);
          return false;
        }
      },
    };
  };
  let tui: TuiHandle | undefined;
  const updater = startSelfUpdate({
    repoDir: import.meta.dirname,
    env: process.env,
    bootSha,
    headless: false,
    isSafe: () => tui !== undefined && !tui.isBusy() && daemonIdle(),
    restart: () => {
      tui?.teardown();
      if (boardPane) unbindReturnKey(returnKeyName);
      claudeRegistry.detachAll();
      stop();
      updater?.stop();
      process.exit(UPDATE_EXIT);
    },
    log: (msg) => console.log(msg),
  });
  const lastUpdatePath = join(import.meta.dirname, "last-update.json");
  if (updater) recordLastUpdate(lastUpdatePath, process.env, updater.bootSha);
  tui = runTui({
    lastUpdate: readLastUpdate(lastUpdatePath),
    updateState: updater?.state,
    updateManualRestart: updater ? !updater.autoRestart : false,
    bootNotice: updater ? bootNotice(process.env, updater.bootSha) : null,
    onQuit: () => {
      if (boardPane) unbindReturnKey(returnKeyName);
      claudeRegistry.killAll();
      stop();
      process.exit(0);
    },
    liveKeys: () => {
      const keys = liveWorktreeKeys(currentCodebasePath());
      const sessions = listTmuxSessions();
      for (const k of liveRefineKeys(sessions)) keys.add(k);
      for (const k of liveQaKeys(sessions, loadQaState().units.values())) keys.add(k);
      for (const k of liveTrackerKeys(loadTrackerState())) keys.add(k);
      return keys;
    },
    openPrKeys,
    prDeps,
    manualLiveKeys: () => manuallyLiveKeys(listGitWorktrees(currentCodebasePath()), listTmuxSessions()),
    heldMergedKeys,
    onToggleFlag: (key, label, flagged) =>
      emitEvent(
        flagged
          ? { kind: "unflagged", key, label }
          : { kind: "flagged", key, label, reason: "manual" },
      ),
    onAddReadyLabel: queueToMerge,
    onOpenSession: (key) => {
      const session = resolveSessionForKey(key, listGitWorktrees(currentCodebasePath()), listTmuxSessions());
      if (session) switchToSession(session);
    },
    onOpenPr: async (pr, repo) => {
      await ghRunner(currentCodebasePath(), repo)(["pr", "view", String(pr), "--web"]);
    },
    mode: readMode,
    onToggleMode: toggleMode,
    settings,
    setupDeps: () => setupDeps(reconfigureFinish),
    credentialsDeps: () =>
      makeCredentialsDeps({
        manifest: () => loadManifestFile(defaultManifestPath()),
        repo: () => repoSlugOf(currentCodebasePath()),
        secretsPath: defaultSecretsPath(),
        onSaved: resetCredentialGate,
      }),
    reviewDeps,
    fetchBoard: () => fetchCycleBoard(apiKey(), configFromEnv(process.env).teamName),
    orderDeps: {
      fetchMeta: (pr, repo) => prReviewMeta(ghRunner(currentCodebasePath(), repo), pr),
      run: (prompt) =>
        headless(envOr("REVIEW_ORDER_MODEL", envOr("REVIEW_GROUP_MODEL", envOr("AC_JUDGE_MODEL", ""))))(prompt),
    },
  });
} else {
  const stop = await startDaemon();
  const updater = startSelfUpdate({
    repoDir: import.meta.dirname,
    env: process.env,
    bootSha,
    headless: true,
    isSafe: daemonIdle,
    restart: () => {
      stop();
      updater?.stop();
      process.exit(UPDATE_EXIT);
    },
    log: (msg) => console.log(msg),
  });
  const shutdown = () => {
    stop();
    process.exit(0);
  };
  process.on("SIGINT", () => {
    console.log("\n[yimbot] shutting down");
    shutdown();
  });
  process.on("SIGTERM", () => {
    console.log("[yimbot] shutting down");
    shutdown();
  });
}
