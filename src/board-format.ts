import { basename } from "node:path";
import blessed from "neo-blessed";
import type { BoardRow, PrRef } from "./events.ts";
import { configFromEnv } from "./settings-model.ts";
import { researchWords, rowType, type TicketType } from "./ticket-type.ts";

export function fmtDuration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  const rm = m % 60;
  if (h < 24) return rm > 0 ? `${h}h ${rm}m` : `${h}h`;
  const d = Math.floor(h / 24);
  const rh = h % 24;
  return rh > 0 ? `${d}d ${rh}h` : `${d}d`;
}

// What the REPO column reads: nothing until the row has a PR, the codebase
// checkout's directory name for a codebase-repo PR, the name half of the
// owner/name slug for an extra-repo PR.
export function repoDisplayName(row: Pick<BoardRow, "pr" | "repo">, codebaseName: string): string {
  if (row.pr == null) return "";
  if (!row.repo) return codebaseName;
  return row.repo.split("/").pop() ?? row.repo;
}

// Colors clear of the status palette (red, yellow, green, grey) so a ticket's tint never reads as a state.
export const TICKET_PALETTE = ["#5fafff", "#d787ff", "#ff87af", "#5fd7af", "#ffaf5f", "#af87ff", "#87d7d7", "#d7875f"];

export function ticketColor(key: string): string {
  const ticket = key.split("@")[0];
  let h = 5381;
  for (const ch of ticket) h = (h * 33 + ch.charCodeAt(0)) >>> 0;
  return TICKET_PALETTE[h % TICKET_PALETTE.length];
}

export function tintTicket(label: string, key: string, terminal: boolean): string {
  if (terminal || !label) return label;
  const c = ticketColor(key);
  return `{${c}-fg}${label}{/${c}-fg}`;
}

function repoNameOf(repo: string | undefined, codebaseName: string): string {
  if (!repo) return codebaseName;
  return repo.split("/").pop() ?? repo;
}

// What the PR column reads: the row's PR, or every PR of a grouped row. A
// merged member greys out while the row is open; past maxWidth the list
// collapses to the first PR and a +N count.
export function prCell(row: Pick<BoardRow, "pr" | "prs" | "terminal">, maxWidth = Infinity): string {
  if (!row.prs?.length) return row.pr != null ? `#${row.pr}` : "";
  const token = (p: PrRef) => (p.order == null ? `#${p.pr}` : `${p.order}:#${p.pr}`);
  const plain = row.prs.map(token).join(" ");
  if (plain.length > maxWidth) return `${token(row.prs[0])} +${row.prs.length - 1}`;
  return row.prs.map((p) => (p.terminal && !row.terminal ? grey(token(p)) : token(p))).join(" ");
}

// The table's PR cell: the number for one PR, "N PRs" for several. The detail
// modal (i) lists them.
export function prCountCell(row: Pick<BoardRow, "pr" | "prs">): string {
  if (row.prs && row.prs.length > 1) return `${row.prs.length} PRs`;
  const only = row.prs?.[0]?.pr ?? row.pr;
  return only != null ? `#${only}` : "";
}

export type PrDetail = {
  pr: number;
  repo: string | undefined;
  repoName: string;
  status: string;
  order: string;
  note: string;
};

const ordinal = (n: number): string => {
  const suffix = n % 100 >= 11 && n % 100 <= 13 ? "th" : ({ 1: "st", 2: "nd", 3: "rd" } as Record<number, string>)[n % 10] ?? "th";
  return `${n}${suffix}`;
};

// One entry per PR on a row, for the detail modal: where it lives, what it is
// doing, where it sits in the merge order and what it must wait for.
export function prDetails(
  row: Pick<BoardRow, "pr" | "repo" | "prs" | "status" | "terminal">,
  codebaseName: string,
): PrDetail[] {
  if (row.prs?.length) {
    return row.prs.map((p) => ({
      pr: p.pr,
      repo: p.repo,
      repoName: repoNameOf(p.repo, codebaseName),
      status: p.status,
      order: p.order == null ? "" : ordinal(p.order),
      note: p.after?.length ? `after ${p.after.map((a) => `#${a.pr}`).join(", ")}` : "",
    }));
  }
  if (row.pr == null) return [];
  return [{ pr: row.pr, repo: row.repo, repoName: repoNameOf(row.repo, codebaseName), status: row.status, order: "", note: "" }];
}

export function repoCell(row: Pick<BoardRow, "pr" | "repo" | "prs">, codebaseName: string): string {
  if (!row.prs?.length) return repoDisplayName(row, codebaseName);
  return row.prs.map((p) => repoNameOf(p.repo, codebaseName)).join(" ");
}

export function codebaseRepoName(): string {
  return basename(configFromEnv(process.env).codebasePath);
}

export const TYPE_CHIP_COLOR: Record<TicketType, string> = { research: "magenta", release: "yellow", pr: "cyan" };

// The TITLE cell: a typed row gets a chip ahead of its title, so the type
// reads at a glance without the board spending a column on a rare marker.
export function titleCell(row: Pick<BoardRow, "key" | "title">, words: string[] = researchWords()): string {
  const title = row.title ?? "";
  const type = rowType(row, words);
  if (!type) return title;
  const color = TYPE_CHIP_COLOR[type];
  return `{${color}-fg}[${type}]{/${color}-fg} ${title}`;
}

export const grey = (text: string): string => (text ? `{grey-fg}${text}{/grey-fg}` : "");

// Finished rows read as history; live ones stay at full brightness.
export const dimWhenDone = (terminal: boolean, text: string): string => (terminal ? grey(text) : text);

export function fitCell(text: string, room: number): string {
  if (room <= 0) return "";
  if (cellWidth(text) <= room) return text;
  let out = "";
  for (const ch of text) {
    if (cellWidth(out + ch) > room - 1) break;
    out += ch;
  }
  return `${out}…`;
}

// A cell's on-screen width, measured through blessed's own helpers rather than
// reimplemented: Element.strWidth strips tags and then, under fullUnicode,
// counts display columns (a CJK title is two per character, a combining mark
// zero). Padding by String.length instead would size a non-ASCII title wrong
// and knock that pane's columns off the shared grid.
export function cellWidth(cell: string): number {
  return blessed.unicode.strWidth(blessed.helpers.stripTags(cell));
}

// The pane with the keys (Tab cycles) wears inward arrows around its title.
export function paneLabel(name: string, count: number, focused = false): string {
  if (focused) return ` \u25b6 ${name} ${count} \u25c0 `;
  return ` ${name} ${count} `;
}
