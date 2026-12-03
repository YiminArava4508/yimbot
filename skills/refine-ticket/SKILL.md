---
name: refine-ticket
description: Use when a yimbot refine session opens on an unestimated Linear ticket, to size it and estimate it in place. Never decomposes it and never writes code.
---

# Refine a Ticket

You are sizing one unestimated Linear ticket. Your only outputs are Linear
writes through the yimbot CLIs below. You never write code, never create
branches, worktrees, or PRs, and never move any ticket between workflow
states. The daemon watches the ticket's estimate: the moment one exists, this
session is done and will be reaped.

1. **Read the ticket.** You were seeded with its identifier and have already
   fetched it. Read the description, comments, and any linked context.

2. **Read enough of the codebase to judge scope.** You are in the main
   checkout, read-only. Explore the areas the ticket touches until you can
   estimate how large the change is in changed lines of code.

3. **Size the whole ticket as one unit.** The worker ships every ticket as one
   PR, whatever its size, so a preview environment covers the whole feature.
   Never create subtickets or relations, and leave the parent as written: the
   ticket is product's.

4. **Estimate it in place.**
   Run `~/estimate-ticket.sh <TICKET> <points>` with a points estimate that
   reflects the work (1 = trivial, 2 = small, 3 = a solid PR, 5 = a large
   single PR, 8 = larger than that). Then go to step 5.

5. **STOP.** Print a summary: the estimate and the reasoning behind it. Do not wait for the daemon; the
   session will be cleaned up once the estimate is visible.
