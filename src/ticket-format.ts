// src/ticket-format.ts
// The text ~/get-ticket.sh prints for a session to read. Markdown, so the
// description's own checklists and code blocks survive untouched.
// authorHandle is the Linear displayName a comment's @mention uses.
export type TicketComment = { author: string | null; authorHandle: string | null; createdAt: string; body: string };

export type Ticket = {
  identifier: string;
  title: string;
  url: string;
  state: string;
  estimate: number | null;
  labels: string[];
  parent: string | null;
  assignee: string | null;
  description: string;
  comments: TicketComment[];
  blockedBy?: { identifier: string; stateName: string }[];
};

function commentHeading(c: TicketComment): string {
  const handle = c.authorHandle ? ` (@${c.authorHandle})` : "";
  return `### ${c.author ?? "unknown"}${handle} (${c.createdAt})`;
}

export function formatTicket(t: Ticket): string {
  const lines = [
    `# ${t.identifier}: ${t.title}`,
    "",
    `URL: ${t.url}`,
    `State: ${t.state}`,
    `Estimate: ${t.estimate ?? "none"}`,
    `Labels: ${t.labels.length > 0 ? t.labels.join(", ") : "none"}`,
  ];
  if (t.parent) lines.push(`Parent: ${t.parent}`);
  if (t.blockedBy?.length) lines.push(`Blocked by: ${t.blockedBy.map((b) => `${b.identifier} (${b.stateName})`).join(", ")}`);
  lines.push(`Assignee: ${t.assignee ?? "unassigned"}`, "", "## Description", "", t.description || "(none)", "", "## Comments", "");
  if (t.comments.length === 0) lines.push("(none)");
  for (const c of t.comments) {
    lines.push(commentHeading(c), "", c.body, "");
  }
  return lines.join("\n").replace(/\n*$/, "\n");
}
