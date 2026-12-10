import { parseMergeAfter, type PrDep } from "./pr-order.ts";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { hasWriteAccess, NO_MASTER_ACCESS, type MasterAccess } from "./master.ts";
import { observeReach } from "./reach.ts";

const execFileAsync = promisify(execFile);

// `repo` is the owner/name slug when the PR lives in one of EXTRA_REPOS;
// absent for the codebase repo, which is what every other reader assumes.
export type OpenPR = { number: number; headRefName: string; isDraft: boolean; title?: string; repo?: string; mergeAfter?: PrDep[] };
export type RepoSlug = { owner: string; name: string };

// Injectable `gh` invoker: takes CLI args, resolves to stdout. The default shells
// out to gh with a fixed cwd so the repo resolves from that checkout's origin.
// Async so the network round-trip never blocks the heartbeat's event loop.
export type GhRunner = (args: string[]) => Promise<string>;

type ExecGh = (
  cmd: string,
  args: string[],
  opts: { cwd: string; encoding: "utf8"; maxBuffer: number; env?: NodeJS.ProcessEnv },
) => Promise<{ stdout: string }>;

// `repo` (owner/name) points gh at one of EXTRA_REPOS through GH_REPO, which
// the pr and label subcommands honour; `repo view` does not (it reads the cwd's
// origin, so repoSlug is only ever asked of the codebase runner) and `api
// graphql` takes the slug as query variables instead. The cwd stays the
// codebase checkout either way.
export function ghRunner(cwd: string, repo?: string, exec: ExecGh = execFileAsync): GhRunner {
  const env = repo ? { ...process.env, GH_REPO: repo } : undefined;
  return async (args) => {
    // Wrapped so the board can warn when GitHub stops answering. gh folds its
    // stderr into the rejection, so a transport failure ("no route to host",
    // "could not resolve host") is visible there; a 404 or a rejected flag is
    // not a reachability problem.
    const { stdout } = await observeReach("github", () =>
      exec("gh", args, { cwd, encoding: "utf8", maxBuffer: 10 * 1024 * 1024, env }),
    );
    return stdout;
  };
}

export function parseOpenPRs(json: string, repo?: string): OpenPR[] {
  const rows = JSON.parse(json) as (OpenPR & { body?: string })[];
  return rows.map((r) => {
    const mergeAfter = parseMergeAfter(r.body ?? "", repo);
    return {
      number: r.number,
      headRefName: r.headRefName,
      isDraft: r.isDraft,
      ...(r.title ? { title: r.title } : {}),
      ...(repo ? { repo } : {}),
      ...(mergeAfter.length > 0 ? { mergeAfter } : {}),
    };
  });
}

// The viewer's open PRs in the runner's repo (drafts included; callers filter).
// `repo` tags each row when the runner points at an extra repo.
export async function listMyOpenPRs(run: GhRunner, repo?: string): Promise<OpenPR[]> {
  return parseOpenPRs(
    await run(["pr", "list", "--author", "@me", "--state", "open", "--json", "number,headRefName,isDraft,title,body", "--limit", "100"]),
    repo,
  );
}

export type MergedPR = { number: number; headRefName: string; repo?: string; mergedAt?: string };

export function parseMergedPRs(json: string, repo?: string): MergedPR[] {
  const rows = JSON.parse(json) as MergedPR[];
  return rows.map((r) => ({
    number: r.number,
    headRefName: r.headRefName,
    ...(repo ? { repo } : {}),
    ...(r.mergedAt ? { mergedAt: r.mergedAt } : {}),
  }));
}

// The viewer's merged PRs in the runner's repo. Bounded to the 100 most recent:
// a worktree whose PR merged more than 100 merges ago is not a realistic case.
export async function listMyMergedPRs(run: GhRunner, repo?: string): Promise<MergedPR[]> {
  return listMergedPRsBy(run, "@me", repo);
}

// Merged PRs by any author ("@me" or a login), same 100-PR bound.
export async function listMergedPRsBy(run: GhRunner, author: string, repo?: string): Promise<MergedPR[]> {
  return parseMergedPRs(
    await run(["pr", "list", "--author", author, "--state", "merged", "--json", "number,headRefName,mergedAt", "--limit", "100"]),
    repo,
  );
}

// A closed PR row: `--state closed` returns merged PRs too, so `mergedAt`
// distinguishes a truly closed-unmerged PR (null) from a merged one (a timestamp).
type ClosedPRRow = { number: number; headRefName: string; mergedAt: string | null };

export function parseClosedUnmergedPRs(json: string): MergedPR[] {
  const rows = JSON.parse(json) as ClosedPRRow[];
  return rows
    .filter((r) => r.mergedAt === null)
    .map((r) => ({ number: r.number, headRefName: r.headRefName }));
}

// The viewer's CLOSED-but-not-merged PRs (spikes, abandoned or superseded work):
// their worktree/session is never caught by the merged-PR reaper. gh's
// `--state closed` also returns merged PRs, hence the mergedAt filter above.
// Bounded to the 100 most recent, matching listMyMergedPRs.
export async function listMyClosedUnmergedPRs(run: GhRunner): Promise<MergedPR[]> {
  return parseClosedUnmergedPRs(
    await run(["pr", "list", "--author", "@me", "--state", "closed", "--json", "number,headRefName,mergedAt", "--limit", "100"]),
  );
}

// owner/name of the repo gh resolves in the runner's cwd — needed as GraphQL
// variables for the review-thread query below.
export async function repoSlug(run: GhRunner): Promise<RepoSlug> {
  const data = JSON.parse(await run(["repo", "view", "--json", "owner,name"])) as {
    owner: { login: string };
    name: string;
  };
  return { owner: data.owner.login, name: data.name };
}

const THREADS_QUERY =
  "query($owner:String!,$name:String!,$number:Int!){" +
  "repository(owner:$owner,name:$name){" +
  "pullRequest(number:$number){reviewThreads(first:100){nodes{isResolved " +
  "comments(last:1){nodes{createdAt author{login}}}}}}}}";

export type UnresolvedInfo = {
  count: number;
  newestOtherCommentAt: number | null;
  newestTrustedCommentAt: number | null;
  newestHumanCommentAt: number | null;
};

function newerOf(cur: number | null, at: number): number {
  return cur === null || at > cur ? at : cur;
}

type ThreadNode = {
  isResolved: boolean;
  comments: { nodes: { createdAt: string; author: { login: string } | null }[] };
};

// Unresolved-thread summary for a PR. `count` is the number of unresolved threads
// (any author). The `newest*At` fields are the newest latest-comment timestamps
// (epoch ms) among unresolved threads whose latest comment is NOT the viewer's,
// or null when there is none: `newestOtherCommentAt` over all such comments,
// split into trusted (login in `trusted`, e.g. Copilot's review bot) and human
// (everyone else). Supervised mode spawns fixes on the trusted split only and
// flags the human split for a person.
export function parseUnresolvedInfo(json: string, viewer: string, trusted: Set<string> = new Set()): UnresolvedInfo {
  const data = JSON.parse(json) as {
    data: { repository: { pullRequest: { reviewThreads: { nodes: ThreadNode[] } } } };
  };
  const unresolved = data.data.repository.pullRequest.reviewThreads.nodes.filter((n) => !n.isResolved);
  let newestOther: number | null = null;
  let newestTrusted: number | null = null;
  let newestHuman: number | null = null;
  for (const t of unresolved) {
    const latest = t.comments.nodes.at(-1);
    if (!latest) continue;
    if (latest.author && latest.author.login === viewer) continue;
    const at = Date.parse(latest.createdAt);
    if (Number.isNaN(at)) continue;
    newestOther = newerOf(newestOther, at);
    if (latest.author && trusted.has(latest.author.login.toLowerCase())) {
      newestTrusted = newerOf(newestTrusted, at);
    } else {
      newestHuman = newerOf(newestHuman, at);
    }
  }
  return {
    count: unresolved.length,
    newestOtherCommentAt: newestOther,
    newestTrustedCommentAt: newestTrusted,
    newestHumanCommentAt: newestHuman,
  };
}

export async function unresolvedThreadInfo(
  run: GhRunner,
  slug: RepoSlug,
  prNumber: number,
  viewer: string,
  trusted: Set<string> = new Set(),
): Promise<UnresolvedInfo> {
  return parseUnresolvedInfo(
    await run([
      "api", "graphql",
      "-f", `query=${THREADS_QUERY}`,
      "-f", `owner=${slug.owner}`,
      "-f", `name=${slug.name}`,
      "-F", `number=${prNumber}`,
    ]),
    viewer,
    trusted,
  );
}

export type CiState = "passing" | "failing" | "pending" | "none";
export type ChecksInfo = { state: CiState; headSha: string };

// CheckRun.conclusion values that mean the check failed. NEUTRAL/SKIPPED/SUCCESS
// are not failures. A null conclusion means the run hasn't finished (pending).
const FAILING_CONCLUSIONS = new Set(["FAILURE", "TIMED_OUT", "CANCELLED", "STARTUP_FAILURE", "ACTION_REQUIRED"]);

type RollupNode = {
  name?: string;
  context?: string;
  status?: string;
  conclusion?: string | null;
  state?: string;
  workflowName?: string;
  startedAt?: string;
  completedAt?: string;
};

// GitHub keeps every historical run of a check in the rollup, so a check that was
// cancelled and later reran to green appears twice. Only the latest run per check
// reflects the PR's real state (it's what the GitHub UI shows), so collapse each
// check to its most recent run before classifying. A stale CANCELLED/FAILURE run
// would otherwise flip the whole rollup to failing. CheckRuns are keyed by
// workflow + name and ordered by startedAt (fallback completedAt); StatusContexts
// carry no timestamps but the API already returns one row per context, so they key
// by context and never collide. A freshly queued rerun reports no timestamps at
// all; rank it as newest (not oldest) so it wins over the prior completed run and
// the rollup reads pending instead of green.
function latestPerCheck(nodes: RollupNode[]): RollupNode[] {
  const rank = (n: RollupNode) => n.startedAt ?? n.completedAt ?? "￿";
  const latest = new Map<string, RollupNode>();
  for (const n of nodes) {
    const key =
      n.context !== undefined ? `ctx:${n.context}` : `run:${n.workflowName ?? ""}::${n.name ?? ""}`;
    const prev = latest.get(key);
    if (!prev || rank(n) >= rank(prev)) latest.set(key, n);
  }
  return [...latest.values()];
}

// CI summary for a PR from `gh pr view --json headRefOid,statusCheckRollup`.
// `failing` takes precedence over `pending`: a check that concluded red on this
// head will not turn green without a new push (a rerun shows up as a newer node,
// see latestPerCheck), so waiting for the rest of the run only delays the CI fix
// and lets a labeled PR read as "ready to merge" for as long as the slowest job
// takes. `pending` means every check so far is green or still running. A rollup node is a CheckRun
// (status + conclusion) or a StatusContext (state); classify off whichever fields
// are present so a missing __typename never misreads a node. Aviator's own check is
// always dropped: it sits in progress on every open PR until the ready label queues
// it, so counting it would hold the label back forever, and a queue failure is the
// blocked flow's to handle. `ignore` drops further checks (by CheckRun name or
// StatusContext context) an operator lists in IGNORE_CHECKS.
export function parseChecksInfo(json: string, ignore?: (name: string) => boolean): ChecksInfo {
  const data = JSON.parse(json) as { headRefOid: string; statusCheckRollup: RollupNode[] };
  const nodes = latestPerCheck(data.statusCheckRollup ?? []).filter((n) => {
    const name = n.name ?? n.context ?? "";
    return !isAviatorCheck(name) && !ignore?.(name);
  });
  let pending = false;
  let failing = false;
  for (const n of nodes) {
    if ((n.status !== undefined && n.status !== "COMPLETED") || n.state === "PENDING" || n.state === "EXPECTED") {
      pending = true;
    }
    if ((n.conclusion != null && FAILING_CONCLUSIONS.has(n.conclusion)) || n.state === "FAILURE" || n.state === "ERROR") {
      failing = true;
    }
  }
  const state: CiState = nodes.length === 0 ? "none" : failing ? "failing" : pending ? "pending" : "passing";
  return { state, headSha: data.headRefOid };
}

export async function checksInfo(
  run: GhRunner,
  prNumber: number,
  ignore?: (name: string) => boolean,
): Promise<ChecksInfo> {
  return parseChecksInfo(await run(["pr", "view", String(prNumber), "--json", "headRefOid,statusCheckRollup"]), ignore);
}

type RuleNode = { type: string; parameters?: { required_status_checks?: { context: string }[] } };

// `gh api --paginate --slurp` returns one array per page; a single array is accepted too.
export function parseRequiredChecks(json: string): string[] {
  const parsed = JSON.parse(json) as RuleNode[] | RuleNode[][];
  const rules = (parsed as (RuleNode | RuleNode[])[]).flat();
  const contexts = rules
    .filter((rule) => rule.type === "required_status_checks")
    .flatMap((rule) => rule.parameters?.required_status_checks ?? [])
    .map((check) => check.context);
  return [...new Set(contexts)];
}

// Rulesets, not classic branch protection: the latter needs admin rights to read.
export async function requiredChecks(run: GhRunner, baseRef: string): Promise<string[]> {
  return parseRequiredChecks(
    await run(["api", `repos/{owner}/{repo}/rules/branches/${encodeURIComponent(baseRef)}`, "--paginate", "--slurp"]),
  );
}

export type MissingChecks = { missing: string[]; headSha: string; queued: boolean };

// A reported row can carry the workflow name, the bare job name, or a matrix suffix, while the
// ruleset context is whichever one the repo configured.
function reportedNames(node: RollupNode): string[] {
  const names = [node.name, node.context, node.workflowName && node.name ? `${node.workflowName} / ${node.name}` : undefined];
  return names.filter((n): n is string => !!n).flatMap((n) => [n, n.split(" / ").pop() as string]).map((n) => n.toLowerCase());
}

function satisfies(required: string, reported: string[]): boolean {
  const want = required.toLowerCase();
  return reported.some((name) => name === want || name.startsWith(`${want} (`));
}

function isAviatorCheck(name: string): boolean {
  return /aviator/i.test(name);
}

// Aviator's check stays pending while the PR sits in the merge queue.
function isQueued(nodes: RollupNode[]): boolean {
  return nodes.some((node) => {
    if (!isAviatorCheck(node.context ?? node.name ?? "")) return false;
    return node.state !== undefined ? node.state === "PENDING" : node.status !== "COMPLETED";
  });
}

// parseChecksInfo cannot see these: a required check that never started has no rollup row.
// A required check behind a path filter never reports on a PR that skips those paths, so it
// shows up here too; the ignore filter (IGNORE_CHECKS) is how an operator excludes it.
export async function missingRequiredChecks(
  run: GhRunner,
  prNumber: number,
  requiredFor: (baseRef: string) => Promise<string[]>,
  ignore?: (name: string) => boolean,
): Promise<MissingChecks> {
  const data = JSON.parse(
    await run(["pr", "view", String(prNumber), "--json", "headRefOid,baseRefName,statusCheckRollup"]),
  ) as { headRefOid: string; baseRefName: string; statusCheckRollup?: RollupNode[] };
  const nodes = data.statusCheckRollup ?? [];
  const reported = nodes.flatMap(reportedNames);
  const required = await requiredFor(data.baseRefName);
  const missing = required.filter((name) => !satisfies(name, reported) && !ignore?.(name));
  return { missing, headSha: data.headRefOid, queued: isQueued(nodes) };
}

// Thrown when the close went through but no reopen did. The cleanup step only tears a closed
// PR's worktree down once its ticket has landed, so the PR is recoverable by hand meanwhile.
export class PrLeftClosedError extends Error {
  constructor(prNumber: number, cause: unknown) {
    super(`PR #${prNumber} was closed and could not be reopened, reopen it by hand: ${cause}`);
    this.name = "PrLeftClosedError";
  }
}

const REOPEN_WAITS_MS = [2_000, 5_000];

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function closeAndReopenPr(
  run: GhRunner,
  prNumber: number,
  sleep: (ms: number) => Promise<void> = realSleep,
): Promise<void> {
  await run(["pr", "close", String(prNumber)]);
  for (let attempt = 0; ; attempt++) {
    try {
      await run(["pr", "reopen", String(prNumber)]);
      return;
    } catch (err) {
      if (attempt >= REOPEN_WAITS_MS.length) throw new PrLeftClosedError(prNumber, err);
      await sleep(REOPEN_WAITS_MS[attempt]);
    }
  }
}

export type MergeableState = "mergeable" | "conflicting" | "unknown";
export type MergeableInfo = { state: MergeableState; headSha: string };

// Mergeability summary for a PR from `gh pr view --json mergeable,headRefOid`.
// GitHub computes mergeability asynchronously, so a just-pushed PR reads UNKNOWN
// for a moment; only CONFLICTING (actual textual conflicts with the base) is
// actionable — MERGEABLE, UNKNOWN, and an absent field are all "do nothing",
// the same discipline the CI rollup applies to a pending run.
export function parseMergeableInfo(json: string): MergeableInfo {
  const data = JSON.parse(json) as { mergeable?: string; headRefOid: string };
  const state: MergeableState =
    data.mergeable === "CONFLICTING" ? "conflicting" : data.mergeable === "MERGEABLE" ? "mergeable" : "unknown";
  return { state, headSha: data.headRefOid };
}

export async function mergeableInfo(run: GhRunner, prNumber: number): Promise<MergeableInfo> {
  return parseMergeableInfo(await run(["pr", "view", String(prNumber), "--json", "mergeable,headRefOid"]));
}

export type BlockedInfo = { blocked: boolean; headSha: string };

// Whether a PR carries the merge-queue's "blocked" label, from
// `gh pr view <n> --json labels,headRefOid`. The queue (Aviator) adds the label
// when its combined-CI batch fails, so it is the trigger for the blocked-fix step.
// The match is exact on the configured name; `headSha` (from headRefOid) keys the
// per-head re-trigger dedup, the same discipline the CI and conflict steps use.
export function parseBlockedInfo(json: string, label: string): BlockedInfo {
  const data = JSON.parse(json) as { labels?: { name: string }[]; headRefOid: string };
  const blocked = (data.labels ?? []).some((l) => l.name === label);
  return { blocked, headSha: data.headRefOid };
}

export async function blockedInfo(run: GhRunner, prNumber: number, label: string): Promise<BlockedInfo> {
  return parseBlockedInfo(await run(["pr", "view", String(prNumber), "--json", "labels,headRefOid"]), label);
}

// Why the merge queue blocked a PR, read from its newest "failed to merge"
// comment. A "merge conflict detected" block with no failed checks names the
// queued PRs it collided with: not this PR's fault, so it only has to wait for
// them. Anything else (failed checks, no readable comment) needs a session.
export type BlockReason =
  | { kind: "conflict"; waitingOn: number[]; commentAt: string }
  | { kind: "other" };

const AVIATOR_AUTHOR_RE = /^aviator/i;

export function parseBlockReason(json: string): BlockReason {
  const data = JSON.parse(json) as { comments?: { author?: { login?: string }; body?: string; createdAt?: string }[] };
  const failures = (data.comments ?? []).filter(
    (c) => AVIATOR_AUTHOR_RE.test(c.author?.login ?? "") && /failed to merge:/i.test(c.body ?? ""),
  );
  const newest = failures[failures.length - 1];
  if (!newest) return { kind: "other" };
  const body = newest.body ?? "";
  if (!/failed to merge: merge conflict detected/i.test(body) || /failed checks:/i.test(body)) return { kind: "other" };
  const section = body.split(/potential conflicting pull requests:/i)[1] ?? "";
  const waitingOn = [...section.matchAll(/^\s*[*-]\s*\[(\d+)\b/gm)].map((m) => Number(m[1]));
  if (waitingOn.length === 0) return { kind: "other" };
  return { kind: "conflict", waitingOn: [...new Set(waitingOn)], commentAt: newest.createdAt ?? "" };
}

export async function blockReason(run: GhRunner, prNumber: number): Promise<BlockReason> {
  return parseBlockReason(await run(["pr", "view", String(prNumber), "--json", "comments"]));
}

// Changed file paths for a PR, with the head they belong to.
export function parsePrFiles(json: string): { headSha: string; files: string[] } {
  const d = JSON.parse(json) as { headRefOid: string; files?: { path: string }[] };
  return { headSha: d.headRefOid, files: (d.files ?? []).map((f) => f.path) };
}

export async function prFiles(run: GhRunner, prNumber: number): Promise<{ headSha: string; files: string[] }> {
  return parsePrFiles(await run(["pr", "view", String(prNumber), "--json", "headRefOid,files"]));
}

// Every open PR carrying `label`, with head SHA and changed files, in one call.
export function parseQueuedPrs(json: string): { n: number; headSha: string; files: string[] }[] {
  const rows = JSON.parse(json) as { number: number; headRefOid: string; files?: { path: string }[] }[];
  return rows.map((r) => ({ n: r.number, headSha: r.headRefOid, files: (r.files ?? []).map((f) => f.path) }));
}

export async function listQueuedPrs(run: GhRunner, label: string): Promise<{ n: number; headSha: string; files: string[] }[]> {
  return parseQueuedPrs(
    await run(["pr", "list", "--state", "open", "--label", label, "--limit", "100", "--json", "number,headRefOid,files"]),
  );
}

export type PrLifecycle = "open" | "merged" | "closed";

export function parsePrLifecycle(json: string): PrLifecycle {
  const { state } = JSON.parse(json) as { state: string };
  if (state === "MERGED") return "merged";
  return state === "CLOSED" ? "closed" : "open";
}

export function parseHolderNote(json: string): string | undefined {
  const { state, reviewDecision, mergeStateStatus } = JSON.parse(json) as {
    state?: string;
    reviewDecision?: string | null;
    mergeStateStatus?: string;
  };
  if (state !== "OPEN") return undefined;
  if (reviewDecision === "CHANGES_REQUESTED") return "changes requested";
  if (reviewDecision === "REVIEW_REQUIRED") return "needs approval";
  return mergeStateStatus === "BLOCKED" ? "blocked" : undefined;
}

// Filled by prLifecycle from the same gh call, so a waiting row can say its
// holder is stuck without a second read per PR per tick.
const holderNotes = new Map<number, string>();

export function holderNote(prNumber: number): string | undefined {
  return holderNotes.get(prNumber);
}

export async function prLifecycle(run: GhRunner, prNumber: number): Promise<PrLifecycle> {
  const json = await run(["pr", "view", String(prNumber), "--json", "state,reviewDecision,mergeStateStatus"]);
  const note = parseHolderNote(json);
  if (note) holderNotes.set(prNumber, note);
  else holderNotes.delete(prNumber);
  return parsePrLifecycle(json);
}

export type HumanChangesRequested = { requested: boolean; latestAt: number | null };

// Author-aware changes-requested from `gh pr view <n> --json latestReviews`
// (GitHub's latest review per author). Only a review by an author outside
// `trusted` counts as a human block; `latestAt` is the newest such review's
// submittedAt (epoch ms), which supervised mode compares against the last
// unflag to re-raise only on a re-submitted review.
export function parseHumanChangesRequested(json: string, trusted: Set<string>): HumanChangesRequested {
  const data = JSON.parse(json) as {
    latestReviews?: { author?: { login: string } | null; state?: string; submittedAt?: string }[];
  };
  let requested = false;
  let latestAt: number | null = null;
  for (const r of data.latestReviews ?? []) {
    if (r.state !== "CHANGES_REQUESTED") continue;
    if (r.author && trusted.has(r.author.login.toLowerCase())) continue;
    requested = true;
    const at = Date.parse(r.submittedAt ?? "");
    if (!Number.isNaN(at)) latestAt = newerOf(latestAt, at);
  }
  return { requested, latestAt };
}

export async function humanChangesRequested(
  run: GhRunner,
  prNumber: number,
  trusted: Set<string>,
): Promise<HumanChangesRequested> {
  return parseHumanChangesRequested(await run(["pr", "view", String(prNumber), "--json", "latestReviews"]), trusted);
}

// The label names currently on a PR from `gh pr view <n> --json labels`.
export function parseLabels(json: string): string[] {
  const data = JSON.parse(json) as { labels?: { name: string }[] };
  return (data.labels ?? []).map((l) => l.name);
}

export type PrState = { labels: string[]; isDraft: boolean; approved: boolean; changesRequested: boolean };

// Labels, the draft flag and approval together, from one `gh pr view`. The ready step
// needs both live: the open-PR listing it walks is a snapshot taken at tick
// start, and an operator queueing a PR mid-tick promotes it out of draft.
export function parsePrState(json: string): PrState {
  const { reviewDecision } = JSON.parse(json) as { reviewDecision?: string | null };
  return {
    labels: parseLabels(json),
    isDraft: parseIsDraft(json),
    approved: reviewDecision === "APPROVED",
    changesRequested: reviewDecision === "CHANGES_REQUESTED",
  };
}

export async function prState(run: GhRunner, prNumber: number): Promise<PrState> {
  return parsePrState(await run(["pr", "view", String(prNumber), "--json", "labels,isDraft,reviewDecision"]));
}

export function parseHeadPrNumbers(json: string): number[] {
  return (JSON.parse(json) as { number: number }[]).map((p) => p.number);
}

export async function prNumberForBranch(run: GhRunner, branch: string): Promise<number | null> {
  const numbers = parseHeadPrNumbers(await run(["pr", "list", "--head", branch, "--state", "all", "--json", "number"]));
  return numbers[0] ?? null;
}

export const SELF_IMPROVE_BRANCH_PREFIX = "chore/self-improve-";

export async function countOpenSelfImprovePrs(run: GhRunner): Promise<number> {
  const json = await run([
    "pr", "list", "--state", "open", "--search", `head:${SELF_IMPROVE_BRANCH_PREFIX}`, "--json", "number,headRefName",
  ]);
  const prs = JSON.parse(json) as { headRefName: string }[];
  return prs.filter((p) => p.headRefName.startsWith(SELF_IMPROVE_BRANCH_PREFIX)).length;
}

// Numbers of the open, same-repo PRs carrying `label`, any author. Fork PRs are
// left out, matching the preview gate's count.
export function parseLabeledPrNumbers(json: string): number[] {
  const rows = JSON.parse(json) as { number: number; isCrossRepository?: boolean }[];
  return rows.filter((r) => !r.isCrossRepository).map((r) => r.number);
}

export async function listLabeledPrNumbers(run: GhRunner, label: string): Promise<number[]> {
  return parseLabeledPrNumbers(
    await run(["pr", "list", "--state", "open", "--label", label, "--limit", "200", "--json", "number,isCrossRepository"]),
  );
}

// Whether `path` exists in the repo at `ref`: false on a 404, undefined when the
// read failed any other way (the caller retries rather than guessing).
export async function pathExistsAt(run: GhRunner, slug: string, ref: string, path: string): Promise<boolean | undefined> {
  try {
    await run(["api", `repos/${slug}/contents/${path}?ref=${ref}`, "--silent"]);
    return true;
  } catch (err) {
    return String(err).includes("HTTP 404") ? false : undefined;
  }
}

// Add / remove a single label on a PR. The gh stdout is discarded; a non-zero
// exit rejects (e.g. --add-label with a label that doesn't exist in the repo),
// which the caller catches and logs.
export async function addLabel(run: GhRunner, prNumber: number, label: string): Promise<void> {
  await run(["pr", "edit", String(prNumber), "--add-label", label]);
}

export async function removeLabel(run: GhRunner, prNumber: number, label: string): Promise<void> {
  await run(["pr", "edit", String(prNumber), "--remove-label", label]);
}

// The label names from `gh label list --json name` (an array of {name} rows,
// unlike the pr view shape parseLabels handles).
export function parseLabelNames(json: string): string[] {
  return (JSON.parse(json) as { name: string }[]).map((l) => l.name);
}

// Whether the repo defines the label. --search fuzzy-matches, so the parsed
// names are exact-matched here.
export async function repoLabelExists(run: GhRunner, label: string): Promise<boolean> {
  const names = parseLabelNames(await run(["label", "list", "--search", label, "--json", "name", "--limit", "100"]));
  return names.includes(label);
}

export async function ensureRepoLabel(run: GhRunner, name: string, description: string): Promise<void> {
  if (await repoLabelExists(run, name)) return;
  await run(["label", "create", name, "--description", description]);
}

// Whether a repo merges by hand: it has no Aviator config, so the ready label
// queues nothing there. Only a 404 means "no queue"; any other failure throws.
export async function repoMergesManually(run: GhRunner, slug: string): Promise<boolean> {
  try {
    await run(["api", `repos/${slug}/contents/.aviator/config.yml`, "--silent"]);
    return false;
  } catch (err) {
    if (String(err).includes("HTTP 404")) return true;
    throw err;
  }
}

export function parseIsDraft(json: string): boolean {
  return (JSON.parse(json) as { isDraft: boolean }).isDraft;
}

export async function prIsDraft(run: GhRunner, prNumber: number): Promise<boolean> {
  return parseIsDraft(await run(["pr", "view", String(prNumber), "--json", "isDraft"]));
}

// Promote a draft PR to ready-for-review.
export async function markPrReadyForReview(run: GhRunner, prNumber: number): Promise<void> {
  await run(["pr", "ready", String(prNumber)]);
}

// The TUI's r keypress: put the ready label on a PR, promoting a draft first
// (labeling a draft would queue a PR the merge queue cannot take). Rejects
// before any mutation when the repo lacks the label, with a message the status
// bar can show verbatim; gh's own --add-label failure text names the flag, not
// the fix.
export async function applyReadyLabel(run: GhRunner, prNumber: number, label: string): Promise<void> {
  if (!(await repoLabelExists(run, label))) {
    throw new Error(`label '${label}' does not exist in the repo`);
  }
  if (await prIsDraft(run, prNumber)) await markPrReadyForReview(run, prNumber);
  await addLabel(run, prNumber, label);
}

export function parseViewerLogin(json: string): string {
  return (JSON.parse(json) as { data: { viewer: { login: string } } }).data.viewer.login;
}

// The authenticated gh user's login -- used to exclude the daemon's own comments
// from the re-trigger recency signal.
export async function viewerLogin(run: GhRunner): Promise<string> {
  return parseViewerLogin(await run(["api", "graphql", "-f", "query=query{viewer{login}}"]));
}

export function parseViewerPermission(json: string): string {
  return (JSON.parse(json) as { viewerPermission?: string }).viewerPermission ?? "";
}

export async function fetchMasterAccess(run: GhRunner, repo: string): Promise<MasterAccess> {
  try {
    const [permissionJson, login] = await Promise.all([
      run(["repo", "view", repo, "--json", "viewerPermission"]),
      viewerLogin(run),
    ]);
    const permission = parseViewerPermission(permissionJson);
    return { login, permission, canEdit: hasWriteAccess(permission) };
  } catch {
    return NO_MASTER_ACCESS;
  }
}

export type YimbotPr = { number: number; headRefName: string; isDraft: boolean; author: string; headSha: string };

export function parseYimbotPrs(json: string): YimbotPr[] {
  const rows = JSON.parse(json) as {
    number: number;
    headRefName: string;
    isDraft: boolean;
    author?: { login?: string } | null;
    headRefOid: string;
  }[];
  return rows.map((r) => ({
    number: r.number,
    headRefName: r.headRefName,
    isDraft: r.isDraft,
    author: (r.author?.login ?? "").toLowerCase(),
    headSha: r.headRefOid,
  }));
}

export async function listYimbotPrs(run: GhRunner): Promise<YimbotPr[]> {
  return parseYimbotPrs(
    await run(["pr", "list", "--state", "open", "--json", "number,headRefName,isDraft,author,headRefOid", "--limit", "100"]),
  );
}

// --match-head-commit makes gh refuse the merge if the branch moved since review.
// --repo keeps gh off the local checkout, so --delete-branch only deletes the remote branch.
export async function squashMergePr(run: GhRunner, repo: string, prNumber: number, headSha: string): Promise<void> {
  await run(["pr", "merge", String(prNumber), "--repo", repo, "--squash", "--delete-branch", "--match-head-commit", headSha]);
}

export async function commentOnPr(run: GhRunner, prNumber: number, body: string): Promise<void> {
  await run(["pr", "comment", String(prNumber), "--body", body]);
}

// The PR's raw unified diff, for the review view. Returned verbatim;
// src/review-diff.ts owns the parsing.
export async function prDiff(run: GhRunner, prNumber: number): Promise<string> {
  return run(["pr", "diff", String(prNumber)]);
}

export async function prHeadSha(run: GhRunner, prNumber: number): Promise<string> {
  return (await run(["pr", "view", String(prNumber), "--json", "headRefOid", "--jq", ".headRefOid"])).trim();
}

// Merges the base branch into the PR branch (gh's default; --rebase would rewrite it).
export async function updateBranch(run: GhRunner, prNumber: number): Promise<void> {
  await run(["pr", "update-branch", String(prNumber)]);
}

export async function prBody(run: GhRunner, prNumber: number): Promise<string> {
  return (JSON.parse(await run(["pr", "view", String(prNumber), "--json", "body"])) as { body?: string | null }).body ?? "";
}

export async function hasPrCommentWith(run: GhRunner, prNumber: number, text: string): Promise<boolean> {
  const { comments } = JSON.parse(await run(["pr", "view", String(prNumber), "--json", "comments"])) as {
    comments?: { body: string }[];
  };
  return (comments ?? []).some((c) => c.body.includes(text));
}

// Whether gemini's preview workflow finished a build of `sha`. preview-live
// stays on a PR through a rebuild, so the label alone does not say which head is up.
export async function previewBuiltFor(run: GhRunner, sha: string): Promise<boolean> {
  const runs = JSON.parse(
    await run([
      "run", "list", "--workflow", "preview.yaml", "--commit", sha,
      "--json", "status,conclusion", "--limit", "20",
    ]),
  ) as { status: string; conclusion: string }[];
  return runs.some((r) => r.status === "completed" && r.conclusion === "success");
}

export function parseRunHeadShas(json: string): string[] {
  return (JSON.parse(json) as { headSha: string }[]).map((r) => r.headSha);
}

// Head shas of the successful runs of one workflow on one branch, newest first.
// 30 covers a day of busy deploys; the QA step only needs the most recent one
// that is at or past a merge commit.
export async function listSuccessfulRunHeadShas(run: GhRunner, workflow: string, branch: string): Promise<string[]> {
  return parseRunHeadShas(
    await run([
      "run", "list", "--workflow", workflow, "--branch", branch,
      "--status", "success", "--json", "headSha", "--limit", "30",
    ]),
  );
}

export function parseMergeCommit(json: string): string {
  const oid = (JSON.parse(json) as { mergeCommit: { oid: string } | null }).mergeCommit?.oid;
  if (!oid) throw new Error("no merge commit on PR");
  return oid;
}

export async function prMergeCommit(run: GhRunner, prNumber: number): Promise<string> {
  return parseMergeCommit(await run(["pr", "view", String(prNumber), "--json", "mergeCommit"]));
}

// GitHub's compare status for base...head: "identical", "ahead" (head is a
// descendant of base), "behind" or "diverged". Works for extra repos too, where
// the local checkout has no commits to walk.
export async function compareStatus(run: GhRunner, slug: RepoSlug, base: string, head: string): Promise<string> {
  return (await run(["api", `repos/${slug.owner}/${slug.name}/compare/${base}...${head}`, "--jq", ".status"])).trim();
}

// The default branch of one repo, by "owner/name" slug. `repo view` resolves the
// cwd's origin rather than GH_REPO, so the slug is passed explicitly and this
// works for an EXTRA_REPOS runner too.
export async function defaultBranch(run: GhRunner, slug: string): Promise<string> {
  return (await run(["repo", "view", slug, "--json", "defaultBranchRef", "--jq", ".defaultBranchRef.name"])).trim();
}

export type PrReviewMeta = {
  title: string;
  body: string;
  headSha: string;
  additions: number;
  deletions: number;
};

// The slice the review-order prompt needs per PR; served by the same pr view.
export type PrOrderMeta = Pick<PrReviewMeta, "title" | "body" | "additions" | "deletions">;

export function parsePrReviewMeta(json: string): PrReviewMeta {
  const d = JSON.parse(json) as {
    title: string;
    body?: string;
    headRefOid: string;
    additions: number;
    deletions: number;
  };
  return {
    title: d.title,
    body: d.body ?? "",
    headSha: d.headRefOid,
    additions: d.additions,
    deletions: d.deletions,
  };
}

// One pr view for everything the review overlay and the review-order prompt
// need: title/body feed the grouping and ordering prompts, headSha keys viewed
// marks, the diffstat feeds the ordering.
export async function prReviewMeta(run: GhRunner, prNumber: number): Promise<PrReviewMeta> {
  return parsePrReviewMeta(
    await run(["pr", "view", String(prNumber), "--json", "title,body,headRefOid,additions,deletions"]),
  );
}
