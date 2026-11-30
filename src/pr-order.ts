import type { PrRef } from "./events.ts";

export type PrDep = { pr: number; repo?: string };

const MERGE_AFTER = /^\s*merge-after:\s*(?:([\w.-]+\/[\w.-]+))?#(\d+)\s*$/i;

export function depKey(pr: number, repo?: string): string {
  return `${repo ?? ""}#${pr}`;
}

// The `Merge-after: owner/repo#N` lines of a PR body; a bare #N means the PR's own repo.
export function parseMergeAfter(body: string, ownRepo?: string): PrDep[] {
  const out: PrDep[] = [];
  for (const line of body.split("\n")) {
    const m = MERGE_AFTER.exec(line);
    if (m) out.push({ pr: Number(m[2]), repo: m[1] ?? ownRepo });
  }
  return out;
}

// The row member a declared dependency points at. A codebase PR carries no
// repo on its ref, so a dependency naming the codebase's own slug lands on it.
export function resolveDep(d: PrDep, prs: PrRef[]): PrRef | undefined {
  const same = (a?: string, b?: string) => a?.toLowerCase() === b?.toLowerCase();
  const exact = prs.find((p) => p.pr === d.pr && same(p.repo, d.repo));
  if (exact) return exact;
  if (prs.some((p) => same(p.repo, d.repo))) return undefined;
  return prs.find((p) => p.pr === d.pr && p.repo === undefined);
}

// Stable topological sort: a PR comes after the PRs it declares, ties keep the
// input order, and a cycle or a dependency outside the row falls back to input order.
export function orderPrs(prs: PrRef[], deps: Map<string, PrDep[]>): PrRef[] {
  const before = new Map<PrRef, PrRef[]>(
    prs.map((p) => [p, (deps.get(depKey(p.pr, p.repo)) ?? []).flatMap((d) => resolveDep(d, prs) ?? [])]),
  );
  const placed = new Set<PrRef>();
  const out: PrRef[] = [];
  let rest = prs;
  while (rest.length > 0) {
    const next = rest.find((p) => before.get(p)!.every((b) => placed.has(b) || b === p)) ?? rest[0];
    out.push(next);
    placed.add(next);
    rest = rest.filter((p) => p !== next);
  }
  return out;
}
