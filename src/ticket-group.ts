import { depKey, orderPrs, resolveDep, type PrDep } from "./pr-order.ts";
import { isParentRow, isPrKey, ticketKeyOf, type BoardRow, type PrRef, type Section } from "./events.ts";

export const STATUS_RANK = [
  "needs decision",
  "review findings",
  "stuck",
  "changes requested",
  "CI failing",
  "merge queue blocked",
  "unresolved threads",
  "needs approval",
  "ready: r to queue",
  "ready: merge manually",
  "resolving conflict",
  "fixing CI",
  "addressing review",
  "unblocking",
  "working",
  "draft pr",
  "fix done",
  "waiting on queue",
  "ready to merge",
  "merged",
];

export function baseStatus(status: string): string {
  return status.replace(/ \(\+\d+\)$/, "");
}

function rankOf(status: string): number {
  const i = STATUS_RANK.indexOf(status);
  return i === -1 ? STATUS_RANK.length - 1.5 : i;
}

function groupable(r: BoardRow): boolean {
  return !!r.key && !isPrKey(r.key) && !isParentRow(r);
}

function primaryOf(members: BoardRow[]): BoardRow {
  const plainRow = members.find((m) => !m.key.includes("@"));
  if (plainRow) return plainRow;
  return members.reduce((a, b) => (b.startTs < a.startTs ? b : a));
}

function pickSection(members: BoardRow[]): Section {
  const live = members.filter((m) => !m.terminal);
  const pool = live.length > 0 ? live : members;
  const urgent = pool.reduce((a, b) => {
    if (rankOf(b.status) !== rankOf(a.status)) return rankOf(b.status) < rankOf(a.status) ? b : a;
    return a.section === "tasks" ? b : a;
  });
  return urgent.section;
}

const touchesRow = (prs: PrRef[], deps: Map<string, PrDep[]>): boolean =>
  prs.some((p) => (deps.get(depKey(p.pr, p.repo)) ?? []).some((d) => resolveDep(d, prs) !== undefined));

function numbered(listed: PrRef[], deps: Map<string, PrDep[]>): PrRef[] {
  if (!touchesRow(listed, deps)) return listed;
  return orderPrs(listed, deps).map((p, i) => {
    const after = (deps.get(depKey(p.pr, p.repo)) ?? []).flatMap((d) => resolveDep(d, listed) ?? []);
    return {
      ...p,
      order: i + 1,
      ...(after.length > 0 ? { after: after.map((a) => ({ pr: a.pr, repo: a.repo })) } : {}),
    };
  });
}

function mergeFamily(members: BoardRow[], deps: Map<string, PrDep[]>): BoardRow {
  const primary = primaryOf(members);
  const ordered = [primary, ...members.filter((m) => m !== primary).sort((a, b) => a.startTs - b.startTs)];
  const listed: PrRef[] = ordered
    .filter((m) => m.pr != null)
    .map((m) => ({ pr: m.pr!, repo: m.repo, status: m.status, terminal: m.terminal }));
  const prs = numbered(listed, deps);
  const top = members.reduce((a, b) => (rankOf(b.status) < rankOf(a.status) ? b : a));
  const differing = members.filter((m) => m.status !== top.status).length;
  const flagReasons = [...new Set(ordered.flatMap((m) => m.flagReasons))];
  return {
    ...primary,
    pr: primary.pr ?? prs[0]?.pr,
    repo: primary.pr != null ? primary.repo : prs[0]?.repo,
    prs,
    status: differing > 0 ? `${top.status} (+${differing})` : top.status,
    terminal: members.every((m) => m.terminal),
    section: pickSection(ordered),
    ts: Math.max(...members.map((m) => m.ts)),
    startTs: Math.min(...members.map((m) => m.startTs)),
    flagged: flagReasons.length > 0 || members.some((m) => m.flagged),
    flagReasons,
    stuckReason: ordered.find((m) => m.stuckReason)?.stuckReason,
  };
}

// Folds a ticket's per-repo rows (the plain `<ticket>` row plus its
// `<ticket>@<repo>` rows) into one row listing every PR. Single rows, pr:<n>
// rows and split parents pass through untouched.
export function groupTicketRows(rows: BoardRow[], deps: Map<string, PrDep[]> = new Map()): BoardRow[] {
  const families = new Map<string, BoardRow[]>();
  for (const r of rows) {
    if (!groupable(r)) continue;
    const k = ticketKeyOf(r.key);
    families.set(k, [...(families.get(k) ?? []), r]);
  }
  const out: BoardRow[] = [];
  const emitted = new Set<string>();
  for (const r of rows) {
    const k = ticketKeyOf(r.key);
    const members = groupable(r) ? families.get(k)! : [];
    if (members.length < 2) {
      out.push(r);
      continue;
    }
    if (emitted.has(k)) continue;
    emitted.add(k);
    out.push(mergeFamily(members, deps));
  }
  return out;
}
