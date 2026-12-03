// Preview step: shares the codebase repo's preview environments (the `preview`
// label, gemini's per-PR feature envs) out among the bot's PRs without going over
// the repo-wide cap.
//
// Every open PR carrying the label holds a slot, whoever opened it; the repo's own
// gate (gemini preview.yaml, vars.PREVIEW_CAP) refuses a label past the cap. This
// step stays under that cap itself, so the bot never trips the gate:
//   - release: a bot PR that is approved gives its slot back (the reviewer has
//     validated it), so the next PR in line can use it. Merged and closed PRs
//     stop counting on their own.
//   - grant:   while slots are free, label the bot's next eligible PRs: the ones a
//     reviewer is blocking first, then ready-for-review before drafts, then
//     oldest first.
// A PR that loses the label to anyone but this step (a human, or the gate
// refusing it) is never relabeled this daemon run, so a removal is final.

// Where a change has to land for a preview to show it: the components the preview
// build ships (api, react-ui, api-langserve images, the migrations Job, the seeded
// database) and the code compiled into them.
export const PREVIEW_DEPLOYED_PREFIXES = [
  "api/",
  "models/",
  "migrations/",
  "shared/",
  "workers/",
  "react-ui/",
  "js-packages/",
  "api-langserve/",
  "postgres/",
] as const;

// Files that ship in a deployed directory but change nothing a person could see in
// the environment: tests, fixtures and docs.
const NON_RUNTIME = [
  /(^|\/)api-tests\//,
  /(^|\/)tests?\//,
  /(^|\/)__tests__\//,
  /(^|\/)testdata\//,
  /_test\.go$/,
  /\.(test|spec)\.[cm]?[jt]sx?$/,
  /\.stories\.[jt]sx?$/,
  /\.snap$/,
  /\.mdx?$/,
];

// The template a preview branch needs (preview.yaml refuses a branch without it:
// its database would never start). A branch that predates it needs main merged.
export const PREVIEW_REQUIRED_PATH = "api/chart/templates/seed-source.yaml";

// gh lists at most 100 files per PR, so a list that long may be cut short and
// cannot prove the PR changes nothing a preview deploys.
const MAX_LISTED_FILES = 100;

export type PreviewEligibility = { eligible: true } | { eligible: false; reason: string };

// Whether a PR's change can be seen in a preview environment, from its changed
// files. `hasRequiredPath` is whether the head carries PREVIEW_REQUIRED_PATH;
// undefined skips that check (the caller could not read it).
export function previewEligibility(files: string[], hasRequiredPath?: boolean): PreviewEligibility {
  const runtime = files.filter(
    (f) => PREVIEW_DEPLOYED_PREFIXES.some((p) => f.startsWith(p)) && !NON_RUNTIME.some((re) => re.test(f)),
  );
  const truncated = files.length >= MAX_LISTED_FILES;
  if (runtime.length === 0 && !truncated) {
    const onlyTests = files.length > 0 && files.every((f) => NON_RUNTIME.some((re) => re.test(f)));
    return { eligible: false, reason: onlyTests ? "tests or docs only" : "nothing a preview deploys" };
  }
  if (hasRequiredPath === false) return { eligible: false, reason: "branch behind main (merge main first)" };
  return { eligible: true };
}

export type PreviewCandidate = {
  number: number;
  labeled: boolean;
  isDraft: boolean;
  approved: boolean;
  changesRequested: boolean;
  eligibility: PreviewEligibility;
};

export type PreviewPlan = {
  release: number[];
  grant: number[];
  // Eligible PRs left waiting for a slot, in the order they will get one.
  queued: number[];
  // Slots in use repo-wide once the releases land, before the grants.
  inUse: number;
};

// Pure slot allocation. `repoLabeled` is every open PR in the repo carrying the
// label (any author); `blocked` holds PRs that must not be labeled again.
export function planPreviewSlots(
  candidates: PreviewCandidate[],
  repoLabeled: number[],
  cap: number,
  blocked: ReadonlySet<number> = new Set(),
): PreviewPlan {
  const release = candidates.filter((c) => c.labeled && c.approved).map((c) => c.number);
  const released = new Set(release);
  const holding = new Set(repoLabeled);
  for (const c of candidates) {
    if (c.labeled) holding.add(c.number);
    else holding.delete(c.number);
  }
  const inUse = [...holding].filter((n) => !released.has(n)).length;
  const waiting = candidates
    .filter((c) => !c.labeled && !c.approved && c.eligibility.eligible && !blocked.has(c.number))
    .sort(
      (a, b) =>
        Number(b.changesRequested) - Number(a.changesRequested) ||
        Number(a.isDraft) - Number(b.isDraft) ||
        a.number - b.number,
    )
    .map((c) => c.number);
  const free = Math.max(0, cap - inUse);
  return { release, grant: waiting.slice(0, free), queued: waiting.slice(free), inUse };
}

export type PreviewDeps = {
  // The bot's open PRs in the codebase repo.
  listOpenPRs: () => Promise<{ number: number; isDraft: boolean }[]>;
  // Every open PR in the codebase repo that carries the label, any author.
  listRepoLabeled: () => Promise<number[]>;
  prState: (n: number) => Promise<{ labels: string[]; isDraft: boolean; approved: boolean; changesRequested: boolean }>;
  prFiles: (n: number) => Promise<{ headSha: string; files: string[] }>;
  // Whether `path` exists at `sha`; undefined when the read failed.
  hasPath: (sha: string, path: string) => Promise<boolean | undefined>;
  addLabel: (n: number, label: string) => Promise<void>;
  removeLabel: (n: number, label: string) => Promise<void>;
  label: string;
  cap: number;
  log: (msg: string) => void;
};

// `seen`: PRs observed carrying the label this run; `released`: PRs this step
// unlabeled. A seen PR that lost the label without this step removing it joins
// `blocked` and is not relabeled until its head moves. In-memory like the ready
// step's latch. `blockedSha` is the head a block was recorded at.
// `eligibility` caches a verdict per head SHA, so files are read once per push.
export type PreviewState = {
  seen: Set<number>;
  released: Set<number>;
  blocked: Set<number>;
  blockedSha: Map<number, string>;
  eligibility: Map<string, PreviewEligibility>;
};

export function freshPreviewState(): PreviewState {
  return { seen: new Set(), released: new Set(), blocked: new Set(), blockedSha: new Map(), eligibility: new Map() };
}

async function eligibilityFor(state: PreviewState, deps: PreviewDeps, n: number): Promise<PreviewEligibility> {
  const { headSha, files } = await deps.prFiles(n);
  const cached = state.eligibility.get(headSha);
  if (cached) return cached;
  const first = previewEligibility(files);
  if (!first.eligible) {
    state.eligibility.set(headSha, first);
    return first;
  }
  const has = await deps.hasPath(headSha, PREVIEW_REQUIRED_PATH);
  const verdict = previewEligibility(files, has);
  // An unreadable required path is not cached, so the next tick reads it again.
  if (has !== undefined) state.eligibility.set(headSha, verdict);
  return verdict;
}

// A new push is new work, so it lifts a block recorded against an older head.
async function liftBlockOnNewHead(state: PreviewState, deps: PreviewDeps, n: number): Promise<void> {
  const { headSha } = await deps.prFiles(n);
  const at = state.blockedSha.get(n);
  if (at === undefined) {
    state.blockedSha.set(n, headSha);
    return;
  }
  if (at === headSha) return;
  state.blocked.delete(n);
  state.blockedSha.delete(n);
  state.seen.delete(n);
  deps.log(`PR #${n} has a new head, it can queue for a preview slot again`);
}

export async function previewOnce(state: PreviewState, deps: PreviewDeps): Promise<PreviewPlan | null> {
  let prs: { number: number; isDraft: boolean }[];
  try {
    prs = await deps.listOpenPRs();
  } catch (err) {
    deps.log(`listing PRs failed: ${err}`);
    return null;
  }
  const candidates: PreviewCandidate[] = [];
  for (const pr of prs) {
    try {
      const live = await deps.prState(pr.number);
      const labeled = live.labels.includes(deps.label);
      if (labeled) state.seen.add(pr.number);
      else if (state.seen.has(pr.number) && !state.released.has(pr.number)) state.blocked.add(pr.number);
      if (state.blocked.has(pr.number)) await liftBlockOnNewHead(state, deps, pr.number);
      // Files only matter for a PR that could still get a slot.
      let eligibility: PreviewEligibility = { eligible: false, reason: "not waiting" };
      if (!labeled && !live.approved && !state.blocked.has(pr.number)) {
        eligibility = await eligibilityFor(state, deps, pr.number);
      }
      candidates.push({ number: pr.number, labeled, ...live, eligibility });
    } catch (err) {
      deps.log(`reading PR #${pr.number} failed, skipping it this tick: ${err}`);
    }
  }
  // Read after the per-PR reads so the count is as fresh as the labels they saw.
  let repoLabeled: number[];
  try {
    repoLabeled = await deps.listRepoLabeled();
  } catch (err) {
    deps.log(`listing labeled PRs failed: ${err}`);
    return null;
  }
  const plan = planPreviewSlots(candidates, repoLabeled, deps.cap, state.blocked);
  for (const n of plan.release) {
    try {
      await deps.removeLabel(n, deps.label);
      state.released.add(n);
      state.seen.delete(n);
      deps.log(`released the preview slot of approved PR #${n}`);
    } catch (err) {
      deps.log(`releasing PR #${n} failed: ${err}`);
    }
  }
  for (const n of plan.grant) {
    try {
      await deps.addLabel(n, deps.label);
      state.seen.add(n);
      state.released.delete(n);
      deps.log(`granted a preview slot to PR #${n}`);
    } catch (err) {
      deps.log(`labeling PR #${n} failed: ${err}`);
    }
  }
  if (plan.queued.length > 0) {
    deps.log(`${plan.queued.length} PR(s) waiting for a preview slot (${plan.inUse + plan.grant.length}/${deps.cap} in use): ${plan.queued.map((n) => `#${n}`).join(", ")}`);
  }
  return plan;
}
