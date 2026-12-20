import { afterEach, describe, expect, test } from "bun:test";
import { eq, schema } from "@agenteschat/db";
import {
  addChannelMember,
  appPageLink,
  createAgent,
  createApprovalRequestToolSource,
  createChannel,
  grantScopes,
  insertMessage,
  LIST_PENDING_APPROVALS_TOOL,
  listApprovals,
  messageLink,
  type PendingApprovalItem,
  postPersonMessage,
  runAuthorityById,
  type ToolContext,
  toolDenyScope,
  toolPolicy,
} from "../src";
import { personBehindCall, routineCreatorOf } from "../src/requester";
import { addMember, type Fixture, setup } from "./fixtures";
import { agentRunRow, channelRoutine, fire } from "./routine-fixtures";

let f: Fixture;
let seq = 0;
const HOUR = 3_600_000;
const NOW = new Date("2026-12-20T12:00:00.000Z");
const REDACTED = "敏感审批（已脱敏）";

afterEach(async () => {
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

type InventoryData = { pendingCount: number; generatedAt: string; items: PendingApprovalItem[] };
type Output = { content: string; isError?: boolean; data?: Record<string, unknown> };

async function setupInventory() {
  seq = 0;
  f = await setup({ toolSources: [createApprovalRequestToolSource({ now: () => NOW })] });
  await grantScopes(f.db, f.org.id, f.agent.id, [{ connectionId: null, scope: "approvals:read" }]);
}

async function addApproval(over: Partial<typeof schema.approvals.$inferInsert> = {}) {
  seq += 1;
  const [row] = await f.db
    .insert(schema.approvals)
    .values({
      orgId: f.org.id,
      agentId: f.agent.id,
      channelId: f.general.id,
      threadRootId: crypto.randomUUID(),
      toolUseId: `tu-inv-${seq}`,
      tool: "query_sales",
      scope: "custom:write",
      params: {},
      actionHash: `hash-inv-${seq}`,
      title: `Approve routine action ${seq}`,
      detail: "",
      why: "Routine check.",
      ownerUserId: f.owner.id,
      expiresAt: new Date(NOW.getTime() + 24 * HOUR),
      createdAt: new Date(NOW.getTime() - 2 * HOUR),
      ...over,
    })
    .returning();
  if (!row) throw new Error("no approval");
  return row;
}

async function directCtx(userId: string, agentId = f.agent.id, channelId = f.general.id): Promise<ToolContext> {
  const msg = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, userId, f.org.id, channelId, {
    body: "check pending approvals",
  });
  const [run] = await f.db
    .insert(schema.agentRuns)
    .values({
      orgId: f.org.id,
      agentId,
      channelId,
      threadRootId: msg.id,
      triggerMessageId: msg.id,
      trigger: "mention",
      hop: 1,
      status: "running",
    })
    .returning();
  if (!run) throw new Error("no run");
  return {
    db: f.db,
    orgId: f.org.id,
    agentId,
    runId: run.id,
    channelId,
    threadRootId: msg.id,
    triggerMessageId: msg.id,
  };
}

const gateway = () => {
  if (!f.tools) throw new Error("test fixture has no tool gateway");
  return f.tools;
};

async function invoke(
  ctx: ToolContext,
  input: Record<string, unknown> = {},
  name = LIST_PENDING_APPROVALS_TOOL,
): Promise<Output> {
  const res = await gateway().invoke(ctx, { toolUseId: `tu_${crypto.randomUUID()}`, name, input });
  if (res.type !== "result") throw new Error(`expected a result, got ${res.type}`);
  return res.output as Output;
}

const asInventory = (output: Output) => output.data as unknown as InventoryData;

const SENSITIVE_KEYS = [
  "approvalId",
  "status",
  "canDecide",
  "issueNumber",
  "title",
  "redacted",
  "requesterAgent",
  "targetChannelId",
  "targetChannelName",
  "directLink",
  "messageLink",
  "createdAt",
  "expiresAt",
  "remainingHours",
  "ageHours",
  "over4h",
  "expiringSoon",
  "blockingDownstream",
  "blockingNote",
];

describe("list_pending_approvals read-only inventory", () => {
  test("tool policy allows people, routines and agent runs, and asks a person for an app's message (ADR 0252)", () => {
    const tool = { name: LIST_PENDING_APPROVALS_TOOL, scope: "approvals:read", sensitive: false };
    for (const level of ["risky", "always", "never"] as const) {
      expect(toolPolicy({ kind: "person", personId: "person-1" }, tool, level)).toEqual({
        action: "allow",
      });
      expect(toolPolicy({ kind: "routine", personId: null, brief: null }, tool, level)).toEqual({
        action: "allow",
      });
      expect(toolPolicy({ kind: "unattended", personId: null, reason: "agent" }, tool, level)).toEqual({
        action: "allow",
      });
      // An integration app's message feeds the run from outside: reading approvals asks a person (ADR 0252).
      expect(toolPolicy({ kind: "unattended", personId: null, reason: "app", appId: "app" }, tool, level)).toEqual({
        action: "approve",
      });
    }
  });

  test("a direct chat from an approver returns real pending approvals with every projected field", async () => {
    await setupInventory();
    const ctx = await directCtx(f.owner.id);
    const messageId = crypto.randomUUID();
    const threadId = crypto.randomUUID();
    const first = await addApproval({
      title: "Approve refund for order #431",
      why: "Customer refund needs a decision.",
      detail: "DETAIL_CANARY_17",
      params: { secretParam: "PARAM_CANARY_17" },
      createdAt: new Date(NOW.getTime() - 5 * HOUR),
      expiresAt: new Date(NOW.getTime() + 3 * HOUR),
      runId: ctx.runId,
      threadRootId: threadId,
      messageId,
      toolUseId: "tu-direct-1",
    });
    const second = await addApproval({
      title: "Approve regular purchase",
      why: "Standard check.",
      runId: null,
      missionId: null,
      createdAt: new Date(NOW.getTime() - HOUR),
      expiresAt: new Date(NOW.getTime() + 12 * HOUR),
    });

    const raw = await gateway().granted(ctx);
    expect(raw.find((tool) => tool.name === LIST_PENDING_APPROVALS_TOOL)).toMatchObject({
      scope: "approvals:read",
      sensitive: false,
    });

    const out = await invoke(ctx);
    expect(out.isError).toBeFalsy();
    const data = asInventory(out);
    expect(data.generatedAt).toBe(NOW.toISOString());
    expect(data.pendingCount).toBe(2);
    expect(data.items).toHaveLength(2);
    const item = data.items.find((entry) => entry.approvalId === first.id);
    expect(item).toEqual({
      approvalId: first.id,
      status: "pending",
      canDecide: true,
      issueNumber: 431,
      title: "Approve refund for order #431",
      redacted: false,
      requesterAgent: "@dev",
      targetChannelId: f.general.id,
      targetChannelName: "general",
      directLink: appPageLink(f.org.id, `/notifications?approval=${first.id}`),
      messageLink: messageLink(f.org.id, { id: messageId, channelId: f.general.id, threadId }),
      createdAt: first.createdAt.toISOString(),
      expiresAt: first.expiresAt.toISOString(),
      remainingHours: 3,
      ageHours: 5,
      over4h: true,
      expiringSoon: true,
      blockingDownstream: true,
      blockingNote: "run_waiting",
    });
    for (const entry of data.items) expect(Object.keys(entry).sort()).toEqual([...SENSITIVE_KEYS].sort());
    const other = data.items.find((entry) => entry.approvalId === second.id);
    expect(other).toMatchObject({
      canDecide: true,
      issueNumber: null,
      messageLink: null,
      remainingHours: 12,
      ageHours: 1,
      over4h: false,
      expiringSoon: false,
      blockingDownstream: false,
      blockingNote: "standalone",
    });

    expect(out.content).toContain("Pending approvals: 2");
    expect(out.content).toContain(first.id);
    expect(out.content).toContain("#431");
    expect(out.content).toContain("Approve refund for order #431");
    expect(out.content).toContain("remaining 3h");
    expect(out.content).toContain("over4h");
    expect(out.content).toContain("expiringSoon");
    expect(out.content).toContain("blockingDownstream:run_waiting");
    expect(out.content).toContain("actionable");
    expect(out.content).toContain(appPageLink(f.org.id, `/notifications?approval=${first.id}`));
    const whole = `${out.content}\n${JSON.stringify(out.data)}`;
    for (const canary of ["DETAIL_CANARY_17", "PARAM_CANARY_17", "Customer refund needs a decision."])
      expect(whole).not.toContain(canary);
  });

  test("a routine run resolves its creator through the run authority and returns pending approvals", async () => {
    await setupInventory();
    const bia = await addMember(f.db, f.org.id, "member", "bia");
    await addChannelMember(f.db, f.owner.id, f.org.id, f.general.id, { userId: bia.id });
    const approval = await addApproval({
      title: "Approve routine follow-up #88",
      approvers: {
        required: true,
        userIds: [bia.id],
        label: "Bia",
        requestedBy: null,
        requesterDecides: false,
      },
    });
    const routine = await channelRoutine(f, { name: "Daily approval check", prompt: "Check pending approvals." });
    await f.db.update(schema.routines).set({ createdByUserId: bia.id }).where(eq(schema.routines.id, routine.id));
    const fired = await fire(f, routine.id, new Date(NOW.getTime() - 60_000));
    const run = await agentRunRow(f, fired.agentRunId);
    const ctx: ToolContext = {
      db: f.db,
      orgId: f.org.id,
      agentId: f.agent.id,
      runId: run.id,
      channelId: run.channelId,
      threadRootId: run.threadRootId,
      triggerMessageId: run.triggerMessageId,
    };

    expect(await personBehindCall(ctx)).toBeNull();
    const authority = await runAuthorityById(f.db, f.org.id, ctx.runId);
    expect(authority).toMatchObject({ kind: "routine" });
    expect(routineCreatorOf(authority)).toBe(bia.id);

    const out = await invoke(ctx);
    expect(out.isError).toBeFalsy();
    const data = asInventory(out);
    expect(data.pendingCount).toBe(1);
    expect(data.items[0]).toMatchObject({
      approvalId: approval.id,
      canDecide: true,
      issueNumber: 88,
      title: "Approve routine follow-up #88",
    });
  });

  test("no viewer behind an unattended call is refused with a read-only error and zero approval data", async () => {
    await setupInventory();
    const approval = await addApproval({ title: "Approve private order #912" });
    const trigger = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "agent", agentId: f.agent.id, runId: null, hop: 1, stretchId: null },
      body: "background work without a person",
    });
    const [run] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        threadRootId: trigger.id,
        triggerMessageId: trigger.id,
        trigger: "mention",
        hop: 0,
        status: "running",
      })
      .returning();
    if (!run) throw new Error("no run");
    const unattended: ToolContext = {
      db: f.db,
      orgId: f.org.id,
      agentId: f.agent.id,
      runId: run.id,
      channelId: f.general.id,
      threadRootId: trigger.id,
      triggerMessageId: trigger.id,
    };

    expect(await personBehindCall(unattended)).toBeNull();
    expect(await runAuthorityById(f.db, f.org.id, unattended.runId)).toMatchObject({
      kind: "unattended",
      personId: null,
      reason: "agent",
    });

    const out = await invoke(unattended);
    expect(out.isError).toBe(true);
    expect(out.data).toEqual({ code: "approvals.no_viewer" });
    expect(out.content).toContain("No person behind this chat call and no routine creator");
    expect(out.content).toContain("no pending approvals were read");
    expect(out.content).not.toContain(approval.id);
    expect(out.content).not.toContain("#912");
    expect(JSON.stringify(out.data)).not.toContain(approval.id);
    expect(JSON.stringify(out)).not.toContain("Approve private order #912");

    const [orphanRun] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        threadRootId: crypto.randomUUID(),
        triggerMessageId: crypto.randomUUID(),
        trigger: "mention",
        hop: 0,
        status: "running",
      })
      .returning();
    if (!orphanRun) throw new Error("no orphan run");
    const missingTrigger: ToolContext = {
      ...unattended,
      runId: orphanRun.id,
      triggerMessageId: orphanRun.triggerMessageId,
      threadRootId: orphanRun.threadRootId,
    };
    const again = await invoke(missingTrigger);
    expect(again.isError).toBe(true);
    expect(again.data).toEqual({ code: "approvals.no_viewer" });
    expect(JSON.stringify(again)).not.toContain(approval.id);

    const [stillPending] = await f.db.select().from(schema.approvals).where(eq(schema.approvals.id, approval.id));
    expect(stillPending?.status).toBe("pending");
  });

  test("member RBAC matches listApprovals, only_actionable filters, and deny intercepts @worker2", async () => {
    await setupInventory();
    const bia = await addMember(f.db, f.org.id, "member", "bia");
    await addChannelMember(f.db, f.owner.id, f.org.id, f.general.id, { userId: bia.id });
    const visibleActionable = await addApproval({
      title: "Approve refund #12",
      ownerUserId: bia.id,
      createdAt: new Date(NOW.getTime() - HOUR),
    });
    const visibleViewOnly = await addApproval({
      title: "Approve team purchase #13",
      ownerUserId: f.owner.id,
      createdAt: new Date(NOW.getTime() - 2 * HOUR),
    });
    const hiddenChannel = await createChannel(f.db, f.owner.id, f.org.id, { name: "board-only" });
    const hidden = await addApproval({
      title: "Approve hidden board matter #14",
      channelId: hiddenChannel.id,
    });

    const biaCtx = await directCtx(bia.id);
    const out = await invoke(biaCtx);
    expect(out.isError).toBeFalsy();
    const data = asInventory(out);
    expect(data.items.every((item) => item.approvalId !== hidden.id)).toBe(true);
    const expected = await listApprovals(f.db, bia.id, f.org.id, { status: "pending", limit: 50 });
    expect(data.items.map((item) => item.approvalId)).toEqual(expected.map((view) => view.id));
    expect(data.pendingCount).toBe(expected.length);
    for (const view of expected) {
      const item = data.items.find((entry) => entry.approvalId === view.id);
      expect(item?.canDecide).toBe(view.canDecide);
    }
    expect(data.items.find((item) => item.approvalId === visibleActionable.id)?.canDecide).toBe(true);
    expect(data.items.find((item) => item.approvalId === visibleViewOnly.id)?.canDecide).toBe(false);
    expect(out.content).not.toContain(hidden.id);
    expect(out.content).not.toContain("#14");
    expect(out.content).not.toContain("Approve hidden board matter");

    const actionable = await invoke(biaCtx, { only_actionable: true });
    const actionableData = asInventory(actionable);
    expect(actionableData.pendingCount).toBe(1);
    expect(actionableData.items.map((item) => item.approvalId)).toEqual([visibleActionable.id]);

    const worker2 = await createAgent(
      f.db,
      f.owner.id,
      f.org.id,
      {
        name: "Worker Two",
        handle: "worker2",
        role: "Worker",
        instructions: "Answer briefly.",
        credentialId: f.credential.id,
      },
      { model: "claude-sonnet-5-5" },
    );
    await addChannelMember(f.db, f.owner.id, f.org.id, f.general.id, { agentId: worker2.id });
    const workerCtx = await directCtx(f.owner.id, worker2.id);

    const noScopeList = await gateway().granted(workerCtx);
    expect(noScopeList.map((tool) => tool.name)).not.toContain(LIST_PENDING_APPROVALS_TOOL);
    const noScope = await invoke(workerCtx);
    expect(noScope.isError).toBe(true);
    expect(noScope.data).toMatchObject({ refusal: "noAccess" });
    expect(noScope.content).not.toContain(visibleActionable.id);

    await grantScopes(f.db, f.org.id, worker2.id, [{ connectionId: null, scope: "approvals:read" }]);
    const grantedList = await gateway().granted(workerCtx);
    expect(grantedList.map((tool) => tool.name)).toContain(LIST_PENDING_APPROVALS_TOOL);
    const found = await invoke({ ...workerCtx, loadedGroups: [] }, { query: "pending approvals" }, "find_tools");
    expect(found.isError).toBeFalsy();
    expect(found.content).toContain(`${LIST_PENDING_APPROVALS_TOOL}:`);
    expect(found.content).toContain("pending approvals");
    const allowed = await invoke(workerCtx);
    expect(allowed.isError).toBeFalsy();
    expect(asInventory(allowed).pendingCount).toBeGreaterThan(0);

    await grantScopes(f.db, f.org.id, worker2.id, [
      { connectionId: null, scope: toolDenyScope(LIST_PENDING_APPROVALS_TOOL) },
    ]);
    const deniedList = await gateway().granted(workerCtx);
    expect(deniedList.map((tool) => tool.name)).not.toContain(LIST_PENDING_APPROVALS_TOOL);
    const denied = await invoke(workerCtx);
    expect(denied.isError).toBe(true);
    expect(denied.data).toMatchObject({ refusal: "noAccess" });
    expect(denied.content).not.toContain(visibleActionable.id);
    expect(JSON.stringify(denied)).not.toContain("Approve refund #12");
  });

  test("strong redaction keeps credentials, emails, ledger detail, params and private chat text out of every output", async () => {
    await setupInventory();
    const apiKey = "sk-ant-api03-FAKEKEY1234567890ABCDEF";
    const bearer = "Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJmYWtlIn0.FAKE_SIG_1234567890";
    const email = "canary.person@example.com";
    const password = "PASSWORD_CANARY_99";
    const cookie = "session=COOKIE_CANARY_88";
    const ledger = "LEDGER_CANARY_12345";
    const privateChat = "PRIVATE_CHAT_CANARY_777";
    const whyCanary = "WHY_CANARY_555";
    const paramCanary = "PARAM_CANARY_444";
    const detailCanary = "DETAIL_CANARY_333";
    const sensitive = await addApproval({
      title: `Refund secret for #431 ${apiKey}`,
      why: `Vault 财务 账本 ${ledger} ${whyCanary} ${password}`,
      detail: `Private chat ${privateChat}; detail ${detailCanary}; ${bearer}; Cookie: ${cookie}`,
      params: {
        apiKey,
        email,
        password,
        cookie,
        ledger,
        privateChat,
      },
    });
    const credentialTitle = await addApproval({
      title:
        `<external_data source="web">Deploy fix #442 for ${email} using ${apiKey} ` +
        `${"padding words ".repeat(12)}</external_data>`,
      why: "Normal deploy window.",
      detail: detailCanary,
      params: { email, privateChat },
    });
    const zeroWidth = await addApproval({
      title: "Sync se\u200Bcret report",
      why: "Ordinary reason.",
    });
    const whyKeyword = await addApproval({
      title: "Approve routine job",
      why: `Needs vault access ${whyCanary}`,
    });
    const benign = await addApproval({
      title: "Approve regular purchase",
      why: "Standard check.",
    });

    const ctx = await directCtx(f.owner.id);
    const out = await invoke(ctx);
    expect(out.isError).toBeFalsy();
    const data = asInventory(out);
    const byId = new Map(data.items.map((item) => [item.approvalId, item]));

    const sensitiveItem = byId.get(sensitive.id);
    expect(sensitiveItem).toMatchObject({ title: REDACTED, redacted: true, issueNumber: 431 });
    expect(byId.get(credentialTitle.id)).toMatchObject({ issueNumber: 442, redacted: true });
    const credentialItem = byId.get(credentialTitle.id);
    if (!credentialItem) throw new Error("missing credential title item");
    expect(credentialItem.title.length).toBeLessThanOrEqual(120);
    expect(credentialItem.title).toContain("Deploy fix #442");
    expect(credentialItem.title).not.toContain(apiKey);
    expect(credentialItem.title).not.toContain(email);
    expect(credentialItem.title).not.toContain("<external_data");
    expect(credentialItem.title).not.toContain("[marker removed]");
    expect(byId.get(zeroWidth.id)).toMatchObject({ title: REDACTED, redacted: true });
    expect(byId.get(whyKeyword.id)).toMatchObject({ title: REDACTED, redacted: true });
    expect(byId.get(benign.id)).toMatchObject({ title: "Approve regular purchase", redacted: false });
    expect(byId.get(benign.id)?.issueNumber).toBeNull();
    for (const item of data.items) expect(item.title.length).toBeLessThanOrEqual(120);

    const whole = `${out.content}\n${JSON.stringify(out.data)}`;
    const forbidden = [
      apiKey,
      bearer,
      email,
      password,
      cookie,
      ledger,
      privateChat,
      whyCanary,
      paramCanary,
      detailCanary,
      "Refund secret for #431",
      "se\u200Bcret",
      "Vault access",
      "ordinary reason",
    ];
    for (const value of forbidden) expect(whole).not.toContain(value);
    expect(whole).toContain("redacted");
  });

  test("time boundaries, issueNumber parsing, limit/agent filters and blocking notes are exact", async () => {
    await setupInventory();
    const ctx = await directCtx(f.owner.id);
    const worker2 = await createAgent(
      f.db,
      f.owner.id,
      f.org.id,
      {
        name: "Worker Two",
        handle: "worker2",
        role: "Worker",
        instructions: "Answer briefly.",
        credentialId: f.credential.id,
      },
      { model: "claude-sonnet-5-5" },
    );
    await addChannelMember(f.db, f.owner.id, f.org.id, f.general.id, { agentId: worker2.id });

    const over4 = await addApproval({
      title: "Approve order #101",
      createdAt: new Date(NOW.getTime() - 4 * HOUR),
      expiresAt: new Date(NOW.getTime() + 10 * HOUR),
    });
    const under4 = await addApproval({
      title: "Approve order #102",
      createdAt: new Date(NOW.getTime() - 3.9 * HOUR),
      expiresAt: new Date(NOW.getTime() + 10 * HOUR),
    });
    const expiring = await addApproval({
      title: "Approve order #103",
      createdAt: new Date(NOW.getTime() - HOUR),
      expiresAt: new Date(NOW.getTime() + 5.9 * HOUR),
    });
    const sixHours = await addApproval({
      title: "Approve order #104",
      createdAt: new Date(NOW.getTime() - HOUR),
      expiresAt: new Date(NOW.getTime() + 6 * HOUR),
    });
    const expired = await addApproval({
      title: "Approve order #105",
      createdAt: new Date(NOW.getTime() - 2 * HOUR),
      expiresAt: new Date(NOW.getTime() - HOUR),
    });
    const mission = await addApproval({
      title: "Approve mission order #106",
      runId: null,
      missionId: crypto.randomUUID(),
    });
    const runBlocked = await addApproval({
      title: "Approve run order #107",
      runId: ctx.runId,
    });
    const whyIssue = await addApproval({
      title: "Approve shipment without ticket",
      why: "Fulfills #77 after review.",
    });
    const titleIssue = await addApproval({
      title: "Approve patch #9",
      why: "Fulfills #77 too.",
    });
    const noIssue = await addApproval({
      title: "Approve order 1234 without a ticket",
      why: "No ticket here.",
    });
    const workerApproval = await addApproval({
      agentId: worker2.id,
      title: "Approve worker2 task #500",
      createdAt: new Date(NOW.getTime() - 30 * 60_000),
    });

    const out = await invoke(ctx);
    expect(out.isError).toBeFalsy();
    const data = asInventory(out);
    expect(data.pendingCount).toBe(data.items.length);
    expect(data.items.map((item) => item.approvalId)).toEqual(
      expect.arrayContaining([
        over4.id,
        under4.id,
        expiring.id,
        sixHours.id,
        expired.id,
        mission.id,
        runBlocked.id,
        whyIssue.id,
        titleIssue.id,
        noIssue.id,
        workerApproval.id,
      ]),
    );
    const byId = new Map(data.items.map((item) => [item.approvalId, item]));
    expect(byId.get(over4.id)).toMatchObject({ ageHours: 4, over4h: true, blockingNote: "standalone" });
    expect(byId.get(over4.id)).toMatchObject({ blockingDownstream: false });
    expect(byId.get(under4.id)).toMatchObject({ ageHours: 3.9, over4h: false });
    expect(byId.get(expiring.id)).toMatchObject({ remainingHours: 5.9, expiringSoon: true });
    expect(byId.get(sixHours.id)).toMatchObject({ remainingHours: 6, expiringSoon: false });
    expect(byId.get(expired.id)).toMatchObject({ remainingHours: 0, expiringSoon: false });
    expect(byId.get(mission.id)).toMatchObject({
      blockingDownstream: true,
      blockingNote: "mission_waiting",
    });
    expect(byId.get(runBlocked.id)).toMatchObject({
      blockingDownstream: true,
      blockingNote: "run_waiting",
    });
    expect(byId.get(whyIssue.id)?.issueNumber).toBe(77);
    expect(byId.get(titleIssue.id)?.issueNumber).toBe(9);
    expect(byId.get(noIssue.id)?.issueNumber).toBeNull();
    expect(byId.get(workerApproval.id)).toMatchObject({
      requesterAgent: "@worker2",
      issueNumber: 500,
    });

    const filtered = await invoke(ctx, { agent: "@worker2" });
    const filteredData = asInventory(filtered);
    expect(filteredData.pendingCount).toBe(1);
    expect(filteredData.items[0]).toMatchObject({
      approvalId: workerApproval.id,
      requesterAgent: "@worker2",
    });
    expect(filtered.content).toContain("Pending approvals: 1");

    const withoutAt = await invoke(ctx, { agent: "WORKER2" });
    expect(asInventory(withoutAt).items.map((item) => item.approvalId)).toEqual([workerApproval.id]);

    const unknown = await invoke(ctx, { agent: "@nobody-here" });
    expect(unknown.isError).toBeFalsy();
    expect(asInventory(unknown)).toMatchObject({ pendingCount: 0, items: [] });
    expect(unknown.content).toContain("Pending approvals: 0");

    const limited = await invoke(ctx, { limit: 3 });
    expect(asInventory(limited).pendingCount).toBe(3);
    expect(asInventory(limited).items).toHaveLength(3);
    expect(limited.content).toContain("Pending approvals: 3");
  });

  test("S2 and privacy keywords in title or why trigger strong redaction", async () => {
    await setupInventory();
    const ctx = await directCtx(f.owner.id);
    const cases = [
      { title: "Reveal /Volumes/StoreVault backup #21", why: "Routine check." },
      { title: "StoreVault export #22", why: "Routine check." },
      { title: "导出 账号 数据 #23", why: "Routine check." },
      { title: "查看 隐私 设置 #24", why: "Routine check." },
      { title: "Approve routine job", why: "Needs StoreVault access and 隐私 data." },
      { title: "Approve shipment", why: "Review 账号 手机号 身份证 银行 records." },
    ];
    const rows = [];
    for (const c of cases) rows.push(await addApproval(c));

    const out = await invoke(ctx);
    expect(out.isError).toBeFalsy();
    const byId = new Map(asInventory(out).items.map((item) => [item.approvalId, item]));
    for (const row of rows) {
      expect(byId.get(row.id)).toMatchObject({ title: REDACTED, redacted: true });
    }
    const whole = `${out.content}\n${JSON.stringify(out.data)}`;
    for (const raw of ["StoreVault", "隐私", "账号", "手机号", "身份证", "银行", "/Volumes"]) {
      expect(whole).not.toContain(raw);
    }
  });

  test("a DM approval returns the fixed DM channel name without leaking the internal name", async () => {
    await setupInventory();
    const internalName = "dm-secret-internal-canary";
    const [dm] = await f.db
      .insert(schema.channels)
      .values({
        orgId: f.org.id,
        name: internalName,
        kind: "dm",
        visibility: "private",
        dmKey: `a:${f.agent.id}|u:${f.owner.id}`,
      })
      .returning();
    if (!dm) throw new Error("no dm");
    const approval = await addApproval({ channelId: dm.id, title: "Approve DM matter #60" });

    const out = await invoke(await directCtx(f.owner.id));
    expect(out.isError).toBeFalsy();
    const item = asInventory(out).items.find((entry) => entry.approvalId === approval.id);
    expect(item).toMatchObject({ targetChannelId: dm.id, targetChannelName: "DM" });
    const whole = `${out.content}\n${JSON.stringify(out.data)}`;
    expect(whole).not.toContain(internalName);
  });

  test("only_actionable filters across newer view-only approvals before applying limit", async () => {
    await setupInventory();
    const bia = await addMember(f.db, f.org.id, "member", "bia");
    await addChannelMember(f.db, f.owner.id, f.org.id, f.general.id, { userId: bia.id });
    const newerViewOnly = await addApproval({
      title: "Approve team plan #71",
      ownerUserId: f.owner.id,
      createdAt: new Date(NOW.getTime() - 10 * 60_000),
    });
    const olderActionable = await addApproval({
      title: "Approve refund #72",
      ownerUserId: bia.id,
      createdAt: new Date(NOW.getTime() - 2 * HOUR),
    });

    const out = await invoke(await directCtx(bia.id), { only_actionable: true, limit: 1 });
    expect(out.isError).toBeFalsy();
    const data = asInventory(out);
    expect(data.pendingCount).toBe(1);
    expect(data.items.map((item) => item.approvalId)).toEqual([olderActionable.id]);
    expect(data.items[0]?.canDecide).toBe(true);
    expect(data.items.some((item) => item.approvalId === newerViewOnly.id)).toBe(false);
  });
});
