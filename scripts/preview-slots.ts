// preview-slots: who holds the codebase repo's preview environments, which of the
// bot's PRs wait for one (in grant order), and which cannot use one and why.
// With a PR number, prints just that PR's eligibility (exit 0 eligible, 3 not).
import { ghRunner, listLabeledPrNumbers, listMyOpenPRs, pathExistsAt, prFiles, prState, repoSlug } from "../src/gh.ts";
import { planPreviewSlots, PREVIEW_REQUIRED_PATH, type PreviewCandidate, previewEligibility } from "../src/preview.ts";

const codebase = process.env.CODEBASE_PATH;
if (!codebase) {
  console.error("CODEBASE_PATH is not set");
  process.exit(1);
}
const label = process.env.PREVIEW_LABEL?.trim() || "preview";
const capRaw = Number(process.env.PREVIEW_CAP ?? "10");
const cap = Number.isInteger(capRaw) && capRaw >= 0 ? capRaw : 10;
const gh = ghRunner(codebase);
const s = await repoSlug(gh);
const slug = `${s.owner}/${s.name}`;

async function eligibility(n: number) {
  const { headSha, files } = await prFiles(gh, n);
  const first = previewEligibility(files);
  return first.eligible ? previewEligibility(files, await pathExistsAt(gh, slug, headSha, PREVIEW_REQUIRED_PATH)) : first;
}

const arg = process.argv[2];
if (arg) {
  const n = Number(arg.replace(/^#/, ""));
  if (!Number.isInteger(n) || n <= 0) {
    console.error("Usage: preview-slots.sh [pr-number]");
    process.exit(1);
  }
  const e = await eligibility(n);
  console.log(e.eligible ? `#${n}: can use a preview` : `#${n}: no preview (${e.reason})`);
  process.exit(e.eligible ? 0 : 3);
}

const [repoLabeled, mine] = await Promise.all([listLabeledPrNumbers(gh, label), listMyOpenPRs(gh)]);
const titles = new Map(mine.map((p) => [p.number, p.title ?? p.headRefName]));
const candidates: PreviewCandidate[] = [];
const reasons = new Map<number, string>();
for (const pr of mine) {
  const live = await prState(gh, pr.number);
  const labeled = live.labels.includes(label);
  const e = await eligibility(pr.number);
  if (!e.eligible) reasons.set(pr.number, e.reason);
  candidates.push({ number: pr.number, labeled, ...live, eligibility: e });
}
const plan = planPreviewSlots(candidates, repoLabeled, cap);

console.log(`Preview slots in ${slug}: ${repoLabeled.length}/${cap} in use`);
for (const n of repoLabeled) {
  const note = plan.release.includes(n) ? "  (approved: released next heartbeat)" : "";
  console.log(`  #${n}  ${titles.get(n) ?? "(someone else's PR)"}${note}`);
}
const waiting = [...plan.grant, ...plan.queued];
console.log(`\nWaiting for a slot, in grant order: ${waiting.length ? "" : "none"}`);
for (const n of waiting) console.log(`  #${n}  ${titles.get(n)}${plan.grant.includes(n) ? "  (next heartbeat)" : ""}`);
const approved = candidates.filter((c) => !c.labeled && c.approved && c.eligibility.eligible);
if (approved.length) {
  console.log("\nApproved, no preview needed:");
  for (const c of approved) console.log(`  #${c.number}  ${titles.get(c.number)}`);
}
console.log(`\nCannot use a preview: ${reasons.size ? "" : "none"}`);
for (const [n, reason] of reasons) console.log(`  #${n}  ${titles.get(n)}  (${reason})`);
