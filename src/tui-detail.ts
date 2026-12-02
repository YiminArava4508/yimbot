import blessed from "neo-blessed";
import { fitCell, grey, prDetails } from "./board-format.ts";
import type { BoardRow } from "./events.ts";

export type DetailItem = { pr: number; repo: string | undefined; text: string };

export function detailHeader(row: Pick<BoardRow, "label" | "title">): string {
  return row.title ? `${row.label}  ${row.title}` : row.label;
}

// The header as a tags-enabled blessed element reads it: cut to the box and
// with brace words escaped so a title like "{user}" is not swallowed as a tag.
export function detailHeaderText(row: Pick<BoardRow, "label" | "title">, room: number): string {
  return blessed.helpers.escape(fitCell(detailHeader(row), room));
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

const HINT = "j/k move   enter open   r ready   R review   esc close";

export type DetailKeyAction = "ready" | "review" | "close";

export function detailKeyAction(ch: string, key?: { name?: string }): DetailKeyAction | undefined {
  if (ch === "r") return "ready";
  if (ch === "R") return "review";
  if (ch === "i" || ch === "q" || key?.name === "escape") return "close";
  return undefined;
}

// A small box over the board listing the row's PRs. enter opens the selected
// PR in the browser; esc, q or i closes it.
export function openDetail(opts: {
  screen: any;
  row: BoardRow;
  codebaseName: string;
  onOpenPr: (pr: number, repo?: string) => void;
  onReady: (pr: number, repo?: string) => void;
  onReview: (pr: number, repo?: string) => void;
  onClose: () => void;
}): void {
  const items = detailItems(opts.row, opts.codebaseName);
  const header = detailHeader(opts.row);
  const visible = (t: string) => blessed.helpers.stripTags(t).length;
  const width = Math.min(
    (Number(opts.screen.cols) || 80) - 4,
    Math.max(visible(header), visible(HINT), ...items.map((i) => visible(i.text))) + 6,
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
  blessed.text({ parent: box, top: 0, left: 1, right: 1, height: 1, tags: true, content: `{bold}${detailHeaderText(opts.row, width - 4)}{/bold}` });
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
    const action = detailKeyAction(ch, k);
    if (!action) return;
    if (action === "close") {
      close();
      return;
    }
    const item = items[list.selected];
    if (!item) return;
    if (action === "ready") opts.onReady(item.pr, item.repo);
    else {
      close();
      opts.onReview(item.pr, item.repo);
    }
  });
  list.focus();
  opts.screen.render();
}
