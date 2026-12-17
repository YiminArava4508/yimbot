import assert from "node:assert/strict";
import { test } from "node:test";
import { resetReach, unreachable } from "./reach.ts";
import {
  addIssueLabel,
  countAssignedInState,
  createBlocksRelation,
  createComment,
  createSubIssue,
  fetchIssueEstimate,
  fetchCycleParents,
  fetchIssueSplitInfo,
  fetchUnestimatedIssues,
  fetchUsers,
  setIssueEstimate,
  fetchMarkedCommentBody,
  fetchOwnerThread,
  ownerPingMarker,
  fetchIssueFamily,
  uploadFile,
  fetchCycleBoard,
  fetchCycleTodoIssues,
  fetchInProgressIssuesWithBlockers,
  fetchIssuesInState,
  fetchIssueByIdentifier,
  fetchIssueState,
  fetchTeamLabels,
  fetchTicket,
  fetchViewer,
  isMissingEntityError,
  moveIssueToState,
  moveIssueToStateByName,
  resolveContext,
  upsertMarkedComment,
  fetchCommentBodiesBy,
} from "./linear-api.ts";
import { parseLabelFilter } from "./labels.ts";

type JsonBody = Record<string, unknown>;

function fakeFetch(body: JsonBody, ok = true, status = 200): typeof fetch {
  return (async () => ({
    ok,
    status,
    text: async () => JSON.stringify(body),
    json: async () => body,
  })) as unknown as typeof fetch;
}

test("resolveContext resolves viewer, team, and state ids", async () => {
  const fetchImpl = fakeFetch({
    data: {
      viewer: { id: "user-1" },
      teams: {
        nodes: [
          {
            id: "team-1",
            name: "Engineering",
            states: { nodes: [{ id: "state-1", name: "In Progress" }] },
          },
        ],
      },
    },
  });
  const ctx = await resolveContext("key", "Engineering", "in progress", fetchImpl);
  assert.deepEqual(ctx, { viewerId: "user-1", teamId: "team-1", stateId: "state-1" });
});

test("resolveContext throws when team is missing", async () => {
  const fetchImpl = fakeFetch({ data: { viewer: { id: "user-1" }, teams: { nodes: [] } } });
  await assert.rejects(
    resolveContext("key", "Nonexistent", "In Progress", fetchImpl),
    /No Linear team named "Nonexistent"/,
  );
});

test("resolveContext throws when state is missing", async () => {
  const fetchImpl = fakeFetch({
    data: {
      viewer: { id: "user-1" },
      teams: {
        nodes: [{ id: "team-1", name: "Engineering", states: { nodes: [{ id: "s", name: "Done" }] } }],
      },
    },
  });
  await assert.rejects(
    resolveContext("key", "Engineering", "In Progress", fetchImpl),
    /has no state named "In Progress"/,
  );
});

test("fetchIssuesInState returns issue nodes", async () => {
  const fetchImpl = fakeFetch({
    data: {
      issues: {
        nodes: [
          {
            id: "i-1",
            identifier: "ENG-42",
            title: "Fix login",
            estimate: 3,
            labels: { nodes: [] },
            children: { nodes: [] },
          },
        ],
      },
    },
  });
  const issues = await fetchIssuesInState(
    "key",
    { viewerId: "u", teamId: "t", stateId: "s" },
    fetchImpl,
  );
  assert.deepEqual(issues, [
    { id: "i-1", identifier: "ENG-42", title: "Fix login", labels: [], estimate: 3, hasChildren: false, people: [], creator: null, hasPrLink: false },
  ]);
});

test("fetchIssuesInState flags an issue with a GitHub pull request attachment, in any repo", async () => {
  const fetchImpl = fakeFetch({
    data: {
      issues: {
        nodes: [
          {
            id: "i-1",
            identifier: "ENG-4733",
            title: "Names cut off",
            estimate: 1,
            labels: { nodes: [] },
            children: { nodes: [] },
            attachments: { nodes: [{ url: "https://github.com/MatthewsREIS/some-app/pull/86" }] },
          },
          {
            id: "i-2",
            identifier: "ENG-4734",
            title: "Spike",
            estimate: 1,
            labels: { nodes: [] },
            children: { nodes: [] },
            attachments: { nodes: [{ url: "https://marketing.matthews.com/editor/abc" }] },
          },
        ],
      },
    },
  });
  const issues = await fetchIssuesInState("key", { viewerId: "u", teamId: "t", stateId: "s" }, fetchImpl);
  assert.deepEqual(issues.map((i) => i.hasPrLink), [true, false]);
});

test("fetchIssuesInState bounds the attachments connection to keep query complexity down", async () => {
  let query = "";
  const fetchImpl = (async (_url: string, init: { body: string }) => {
    query = (JSON.parse(init.body) as { query: string }).query;
    return { ok: true, status: 200, json: async () => ({ data: { issues: { nodes: [] } } }) };
  }) as unknown as typeof fetch;
  await fetchIssuesInState("key", { viewerId: "u", teamId: "t", stateId: "s" }, fetchImpl);
  assert.match(query, /attachments\(first: \d+\)/);
});

test("fetchIssuesInState maps a decomposed parent: estimate 0, hasChildren true", async () => {
  const fetchImpl = fakeFetch({
    data: {
      issues: {
        nodes: [
          {
            id: "i-2",
            identifier: "ENG-1325",
            title: "Export",
            estimate: 0,
            labels: { nodes: [] },
            children: { nodes: [{ id: "c-1" }] },
          },
        ],
      },
    },
  });
  const issues = await fetchIssuesInState("key", { viewerId: "u", teamId: "t", stateId: "s" }, fetchImpl);
  assert.equal(issues[0].estimate, 0);
  assert.equal(issues[0].hasChildren, true);
});

test("fetchIssuesInState maps a missing estimate to null", async () => {
  const fetchImpl = fakeFetch({
    data: {
      issues: {
        nodes: [
          { id: "i-3", identifier: "ENG-7", title: "T", estimate: null, labels: { nodes: [] }, children: { nodes: [] } },
        ],
      },
    },
  });
  const issues = await fetchIssuesInState("key", { viewerId: "u", teamId: "t", stateId: "s" }, fetchImpl);
  assert.equal(issues[0].estimate, null);
});

test("fetchIssuesInState mentions the creator unless the viewer created it", async () => {
  const node = (creator: unknown) => ({ id: "i", identifier: "ENG-1", title: "t", labels: { nodes: [] }, estimate: null, children: { nodes: [] }, creator });
  const body = {
    data: {
      issues: {
        nodes: [node({ id: "s", displayName: "sam" }), node({ id: "u", displayName: "yimin" }), node(null)],
      },
    },
  };
  const issues = await fetchIssuesInState("k", { viewerId: "u", teamId: "t", stateId: "s" }, fakeFetch(body));
  assert.deepEqual(issues.map((i) => i.people), [["sam"], [], []]);
  assert.deepEqual(issues.map((i) => i.creator), ["sam", null, null]);
});

test("GraphQL errors are surfaced", async () => {
  const fetchImpl = fakeFetch({ errors: [{ message: "bad key" }] });
  await assert.rejects(
    fetchIssuesInState("key", { viewerId: "u", teamId: "t", stateId: "s" }, fetchImpl),
    /bad key/,
  );
});

test("HTTP errors are surfaced with status", async () => {
  const fetchImpl = fakeFetch({}, false, 401);
  await assert.rejects(
    fetchIssuesInState("key", { viewerId: "u", teamId: "t", stateId: "s" }, fetchImpl),
    /Linear API 401/,
  );
});

// Records the request body so we can assert on the query/variables sent.
function capturingFetch(body: JsonBody): { fetchImpl: typeof fetch; calls: JsonBody[] } {
  const calls: JsonBody[] = [];
  const fetchImpl = (async (_url: string, init: { body: string }) => {
    calls.push(JSON.parse(init.body) as JsonBody);
    return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

test("fetchCycleTodoIssues flattens labels and returns enriched issues", async () => {
  const fetchImpl = fakeFetch({
    data: {
      issues: {
        nodes: [
          {
            id: "i-1",
            identifier: "ENG-42",
            title: "Fix login",
            description: "some body",
            priority: 2,
            sortOrder: 7.5,
            estimate: null,
            labels: { nodes: [{ name: "frontend" }, { name: "migration" }] },
            inverseRelations: { nodes: [] },
          },
        ],
      },
    },
  });
  const issues = await fetchCycleTodoIssues(
    "key",
    { viewerId: "u", teamId: "t", stateId: "s" },
    fetchImpl,
  );
  assert.deepEqual(issues, [
    {
      id: "i-1",
      identifier: "ENG-42",
      title: "Fix login",
      description: "some body",
      priority: 2,
      sortOrder: 7.5,
      estimate: null,
      labels: ["frontend", "migration"],
      blockedBy: [],
      parent: null,
    },
  ]);
});

test("fetchCycleTodoIssues maps the parent ticket's identifier, state name and state type", async () => {
  const fetchImpl = fakeFetch({
    data: {
      issues: {
        nodes: [
          {
            id: "i-1",
            identifier: "ENG-42",
            title: "[1/2] slice",
            priority: 2,
            sortOrder: 7.5,
            labels: { nodes: [] },
            inverseRelations: { nodes: [] },
            parent: { identifier: "ENG-40", state: { name: "In Progress", type: "started" } },
          },
        ],
      },
    },
  });
  const issues = await fetchCycleTodoIssues("key", { viewerId: "u", teamId: "t", stateId: "s" }, fetchImpl);
  assert.deepEqual(issues[0].parent, { identifier: "ENG-40", stateName: "In Progress", stateType: "started" });
});

test("fetchCycleTodoIssues maps blockedBy from inverse blocks relations", async () => {
  const fetchImpl = fakeFetch({
    data: {
      issues: {
        nodes: [
          {
            id: "i-1",
            identifier: "ENG-42",
            title: "Fix login",
            priority: 2,
            sortOrder: 7.5,
            labels: { nodes: [] },
            inverseRelations: {
              nodes: [
                {
                  type: "blocks",
                  issue: { identifier: "ENG-4", state: { name: "In Review", type: "started" } },
                },
                {
                  type: "related",
                  issue: { identifier: "ENG-9", state: { name: "Todo", type: "unstarted" } },
                },
              ],
            },
          },
        ],
      },
    },
  });
  const issues = await fetchCycleTodoIssues(
    "key",
    { viewerId: "u", teamId: "t", stateId: "s" },
    fetchImpl,
  );
  assert.deepEqual(issues[0].blockedBy, [
    { identifier: "ENG-4", stateName: "In Review", stateType: "started" },
  ]);
});

test("fetchInProgressIssuesWithBlockers returns issues with blockedBy", async () => {
  const fetchImpl = fakeFetch({
    data: {
      issues: {
        nodes: [
          {
            id: "i-2",
            identifier: "ENG-5",
            title: "Wire it up",
            labels: { nodes: [] },
            inverseRelations: {
              nodes: [
                {
                  type: "blocks",
                  issue: { identifier: "ENG-4", state: { name: "Merged", type: "started" } },
                },
              ],
            },
          },
          {
            id: "i-3",
            identifier: "ENG-6",
            title: "Standalone",
            labels: { nodes: [] },
            inverseRelations: { nodes: [] },
          },
        ],
      },
    },
  });
  const issues = await fetchInProgressIssuesWithBlockers(
    "key",
    { viewerId: "u", teamId: "t", stateId: "s" },
    fetchImpl,
  );
  assert.deepEqual(issues, [
    {
      id: "i-2",
      identifier: "ENG-5",
      title: "Wire it up",
      labels: [],
      blockedBy: [{ identifier: "ENG-4", stateName: "Merged", stateType: "started" }],
    },
    { id: "i-3", identifier: "ENG-6", title: "Standalone", labels: [], blockedBy: [] },
  ]);
});

test("fetchCycleTodoIssues filters by team, assignee, state, and the active cycle", async () => {
  const { fetchImpl, calls } = capturingFetch({ data: { issues: { nodes: [] } } });
  await fetchCycleTodoIssues("key", { viewerId: "u", teamId: "t", stateId: "s" }, fetchImpl);
  const query = calls[0].query as string;
  assert.match(query, /isActive/);
  assert.deepEqual(calls[0].variables, { teamId: "t", stateId: "s", viewerId: "u" });
});

test("countAssignedInState counts issues matched by assignee and state name only", async () => {
  const { fetchImpl, calls } = capturingFetch({
    data: {
      issues: {
        nodes: [
          { id: "1", labels: { nodes: [] } },
          { id: "2", labels: { nodes: [] } },
          { id: "3", labels: { nodes: [] } },
        ],
      },
    },
  });
  const count = await countAssignedInState("key", "user-1", "In Review", null, fetchImpl);
  assert.equal(count, 3);
  assert.deepEqual(calls[0].variables, { viewerId: "user-1", stateName: "In Review" });
  // No team filter: the query must not reference a team variable.
  assert.doesNotMatch(calls[0].query as string, /\$teamId/);
});

test("countAssignedInState counts only issues the label filter allows", async () => {
  const body = {
    data: {
      issues: {
        nodes: [
          { id: "1", labels: { nodes: [{ name: "bot" }] } },
          { id: "2", labels: { nodes: [] } },
          { id: "3", labels: { nodes: [] } },
        ],
      },
    },
  };
  assert.equal(await countAssignedInState("k", "v", "In Progress", null, fakeFetch(body)), 3);
  assert.equal(
    await countAssignedInState("k", "v", "In Progress", parseLabelFilter("bot"), fakeFetch(body)),
    1,
  );
  assert.equal(
    await countAssignedInState("k", "v", "In Progress", parseLabelFilter("!bot"), fakeFetch(body)),
    2,
  );
});

test("moveIssueToState sends an issueUpdate mutation with the new state", async () => {
  const { fetchImpl, calls } = capturingFetch({ data: { issueUpdate: { success: true } } });
  await moveIssueToState("key", "issue-1", "state-9", fetchImpl);
  assert.match(calls[0].query as string, /issueUpdate/);
  assert.deepEqual(calls[0].variables, { id: "issue-1", stateId: "state-9" });
});

test("moveIssueToState throws when the mutation reports failure", async () => {
  const fetchImpl = fakeFetch({ data: { issueUpdate: { success: false } } });
  await assert.rejects(
    moveIssueToState("key", "issue-1", "state-9", fetchImpl),
    /issueUpdate failed/,
  );
});

function fakeFetchMultiResponse(responses: unknown[]): typeof fetch {
  let i = 0;
  return (async () => ({ ok: true, json: async () => ({ data: responses[i++] }) })) as unknown as typeof fetch;
}

test("fetchIssueByIdentifier returns id + description", async () => {
  const f = fakeFetchMultiResponse([
    { issue: { id: "uuid-1", identifier: "ENG-949", description: "body", labels: { nodes: [] } } },
  ]);
  const d = await fetchIssueByIdentifier("key", "ENG-949", f);
  assert.deepEqual(d, { id: "uuid-1", identifier: "ENG-949", description: "body", labels: [] });
});

test("isMissingEntityError recognizes Linear's not-found GraphQL error", () => {
  assert.equal(isMissingEntityError(new Error("Linear GraphQL: Entity not found")), true);
});

test("isMissingEntityError returns false for other errors", () => {
  assert.equal(isMissingEntityError(new Error("Linear API 500: boom")), false);
  assert.equal(isMissingEntityError("not an Error"), false);
});

test("fetchIssueByIdentifier throws a missing-entity error when Linear reports the issue not found", async () => {
  const f = fakeFetch({ errors: [{ message: "Entity not found" }] });
  await assert.rejects(fetchIssueByIdentifier("key", "REVERT-1234", f), (err) => isMissingEntityError(err));
});

test("fetchIssueByIdentifier throws a missing-entity error when Linear returns a null issue with no error", async () => {
  const f = fakeFetchMultiResponse([{ issue: null }]);
  await assert.rejects(fetchIssueByIdentifier("key", "REVERT-1234", f), (err) => isMissingEntityError(err));
});

test("fetchIssueState returns the issue's workflow state name and type", async () => {
  const f = fakeFetchMultiResponse([{ issue: { state: { name: "Deployed To Nonprod", type: "started" } } }]);
  assert.deepEqual(await fetchIssueState("key", "ENG-949", f), {
    name: "Deployed To Nonprod",
    type: "started",
  });
});

test("upsertMarkedComment updates when a marked comment exists", async () => {
  const calls: Record<string, unknown>[] = [];
  const f = (async (_url: string, init: { body: string }) => {
    const parsed = JSON.parse(init.body) as { query: string; variables: Record<string, unknown> };
    calls.push({ query: parsed.query, variables: parsed.variables });
    if (parsed.query.includes("comments")) {
      return { ok: true, json: async () => ({ data: { issue: { comments: { nodes: [{ id: "c1", body: "MARK old" }] } } } }) };
    }
    return { ok: true, json: async () => ({ data: { commentUpdate: { success: true } } }) };
  }) as unknown as typeof fetch;
  await upsertMarkedComment("key", "uuid-1", "MARK", "MARK new", f);
  assert.ok(calls.some((c) => String(c.query).includes("commentUpdate")));
  assert.ok(!calls.some((c) => String(c.query).includes("commentCreate")));
});

test("fetchCommentBodiesBy returns only the bodies written by that user", async () => {
  const f = fakeFetch({
    data: {
      issue: {
        comments: {
          nodes: [
            { body: "findings", user: { id: "me" } },
            { body: "bot estimate", user: null },
            { body: "someone else", user: { id: "other" } },
          ],
        },
      },
    },
  });
  assert.deepEqual(await fetchCommentBodiesBy("key", "id", "me", f), ["findings"]);
});

test("fetchMarkedCommentBody returns the marked comment body or empty string", async () => {
  const hit = fakeFetch({
    data: { issue: { comments: { nodes: [{ body: "aa MARK bb" }, { body: "other" }] } } },
  });
  assert.equal(await fetchMarkedCommentBody("key", "id", "MARK", hit), "aa MARK bb");
  const miss = fakeFetch({ data: { issue: { comments: { nodes: [{ body: "no match" }] } } } });
  assert.equal(await fetchMarkedCommentBody("key", "id", "MARK", miss), "");
});

test("upsertMarkedComment creates when no marked comment exists", async () => {
  const calls: string[] = [];
  const f = (async (_url: string, init: { body: string }) => {
    const parsed = JSON.parse(init.body) as { query: string };
    calls.push(parsed.query);
    if (parsed.query.includes("comments")) {
      return { ok: true, json: async () => ({ data: { issue: { comments: { nodes: [{ id: "c1", body: "unrelated" }] } } } }) };
    }
    return { ok: true, json: async () => ({ data: { commentCreate: { success: true, comment: { id: "c2" } } } }) };
  }) as unknown as typeof fetch;
  await upsertMarkedComment("key", "uuid-1", "MARK", "MARK new", f);
  assert.ok(calls.some((q) => q.includes("commentCreate")));
});

test("fetchCycleTodoIssues carries the description through", async () => {
  const fetchImpl = fakeFetch({
    data: {
      issues: {
        nodes: [
          {
            id: "i-1",
            identifier: "ENG-42",
            title: "Fix login",
            description: "blocked by ENG-41",
            priority: 2,
            sortOrder: 7.5,
            labels: { nodes: [] },
            inverseRelations: { nodes: [] },
          },
        ],
      },
    },
  });
  const issues = await fetchCycleTodoIssues("key", { viewerId: "u", teamId: "t", stateId: "s" }, fetchImpl);
  assert.equal(issues[0].description, "blocked by ENG-41");
});

test("fetchCycleTodoIssues defaults a null description to empty string", async () => {
  const fetchImpl = fakeFetch({
    data: {
      issues: {
        nodes: [
          {
            id: "i-1",
            identifier: "ENG-42",
            title: "Fix login",
            description: null,
            priority: 2,
            sortOrder: 7.5,
            labels: { nodes: [] },
            inverseRelations: { nodes: [] },
          },
        ],
      },
    },
  });
  const issues = await fetchCycleTodoIssues("key", { viewerId: "u", teamId: "t", stateId: "s" }, fetchImpl);
  assert.equal(issues[0].description, "");
});

test("createBlocksRelation sends the blocker as issueId and the blocked ticket as relatedIssueId", async () => {
  let vars: Record<string, unknown> = {};
  let query = "";
  const f = (async (_url: string, init: { body: string }) => {
    const parsed = JSON.parse(init.body) as { query: string; variables: Record<string, unknown> };
    query = parsed.query;
    vars = parsed.variables;
    return { ok: true, json: async () => ({ data: { issueRelationCreate: { success: true } } }) };
  }) as unknown as typeof fetch;
  await createBlocksRelation("key", "uuid-blocker", "uuid-blocked", f);
  assert.equal(vars.issueId, "uuid-blocker");
  assert.equal(vars.relatedIssueId, "uuid-blocked");
  assert.ok(query.includes("issueRelationCreate"));
  assert.ok(query.includes("type: blocks"));
});

test("createBlocksRelation throws when the mutation reports failure", async () => {
  const f = fakeFetch({ data: { issueRelationCreate: { success: false } } });
  await assert.rejects(() => createBlocksRelation("key", "uuid-blocker", "uuid-blocked", f), /issueRelationCreate failed/);
});

test("fetchIssuesInState returns each issue's label names", async () => {
  const body = {
    data: {
      issues: {
        nodes: [
          { id: "1", identifier: "ENG-1", title: "One", labels: { nodes: [{ name: "bot" }] }, children: { nodes: [] } },
          { id: "2", identifier: "ENG-2", title: "Two", labels: { nodes: [] }, children: { nodes: [] } },
        ],
      },
    },
  };
  const issues = await fetchIssuesInState("k", { viewerId: "u", teamId: "t", stateId: "s" }, fakeFetch(body));
  assert.deepEqual(issues.map((i) => i.labels), [["bot"], []]);
});

test("fetchInProgressIssuesWithBlockers returns label names", async () => {
  const body = {
    data: {
      issues: {
        nodes: [
          {
            id: "1",
            identifier: "ENG-1",
            title: "One",
            labels: { nodes: [{ name: "bot" }] },
            inverseRelations: { nodes: [] },
          },
        ],
      },
    },
  };
  const issues = await fetchInProgressIssuesWithBlockers(
    "k",
    { viewerId: "u", teamId: "t", stateId: "s" },
    fakeFetch(body),
  );
  assert.deepEqual(issues[0].labels, ["bot"]);
});

test("fetchIssueByIdentifier returns label names", async () => {
  const body = {
    data: {
      issue: { id: "1", identifier: "ENG-1", description: "d", labels: { nodes: [{ name: "bot" }] } },
    },
  };
  const detail = await fetchIssueByIdentifier("k", "ENG-1", fakeFetch(body));
  assert.deepEqual(detail.labels, ["bot"]);
});

test("fetchTeamLabels returns the team's label names", async () => {
  const body = { data: { team: { labels: { nodes: [{ name: "bot" }, { name: "infra" }] } } } };
  assert.deepEqual(await fetchTeamLabels("k", "t", fakeFetch(body)), ["bot", "infra"]);
});

test("fetchIssueSplitInfo returns id, teamId, and assigneeId", async () => {
  const body = {
    data: {
      issue: {
        id: "uuid-1",
        team: { id: "team-1", activeCycle: null },
        assignee: { id: "user-1" },
        labels: { nodes: [] },
      },
    },
  };
  const info = await fetchIssueSplitInfo("k", "ENG-1", fakeFetch(body));
  assert.deepEqual(info, {
    id: "uuid-1",
    teamId: "team-1",
    assigneeId: "user-1",
    activeCycleId: null,
    labelIds: [],
  });
});

test("fetchIssueSplitInfo returns a null assigneeId for unassigned issues", async () => {
  const body = {
    data: {
      issue: { id: "uuid-1", team: { id: "team-1", activeCycle: null }, assignee: null, labels: { nodes: [] } },
    },
  };
  const info = await fetchIssueSplitInfo("k", "ENG-1", fakeFetch(body));
  assert.equal(info.assigneeId, null);
});

test("fetchIssueSplitInfo returns the parent's label ids", async () => {
  const body = {
    data: {
      issue: {
        id: "uuid-1",
        team: { id: "team-1", activeCycle: null },
        assignee: null,
        labels: { nodes: [{ id: "lab-1" }, { id: "lab-2" }] },
      },
    },
  };
  const info = await fetchIssueSplitInfo("k", "ENG-1", fakeFetch(body));
  assert.deepEqual(info.labelIds, ["lab-1", "lab-2"]);
});

test("fetchIssueSplitInfo throws entity-not-found when the issue is missing", async () => {
  await assert.rejects(
    fetchIssueSplitInfo("k", "ENG-999", fakeFetch({ data: { issue: null } })),
    /Entity not found/,
  );
});

test("createSubIssue sends parentId, teamId, title, estimate, and assignee", async () => {
  const { fetchImpl, calls } = capturingFetch({
    data: { issueCreate: { success: true, issue: { id: "uuid-2", identifier: "ENG-2" } } },
  });
  const created = await createSubIssue(
    "k",
    { teamId: "team-1", parentId: "uuid-1", title: "[1/3] slice", estimate: 2, assigneeId: "user-1" },
    fetchImpl,
  );
  assert.deepEqual(created, { id: "uuid-2", identifier: "ENG-2" });
  assert.match(calls[0].query as string, /issueCreate/);
  assert.deepEqual(calls[0].variables, {
    input: {
      teamId: "team-1",
      parentId: "uuid-1",
      title: "[1/3] slice",
      estimate: 2,
      assigneeId: "user-1",
    },
  });
});

test("createSubIssue omits estimate and assignee when not given", async () => {
  const { fetchImpl, calls } = capturingFetch({
    data: { issueCreate: { success: true, issue: { id: "uuid-2", identifier: "ENG-2" } } },
  });
  await createSubIssue("k", { teamId: "team-1", parentId: "uuid-1", title: "slice" }, fetchImpl);
  assert.deepEqual(calls[0].variables, {
    input: { teamId: "team-1", parentId: "uuid-1", title: "slice" },
  });
});

test("createSubIssue throws when the mutation reports failure", async () => {
  const fetchImpl = fakeFetch({ data: { issueCreate: { success: false, issue: null } } });
  await assert.rejects(
    createSubIssue("k", { teamId: "t", parentId: "p", title: "slice" }, fetchImpl),
    /issueCreate failed/,
  );
});

test("setIssueEstimate sends an issueUpdate mutation with the estimate", async () => {
  const { fetchImpl, calls } = capturingFetch({ data: { issueUpdate: { success: true } } });
  await setIssueEstimate("k", "uuid-1", 0, fetchImpl);
  assert.match(calls[0].query as string, /issueUpdate/);
  assert.deepEqual(calls[0].variables, { id: "uuid-1", estimate: 0 });
});

test("setIssueEstimate throws when the mutation reports failure", async () => {
  const fetchImpl = fakeFetch({ data: { issueUpdate: { success: false } } });
  await assert.rejects(setIssueEstimate("k", "uuid-1", 0, fetchImpl), /issueUpdate failed/);
});

test("fetchUnestimatedIssues queries backlog+unstarted null-estimate issues for the assignees", async () => {
  const { fetchImpl, calls } = capturingFetch({
    data: { issues: { nodes: [{ id: "i-1", identifier: "ENG-9", title: "Big one", labels: { nodes: [{ name: "bot" }] } }] } },
  });
  const issues = await fetchUnestimatedIssues("k", "team-1", ["u-1", "u-2"], fetchImpl);
  assert.deepEqual(issues, [{ id: "i-1", identifier: "ENG-9", title: "Big one", labels: ["bot"] }]);
  assert.match(calls[0].query as string, /estimate: \{ null: true \}/);
  assert.match(calls[0].query as string, /state: \{ type: \{ in: \["backlog", "unstarted"\] \} \}/);
  assert.deepEqual(calls[0].variables, { teamId: "team-1", assigneeIds: ["u-1", "u-2"] });
});

test("fetchIssueEstimate returns the estimate or null", async () => {
  assert.equal(await fetchIssueEstimate("k", "ENG-9", fakeFetch({ data: { issue: { estimate: 3 } } })), 3);
  assert.equal(await fetchIssueEstimate("k", "ENG-9", fakeFetch({ data: { issue: { estimate: null } } })), null);
});

test("fetchIssueEstimate throws entity-not-found when the issue is missing", async () => {
  await assert.rejects(fetchIssueEstimate("k", "ENG-999", fakeFetch({ data: { issue: null } })), /Entity not found/);
});

test("fetchUsers returns id, name, and email", async () => {
  const body = { data: { users: { nodes: [{ id: "u-1", name: "Yimin Arava", email: "yimin@x.com" }] } } };
  assert.deepEqual(await fetchUsers("k", fakeFetch(body)), [{ id: "u-1", name: "Yimin Arava", email: "yimin@x.com" }]);
});

test("fetchIssueSplitInfo returns the team's active cycle id", async () => {
  const body = {
    data: {
      issue: {
        id: "uuid-1",
        team: { id: "team-1", activeCycle: { id: "cyc-1" } },
        assignee: null,
        labels: { nodes: [] },
      },
    },
  };
  const info = await fetchIssueSplitInfo("k", "ENG-1", fakeFetch(body));
  assert.equal(info.activeCycleId, "cyc-1");
});

test("fetchCycleTodoIssues carries the estimate through", async () => {
  const node = {
    id: "i-1", identifier: "ENG-1", title: "t", description: null, priority: 0, sortOrder: 1,
    estimate: 2, labels: { nodes: [] }, inverseRelations: { nodes: [] },
  };
  const issues = await fetchCycleTodoIssues("k", { viewerId: "u", teamId: "t", stateId: "s" }, fakeFetch({ data: { issues: { nodes: [node] } } }));
  assert.equal(issues[0].estimate, 2);
});

test("a Linear transport failure marks linear unreachable", async () => {
  resetReach();
  const dead = (async () => {
    const err = new TypeError("fetch failed");
    (err as { cause?: unknown }).cause = { code: "ENOTFOUND" };
    throw err;
  }) as unknown as typeof fetch;
  await assert.rejects(fetchViewer("key", dead));
  assert.deepEqual(unreachable(), ["linear"]);
});

test("a Linear error response leaves linear reachable, since it answered", async () => {
  resetReach();
  const refusing = (async () =>
    new Response(JSON.stringify({ errors: [{ message: "Entity not found" }] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })) as unknown as typeof fetch;
  await assert.rejects(fetchViewer("key", refusing));
  assert.deepEqual(unreachable(), []);
});

test("a rejected Linear key marks linear down, even though it answered", async () => {
  resetReach();
  const rejecting = fakeFetch({ errors: [{ message: "Authentication required, not authenticated" }] }, false, 400);
  await assert.rejects(fetchViewer("bad", rejecting));
  assert.deepEqual(unreachable(), ["linear"]);
});

// Answers each GraphQL call from the queue in order, recording what it was asked.
function fakeSequence(replies: JsonBody[]) {
  const calls: { query: string; variables: Record<string, unknown> }[] = [];
  const fetchImpl = (async (_url: string, init: { body: string }) => {
    calls.push(JSON.parse(init.body));
    const data = replies.shift();
    return { ok: true, status: 200, json: async () => ({ data }), text: async () => "" };
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

test("fetchTicket maps the issue, its parent and its comments oldest first", async () => {
  const { fetchImpl } = fakeSequence([
    {
      issue: {
        id: "uuid-1",
        identifier: "ENG-42",
        title: "Add widget",
        url: "https://linear.app/x/issue/ENG-42",
        description: "Build it",
        estimate: 3,
        state: { name: "Todo" },
        labels: { nodes: [{ name: "api" }] },
        parent: { identifier: "ENG-40" },
        assignee: { name: "Yimin" },
        team: { id: "team-1" },
        comments: {
          nodes: [
            { body: "second", createdAt: "2026-09-02T00:00:00.000Z", user: { name: "B", displayName: "bee" } },
            { body: "first", createdAt: "2026-09-01T00:00:00.000Z", user: null },
          ],
        },
        inverseRelations: {
          nodes: [
            { type: "blocks", issue: { identifier: "ENG-41", state: { name: "Done", type: "completed" } } },
            { type: "related", issue: { identifier: "ENG-9", state: { name: "Todo", type: "unstarted" } } },
          ],
        },
      },
    },
  ]);
  const t = await fetchTicket("key", "ENG-42", fetchImpl);
  assert.deepEqual(t.blockedBy, [{ identifier: "ENG-41", stateName: "Done" }]);
  assert.equal(t.id, "uuid-1");
  assert.equal(t.teamId, "team-1");
  assert.equal(t.parent, "ENG-40");
  assert.equal(t.assignee, "Yimin");
  assert.equal(t.state, "Todo");
  assert.deepEqual(t.labels, ["api"]);
  assert.deepEqual(
    t.comments.map((c) => [c.author, c.authorHandle, c.body]),
    [
      [null, null, "first"],
      ["B", "bee", "second"],
    ],
  );
});

test("fetchTicket throws the missing-entity wording for an unknown identifier", async () => {
  const { fetchImpl } = fakeSequence([{ issue: null }]);
  await assert.rejects(fetchTicket("key", "ENG-999", fetchImpl), /Entity not found/);
});

test("createComment posts the body against the issue id", async () => {
  const { fetchImpl, calls } = fakeSequence([{ commentCreate: { success: true, comment: { id: "c-1" } } }]);
  await createComment("key", "uuid-1", "hello", fetchImpl);
  assert.deepEqual(calls[0].variables, { issueId: "uuid-1", body: "hello" });
});

test("createComment sends parentId and returns the comment id", async () => {
  const { fetchImpl, calls } = fakeSequence([{ commentCreate: { success: true, comment: { id: "c-9" } } }]);
  const id = await createComment("key", "uuid-1", "hello", fetchImpl, "root-1");
  assert.equal(calls[0].variables.parentId, "root-1");
  assert.equal(id, "c-9");
});

const viewer = { id: "v1", displayName: "vera" };

function threadData(creator: unknown, nodes: unknown[] = []) {
  return { viewer, issue: { id: "uuid-1", creator, comments: { nodes } } };
}

test("fetchOwnerThread resolves an active human creator as owner", async () => {
  const { fetchImpl, calls } = fakeSequence([
    threadData({ id: "u1", displayName: "dana", active: true, app: false }),
  ]);
  const thread = await fetchOwnerThread("key", "ENG-1", 12, fetchImpl);
  assert.match(calls[0].query, /comments\(first: 250\)/);
  assert.equal(thread.owner.id, "u1");
  assert.equal(thread.owner.displayName, "dana");
  assert.equal(thread.ownerIsViewer, false);
  assert.equal(thread.issueId, "uuid-1");
});

test("fetchOwnerThread falls back to the viewer for a missing, inactive or app creator", async () => {
  const creators = [
    null,
    { id: "u1", displayName: "dana", active: false, app: false },
    { id: "u2", displayName: "bot", active: true, app: true },
  ];
  for (const creator of creators) {
    const { fetchImpl } = fakeSequence([threadData(creator)]);
    const thread = await fetchOwnerThread("key", "ENG-1", 12, fetchImpl);
    assert.equal(thread.owner.id, viewer.id);
    assert.equal(thread.ownerIsViewer, true);
  }
});

test("fetchOwnerThread keeps only this PR's pings, oldest first, with +1 reactors and replies", async () => {
  const sha1 = "a".repeat(40);
  const sha2 = "b".repeat(40);
  const nodes = [
    {
      id: "c2",
      body: `ping ${ownerPingMarker(12, sha2)}`,
      createdAt: "2026-12-02T00:00:00.000Z",
      reactions: [
        { emoji: "+1", user: { id: "u1" } },
        { emoji: "eyes", user: { id: "u2" } },
      ],
      children: { nodes: [] },
    },
    {
      id: "c1",
      body: `ping ${ownerPingMarker(12, sha1)}`,
      createdAt: "2026-12-01T00:00:00.000Z",
      reactions: [],
      children: {
        nodes: [{ id: "r1", body: "looks off", createdAt: "2026-12-01T01:00:00.000Z", user: { id: "u1" } }],
      },
    },
    {
      id: "c3",
      body: ownerPingMarker(13, sha1),
      createdAt: "2026-12-01T00:00:00.000Z",
      reactions: [],
      children: { nodes: [] },
    },
    { id: "c4", body: "unrelated", createdAt: "2026-12-01T00:00:00.000Z", reactions: [], children: { nodes: [] } },
  ];
  const { fetchImpl } = fakeSequence([
    threadData({ id: "u1", displayName: "dana", active: true, app: false }, nodes),
  ]);
  const thread = await fetchOwnerThread("key", "ENG-1", 12, fetchImpl);
  assert.deepEqual(
    thread.pings.map((p) => [p.id, p.sha]),
    [["c1", sha1], ["c2", sha2]],
  );
  assert.deepEqual(thread.pings[1].thumbsUpBy, ["u1"]);
  assert.deepEqual(thread.pings[0].replies, [
    { id: "r1", userId: "u1", body: "looks off", createdAt: Date.parse("2026-12-01T01:00:00.000Z") },
  ]);
  assert.equal(thread.pings[0].createdAt, Date.parse("2026-12-01T00:00:00.000Z"));
});

test("moveIssueToStateByName resolves the team's state by name, case-insensitively", async () => {
  const { fetchImpl, calls } = fakeSequence([
    { issue: { id: "uuid-1", team: { id: "team-1" } } },
    { team: { states: { nodes: [{ id: "s-todo", name: "Todo", type: "unstarted" }, { id: "s-rev", name: "In Review", type: "started" }] } } },
    { issueUpdate: { success: true } },
  ]);
  const moved = await moveIssueToStateByName("key", "ENG-42", "in review", fetchImpl);
  assert.equal(moved, "In Review");
  assert.deepEqual(calls[2].variables, { id: "uuid-1", stateId: "s-rev" });
});

test("moveIssueToStateByName names the team's states when the target does not exist", async () => {
  const { fetchImpl } = fakeSequence([
    { issue: { id: "uuid-1", team: { id: "team-1" } } },
    { team: { states: { nodes: [{ id: "s-todo", name: "Todo", type: "unstarted" }] } } },
  ]);
  await assert.rejects(moveIssueToStateByName("key", "ENG-42", "Nope", fetchImpl), /no state "Nope".*Todo/);
});

test("fetchIssueFamily returns uuid, parent and children with state names", async () => {
  const fetchImpl = fakeFetch({
    data: {
      issue: {
        id: "uuid-100",
        identifier: "ENG-100",
        parent: { identifier: "ENG-90" },
        children: { nodes: [{ identifier: "ENG-101", state: { name: "Merged" } }, { identifier: "ENG-102", state: { name: "In Progress" } }] },
      },
    },
  });
  const fam = await fetchIssueFamily("key", "ENG-100", fetchImpl);
  assert.deepEqual(fam, {
    id: "uuid-100",
    identifier: "ENG-100",
    parent: "ENG-90",
    children: [
      { identifier: "ENG-101", state: "Merged" },
      { identifier: "ENG-102", state: "In Progress" },
    ],
  });
});

test("fetchIssueFamily throws the missing-entity error for an unknown identifier", async () => {
  await assert.rejects(
    fetchIssueFamily("key", "ENG-999", fakeFetch({ data: { issue: null } })),
    /no issue for identifier "ENG-999"/,
  );
});

test("uploadFile requests a slot, PUTs the bytes with the returned headers, and returns the asset url", async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    if (url === "https://api.linear.app/graphql") {
      return {
        ok: true,
        status: 200,
        text: async () => "",
        json: async () => ({
          data: {
            fileUpload: {
              success: true,
              uploadFile: {
                uploadUrl: "https://upload.example/slot",
                assetUrl: "https://uploads.linear.app/asset.png",
                headers: [{ key: "x-amz-meta-foo", value: "bar" }],
              },
            },
          },
        }),
      };
    }
    return { ok: true, status: 200, text: async () => "", json: async () => ({}) };
  }) as unknown as typeof fetch;
  const bytes = Buffer.from("png-bytes");
  const url = await uploadFile("key", "/tmp/shot.png", fetchImpl, () => bytes);
  assert.equal(url, "https://uploads.linear.app/asset.png");
  const gqlBody = JSON.parse(String(calls[0].init.body));
  assert.deepEqual(gqlBody.variables, { contentType: "image/png", filename: "shot.png", size: bytes.length });
  assert.equal(calls[1].url, "https://upload.example/slot");
  assert.equal(calls[1].init.method, "PUT");
  const headers = calls[1].init.headers as Record<string, string>;
  assert.equal(headers["x-amz-meta-foo"], "bar");
  assert.equal(headers["Content-Type"], "image/png");
  assert.equal(calls[1].init.body, bytes);
});

test("uploadFile rejects when the PUT fails", async () => {
  let n = 0;
  const fetchImpl = (async () => {
    n += 1;
    if (n === 1) {
      return {
        ok: true,
        status: 200,
        text: async () => "",
        json: async () => ({
          data: {
            fileUpload: {
              success: true,
              uploadFile: { uploadUrl: "https://upload.example/slot", assetUrl: "https://a", headers: [] },
            },
          },
        }),
      };
    }
    return { ok: false, status: 403, text: async () => "denied", json: async () => ({}) };
  }) as unknown as typeof fetch;
  await assert.rejects(uploadFile("key", "/tmp/shot.png", fetchImpl, () => Buffer.from("x")), /upload PUT 403/);
});

function sequencedFetch(bodies: JsonBody[]): { fetchImpl: typeof fetch; calls: JsonBody[] } {
  const calls: JsonBody[] = [];
  const fetchImpl = (async (_url: string, init: { body: string }) => {
    calls.push(JSON.parse(init.body) as JsonBody);
    const body = bodies[calls.length - 1];
    return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

const boardStates = [
  { id: "s-1", name: "Todo", type: "unstarted", position: 1, color: "#e2e2e2" },
  { id: "s-2", name: "In Progress", type: "started", position: 2, color: "#f2c94c" },
];

function boardTeamResponse(activeCycle: { number: number } | null): JsonBody {
  return {
    data: {
      viewer: { id: "user-1" },
      teams: { nodes: [{ id: "team-1", states: { nodes: boardStates }, activeCycle }] },
    },
  };
}

test("fetchCycleBoard returns the team's states, the active cycle number and the viewer's cycle issues", async () => {
  const { fetchImpl } = sequencedFetch([
    boardTeamResponse({ number: 42 }),
    {
      data: {
        issues: {
          nodes: [
            { identifier: "ENG-1", title: "One", sortOrder: 3.5, estimate: 2, state: { id: "s-1" } },
            { identifier: "ENG-2", title: "Two", sortOrder: -1, estimate: null, state: { id: "s-2" } },
          ],
        },
      },
    },
  ]);
  const board = await fetchCycleBoard("key", "Engineering", fetchImpl);
  assert.equal(board.cycleNumber, 42);
  assert.deepEqual(board.states, boardStates);
  assert.deepEqual(board.issues, [
    { identifier: "ENG-1", title: "One", stateId: "s-1", sortOrder: 3.5, estimate: 2 },
    { identifier: "ENG-2", title: "Two", stateId: "s-2", sortOrder: -1, estimate: null },
  ]);
});

test("fetchCycleBoard carries each state's color", async () => {
  const { fetchImpl, calls } = sequencedFetch([
    {
      data: {
        viewer: { id: "user-1" },
        teams: {
          nodes: [
            {
              id: "team-1",
              states: {
                nodes: [
                  { id: "s-2", name: "In Progress", type: "started", position: 2, color: "#f2c94c" },
                  { id: "s-3", name: "Odd", type: "started", position: 3 },
                ],
              },
              activeCycle: null,
            },
          ],
        },
      },
    },
  ]);
  const board = await fetchCycleBoard("key", "Engineering", fetchImpl);
  assert.match(calls[0].query as string, /states \{ nodes \{ id name type position color \}/);
  assert.deepEqual(board.states.map((s) => s.color), ["#f2c94c", ""]);
});

test("fetchCycleBoard filters the issue query by team, viewer and the active cycle", async () => {
  const { fetchImpl, calls } = sequencedFetch([
    boardTeamResponse({ number: 42 }),
    { data: { issues: { nodes: [] } } },
  ]);
  await fetchCycleBoard("key", "Engineering", fetchImpl);
  assert.equal(calls.length, 2);
  assert.match(calls[1].query as string, /isActive/);
  assert.deepEqual(calls[1].variables, { teamId: "team-1", viewerId: "user-1" });
});

test("fetchCycleBoard returns cycleNumber null and no issues, without a second request, when the team has no active cycle", async () => {
  const { fetchImpl, calls } = sequencedFetch([boardTeamResponse(null)]);
  const board = await fetchCycleBoard("key", "Engineering", fetchImpl);
  assert.equal(calls.length, 1);
  assert.deepEqual(board, { cycleNumber: null, states: boardStates, issues: [] });
});

test("fetchCycleBoard throws for an unknown team name", async () => {
  const { fetchImpl } = sequencedFetch([{ data: { viewer: { id: "u" }, teams: { nodes: [] } } }]);
  await assert.rejects(fetchCycleBoard("key", "Nope", fetchImpl), /No Linear team named "Nope"/);
});

function sequenceFetch(bodies: JsonBody[]): { impl: typeof fetch; sent: { query: string; variables: JsonBody }[] } {
  const sent: { query: string; variables: JsonBody }[] = [];
  const impl = (async (_url: unknown, init: { body: string }) => {
    sent.push(JSON.parse(init.body));
    const body = bodies[sent.length - 1]!;
    return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
  }) as unknown as typeof fetch;
  return { impl, sent };
}

test("addIssueLabel reuses an existing team label matched case-insensitively", async () => {
  const { impl, sent } = sequenceFetch([
    { data: { team: { labels: { nodes: [{ id: "l-1", name: "Reject" }] } } } },
    { data: { issueAddLabel: { success: true } } },
  ]);
  await addIssueLabel("k", "issue-1", "team-1", "reject", impl);
  assert.equal(sent.length, 2);
  assert.match(sent[1]!.query, /issueAddLabel/);
  assert.deepEqual(sent[1]!.variables, { id: "issue-1", labelId: "l-1" });
});

test("addIssueLabel creates the label when the team lacks it", async () => {
  const { impl, sent } = sequenceFetch([
    { data: { team: { labels: { nodes: [{ id: "l-9", name: "bot" }] } } } },
    { data: { issueLabelCreate: { success: true, issueLabel: { id: "l-new" } } } },
    { data: { issueAddLabel: { success: true } } },
  ]);
  await addIssueLabel("k", "issue-1", "team-1", "reject", impl);
  assert.equal(sent.length, 3);
  assert.match(sent[1]!.query, /issueLabelCreate/);
  assert.deepEqual(sent[1]!.variables, { name: "reject", teamId: "team-1" });
  assert.deepEqual(sent[2]!.variables, { id: "issue-1", labelId: "l-new" });
});

test("addIssueLabel throws when the add mutation reports failure", async () => {
  const { impl } = sequenceFetch([
    { data: { team: { labels: { nodes: [{ id: "l-1", name: "reject" }] } } } },
    { data: { issueAddLabel: { success: false } } },
  ]);
  await assert.rejects(addIssueLabel("k", "issue-1", "team-1", "reject", impl), /issueAddLabel failed/);
});

test("countAssignedInState leaves out issues carrying the reject label", async () => {
  const body = {
    data: {
      issues: {
        nodes: [
          { id: "1", labels: { nodes: [{ name: "Reject" }] } },
          { id: "2", labels: { nodes: [] } },
        ],
      },
    },
  };
  assert.equal(await countAssignedInState("k", "v", "In Progress", null, fakeFetch(body), "reject"), 1);
  assert.equal(await countAssignedInState("k", "v", "In Progress", null, fakeFetch(body)), 2);
});

test("fetchCycleParents asks for Remove tickets, sub-issues included, with all their children", async () => {
  let query = "";
  const fetchImpl = (async (_u: string, init: { body: string }) => {
    query = (JSON.parse(init.body) as { query: string }).query;
    const body = { data: { issues: { nodes: [] } } };
    return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
  }) as unknown as typeof fetch;
  await fetchCycleParents("k", "team-1", fetchImpl);
  assert.doesNotMatch(query, /parent:/);
  assert.match(query, /startsWith: "Remove"/);
  assert.match(query, /children\(first: 250\)/);
});

test("fetchCycleParents lists active-cycle issues with their children's label names", async () => {
  const fetchImpl = fakeFetch({
    data: {
      issues: {
        nodes: [
          {
            identifier: "ENG-1",
            title: "Remove `x` flag (code, then prod)",
            children: { nodes: [{ labels: { nodes: [{ name: "after-release" }] } }] },
          },
        ],
      },
    },
  });
  const parents = await fetchCycleParents("k", "team-1", fetchImpl);
  assert.deepEqual(parents, [
    {
      identifier: "ENG-1",
      title: "Remove `x` flag (code, then prod)",
      children: [{ labels: ["after-release"] }],
    },
  ]);
});
