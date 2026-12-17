import assert from "node:assert/strict";
import { test } from "node:test";
import type { OwnerThread } from "./linear-api.ts";
import {
  ensuringLabel,
  untilSucceeds,
  envUrl,
  hasOwnerPing,
  holdsOwnerFix,
  isReaped,
  OWNER_CONFIRM_LABEL,
  OWNER_GATE_LABEL,
  type OwnerConfirmDeps,
  ownerConfirmOnce,
  ownerPingBody,
  ownerReminderBody,
  ownerReminderHours,
  runOwnerConfirm,
  previewWalkMarker,
  reapDelayMs,
  WALK_SETTLE_MS,
} from "./owner-confirm.ts";
import type { OwnerConfirmState } from "./owner-confirm-state.ts";
import type { FixKind } from "./pr-review.ts";
import type { OwnerReplyVerdict } from "./owner-reply.ts";

const T0 = 1_000_000_000_000;
const HOUR = 60 * 60_000;
const N = 42;
const BRANCH = "eng-123-owner-thing";
const CONFIRM_REPLY = "reply c1: <!-- yimbot:owner-confirmed -->\nConfirmed, moving to review.";

type Pr = { branch: string; labels: string[]; isDraft: boolean; approved: boolean; head: string; body: string; walked: string[]; walkFailed: string[] };

function harness(o: Partial<Pr> = {}) {
  const pr: Pr = {
    branch: BRANCH,
    labels: ["preview", "preview-live", "owner-gate"],
    isDraft: true,
    approved: false,
    head: "aaa111",
    body: "Summary\n\nUAT: passed",
    walked: [],
    walkFailed: [],
    ...o,
  };
  const open = new Map<number, Pr>([[N, pr]]);
  const thread: OwnerThread = { issueId: "issue-1", owner: { id: "owner", displayName: "ana" }, ownerIsViewer: false, pings: [] };
  const closed = new Set<number>();
  const verdicts = new Map<string, OwnerReplyVerdict | null>();
  const calls: string[] = [];
  const classified: string[] = [];
  const fail = new Set<string>();
  const envDown = new Set<string>();
  let inFlight: FixKind[] = [];
  let flagged = false;
  let clock = T0;
  let nextId = 1;
  const deps: OwnerConfirmDeps = {
    listOpenPRs: async () => [...open].map(([number, p]) => ({ number, headRefName: p.branch, isDraft: p.isDraft })),
    prState: async (n) => {
      const p = open.get(n)!;
      return { labels: [...p.labels], isDraft: p.isDraft, approved: p.approved, changesRequested: false };
    },
    headSha: async (n) => open.get(n)!.head,
    prBody: async (n) => open.get(n)!.body,
    walkResult: async (n, sha) => {
      const p = open.get(n)!;
      if (p.walked.includes(sha)) return "pass";
      return p.walkFailed.includes(sha) ? "fail" : null;
    },
    prLifecycle: async (n) => (closed.has(n) ? "closed" : "open"),
    envLiveFor: async (_n, sha) => !envDown.has(sha),
    fetchThread: async (identifier, n) => {
      calls.push(`fetch ${identifier} ${n}`);
      return structuredClone(thread);
    },
    postComment: async (issueId, body, parentId) => {
      const id = `c${nextId++}`;
      const sha = /yimbot:owner-confirm:\d+:([0-9a-f]+)/.exec(body)?.[1];
      if (parentId) calls.push(`reply ${parentId}: ${body}`);
      else calls.push(`ping ${sha}`);
      if (sha && !parentId) thread.pings.push({ id, sha, createdAt: clock, thumbsUpBy: [], replies: [] });
      // The owner is the viewer here, so the step's own replies come back as owner replies.
      const parent = thread.pings.find((p) => p.id === parentId);
      parent?.replies.push({ id, userId: thread.owner.id, body, createdAt: clock });
      assert.equal(issueId, "issue-1");
      return id;
    },
    classify: async (reply) => {
      classified.push(reply);
      return verdicts.has(reply) ? verdicts.get(reply)! : null;
    },
    addLabel: async (n, label) => {
      if (fail.has("label")) throw new Error("github down");
      calls.push(`label ${label}`);
      open.get(n)!.labels.push(label);
    },
    markReady: async (n) => {
      calls.push("ready");
      open.get(n)!.isDraft = false;
    },
    moveToReview: async (identifier) => {
      if (fail.has("move")) throw new Error("linear down");
      calls.push(`move ${identifier}`);
    },
    updateBranch: async () => {
      calls.push("update");
    },
    inFlightFixKinds: () => inFlight,
    flagged: () => flagged,
    raiseFlag: (n, branch, reason, signalTs) => {
      calls.push(`flag ${n} ${branch} ${reason} ${signalTs}`);
    },
    clearFlag: (n, branch, reason) => {
      calls.push(`unflag ${n} ${branch} ${reason}`);
    },
    spawnOwnerFix: (n, branch) => {
      calls.push(`spawn ${n} ${branch}`);
    },
    emit: (n, branch, kind) => {
      calls.push(`emit ${kind}`);
    },
    previewLabel: "preview",
    liveLabel: "preview-live",
    reminderMs: 24 * HOUR,
    now: () => clock,
    log: () => {},
  };
  const state: OwnerConfirmState = {};
  let saves = 0;
  deps.save = () => {
    saves += 1;
  };
  return {
    saves: () => saves,
    deps,
    state,
    pr,
    open,
    closed,
    thread,
    verdicts,
    calls,
    classified,
    fail,
    envDown,
    tick: () => ownerConfirmOnce(state, deps),
    flags: () => calls.filter((c) => c.startsWith("flag ")),
    advance: (ms: number) => {
      clock += ms;
    },
    now: () => clock,
    setInFlight: (k: FixKind[]) => {
      inFlight = k;
    },
    setFlagged: (f: boolean) => {
      flagged = f;
    },
    reply: (userId: string, body: string) => {
      const ping = thread.pings[thread.pings.length - 1];
      ping.replies.push({ id: `r${nextId++}`, userId, body, createdAt: clock });
    },
  };
}

type H = ReturnType<typeof harness>;

async function pinged(h: H): Promise<void> {
  h.pr.walked.push(h.pr.head);
  await h.tick();
  assert.deepEqual(h.calls.filter((c) => c.startsWith("ping")), [`ping ${h.pr.head}`]);
  h.calls.length = 0;
}

function acted(h: H): string[] {
  return h.calls.filter((c) => !c.startsWith("fetch"));
}

test("helpers: env URL, ping and reminder bodies", () => {
  assert.equal(envUrl(7), "https://pr-7-portal.devmk8s.com");
  const ping = ownerPingBody(7, "abc123", "ana");
  assert.ok(ping.includes("<!-- yimbot:owner-confirm:7:abc123 -->"));
  assert.ok(ping.includes("@ana"));
  assert.ok(ping.includes("https://pr-7-portal.devmk8s.com"));
  assert.ok(ping.includes("good to go"));
  const reminder = ownerReminderBody(7, "ana");
  assert.ok(reminder.includes("@ana"));
  assert.ok(reminder.includes("#7"));
  assert.ok(reminder.includes("<!-- yimbot:owner-reminder -->"));
  assert.equal(OWNER_CONFIRM_LABEL, "owner-confirmed");
  assert.equal(WALK_SETTLE_MS, 30 * 60_000);
});

test("previewWalkMarker keys the walk comment by head sha and result", () => {
  assert.equal(previewWalkMarker("abc123", "pass"), "<!-- yimbot:preview-walk:abc123:pass -->");
  assert.equal(previewWalkMarker("abc123", "fail"), "<!-- yimbot:preview-walk:abc123:fail -->");
});

test("ownerReminderHours takes a positive number and falls back to 24", () => {
  assert.equal(ownerReminderHours(undefined), 24);
  assert.equal(ownerReminderHours(""), 24);
  assert.equal(ownerReminderHours("junk"), 24);
  assert.equal(ownerReminderHours("0"), 24);
  assert.equal(ownerReminderHours("-3"), 24);
  assert.equal(ownerReminderHours("6"), 6);
  assert.equal(ownerReminderHours("1.5"), 1.5);
});

test("drops an entry once gh says its PR closed or merged", async () => {
  const h = harness();
  await pinged(h);
  h.open.clear();
  h.closed.add(N);
  await h.tick();
  assert.deepEqual(h.state, {});
  assert.equal(hasOwnerPing(h.state, N), false);
});

test("a PR missing from the list but still open keeps its state", async () => {
  const h = harness();
  await pinged(h);
  h.open.clear();
  for (let i = 0; i < 5; i++) await h.tick();
  assert.ok(hasOwnerPing(h.state, N));
});

test("a failed lifecycle lookup keeps the entry", async () => {
  const h = harness();
  await pinged(h);
  h.open.clear();
  h.deps.prLifecycle = async () => {
    throw new Error("gh down");
  };
  await h.tick();
  assert.ok(hasOwnerPing(h.state, N));
});

test("a PR without the owner-gate label is never pinged", async () => {
  const h = harness({ labels: ["preview", "preview-live"], walked: ["aaa111"] });
  h.advance(48 * HOUR);
  await h.tick();
  await h.tick();
  assert.deepEqual(acted(h), []);
  assert.equal(hasOwnerPing(h.state, N), false);
  assert.equal(OWNER_GATE_LABEL, "owner-gate");
});

test("a failed walk on the head blocks the ping, even after the settle window", async () => {
  const h = harness({ walkFailed: ["aaa111"] });
  await h.tick();
  h.advance(WALK_SETTLE_MS + 60_000);
  await h.tick();
  assert.deepEqual(acted(h), []);
  h.pr.head = "bbb222";
  h.pr.walked.push("bbb222");
  await h.tick();
  assert.deepEqual(acted(h), ["ping bbb222"]);
});

test("UAT failed after the ping stops the confirm and the reminders", async () => {
  const h = harness();
  await pinged(h);
  h.pr.body = "Summary\n\nUAT: failed (3 rounds)";
  h.thread.pings[0].thumbsUpBy.push("owner");
  h.advance(48 * HOUR);
  await h.tick();
  assert.deepEqual(acted(h), []);
  assert.equal(h.state[String(N)].confirmDone, false);
});

test("a branch without a ticket is left alone", async () => {
  const h = harness({ branch: "chore-thing" });
  h.pr.walked.push(h.pr.head);
  await h.tick();
  assert.deepEqual(h.calls, []);
  assert.deepEqual(h.state, {});
});

test("no ping before the walk settles, ping after 30 minutes live", async () => {
  const h = harness();
  await h.tick();
  h.advance(WALK_SETTLE_MS - 1);
  await h.tick();
  assert.deepEqual(acted(h), []);
  assert.equal(hasOwnerPing(h.state, N), false);
  h.advance(1);
  await h.tick();
  assert.deepEqual(acted(h), ["ping aaa111"]);
  assert.equal(h.state[String(N)].pingSha, "aaa111");
  assert.equal(h.state[String(N)].lastNudgeAt, h.now());
});

test("the walk-settle clock restarts when the head moves", async () => {
  const h = harness();
  await h.tick();
  h.advance(20 * 60_000);
  h.pr.head = "bbb222";
  await h.tick();
  h.advance(20 * 60_000);
  await h.tick();
  assert.deepEqual(acted(h), []);
  h.advance(10 * 60_000);
  await h.tick();
  assert.deepEqual(acted(h), ["ping bbb222"]);
});

test("pings at once when the walk comment for the head exists", async () => {
  const h = harness({ walked: ["aaa111"] });
  await h.tick();
  assert.deepEqual(acted(h), ["ping aaa111"]);
  assert.deepEqual(h.calls[0], `fetch ENG-123 ${N}`);
});

test("no ping for a non-draft, a PR without preview-live, or UAT failed", async () => {
  const cases: Partial<Pr>[] = [
    { isDraft: false },
    { labels: ["owner-gate", "preview"] },
    { body: "Summary\n\nUAT: failed (the form does not save)" },
  ];
  for (const c of cases) {
    const h = harness({ walked: ["aaa111"], ...c });
    await h.tick();
    h.advance(2 * WALK_SETTLE_MS);
    await h.tick();
    assert.deepEqual(acted(h), [], JSON.stringify(c));
    assert.equal(hasOwnerPing(h.state, N), false);
  }
});

test("adopts an existing ping from the thread instead of posting", async () => {
  const h = harness({ walked: ["aaa111"] });
  h.thread.pings.push(
    { id: "old", sha: "999999", createdAt: T0 - 5 * HOUR, thumbsUpBy: [], replies: [] },
    { id: "new", sha: "aaa111", createdAt: T0 - 2 * HOUR, thumbsUpBy: [], replies: [] },
  );
  await h.tick();
  assert.deepEqual(acted(h), []);
  assert.equal(h.state[String(N)].pingSha, "aaa111");
  assert.equal(h.state[String(N)].lastNudgeAt, T0 - 2 * HOUR);
});

test("owner +1 confirms; a +1 from someone else does nothing", async () => {
  const h = harness();
  await pinged(h);
  h.thread.pings[0].thumbsUpBy.push("someone");
  await h.tick();
  assert.deepEqual(acted(h), []);
  h.thread.pings[0].thumbsUpBy.push("owner");
  await h.tick();
  assert.deepEqual(acted(h), [
    "label owner-confirmed",
    "ready",
    "move ENG-123",
    CONFIRM_REPLY,
  ]);
});

test('a non-owner "lgtm" reply is never classified', async () => {
  const h = harness();
  await pinged(h);
  h.verdicts.set("lgtm", "approve");
  h.reply("someone", "lgtm");
  await h.tick();
  await h.tick();
  assert.deepEqual(h.classified, []);
  assert.deepEqual(acted(h), []);
});

test("approve reply confirms, neither raises the flag", async () => {
  const h = harness();
  await pinged(h);
  h.verdicts.set("will check tomorrow", "neither");
  h.reply("owner", "will check tomorrow");
  const askedAt = h.now();
  await h.tick();
  assert.deepEqual(acted(h), [`flag ${N} ${BRANCH} owner-question ${askedAt}`]);
  h.calls.length = 0;
  h.advance(HOUR);
  h.verdicts.set("good to go", "approve");
  h.reply("owner", "good to go");
  await h.tick();
  assert.deepEqual(acted(h), [
    `unflag ${N} ${BRANCH} owner-question`,
    "label owner-confirmed",
    "ready",
    "move ENG-123",
    CONFIRM_REPLY,
  ]);
  assert.deepEqual(h.classified, ["will check tomorrow", "good to go"]);
});

test("classifier null retries the reply next tick and classifies it once", async () => {
  const h = harness();
  await pinged(h);
  h.reply("owner", "the button is off");
  h.advance(1);
  h.reply("owner", "also the color");
  await h.tick();
  assert.deepEqual(h.classified, ["the button is off"]);
  assert.deepEqual(h.state[String(N)].pendingChanges, []);
  h.verdicts.set("the button is off", "changes");
  h.verdicts.set("also the color", "changes");
  h.setInFlight(["ci"]);
  await h.tick();
  await h.tick();
  assert.deepEqual(h.classified, ["the button is off", "the button is off", "also the color"]);
  assert.equal(h.state[String(N)].pendingChanges.length, 2);
});

test("a +1 on an older ping does not confirm", async () => {
  const h = harness();
  h.thread.pings.push({ id: "old", sha: "999999", createdAt: T0 - 5 * HOUR, thumbsUpBy: ["owner"], replies: [] });
  h.thread.pings.push({ id: "new", sha: "aaa111", createdAt: T0 - 2 * HOUR, thumbsUpBy: [], replies: [] });
  h.state[String(N)] = {
    identifier: "ENG-123",
    pingSha: "aaa111",
    lastNudgeAt: T0 - 2 * HOUR,
    classified: [],
    pendingChanges: [],
    fixHead: null,
    liveSince: null,
    reap: null,
    confirmDone: false,
  };
  await h.tick();
  assert.deepEqual(acted(h), []);
});

test("changes wait while another fix kind runs, then spawn once", async () => {
  const h = harness();
  await pinged(h);
  h.verdicts.set("fix the button", "changes");
  h.reply("owner", "fix the button");
  h.setInFlight(["ci"]);
  await h.tick();
  assert.deepEqual(acted(h), [`unflag ${N} ${BRANCH} owner-question`]);
  h.calls.length = 0;
  h.setInFlight([]);
  await h.tick();
  assert.deepEqual(acted(h), [`spawn ${N} ${BRANCH}`]);
  const entry = h.state[String(N)];
  assert.deepEqual(entry.pendingChanges, []);
  assert.equal(entry.fixHead, "aaa111");
  h.setInFlight(["owner"]);
  await h.tick();
  assert.deepEqual(acted(h), [`spawn ${N} ${BRANCH}`]);
  assert.deepEqual(h.classified, ["fix the button"]);
});

test("a flagged PR holds the owner fix", async () => {
  const h = harness();
  await pinged(h);
  h.verdicts.set("fix the button", "changes");
  h.reply("owner", "fix the button");
  h.setFlagged(true);
  await h.tick();
  await h.tick();
  assert.deepEqual(acted(h), [`unflag ${N} ${BRANCH} owner-question`]);
  h.calls.length = 0;
  assert.equal(h.state[String(N)].pendingChanges.length, 1);
  h.setFlagged(false);
  await h.tick();
  assert.deepEqual(acted(h), [`spawn ${N} ${BRANCH}`]);
});

test("new ping only after an owner fix round moves the head", async () => {
  const h = harness();
  await pinged(h);
  h.verdicts.set("fix the button", "changes");
  h.reply("owner", "fix the button");
  await h.tick();
  h.calls.length = 0;
  h.pr.labels = ["owner-gate", "preview"];
  h.pr.head = "bbb222";
  h.pr.walked.push("bbb222");
  h.advance(HOUR);
  await h.tick();
  assert.deepEqual(acted(h), []);
  h.pr.labels.push("preview-live");
  await h.tick();
  assert.deepEqual(acted(h), ["ping bbb222"]);
  const entry = h.state[String(N)];
  assert.equal(entry.pingSha, "bbb222");
  assert.equal(entry.fixHead, null);
  assert.equal(entry.lastNudgeAt, h.now());
  await h.tick();
  assert.deepEqual(acted(h), ["ping bbb222"]);
});

test("a CI push while waiting posts no new ping", async () => {
  const h = harness();
  await pinged(h);
  h.pr.head = "ccc333";
  h.advance(HOUR);
  await h.tick();
  await h.tick();
  assert.deepEqual(acted(h), []);
  assert.equal(h.state[String(N)].pingSha, "aaa111");
});

test("reminder after 24h, then every 24h; none once the owner has replied", async () => {
  const h = harness();
  await pinged(h);
  const reminder = `reply c1: ${ownerReminderBody(N, "ana")}`;
  h.advance(24 * HOUR - 1);
  await h.tick();
  assert.deepEqual(acted(h), []);
  h.advance(1);
  await h.tick();
  assert.deepEqual(acted(h), [reminder]);
  h.advance(24 * HOUR - 1);
  await h.tick();
  assert.deepEqual(acted(h), [reminder]);
  h.advance(1);
  await h.tick();
  assert.deepEqual(acted(h), [reminder, reminder]);
  h.calls.length = 0;
  h.verdicts.set("will check tomorrow", "neither");
  h.reply("owner", "will check tomorrow");
  await h.tick();
  h.calls.length = 0;
  h.advance(72 * HOUR);
  await h.tick();
  assert.deepEqual(acted(h), []);
});

test("a lost preview label starts the reap clock and posts no reminder", async () => {
  const h = harness();
  await pinged(h);
  h.pr.labels = ["owner-gate"];
  h.advance(48 * HOUR);
  await h.tick();
  assert.deepEqual(acted(h), ["emit env_reaped"]);
});

test("reapDelayMs gives 24h, 48h, 96h, then 7 days", () => {
  assert.deepEqual([0, 1, 2, 3, 4].map(reapDelayMs), [24, 48, 96, 168, 168].map((h) => h * HOUR));
});

test("a lost preview label starts the retry clock and emits env_reaped once", async () => {
  const h = harness();
  await pinged(h);
  h.pr.labels = ["owner-gate"];
  await h.tick();
  assert.deepEqual(acted(h), ["emit env_reaped"]);
  assert.deepEqual(h.state[String(N)].reap, { retries: 0, nextAt: h.now() + 24 * HOUR, head: "aaa111" });
  await h.tick();
  assert.deepEqual(acted(h), ["emit env_reaped"]);
});

test("no reminder while reaped, even when one is due", async () => {
  const h = harness();
  await pinged(h);
  h.advance(20 * HOUR);
  h.pr.labels = ["owner-gate"];
  await h.tick();
  h.calls.length = 0;
  h.pr.labels = ["owner-gate", "preview"];
  h.advance(5 * HOUR);
  await h.tick();
  assert.deepEqual(acted(h), []);
});

test("the env live again on the same head clears the reap without a ping or update, and reminders resume", async () => {
  const h = harness();
  await pinged(h);
  h.advance(20 * HOUR);
  h.pr.labels = ["owner-gate"];
  await h.tick();
  h.calls.length = 0;
  h.advance(HOUR);
  h.pr.labels = ["owner-gate", "preview", "preview-live"];
  await h.tick();
  assert.deepEqual(acted(h), []);
  assert.equal(h.state[String(N)].reap, null);
  h.advance(3 * HOUR);
  await h.tick();
  assert.deepEqual(acted(h), [`reply c1: ${ownerReminderBody(N, "ana")}`]);
});

test("retry calls updateBranch at nextAt and backs off, even when it throws", async () => {
  const h = harness();
  await pinged(h);
  h.pr.labels = ["owner-gate"];
  await h.tick();
  h.calls.length = 0;
  h.advance(24 * HOUR - 1);
  await h.tick();
  assert.deepEqual(acted(h), []);
  h.advance(1);
  await h.tick();
  assert.deepEqual(acted(h), ["update"]);
  assert.deepEqual(h.state[String(N)].reap, { retries: 1, nextAt: h.now() + 48 * HOUR, head: "aaa111" });
  h.deps.updateBranch = async () => {
    throw new Error("conflict");
  };
  h.calls.length = 0;
  h.advance(48 * HOUR);
  await h.tick();
  assert.deepEqual(h.state[String(N)].reap, { retries: 2, nextAt: h.now() + 96 * HOUR, head: "aaa111" });
  h.advance(96 * HOUR - 1);
  await h.tick();
  assert.deepEqual(acted(h), []);
});

test("a live new head after a reap posts a fresh ping and clears the clock", async () => {
  const h = harness();
  await pinged(h);
  h.pr.labels = ["owner-gate"];
  await h.tick();
  h.calls.length = 0;
  h.advance(HOUR);
  h.pr.head = "bbb222";
  h.pr.walked.push("bbb222");
  h.pr.labels = ["owner-gate", "preview"];
  await h.tick();
  assert.deepEqual(acted(h), []);
  h.pr.labels = ["owner-gate", "preview", "preview-live"];
  h.envDown.add("bbb222");
  await h.tick();
  assert.deepEqual(acted(h), []);
  h.envDown.delete("bbb222");
  await h.tick();
  assert.deepEqual(acted(h), ["ping bbb222"]);
  const entry = h.state[String(N)];
  assert.equal(entry.reap, null);
  assert.equal(entry.pingSha, "bbb222");
  assert.equal(entry.lastNudgeAt, h.now());
  await h.tick();
  assert.deepEqual(acted(h), ["ping bbb222"]);
});

test("an approve reply whose confirm keeps failing is classified once and retried", async () => {
  const h = harness();
  await pinged(h);
  h.reply("owner", "looks good");
  h.verdicts.set("looks good", "approve");
  h.fail.add("label");
  await h.tick();
  await h.tick();
  assert.equal(h.state[String(N)].confirmDone, false);
  h.verdicts.set("looks good", "neither");
  h.fail.delete("label");
  await h.tick();
  assert.equal(h.state[String(N)].confirmDone, true);
  assert.ok(acted(h).includes("move ENG-123"));
  assert.deepEqual(h.classified, ["looks good"]);
});

test("confirm runs label, ready, move, reply in order and only once", async () => {
  const h = harness();
  await pinged(h);
  h.thread.pings[0].thumbsUpBy.push("owner");
  await h.tick();
  await h.tick();
  h.advance(48 * HOUR);
  await h.tick();
  assert.deepEqual(acted(h), [
    "label owner-confirmed",
    "ready",
    "move ENG-123",
    CONFIRM_REPLY,
  ]);
  assert.equal(h.state[String(N)].confirmDone, true);
});

test("a failed move retries next tick without re-adding the label", async () => {
  const h = harness();
  await pinged(h);
  h.thread.pings[0].thumbsUpBy.push("owner");
  h.fail.add("move");
  await h.tick();
  assert.deepEqual(acted(h), ["label owner-confirmed", "ready"]);
  assert.equal(h.state[String(N)].confirmDone, false);
  h.fail.delete("move");
  await h.tick();
  assert.deepEqual(acted(h), [
    "label owner-confirmed",
    "ready",
    "move ENG-123",
    CONFIRM_REPLY,
  ]);
  assert.equal(h.state[String(N)].confirmDone, true);
});

test("a PR labeled owner-confirmed without an entry is left alone", async () => {
  const h = harness({ labels: ["owner-gate", "preview", "preview-live", OWNER_CONFIRM_LABEL], walked: ["aaa111"] });
  await h.tick();
  assert.deepEqual(h.calls, []);
  assert.deepEqual(h.state, {});
});

test("a failed thread read skips the PR for the tick", async () => {
  const h = harness();
  await pinged(h);
  const logs: string[] = [];
  h.deps.log = (m) => logs.push(m);
  h.deps.fetchThread = async () => {
    throw new Error("linear down");
  };
  h.advance(48 * HOUR);
  await h.tick();
  assert.deepEqual(acted(h), []);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /#42/);
});

test("a new ping lost from state is adopted, not posted twice", async () => {
  const h = harness();
  await pinged(h);
  h.verdicts.set("fix the button", "changes");
  h.reply("owner", "fix the button");
  await h.tick();
  h.advance(HOUR);
  h.pr.head = "bbb222";
  h.pr.walked.push("bbb222");
  await h.tick();
  h.calls.length = 0;
  const entry = h.state[String(N)];
  entry.pingSha = "aaa111";
  entry.fixHead = "aaa111";
  await h.tick();
  assert.deepEqual(acted(h), []);
  assert.equal(entry.pingSha, "bbb222");
  assert.equal(entry.fixHead, null);
});

test("the step's own replies never count as the owner's when the owner is the viewer", async () => {
  const h = harness();
  await pinged(h);
  const reminder = `reply c1: ${ownerReminderBody(N, "ana")}`;
  h.advance(24 * HOUR);
  await h.tick();
  h.advance(24 * HOUR);
  await h.tick();
  h.advance(24 * HOUR);
  await h.tick();
  assert.deepEqual(acted(h), [reminder, reminder, reminder]);
  assert.deepEqual(h.classified, []);
});

test("a confirm reply already in the thread is not posted again", async () => {
  const h = harness({ isDraft: false, labels: ["owner-gate", "preview", "preview-live", OWNER_CONFIRM_LABEL] });
  h.thread.pings.push({
    id: "p1",
    sha: "aaa111",
    createdAt: T0,
    thumbsUpBy: ["owner"],
    replies: [{ id: "r1", userId: "owner", body: "<!-- yimbot:owner-confirmed -->\nConfirmed, moving to review.", createdAt: T0 }],
  });
  h.state[String(N)] = {
    identifier: "ENG-123",
    pingSha: "aaa111",
    lastNudgeAt: T0,
    classified: [],
    pendingChanges: [],
    fixHead: null,
    liveSince: null,
    reap: null,
    confirmDone: false,
  };
  await h.tick();
  assert.deepEqual(acted(h), ["move ENG-123"]);
  assert.equal(h.state[String(N)].confirmDone, true);
});

test("no first ping until the env runs the head, and the settle clock waits for it", async () => {
  const h = harness();
  h.envDown.add("aaa111");
  await h.tick();
  h.advance(2 * WALK_SETTLE_MS);
  await h.tick();
  assert.deepEqual(acted(h), []);
  assert.equal(h.state[String(N)], undefined);
  h.envDown.delete("aaa111");
  await h.tick();
  h.advance(WALK_SETTLE_MS - 1);
  await h.tick();
  assert.deepEqual(acted(h), []);
  h.advance(1);
  await h.tick();
  assert.deepEqual(acted(h), ["ping aaa111"]);
});

test("no new ping after an owner fix until the env runs the new head", async () => {
  const h = harness();
  await pinged(h);
  h.verdicts.set("fix the button", "changes");
  h.reply("owner", "fix the button");
  await h.tick();
  h.calls.length = 0;
  h.advance(HOUR);
  h.pr.head = "bbb222";
  h.pr.walked.push("bbb222");
  h.envDown.add("bbb222");
  await h.tick();
  assert.deepEqual(acted(h), []);
  h.envDown.delete("bbb222");
  await h.tick();
  assert.deepEqual(acted(h), ["ping bbb222"]);
});

test("an approve then a change request in one batch queues the change and does not confirm", async () => {
  const h = harness();
  await pinged(h);
  h.verdicts.set("good to go", "approve");
  h.verdicts.set("wait, the button is off", "changes");
  h.reply("owner", "good to go");
  h.advance(1);
  h.reply("owner", "wait, the button is off");
  h.setInFlight(["ci"]);
  await h.tick();
  assert.deepEqual(acted(h), [`unflag ${N} ${BRANCH} owner-question`]);
  assert.equal(h.state[String(N)].pendingChanges.length, 1);
  assert.equal(h.state[String(N)].confirmDone, false);
});

test("a change request then an approve in one batch confirms", async () => {
  const h = harness();
  await pinged(h);
  h.verdicts.set("the button is off", "changes");
  h.verdicts.set("never mind, good to go", "approve");
  h.reply("owner", "the button is off");
  h.advance(1);
  h.reply("owner", "never mind, good to go");
  await h.tick();
  assert.deepEqual(acted(h), [
    `unflag ${N} ${BRANCH} owner-question`,
    "label owner-confirmed",
    "ready",
    "move ENG-123",
    CONFIRM_REPLY,
  ]);
});

test("an approve before a failed classification waits for the replies after it", async () => {
  const h = harness();
  await pinged(h);
  h.verdicts.set("good to go", "approve");
  h.reply("owner", "good to go");
  h.advance(1);
  h.reply("owner", "hmm one more thing");
  await h.tick();
  assert.deepEqual(acted(h), []);
  assert.deepEqual(h.state[String(N)].classified, []);
  h.verdicts.set("hmm one more thing", "changes");
  h.setInFlight(["ci"]);
  await h.tick();
  assert.deepEqual(acted(h), [`unflag ${N} ${BRANCH} owner-question`]);
  assert.equal(h.state[String(N)].pendingChanges.length, 1);
});

test("a question raises the flag and a later answer clears it", async () => {
  const h = harness();
  await pinged(h);
  h.verdicts.set("what is this?", "neither");
  h.reply("owner", "what is this?");
  const askedAt = h.now();
  await h.tick();
  assert.deepEqual(acted(h), [`flag ${N} ${BRANCH} owner-question ${askedAt}`]);
  h.calls.length = 0;
  h.advance(HOUR);
  h.verdicts.set("fix the button", "changes");
  h.reply("owner", "fix the button");
  h.setInFlight(["ci"]);
  await h.tick();
  assert.deepEqual(acted(h), [`unflag ${N} ${BRANCH} owner-question`]);
});

test("holdsOwnerFix: only a supervised flag for a reason other than an owner question", () => {
  assert.equal(holdsOwnerFix("supervised", new Set(["human-comment"])), true);
  assert.equal(holdsOwnerFix("supervised", new Set(["owner-question", "manual"])), true);
  assert.equal(holdsOwnerFix("supervised", new Set(["owner-question"])), false);
  assert.equal(holdsOwnerFix("supervised", new Set()), false);
  assert.equal(holdsOwnerFix("autonomous", new Set(["human-comment"])), false);
});

test("an owner fix that ends without a push flags the PR, and a later push posts no ping", async () => {
  const h = harness();
  await pinged(h);
  h.verdicts.set("fix the button", "changes");
  h.reply("owner", "fix the button");
  await h.tick();
  h.setInFlight(["owner"]);
  await h.tick();
  assert.equal(h.state[String(N)].fixHead, "aaa111");
  h.calls.length = 0;
  h.setInFlight([]);
  h.advance(HOUR);
  await h.tick();
  assert.deepEqual(acted(h), [`flag ${N} ${BRANCH} owner-fix-no-push ${h.now()}`]);
  assert.equal(h.state[String(N)].fixHead, null);
  h.calls.length = 0;
  h.pr.head = "bbb222";
  await h.tick();
  await h.tick();
  assert.deepEqual(acted(h), []);
});

test("a Shortcut branch is skipped, with no Linear thread to read", async () => {
  const h = harness({ branch: "sc-45-thing", walked: ["aaa111"] });
  await h.tick();
  assert.deepEqual(h.calls, []);
  assert.deepEqual(h.state, {});
});

test("state is saved after each PR", async () => {
  const h = harness({ walked: ["aaa111"] });
  h.open.set(43, { ...h.pr, branch: "eng-124-other" });
  await h.tick();
  assert.equal(h.saves(), 2);
});

test("isReaped follows the reap clock", async () => {
  const h = harness();
  await pinged(h);
  assert.equal(isReaped(h.state, N), false);
  h.pr.labels = ["owner-gate"];
  await h.tick();
  assert.equal(isReaped(h.state, N), true);
  assert.equal(isReaped(h.state, 99), false);
});

test("ensuringLabel creates the label before the first add and retries until it succeeds", async () => {
  const calls: string[] = [];
  let ensureFails = true;
  const add = ensuringLabel(
    async () => {
      calls.push("ensure");
      if (ensureFails) throw new Error("gh down");
    },
    async (n, label) => {
      calls.push(`add ${n} ${label}`);
    },
  );
  await assert.rejects(add(1, "owner-confirmed"), /gh down/);
  assert.deepEqual(calls, ["ensure"]);
  ensureFails = false;
  await add(1, "owner-confirmed");
  await add(2, "owner-confirmed");
  assert.deepEqual(calls, ["ensure", "ensure", "add 1 owner-confirmed", "add 2 owner-confirmed"]);
});

test("runOwnerConfirm saves state only when the step ran", async () => {
  const h = harness();
  let saved = 0;
  const save = () => void (saved += 1);
  h.deps.listOpenPRs = async () => {
    throw new Error("gh down");
  };
  await runOwnerConfirm(h.state, h.deps, save);
  assert.equal(saved, 0);
  h.deps.listOpenPRs = async () => [];
  await runOwnerConfirm(h.state, h.deps, save);
  assert.equal(saved, 1);
});

test("a blocked owner fix spawn keeps the change request queued and does not stop the tick", async () => {
  const h = harness();
  await pinged(h);
  h.verdicts.set("the button is off", "changes");
  h.reply("owner", "the button is off");
  let attempts = 0;
  h.deps.spawnOwnerFix = () => {
    attempts += 1;
    throw new Error("needs credential: atlas");
  };
  await h.tick();
  assert.equal(attempts, 1);
  assert.equal(h.state[String(N)].pendingChanges.length, 1);
  assert.equal(h.state[String(N)].fixHead, null);
});

test("no reap starts on an approved PR, whose slot the preview step released", async () => {
  const h = harness();
  await pinged(h);
  h.pr.approved = true;
  h.pr.labels = ["owner-gate"];
  await h.tick();
  assert.equal(isReaped(h.state, N), false);
  assert.ok(!acted(h).includes("emit env_reaped"));
});

test("a reap keeps retrying on its clock after the head moves while the env is down", async () => {
  const h = harness();
  await pinged(h);
  h.pr.labels = ["owner-gate"];
  await h.tick();
  assert.equal(isReaped(h.state, N), true);
  h.advance(25 * HOUR);
  await h.tick();
  assert.deepEqual(acted(h).filter((c) => c === "update"), ["update"]);
  h.pr.head = "bbb222";
  h.advance(49 * HOUR);
  await h.tick();
  assert.deepEqual(acted(h).filter((c) => c === "update"), ["update", "update"]);
});

test("an owner reply the classifier keeps failing on becomes a question after 3 tries", async () => {
  const h = harness();
  await pinged(h);
  h.reply("owner", "<long pasted log>");
  await h.tick();
  await h.tick();
  assert.deepEqual(h.flags(), []);
  await h.tick();
  assert.equal(h.flags().length, 1);
  assert.match(h.flags()[0], /owner-question/);
  await h.tick();
  assert.equal(h.classified.length, 3);
});

test("an owner question is flagged at the time it is read, not when it was written", async () => {
  const h = harness();
  await pinged(h);
  h.reply("owner", "which page?");
  h.verdicts.set("which page?", "neither");
  h.advance(HOUR);
  await h.tick();
  assert.deepEqual(h.flags(), [`flag ${N} ${BRANCH} owner-question ${h.now()}`]);
});

test("a missing ping is reposted with a flag, at most once per reminder interval", async () => {
  const h = harness();
  await pinged(h);
  h.thread.pings.length = 0;
  await h.tick();
  assert.deepEqual(acted(h), []);
  h.advance(25 * HOUR);
  await h.tick();
  assert.deepEqual(acted(h), ["ping aaa111", `flag ${N} ${BRANCH} owner-ping-missing ${h.now()}`]);
  h.calls.length = 0;
  h.thread.pings.length = 0;
  h.advance(HOUR);
  await h.tick();
  assert.deepEqual(acted(h), []);
});

test("no fresh ping while the owner fix session is still running", async () => {
  const h = harness();
  await pinged(h);
  h.verdicts.set("the button is off", "changes");
  h.reply("owner", "the button is off");
  await h.tick();
  assert.ok(h.calls.some((c) => c.startsWith("spawn")));
  h.calls.length = 0;
  h.setInFlight(["owner"]);
  h.pr.head = "bbb222";
  h.pr.walked.push("bbb222");
  await h.tick();
  assert.deepEqual(acted(h).filter((c) => c.startsWith("ping")), []);
  h.setInFlight([]);
  await h.tick();
  assert.deepEqual(acted(h).filter((c) => c.startsWith("ping")), ["ping bbb222"]);
});

test("a ping to an owner who is the viewer also raises a board flag", async () => {
  const h = harness();
  h.thread.ownerIsViewer = true;
  h.pr.walked.push(h.pr.head);
  await h.tick();
  assert.deepEqual(acted(h), ["ping aaa111", `flag ${N} ${BRANCH} owner-is-you ${h.now()}`]);
});

test("a tracked PR keeps going after its owner-gate label is removed", async () => {
  const h = harness();
  await pinged(h);
  h.pr.labels = h.pr.labels.filter((l) => l !== "owner-gate");
  h.thread.pings[0].thumbsUpBy.push("owner");
  await h.tick();
  assert.ok(acted(h).includes("move ENG-123"));
});

test("the owner-is-you and owner-ping-missing flags never hold an owner fix", () => {
  assert.equal(holdsOwnerFix("supervised", new Set(["owner-is-you"])), false);
  assert.equal(holdsOwnerFix("supervised", new Set(["owner-ping-missing"])), false);
  assert.equal(holdsOwnerFix("supervised", new Set(["owner-is-you", "ci"])), true);
});

test("the ping after an owner fix waits for a passing walk on the new head", async () => {
  const h = harness();
  await pinged(h);
  h.verdicts.set("the button is off", "changes");
  h.reply("owner", "the button is off");
  await h.tick();
  h.calls.length = 0;
  h.pr.head = "bbb222";
  h.pr.walkFailed.push("bbb222");
  h.advance(WALK_SETTLE_MS + 60_000);
  await h.tick();
  await h.tick();
  assert.deepEqual(acted(h).filter((c) => c.startsWith("ping")), []);
  h.pr.walked.push("bbb222");
  await h.tick();
  assert.deepEqual(acted(h).filter((c) => c.startsWith("ping")), ["ping bbb222"]);
});

test("a missing ping is not reposted while the env is down", async () => {
  const h = harness();
  await pinged(h);
  h.thread.pings.length = 0;
  h.pr.labels = ["owner-gate"];
  h.advance(25 * HOUR);
  await h.tick();
  assert.deepEqual(acted(h), []);
});

test("a missing ping is reposted only once until a ping shows up again", async () => {
  const h = harness();
  await pinged(h);
  h.thread.pings.length = 0;
  h.advance(25 * HOUR);
  await h.tick();
  assert.equal(acted(h).filter((c) => c.startsWith("ping")).length, 1);
  h.thread.pings.length = 0;
  h.advance(25 * HOUR);
  await h.tick();
  assert.equal(acted(h).filter((c) => c.startsWith("ping")).length, 1);
});

test("the gate label is ensured every tick until it succeeds, without stopping the tick", async () => {
  const h = harness({ walked: ["aaa111"] });
  let ensures = 0;
  let fail = true;
  h.deps.ensureGateLabel = untilSucceeds(async () => {
    ensures += 1;
    if (fail) throw new Error("rate limited");
  });
  await h.tick();
  assert.deepEqual(acted(h), ["ping aaa111"]);
  fail = false;
  await h.tick();
  await h.tick();
  assert.equal(ensures, 2);
});
