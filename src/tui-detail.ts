import blessed from "neo-blessed";
import { grey, prDetails } from "./board-format.ts";
import type { BoardRow } from "./events.ts";

export type DetailItem = { pr: number; repo: string | undefined; text: string };

export function detailHeader(row: Pick<BoardRow, "label" | "title">): string {
  return row.title ? `${row.label}  ${row.title}` : row.label;
}

// One aligned line per PR on the row, for the detail modal's list.
export function detailItems(row: Pick<BoardRow, "pr" | "repo" | "prs" | "status" | "terminal">, codebaseName: string): DetailItem[] {
  const details = prDetails(row, codebaseName);
  const cols = details.map((d) => [`#${d.pr}`, d.repoName, d.status, d.order]);
  const widths = [0, 1, 2, 3].map((i) => Math.max(...cols.map((c) => c[i].length)));
  return details.map((d, n) => {
    const line = cols[n].map((cell, i) => cell.padEnd(widths[i])).join("  ").trimEnd();
    const text = d.note ? `${line}  ${grey(d.note)}` : line;
    return { pr: d.pr, repo: d.repo, text };
  });
}

// i opens the detail modal for the selected row, gated like ?: a second i
// while any overlay is open would stack widgets.
export function bindDetailKey(
  screen: { key: (keys: string[], fn: () => void) => void },
  isOverlayOpen: () => boolean,
  open: () => void,
): void {
  screen.key(["i"], () => {
    if (!isOverlayOpen()) open();
  });
}

const HINT = "j/k move   enter open PR   esc close";

// A small box over the board listing the row's PRs. enter opens the selected
// PR in the browser; esc, q or i closes it.
export function openDetail(opts: {
  screen: any;
  row: BoardRow;
  codebaseName: string;
  onOpenPr: (pr: number, repo?: string) => void;
  onClose: () => void;
}): void {
  const items = detailItems(opts.row, opts.codebaseName);
  const header = detailHeader(opts.row);
  const visible = (t: string) => blessed.helpers.stripTags(t).length;
  const width = Math.min(
    (Number(opts.screen.cols) || 80) - 4,
    Math.max(visible(header), visible(HINT), ...items.map((i) => visible(i.text))) + 4,
  );
  const box: any = blessed.box({
    parent: opts.screen,
    top: "center",
    left: "center",
    width,
    height: Math.max(items.length, 1) + 6,
    tags: true,
    border: { type: "line" },
    label: ` ${opts.row.label} · ${items.length} PR${items.length === 1 ? "" : "s"} `,
  });
  blessed.text({ parent: box, top: 0, left: 1, right: 1, height: 1, tags: true, content: `{bold}${header}{/bold}` });
  const list: any = blessed.list({
    parent: box,
    top: 2,
    left: 1,
    right: 1,
    height: Math.max(items.length, 1),
    tags: true,
    keys: true,
    vi: true,
    mouse: true,
    items: items.length > 0 ? items.map((i) => i.text) : ["no PR yet"],
    style: { selected: { inverse: true } },
  });
  blessed.text({ parent: box, bottom: 0, left: 1, right: 1, height: 1, tags: true, content: grey(HINT) });
  const close = () => {
    box.detach();
    opts.onClose();
  };
  list.on("select", (_el: unknown, index: number) => {
    const item = items[index];
    if (item) opts.onOpenPr(item.pr, item.repo);
  });
  list.on("keypress", (ch: string, k: { name?: string }) => {
    if (ch === "i" || ch === "q" || k?.name === "escape") close();
  });
  list.focus();
  opts.screen.render();
}
