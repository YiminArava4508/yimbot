import { runArchivePrecheck } from "./archive-precheck-runner.ts";
import { createQueueGate, type QueueGate } from "./queue-overlap.ts";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AC_COMMENT_MARKER, type AC } from "./acceptance.ts";
import { clearedStateNames } from "./blocked.ts";
import { pullCodebase, resolveDefaultBranch } from "./codebase-sync.ts";
import { checkDisk, freshDiskGuardState, parseDiskGb, volumes } from "./disk-guard.ts";
import { goCacheDir, sweepGoBuildDirs, trimGoCache } from "./go-cache.ts";
import { scanDescription } from "./dependency.ts";
import { parseMaxEstimate } from "./claim.ts";
import { deriveKey, emitEvent, pinEventsLog, prRowKey } from "./events.ts";
import { codebasePath as requireCodebasePath, envCsvSet, envOr } from "./env.ts";
import { isOff } from "./settings-model.ts";
import { selfImproveReapStaleMinutes } from "./self-improve.ts";
import { NO_MASTER_ACCESS, YIMBOT_REPO, isOn, isYimbotRepo, masterAuthors, masterMergeEnabled, masterStatus, selfImproveAllowed } from "./master.ts";
import { masterFindingsEvent, masterMergedEvent, type MasterMergeDeps } from "./master-merge.ts";
import { loadMasterMergeState, saveMasterMergeState } from "./master-merge-state.ts";
import { yimbotRepoRoot } from "./self-improve-host.ts";
import { runHeadless, withoutApiKey } from "./headless.ts";
import {
  addLabel,
  blockedInfo,
  listQueuedPrs,
  prFiles,
  blockReason,
  countOpenSelfImprovePrs,
  prNumberForBranch,
  prLifecycle,
  holderNote,
  removeLabel,
  checksInfo,
  closeAndReopenPr,
  commentOnPr,
  compareStatus,
  defaultBranch,
  ensureRepoLabel,
  fetchMasterAccess,
  hasPrCommentWith,
  ghRunner,
  humanChangesRequested,
  listMyClosedUnmergedPRs,
  listMyMergedPRs,
  listLabeledPrNumbers,
  listMyOpenPRs,
  listSuccessfulRunHeadShas,
  listYimbotPrs,
  markPrReadyForReview,
  mergeableInfo,
  missingRequiredChecks,
  prMergeCommit,
  prDiff,
  pathExistsAt,
  prBody,
  prHeadSha,
  prState,
  previewBuiltFor,
  repoLabelExists,
  repoMergesManually,
  repoSlug,
  type RepoSlug,
  requiredChecks,
  squashMergePr,
  unresolvedThreadInfo,
  updateBranch,
  viewerLogin,
} from "./gh.ts";
import { judgeAcceptance, type JudgeRunner } from "./judge.ts";
import type { PreviewDeps } from "./preview.ts";
import { ensuringLabel, OWNER_CONFIRM_LABEL, OWNER_GATE_LABEL, ownerReminderHours, previewWalkMarker, untilSucceeds } from "./owner-confirm.ts";
import { writeOwnerConfirmStatus } from "./owner-confirm-state.ts";
import { describeLabelFilter, parseAfterReleaseLabel, parseLabelFilter } from "./labels.ts";
import { parseRejectLabel } from "./reject.ts";
import {
  countAssignedInState,
  fetchMarkedCommentBody,
  fetchIssueByIdentifier,
  fetchIssueFamily,
  fetchIssueState,
  fetchUsers,
  resolveContext,
  upsertMarkedComment,
} from "./linear-api.ts";
import { readMode } from "./mode.ts";
import { mergeOpenPRs, parseExtraRepos } from "./multi-repo.ts";
import { setOpenPrKeys, setPrDeps } from "./open-prs.ts";
import { depKey } from "./pr-order.ts";
import { readRefineEnabled, refineEnvDefault } from "./refine-toggle.ts";
import { makePrLabelFilter } from "./pr-filter.ts";
import { QA_MARKER, qaConfigFor } from "./qa.ts";
import { ensureHostLinks } from "./setup.ts";
import { ensureReadsUnblocked, MANAGED_SETTINGS_PATHS, projectSettingsPaths, userSettingsPath } from "./read-block.ts";
import { sessionScriptPath, startWatcher, type WatcherConfig, worktreesDir } from "./watcher.ts";

export async function startDaemon(): Promise<() => void> {
  pinEventsLog();
  const apiKey = process.env.LINEAR_API_KEY?.trim() ?? "";
  const teamName = envOr("LINEAR_TEAM_NAME", "Engineering");
  // The deploy step watches this state. Reads the new DEPLOY_STATE_NAME, falling
  // back to the legacy TRIGGER_STATE_NAME.
  const stateName = envOr("DEPLOY_STATE_NAME", envOr("TRIGGER_STATE_NAME", "In Progress"));
  const reviewStateName = envOr("REVIEW_STATE_NAME", "In Review");
  const spikeReviewStateName = envOr("SPIKE_REVIEW_STATE_NAME", "In Review");
  // The heartbeat: how often the central loop ticks. Reads the new
  // HEARTBEAT_INTERVAL_MINUTES, falling back to the legacy POLL_INTERVAL_MINUTES.
  const heartbeatIntervalMinutes = Number(
    envOr("HEARTBEAT_INTERVAL_MINUTES", envOr("POLL_INTERVAL_MINUTES", "3")),
  );
  const codebasePath = requireCodebasePath();

  // Claim step config. AUTO_CLAIM is on unless explicitly disabled with a
  // recognized off-value (false/off/no/0), so an intuitive toggle can't silently
  // leave claiming enabled. Falls back to the legacy AUTO_PICK.
  const autoClaim = !["false", "off", "no", "0"].includes(
    envOr("AUTO_CLAIM", envOr("AUTO_PICK", "true")).toLowerCase(),
  );
  const riskLabels = envOr("RISK_LABELS", "migration,infra,security,breaking")
    .split(",")
    .map((l) => l.trim())
    .filter(Boolean);
  const rejectLabel = parseRejectLabel(process.env.REJECT_LABEL);
  const afterReleaseLabel = parseAfterReleaseLabel(process.env.AFTER_RELEASE_LABEL);
  // Which slice of the board this instance works. Two daemons on one Linear
  // account partition the work by running opposite filters ("bot" / "!bot").
  const labelFilter = parseLabelFilter(process.env.LABEL_FILTER);
  const todoStateName = envOr("TODO_STATE_NAME", "Todo");
  // How many of the viewer's tickets may sit In Progress before the claim step
  // stops claiming. Defaults to 3; set to 1 for the old one-at-a-time behavior.
  const maxInProgress = Number(envOr("MAX_IN_PROGRESS", "3"));
  // How many tickets one heartbeat may claim; the WIP cap still bounds the total.
  const claimsPerHeartbeat = Number(envOr("CLAIMS_PER_HEARTBEAT", "1"));
  // Inclusive estimate ceiling on claims; unset claims any size.
  const maxEstimate = parseMaxEstimate(process.env.MAX_ESTIMATE);

  // Refine step: size unestimated Backlog/Todo tickets before claim may touch
  // them. Its own label filter falls back to the worker's LABEL_FILTER, so one
  // filter serves both unless split explicitly.
  const autoRefine = refineEnvDefault(process.env);
  const refineLabelFilter = process.env.REFINE_LABEL_FILTER?.trim()
    ? parseLabelFilter(process.env.REFINE_LABEL_FILTER)
    : labelFilter;
  const maxRefining = Number(envOr("MAX_REFINING", "1"));
  if (!Number.isInteger(maxRefining) || maxRefining < 1) {
    throw new Error("MAX_REFINING must be a positive integer");
  }

  // Cleanup step: on by default, disabled with a recognized off-value. Removes a
  // worktree + session once its PR merges.
  const autoCleanup = !["false", "off", "no", "0"].includes(envOr("AUTO_CLEANUP", "true").toLowerCase());

  const goCacheTrim = !["false", "off", "no", "0"].includes(envOr("GO_CACHE_TRIM", "true").toLowerCase());
  const goCacheMaxAgeHours = Number(envOr("GO_CACHE_MAX_AGE_HOURS", "6"));
  if (!Number.isFinite(goCacheMaxAgeHours) || goCacheMaxAgeHours <= 0) {
    throw new Error("GO_CACHE_MAX_AGE_HOURS must be a positive number");
  }
  // Disk guard: below DISK_LOW_GB free, trim the Go cache down to entries used in
  // the last GO_CACHE_EMERGENCY_MAX_AGE_MINUTES and hold new launches and idle
  // nudges until DISK_RECOVER_GB is free again.
  const diskLowBytes = parseDiskGb(process.env.DISK_LOW_GB, 20);
  const diskRecoverBytes = Math.max(diskLowBytes, parseDiskGb(process.env.DISK_RECOVER_GB, 40));
  const goCacheEmergencyMaxAgeMinutes = Number(envOr("GO_CACHE_EMERGENCY_MAX_AGE_MINUTES", "30"));
  if (!Number.isFinite(goCacheEmergencyMaxAgeMinutes) || goCacheEmergencyMaxAgeMinutes <= 0) {
    throw new Error("GO_CACHE_EMERGENCY_MAX_AGE_MINUTES must be a positive number");
  }
  const diskState = freshDiskGuardState();
  // Claim-time flag-archive reference checks; on unless FLAG_ARCHIVE_PRECHECK
  // is set to an off-value.
  const flagArchivePrecheck = ["false", "off", "no", "0"].includes(envOr("FLAG_ARCHIVE_PRECHECK", "true").toLowerCase())
    ? null
    : runArchivePrecheck;

  if (!apiKey) throw new Error("LINEAR_API_KEY is required");
  if (!Number.isInteger(maxInProgress) || maxInProgress < 1) {
    throw new Error("MAX_IN_PROGRESS must be a positive integer");
  }
  if (!Number.isInteger(claimsPerHeartbeat) || claimsPerHeartbeat < 1) {
    throw new Error("CLAIMS_PER_HEARTBEAT must be a positive integer");
  }
  if (!Number.isFinite(heartbeatIntervalMinutes) || heartbeatIntervalMinutes <= 0) {
    throw new Error("HEARTBEAT_INTERVAL_MINUTES must be a positive number");
  }
  const reapStaleMinutes = Number(envOr("YIMBOT_FIX_REAP_STALE_MINUTES", "90"));
  if (!Number.isFinite(reapStaleMinutes) || reapStaleMinutes <= 0) {
    throw new Error("YIMBOT_FIX_REAP_STALE_MINUTES must be a positive number");
  }
  const missingChecksNudgeMinutes = Number(envOr("MISSING_CHECKS_NUDGE_MINUTES", "20"));
  if (!Number.isFinite(missingChecksNudgeMinutes) || missingChecksNudgeMinutes < 0) {
    throw new Error("MISSING_CHECKS_NUDGE_MINUTES must be a non-negative number (0 disables the nudge)");
  }
  if (!existsSync(sessionScriptPath)) {
    throw new Error(`new-session.sh not found at ${sessionScriptPath}`);
  }
  if (!existsSync(codebasePath)) {
    throw new Error(`CODEBASE_PATH does not exist: ${codebasePath}`);
  }
  try {
    execFileSync("git", ["-C", codebasePath, "rev-parse", "--git-dir"], { stdio: "ignore" });
  } catch {
    throw new Error(`CODEBASE_PATH is not a git repository: ${codebasePath}`);
  }

  for (const line of ensureHostLinks()) console.log(`[yimbot] link: ${line}`);
  const readBlockPaths = {
    user: userSettingsPath(),
    warnOnly: [...MANAGED_SETTINGS_PATHS, ...projectSettingsPaths(codebasePath)],
  };
  for (const line of ensureReadsUnblocked(readBlockPaths)) console.log(`[yimbot] read block: ${line}`);

  const progressContext = await resolveContext(apiKey, teamName, stateName);
  const reviewContext = await resolveContext(apiKey, teamName, reviewStateName);
  const spikeReviewContext = await resolveContext(apiKey, teamName, spikeReviewStateName);
  const todoContext = await resolveContext(apiKey, teamName, todoStateName);

  // REFINE_USERS names/emails resolve to ids once at startup; misses are logged
  // and dropped, and an empty result falls back to the viewer so a typo never
  // silently disables the step.
  let refineAssigneeIds = [progressContext.viewerId];
  const refineUserNames = envOr("REFINE_USERS", "").split(",").map((s) => s.trim()).filter(Boolean);
  if (refineUserNames.length > 0) {
    try {
      const users = await fetchUsers(apiKey);
      const resolved = refineUserNames.flatMap((name) => {
        const match = users.find(
          (u) => u.name.toLowerCase() === name.toLowerCase() || u.email.toLowerCase() === name.toLowerCase(),
        );
        if (!match) {
          console.log(`[yimbot] refine: no Linear user matches "${name}", skipping`);
          return [];
        }
        return [match.id];
      });
      if (resolved.length > 0) refineAssigneeIds = resolved;
    } catch (err) {
      console.log(`[yimbot] refine: user resolution failed (${err}); refining for the API key's viewer`);
    }
  }

  // Checks to drop from every CI rollup read, by CheckRun name or StatusContext
  // context (comma-separated, case-insensitive). A merge queue's own gating check
  // (e.g. Aviator's "aviator/checks") only completes once the ready label queues
  // the PR, so counting it would keep CI perpetually pending and deadlock both the
  // ready label and the CI-fix step. Empty by default (ignore nothing).
  const ignoreCheckNames = envCsvSet("IGNORE_CHECKS", "");
  const ignoreChecks = ignoreCheckNames.size ? (name: string) => ignoreCheckNames.has(name.toLowerCase()) : undefined;

  // The merge queue's "blocked" label. Aviator adds it (and removes the ready
  // label) when its combined-CI batch fails; the review step's blocked-fix kind
  // triggers on it and re-queues by removing it and re-adding the ready label.
  const blockedLabelName = envOr("BLOCKED_LABEL", "blocked");
  const readyLabelName = envOr("READY_MERGE_LABEL", "ready-to-merge");

  // Reviewer logins whose comments/reviews the bot addresses itself in
  // supervised mode; anyone else's raise the board flag and halt that PR's fix
  // work. Comma-separated, case-insensitive. Defaults to GitHub Copilot's
  // review identities.
  const trustedReviewers = envCsvSet("TRUSTED_REVIEWERS", "copilot-pull-request-reviewer,github-copilot[bot],copilot");

  // Review step: address comments on the viewer's open PRs. gh resolves the repo
  // from CODEBASE_PATH's origin; if gh is missing or that fails, the review step is
  // disabled (null) rather than crashing the daemon.
  const gh = ghRunner(codebasePath);
  // Other repos a ticket's PR may land in (a terraform repo, say). Each gets its
  // own runner pointed there via GH_REPO; the open/merged/closed lists below span
  // all of them so an outside PR links to its ticket's row, reports a section
  // and a ready verdict, and reaps the worktree when it merges. Fix sessions stay
  // on the codebase repo (see the review step's listOpenPRs).
  const extraRepos = parseExtraRepos(envOr("EXTRA_REPOS", ""));
  const extraRunners = extraRepos.map((repo) => ({ repo, run: ghRunner(codebasePath, repo) }));
  // Rebuilt by every open-PR list; a PR number nobody listed this tick is the
  // codebase repo's, which is what every caller assumed before EXTRA_REPOS.
  const repoByNumber = new Map<number, string>();
  const runnerFor = (n: number) => extraRunners.find((r) => r.repo === repoByNumber.get(n))?.run ?? gh;
  // Per repo, for the daemon's lifetime: whether a repo has a merge queue does
  // not change under a running board. The codebase repo is assumed queued (the
  // blocked-label and queue flows already depend on that).
  const manualByRepo = new Map<string, boolean>();
  const mergesManually = async (n: number): Promise<boolean> => {
    const repo = repoByNumber.get(n);
    const run = extraRunners.find((r) => r.repo === repo)?.run;
    if (!repo || !run) return false;
    if (!manualByRepo.has(repo)) manualByRepo.set(repo, await repoMergesManually(run, repo));
    return manualByRepo.get(repo)!;
  };
  const listAllOpenPRs = async () => {
    const [primary, ...extras] = await Promise.all([
      listMyOpenPRs(gh),
      ...extraRunners.map((r) => listMyOpenPRs(r.run, r.repo)),
    ]);
    const prs = mergeOpenPRs(primary, extras, (msg) => console.log(`[yimbot] ${msg}`));
    repoByNumber.clear();
    for (const pr of prs) if (pr.repo) repoByNumber.set(pr.number, pr.repo);
    return prs;
  };
  const listAllMergedPRs = async () =>
    (await Promise.all([listMyMergedPRs(gh), ...extraRunners.map((r) => listMyMergedPRs(r.run, r.repo))])).flat();
  const listAllClosedUnmergedPRs = async () =>
    (
      await Promise.all([listMyClosedUnmergedPRs(gh), ...extraRunners.map((r) => listMyClosedUnmergedPRs(r.run))])
    ).flat();
  // A ticket's labels don't change mid-flight, and reacting slowly to a relabel
  // is an explicit non-goal of the design, so this is decoupled from the
  // heartbeat rather than going stale (and re-fetched) every tick.
  const PR_LABEL_CACHE_TTL_MS = 60 * 60 * 1000;
  const prLabelFilter = makePrLabelFilter({
    filter: labelFilter,
    fetchLabels: async (identifier) => (await fetchIssueByIdentifier(apiKey, identifier)).labels,
    ttlMs: PR_LABEL_CACHE_TTL_MS,
    now: Date.now,
    log: (msg) => console.log(`[yimbot] ${msg}`),
  });
  // One overlap gate for every place yimbot queues a PR (ready label, re-queue
  // after a block). Only the codebase repo's PRs are compared: PR numbers of
  // EXTRA_REPOS live in other repos.
  const queueGate: QueueGate = async (candidates) => {
    const local = candidates.filter((c) => !repoByNumber.has(c.n));
    const result = await gateLocal(local);
    for (const c of candidates) if (!result.has(c.n)) result.set(c.n, null);
    return result;
  };
  const gateLocal = createQueueGate({
    listQueued: () => listQueuedPrs(gh, readyLabelName),
    fetchFiles: (n) => prFiles(gh, n),
    log: (msg) => console.log(`[queue-gate] ${msg}`),
  });
  // Half the nudge window, so a ruleset edit shows up before a PR's window can close on a stale list.
  const REQUIRED_CHECKS_TTL_MS = Math.min(30 * 60 * 1000, (missingChecksNudgeMinutes * 60 * 1000) / 2);
  const requiredChecksCache = new Map<string, { at: number; checks: string[] }>();
  const warnedNoRequiredChecks = new Set<string>();
  let prReview:
    | {
        // Every repo's open PRs (the board, ready, and cleanup steps).
        listOpenPRs: () => ReturnType<typeof listMyOpenPRs>;
        // The codebase repo's only: the review step's fixes spawn worktrees
        // from codebasePath, where an extra repo's branch does not exist.
        listFixableOpenPRs: () => ReturnType<typeof listMyOpenPRs>;
        unresolvedInfo: (n: number) => ReturnType<typeof unresolvedThreadInfo>;
        mergeableInfo: (n: number) => ReturnType<typeof mergeableInfo>;
        checksInfo: (n: number) => ReturnType<typeof checksInfo>;
        blockedInfo: (n: number) => ReturnType<typeof blockedInfo>;
        blockReason: (n: number) => ReturnType<typeof blockReason>;
        prLifecycle: (n: number) => ReturnType<typeof prLifecycle>;
        holderNote: (n: number) => string | undefined;
        requeue: (n: number) => Promise<number | null>;
        humanChangesRequested: (n: number) => ReturnType<typeof humanChangesRequested>;
        missingRequiredChecks?: (n: number) => ReturnType<typeof missingRequiredChecks>;
        nudgeChecks?: (n: number) => Promise<void>;
        missingChecksNudgeMs?: number;
      }
    | null = null;
  try {
    const slug = await repoSlug(gh);
    const viewer = await viewerLogin(gh);
    const slugFor = (n: number): RepoSlug => {
      const repo = repoByNumber.get(n);
      if (!repo) return slug;
      const [owner, name] = repo.split("/");
      return { owner, name };
    };
    const listOpenPRs = async () => {
      const prs = await prLabelFilter(await listAllOpenPRs());
      // Only on success: a gh failure throws above and leaves the previous
      // set cached, so the board does not blank its worktree-less rows for a
      // heartbeat over one bad list.
      setOpenPrKeys(new Set(prs.map((pr) => prRowKey({ branch: pr.headRefName, pr: pr.number, repo: pr.repo }).key)));
      setPrDeps(new Map(prs.flatMap((pr) => (pr.mergeAfter ? [[depKey(pr.number, pr.repo), pr.mergeAfter] as const] : []))));
      return prs;
    };
    prReview = {
      listOpenPRs,
      listFixableOpenPRs: async () => (await listOpenPRs()).filter((pr) => pr.repo === undefined),
      unresolvedInfo: (n) => unresolvedThreadInfo(runnerFor(n), slugFor(n), n, viewer, trustedReviewers),
      mergeableInfo: (n) => mergeableInfo(runnerFor(n), n),
      checksInfo: (n) => checksInfo(runnerFor(n), n, ignoreChecks),
      blockedInfo: (n) => blockedInfo(runnerFor(n), n, blockedLabelName),
      blockReason: (n) => blockReason(runnerFor(n), n),
      prLifecycle: (n) => prLifecycle(runnerFor(n), n),
      holderNote,
      requeue: async (n) => {
        const holder = (await queueGate([{ n }])).get(n) ?? null;
        if (holder !== null) return holder;
        await removeLabel(runnerFor(n), n, blockedLabelName);
        await addLabel(runnerFor(n), n, readyLabelName);
        return null;
      },
      humanChangesRequested: (n) => humanChangesRequested(runnerFor(n), n, trustedReviewers),
      ...(missingChecksNudgeMinutes > 0 && {
        missingRequiredChecks: (n: number) => {
          const repo = slugFor(n);
          const requiredFor = async (baseRef: string) => {
            const key = `${repo.owner}/${repo.name}:${baseRef}`;
            const cached = requiredChecksCache.get(key);
            if (cached && Date.now() - cached.at < REQUIRED_CHECKS_TTL_MS) return cached.checks;
            const checks = await requiredChecks(runnerFor(n), baseRef);
            if (checks.length === 0 && !warnedNoRequiredChecks.has(key)) {
              warnedNoRequiredChecks.add(key);
              console.log(`[missing-checks] no required checks in the rulesets for ${key}; the nudge is inactive there (classic branch protection is not read)`);
            }
            requiredChecksCache.set(key, { at: Date.now(), checks });
            return checks;
          };
          return missingRequiredChecks(runnerFor(n), n, requiredFor, ignoreChecks);
        },
        nudgeChecks: (n: number) => closeAndReopenPr(runnerFor(n), n),
        missingChecksNudgeMs: missingChecksNudgeMinutes * 60 * 1000,
      }),
    };
    const extraNote = extraRepos.length ? `; also watching ${extraRepos.join(", ")}` : "";
    console.log(
      `[yimbot] review step ON: addressing PR comments + conflicts + failing CI + queue blocks in ${slug.owner}/${slug.name} as ${viewer}${extraNote}`,
    );
  } catch (err) {
    console.log(`[yimbot] review step OFF: gh unavailable or repo/viewer unresolved (${err})`);
  }

  // Cleanup step: tear down merged PRs' worktrees. Shares the review step's gh
  // availability signal (prReview !== null): if gh is missing, both are off.
  // Unfiltered: cleanup only tears down worktrees that exist on THIS machine, so
  // the other instance's PRs never had one here to reap. Gating this list would
  // suppress no duplicate work, only cost a Linear lookup per merged/closed PR,
  // and would leave a PR that changed slices mid-flight orphaned instead of
  // reaped.
  // "Landed" for both the blocked-by rule and the cleanup gates: the merge state
  // and the post-merge review state, which a team maps to "started" even though
  // the work is finished. Declared here because cleanup needs it too.
  const mergedStateName = envOr("MERGED_STATE_NAME", "Merged");
  const clearedStates = clearedStateNames(mergedStateName, reviewStateName);
  const cleanup =
    autoCleanup && prReview
      ? {
          codebasePath,
          listMergedPRs: listAllMergedPRs,
          listClosedUnmergedPRs: listAllClosedUnmergedPRs,
          listOpenPRs: listAllOpenPRs,
          issueState: (identifier: string) => fetchIssueState(apiKey, identifier),
          clearedStates,
        }
      : null;
  console.log(
    cleanup
      ? "[yimbot] cleanup step ON: removing worktrees + sessions of merged PRs and done no-PR tickets"
      : `[yimbot] cleanup step OFF${autoCleanup ? " (gh unavailable)" : ""}`,
  );

  const autoContinue = !["false", "off", "no", "0"].includes(envOr("AUTO_CONTINUE", "true").toLowerCase());
  const maxContinuations = Number(envOr("MAX_CONTINUATIONS", "5"));
  if (!Number.isInteger(maxContinuations) || maxContinuations < 1) {
    throw new Error("MAX_CONTINUATIONS must be a positive integer");
  }
  const judgeModel = envOr("AC_JUDGE_MODEL", "");
  const judgeRun: JudgeRunner = runHeadless(judgeModel, codebasePath);
  // On unless explicitly disabled, matching AUTO_READY_LABEL. Reuses judgeRun,
  // so AC_JUDGE_MODEL selects the model here too.
  const autoDependencyScan = !["false", "off", "no", "0"].includes(
    envOr("AUTO_DEPENDENCY_SCAN", "true").toLowerCase(),
  );
  const dependencyScan = autoDependencyScan
    ? { scan: (identifier: string, description: string) => scanDescription(judgeRun, identifier, description) }
    : null;
  console.log(
    dependencyScan
      ? "[yimbot] dependency scan ON: description-stated blockers become Linear relations"
      : "[yimbot] dependency scan OFF",
  );
  // Gated on the same gh-availability signal as review/cleanup: if gh is missing,
  // prReview is null and the advance step stays off.
  const advance =
    autoContinue && prReview
      ? {
          listMergedPRs: async () => prLabelFilter(await listAllMergedPRs()),
          fetchAcComment: (issueId: string) => fetchMarkedCommentBody(apiKey, issueId, AC_COMMENT_MARKER),
          fetchDescription: async (identifier: string) => {
            const d = await fetchIssueByIdentifier(apiKey, identifier);
            return { id: d.id, description: d.description };
          },
          judge: (open: AC[]) => judgeAcceptance(judgeRun, open),
          writeAcComment: (issueId: string, body: string) => upsertMarkedComment(apiKey, issueId, AC_COMMENT_MARKER, body),
          activeCount: () => countAssignedInState(apiKey, progressContext.viewerId, stateName, labelFilter, fetch, rejectLabel),
          maxInProgress,
          maxRounds: maxContinuations,
        }
      : null;
  console.log(
    advance
      ? "[yimbot] advance step ON: AC completeness + continuation"
      : `[yimbot] advance step OFF${autoContinue ? " (gh unavailable)" : ""}`,
  );

  const autoMergedSync = !["false", "off", "no", "0"].includes(envOr("AUTO_MERGED_SYNC", "true").toLowerCase());
  const graceParsed = Number(envOr("MERGED_SYNC_GRACE_MINUTES", "10"));
  const mergedSyncGraceMinutes = Number.isFinite(graceParsed) && graceParsed >= 0 ? graceParsed : 10;
  const mergedSync =
    autoMergedSync && prReview
      ? {
          listMergedPRs: listAllMergedPRs,
          listOpenPRs: listAllOpenPRs,
          fetchState: async (identifier: string) => (await fetchIssueState(apiKey, identifier)).name,
          reviewStateName,
          mergedStateName,
          graceMs: mergedSyncGraceMinutes * 60_000,
        }
      : null;
  console.log(
    mergedSync
      ? `[yimbot] merged-sync step ON: ${reviewStateName} -> ${mergedStateName} when all PRs merged (${mergedSyncGraceMinutes}m grace)`
      : `[yimbot] merged-sync step OFF${autoMergedSync ? " (gh unavailable)" : ""}`,
  );

  // QA step: once every child of a parent ticket merged and the nonprod deploy
  // workflow includes the last merge, spawn a session that posts "how to test"
  // on the parent. Off unless the primary repo's workflow + url are set; gated
  // on gh like the other post-merge steps.
  const qaPrimary = qaConfigFor(process.env);
  // Everything the step needs, built only when it is on, so a disabled step
  // neither aborts startup on a bad timeout nor resolves a default branch.
  const buildQa = async () => {
    const qaTimeoutMinutes = Number(envOr("QA_SESSION_TIMEOUT_MINUTES", "45"));
    if (!Number.isFinite(qaTimeoutMinutes) || qaTimeoutMinutes <= 0) {
      throw new Error("QA_SESSION_TIMEOUT_MINUTES must be a positive number");
    }
    const primaryBranch = await resolveDefaultBranch(codebasePath);
    const ghFor = (repo?: string) => extraRunners.find((r) => r.repo === repo)?.run ?? gh;
    // The deploy workflow runs on each repo's own default branch, which is not
    // always the primary repo's. Resolved once per repo; a failed lookup falls
    // back to the primary branch rather than parking the unit in awaiting-deploy.
    const branchCache = new Map<string, string>();
    const branchFor = async (repo?: string) => {
      if (!repo) return primaryBranch;
      const cached = branchCache.get(repo);
      if (cached) return cached;
      try {
        const branch = await defaultBranch(ghFor(repo), repo);
        if (branch) branchCache.set(repo, branch);
        return branch || primaryBranch;
      } catch (err) {
        console.log(`[qa] default branch of ${repo} failed, using ${primaryBranch}: ${err}`);
        return primaryBranch;
      }
    };
    const slugCache = new Map<string, { owner: string; name: string }>();
    const slugFor = async (repo?: string) => {
      if (repo) {
        const [owner, name] = repo.split("/");
        return { owner, name };
      }
      const cached = slugCache.get("");
      if (cached) return cached;
      const slug = await repoSlug(gh);
      slugCache.set("", slug);
      return slug;
    };
    return {
      listMergedPRs: async () => prLabelFilter(await listAllMergedPRs()),
      fetchFamily: (identifier: string) => fetchIssueFamily(apiKey, identifier),
      fetchState: async (identifier: string) => (await fetchIssueState(apiKey, identifier)).name,
      clearedStates,
      configFor: (repo?: string) => qaConfigFor(process.env, repo),
      mergeCommit: (pr: number, repo?: string) => prMergeCommit(ghFor(repo), pr),
      deployedHeadShas: async (workflow: string, repo?: string) =>
        listSuccessfulRunHeadShas(ghFor(repo), workflow, await branchFor(repo)),
      isAncestorOrEqual: async (base: string, head: string, repo?: string) => {
        try {
          const status = await compareStatus(ghFor(repo), await slugFor(repo), base, head);
          return status === "identical" || status === "ahead";
        } catch (err) {
          console.log(`[qa] compare ${base.slice(0, 8)}...${head.slice(0, 8)} failed: ${err}`);
          return false;
        }
      },
      hasMarker: async (issueId: string) => (await fetchMarkedCommentBody(apiKey, issueId, QA_MARKER)) !== "",
      activeCount: () => countAssignedInState(apiKey, progressContext.viewerId, stateName, labelFilter, fetch, rejectLabel),
      maxInProgress,
      sessionTimeoutMs: qaTimeoutMinutes * 60_000,
    };
  };
  const qa = qaPrimary && prReview ? await buildQa() : null;
  console.log(
    qa
      ? `[yimbot] qa step ON: how-to-test comments on parents after nonprod deploy (${qaPrimary!.workflow})`
      : `[yimbot] qa step OFF${qaPrimary && !prReview ? " (gh unavailable)" : ""}`,
  );

  // Ready step config. AUTO_READY_LABEL is on unless explicitly disabled with a
  // recognized off-value. Gated on the same gh-availability signal as
  // review/cleanup/advance (prReview !== null), reusing its PR-signal closures.
  const autoReadyLabel = !["false", "off", "no", "0"].includes(envOr("AUTO_READY_LABEL", "true").toLowerCase());
  const readySoakMinutes = Number(envOr("READY_SOAK_MINUTES", "10"));
  const readySoakMs = (Number.isFinite(readySoakMinutes) && readySoakMinutes >= 0 ? readySoakMinutes : 10) * 60_000;
  const readyMaxQueued = Number(envOr("READY_MAX_QUEUED", "3"));
  const maxQueued = Number.isInteger(readyMaxQueued) && readyMaxQueued >= 0 ? readyMaxQueued : 3;
  const readyMaxAwaiting = Number(envOr("READY_MAX_AWAITING_REVIEW", "-1"));
  const maxAwaitingReview = Number.isInteger(readyMaxAwaiting) && readyMaxAwaiting >= 0 ? readyMaxAwaiting : undefined;
  const ready =
    autoReadyLabel && prReview
      ? {
          listOpenPRs: prReview.listOpenPRs,
          unresolvedInfo: prReview.unresolvedInfo,
          mergeableInfo: prReview.mergeableInfo,
          checksInfo: prReview.checksInfo,
          prState: (n: number) => prState(runnerFor(n), n),
          addLabel: (n: number, label: string) => addLabel(runnerFor(n), n, label),
          queueGate,
          mergesManually,
          label: readyLabelName,
          blockedLabel: blockedLabelName,
          soakMs: readySoakMs,
          maxQueued,
          maxAwaitingReview,
        }
      : null;
  // Preview step: share the codebase repo's preview environments (PREVIEW_LABEL,
  // default "preview") among the bot's PRs, never more than PREVIEW_CAP labeled
  // repo-wide (default 10, the same cap the repo's own gate enforces). Only on
  // when the repo defines the label, so repos without previews are left alone.
  const autoPreview = !["false", "off", "no", "0"].includes(envOr("AUTO_PREVIEW", "true").toLowerCase());
  const previewLabel = envOr("PREVIEW_LABEL", "preview");
  const previewCapRaw = Number(envOr("PREVIEW_CAP", "10"));
  const previewCap = Number.isInteger(previewCapRaw) && previewCapRaw >= 0 ? previewCapRaw : 10;
  let preview: Omit<PreviewDeps, "log"> | null = null;
  let previewOffReason = "";
  if (!autoPreview) previewOffReason = "AUTO_PREVIEW is off";
  else if (!prReview) previewOffReason = "PR review is not configured (needs autonomous mode and a codebase)";
  if (autoPreview && prReview) {
    try {
      if (await repoLabelExists(gh, previewLabel)) {
        const s = await repoSlug(gh);
        const slugText = `${s.owner}/${s.name}`;
        const fixable = prReview.listFixableOpenPRs;
        preview = {
          listOpenPRs: fixable,
          listRepoLabeled: () => listLabeledPrNumbers(gh, previewLabel),
          prState: (n) => prState(gh, n),
          prFiles: (n) => prFiles(gh, n),
          hasPath: (sha, path) => pathExistsAt(gh, slugText, sha, path),
          addLabel: (n, label) => addLabel(gh, n, label),
          removeLabel: (n, label) => removeLabel(gh, n, label),
          label: previewLabel,
          cap: previewCap,
        };
      } else {
        previewOffReason = `no "${previewLabel}" label in the repo`;
      }
    } catch (err) {
      previewOffReason = `label lookup failed (${err})`;
    }
  }
  console.log(
    preview
      ? `[yimbot] preview step ON: up to ${previewCap} "${previewLabel}" PRs repo-wide, released on approval`
      : `[yimbot] preview step OFF (${previewOffReason})`,
  );
  // Owner confirmation step: the ticket's creator checks a gated PR's feature
  // env before review. Rides on the preview step, whose label means an env.
  const autoOwnerConfirm = !isOff(envOr("AUTO_OWNER_CONFIRM", "true"));
  const reminderHours = ownerReminderHours(process.env.OWNER_REMINDER_HOURS);
  let ownerConfirm: WatcherConfig["ownerConfirm"] = null;
  let ownerConfirmOffReason = "";
  if (!autoOwnerConfirm) ownerConfirmOffReason = "AUTO_OWNER_CONFIRM is off";
  else if (!preview || !prReview) ownerConfirmOffReason = "the preview step is off";
  if (autoOwnerConfirm && preview && prReview) {
    const ensureOwnerLabel = () => ensureRepoLabel(gh, OWNER_CONFIRM_LABEL, "Ticket owner confirmed the feature env");
    try {
      await ensureOwnerLabel();
    } catch (err) {
      console.log(`[yimbot] "${OWNER_CONFIRM_LABEL}" label setup failed, retrying on the first confirm (${err})`);
    }
    // Sessions add the gate label to the PRs they gate, so it has to exist first;
    // the step retries this every tick until it succeeds.
    const ensureGateLabel = untilSucceeds(() =>
      ensureRepoLabel(gh, OWNER_GATE_LABEL, "Waits for the ticket owner to confirm the feature env"),
    );
    await ensureGateLabel().catch((err) => console.log(`[yimbot] "${OWNER_GATE_LABEL}" label setup failed, retrying each tick (${err})`));
    ownerConfirm = {
      listOpenPRs: prReview.listFixableOpenPRs,
      prState: (n) => prState(gh, n),
      headSha: (n) => prHeadSha(gh, n),
      prBody: (n) => prBody(gh, n),
      walkResult: async (n, sha) => {
        if (await hasPrCommentWith(gh, n, previewWalkMarker(sha, "pass"))) return "pass";
        return (await hasPrCommentWith(gh, n, previewWalkMarker(sha, "fail"))) ? "fail" : null;
      },
      prLifecycle: (n) => prLifecycle(gh, n),
      ensureGateLabel,
      envLiveFor: (_n, sha) => previewBuiltFor(gh, sha),
      addLabel: ensuringLabel(ensureOwnerLabel, (n, label) => addLabel(gh, n, label)),
      markReady: (n) => markPrReadyForReview(gh, n),
      updateBranch: (n) => updateBranch(gh, n),
      previewLabel,
      liveLabel: "preview-live",
      reminderMs: reminderHours * 60 * 60_000,
      reviewStateName,
    };
  }
  // Sessions read this to decide whether a PR they open waits for its owner.
  writeOwnerConfirmStatus(ownerConfirm !== null);
  console.log(
    ownerConfirm
      ? `[yimbot] owner confirm step ON: pinging ticket owners on live "${previewLabel}" envs, reminding every ${reminderHours}h`
      : `[yimbot] owner confirm step OFF (${ownerConfirmOffReason})`,
  );
  console.log(
    ready
      ? `[yimbot] ready step ON: adding "${readyLabelName}" label to clean PRs (autonomous only, ${readySoakMs / 60_000}m soak, up to ${maxQueued} approved PRs queued, ${maxAwaitingReview === undefined ? "no cap" : `max ${maxAwaitingReview}`} awaiting review, never removed)`
      : `[yimbot] ready step OFF${autoReadyLabel ? " (gh unavailable)" : ""}`,
  );

  // Blocked-by handling: defer claiming and move back In-Progress tickets whose
  // blocker has no merged PR. Gated on the same gh-availability signal as the
  // other gh-backed steps; reuses listMyMergedPRs.
  // Deliberately unfiltered: this list answers "has my blocker merged?", and a
  // blocker can live on the other instance's slice of the board. Filtering it
  // would leave a ticket blocked forever behind a merged bot PR.
  const blocked = prReview ? { listMergedPRs: listAllMergedPRs } : null;

  // Self-improvement jobs open draft PRs on the repo yimbot runs from, so they
  // get their own gh runner there. Off unless AUTO_SELF_IMPROVE is on and gh works.
  const selfImproveHour = Number(envOr("SELF_IMPROVE_HOUR", "0"));
  const selfRun = ghRunner(yimbotRepoRoot());
  // Master access is read from the upstream repo, and only when this checkout is a
  // clone of it, so a fork never reads its own permission as the master's.
  const selfSlug = prReview ? await repoSlug(selfRun).catch(() => null) : null;
  const masterFlag = isOn(envOr("YIMBOT_MASTER", "false"));
  if (masterFlag && prReview && !isYimbotRepo(selfSlug)) {
    console.log(`[yimbot] master mode needs ${yimbotRepoRoot()} to be a clone of ${YIMBOT_REPO}`);
  }
  const masterAccess = isYimbotRepo(selfSlug) ? await fetchMasterAccess(selfRun, YIMBOT_REPO) : NO_MASTER_ACCESS;
  const master = masterStatus(masterFlag, masterAccess);
  if (master.reason) console.log(`[yimbot] ${master.reason}`);
  console.log(`[yimbot] ${master.master ? "master" : "not master"}`);
  const autoSelfImprove = !isOff(envOr("AUTO_SELF_IMPROVE", "false"));
  const selfImprove =
    prReview && selfImproveAllowed(autoSelfImprove, master.master)
      ? {
          repoRoot: yimbotRepoRoot(),
          reapStaleMs: selfImproveReapStaleMinutes(process.env.SELF_IMPROVE_REAP_STALE_MINUTES) * 60 * 1000,
          hour: Number.isInteger(selfImproveHour) && selfImproveHour >= 0 && selfImproveHour <= 23 ? selfImproveHour : 0,
          jobEnabled: (job: { settingKey: string }) => !isOff(envOr(job.settingKey, "true")),
          prForBranch: (branch: string) => prNumberForBranch(selfRun, branch),
          openSelfImprovePrs: () => countOpenSelfImprovePrs(selfRun),
        }
      : null;
  // Master merge reviews and merges yimbot PRs. Needs a resolved viewer login and
  // repo slug; any failed lookup leaves the step off.
  let masterMerge: { deps: MasterMergeDeps } | null = null;
  const masterMergeOn = masterMergeEnabled({
    gh: prReview !== null,
    master: master.master,
    flag: envOr("AUTO_MASTER_MERGE", "false"),
    login: masterAccess.login,
  });
  if (masterMergeOn && selfSlug) {
    // An empty cwd keeps the owner's CLAUDE.md and project memory out of a review whose findings are public.
    const reviewDir = mkdtempSync(join(tmpdir(), "yimbot-master-review-"));
    const reviewRun = runHeadless(envOr("IMPL_MODEL", "sonnet"), reviewDir, undefined, undefined, withoutApiKey(), {
      restricted: true,
    });
    masterMerge = {
      deps: {
        enabled: () => true,
        authors: masterAuthors(envOr("MASTER_MERGE_AUTHORS", ""), masterAccess.login),
        listPrs: () => listYimbotPrs(selfRun),
        checks: (n) => checksInfo(selfRun, n),
        mergeable: (n) => mergeableInfo(selfRun, n),
        unresolved: (n) => unresolvedThreadInfo(selfRun, selfSlug, n, masterAccess.login),
        prState: (n) => prState(selfRun, n),
        changesRequested: async (n) => (await humanChangesRequested(selfRun, n, new Set())).requested,
        files: (n) => prFiles(selfRun, n),
        diff: (n) => prDiff(selfRun, n),
        review: reviewRun,
        comment: (n, body) => commentOnPr(selfRun, n, body),
        markReady: (n) => markPrReadyForReview(selfRun, n),
        merge: (n, headSha) => squashMergePr(selfRun, YIMBOT_REPO, n, headSha),
        loadState: loadMasterMergeState,
        saveState: saveMasterMergeState,
        onMerged: (pr) => emitEvent(masterMergedEvent(pr)),
        onFindings: (pr, findings) => emitEvent(masterFindingsEvent(pr, findings)),
        log: (msg) => console.log(`[master-merge] ${msg}`),
      },
    };
  }
  // A blocker stops blocking once it reaches the merge state: Done is too late,
  // since that column means released. The review state counts too (it is past
  // merge), as does any completed/canceled state, by type.
  console.log(
    blocked
      ? `[yimbot] blocked-by handling ON: deferring + moving back tickets whose blocker is short of "${mergedStateName}"`
      : "[yimbot] blocked-by handling OFF (gh unavailable)",
  );

  console.log(
    `[yimbot] watching "${teamName}": deploy on "${stateName}", ready-to-test flag on "${reviewStateName}", every ${heartbeatIntervalMinutes}m; syncing ${codebasePath}`,
  );
  console.log(
    `[yimbot] mode: ${readMode()} (toggle with 'm' on the board); trusted reviewers: [${[...trustedReviewers].join(", ")}]`,
  );
  console.log(
    autoClaim
      ? `[yimbot] auto-claim ON: from "${todoStateName}" in the active cycle, up to ${maxInProgress} in progress, ${claimsPerHeartbeat} per heartbeat; skipping labels [${riskLabels.join(", ")}]${maxEstimate !== null ? `; estimates <= ${maxEstimate}` : ""}`
      : "[yimbot] auto-claim OFF",
  );
  console.log(
    readRefineEnabled(autoRefine)
      ? `[yimbot] refine step ON: sizing unestimated Backlog/Todo tickets for ${refineAssigneeIds.length} user(s), up to ${maxRefining} at a time (toggle with 'R' on the board)`
      : "[yimbot] refine step OFF (toggle with 'R' on the board)",
  );
  if (selfImprove) {
    console.log(`[yimbot] self-improve ON: draft PRs on ${yimbotRepoRoot()}, jobs start at or after ${selfImprove.hour}:00`);
  } else if (prReview && autoSelfImprove && !master.master) {
    console.log("[yimbot] self-improve OFF: AUTO_SELF_IMPROVE is on but it needs YIMBOT_MASTER on a master machine");
  } else {
    console.log("[yimbot] self-improve OFF");
  }
  console.log(
    masterMerge
      ? `[yimbot] master merge ON: reviewing and merging PRs by [${[...masterMerge.deps.authors].join(", ")}] on ${yimbotRepoRoot()}`
      : "[yimbot] master merge OFF",
  );
  console.log(`[yimbot] label filter: ${describeLabelFilter(labelFilter)}`);

  const stop = startWatcher({
    apiKey,
    labelFilter,
    progressContext,
    reviewContext,
    spikeReviewContext,
    doneStateName: envOr("DONE_STATE_NAME", "Done"),
    heartbeatIntervalMinutes,
    diskLow: () => diskState.low,
    reapStaleMs: reapStaleMinutes * 60 * 1000,
    clearedStates,
    claim: {
      autoClaim,
      flagArchivePrecheck: flagArchivePrecheck ? (key) => flagArchivePrecheck(key, codebasePath) : undefined,
      riskLabels,
      rejectLabel,
      afterReleaseLabel,
      labelFilter,
      maxInProgress,
      claimsPerHeartbeat,
      maxEstimate,
      todoContext,
      progressStateName: stateName,
    },
    refine: { autoRefineDefault: autoRefine, maxRefining, labelFilter: refineLabelFilter, assigneeIds: refineAssigneeIds },
    selfImprove,
    masterMerge,
    prReview,
    cleanup,
    advance,
    mergedSync,
    qa,
    ready,
    preview,
    ownerConfirm,
    blocked,
    dependencyScan,
  });

  // Re-entrancy guard: a sync that runs longer than one interval must not overlap
  // with the next tick's sync.
  let syncing = false;
  const safeSync = async (): Promise<void> => {
    if (syncing) return;
    syncing = true;
    try {
      await pullCodebase(codebasePath);
    } finally {
      syncing = false;
    }
  };
  void safeSync();
  const syncTimer = setInterval(() => void safeSync(), heartbeatIntervalMinutes * 60 * 1000);

  // A go-build work dir untouched this long belongs to a build that was killed.
  const GO_BUILD_DIR_MAX_AGE_MS = 60 * 60 * 1000;
  // One trim at a time: the routine sweep and the disk guard's emergency sweep
  // share this latch, so a slow walk of a huge cache never runs twice at once.
  let trimming = false;
  const safeTrim = async (maxAgeMs: number, label: string): Promise<void> => {
    if (trimming) return;
    trimming = true;
    try {
      const dir = await goCacheDir();
      if (!dir) return;
      const { removed, freedBytes } = await trimGoCache(dir, maxAgeMs);
      if (removed > 0) {
        console.log(`[go-cache] ${label}: removed ${removed} entries, freed ${(freedBytes / 1e9).toFixed(1)}G`);
      }
      const swept = await sweepGoBuildDirs(["/tmp", tmpdir()], GO_BUILD_DIR_MAX_AGE_MS);
      if (swept.removed > 0) {
        console.log(`[go-cache] removed ${swept.removed} abandoned go-build work dirs, freed ${(swept.freedBytes / 1e9).toFixed(1)}G`);
      }
    } catch (err) {
      console.warn(`[go-cache] trim failed: ${err}`);
    } finally {
      trimming = false;
    }
  };
  const routineTrim = () => safeTrim(goCacheMaxAgeHours * 60 * 60 * 1000, `unused for ${goCacheMaxAgeHours}h`);
  let trimTimer: NodeJS.Timeout | undefined;
  if (goCacheTrim) {
    void routineTrim();
    // Every 15 minutes rather than hourly: with many worktrees building, the
    // cache has grown 50G+ between hourly sweeps.
    trimTimer = setInterval(() => void routineTrim(), 15 * 60 * 1000);
  }

  // Disk guard, checked every minute (a statfs per volume is cheap). Watches
  // Claude Code's temp dir (/tmp/claude-<uid>), the worktrees and the Go cache.
  let checkingDisk = false;
  const safeDiskCheck = async (): Promise<void> => {
    if (checkingDisk) return;
    checkingDisk = true;
    try {
      const goDir = goCacheTrim ? await goCacheDir() : null;
      const paths = ["/tmp", tmpdir(), worktreesDir, ...(goDir ? [goDir] : [])];
      await checkDisk(diskState, {
        free: () => volumes(paths),
        lowBytes: diskLowBytes,
        highBytes: diskRecoverBytes,
        relieve: async () => {
          if (goCacheTrim) {
            await safeTrim(goCacheEmergencyMaxAgeMinutes * 60 * 1000, `disk low, unused for ${goCacheEmergencyMaxAgeMinutes}m`);
          }
        },
        log: (msg) => console.warn(`[disk] ${msg}`),
      });
    } catch (err) {
      console.warn(`[disk] check failed: ${err}`);
    } finally {
      checkingDisk = false;
    }
  };
  void safeDiskCheck();
  const diskTimer = setInterval(() => void safeDiskCheck(), 60 * 1000);

  return () => {
    clearInterval(syncTimer);
    clearInterval(trimTimer);
    clearInterval(diskTimer);
    stop();
  };
}
