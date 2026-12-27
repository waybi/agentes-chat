import { afterEach, describe, expect, test } from "bun:test";
import { MACHINE_PROTOCOL_VERSION } from "@agenteschat/adapters";
import { eq, schema } from "@agenteschat/db";
import {
  type Brain,
  type ContextBlock,
  computerPrompt,
  createAgent,
  createJobHandlers,
  createWikiPage,
  DYNAMIC_BLOCKS_BUDGET_CHARS,
  DYNAMIC_BUDGET_TRIM_MARKER,
  drainOutbox,
  dynamicBlocksBudgetChars,
  foundBlockFingerprint,
  hardPromptKeyOf,
  type MachineStatus,
  postPersonMessage,
  retrieveWikiForRun,
  SESSION_LOST_HISTORY_MAX_CHARS,
  SOFT_PROMPT_KEYS,
  sessionLostNote,
  setWikiPageAgentContext,
  softRefreshForSession,
  thisTurnParts,
  thisTurnText,
  trimHistoryWindow,
  turnNotes,
  updateWikiPage,
  type WikiActor,
} from "../src";
import { type Fixture, setup } from "./fixtures";
import { pairMachine } from "./machine-fixtures";

let f: Fixture;
afterEach(async () => {
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

const wikiDeps = () => ({ db: f.db, pubsub: f.pubsub, search: f.context });
const person = (userId: string): WikiActor => ({ type: "person", userId });
const agentReader = async (): Promise<WikiActor> => ({
  type: "agent",
  agentId: f.agent.id,
  requestedByUserId: f.owner.id,
  channelId: f.general.id,
});

async function setupComputerBrain(
  onTurn: (
    n: number,
    turn: Parameters<Brain["run"]>[0] & { thisTurn?: string; thisTurnFound?: string },
  ) => AsyncGenerator<
    | { type: "usage"; input: number; output: number; source: "plan"; model: string }
    | { type: "done"; text: string }
    | { type: "error"; code: string; message: string; retryable: boolean }
  >,
) {
  const paired = await pairMachine({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, {
    name: "MacBook",
    hostname: "mac",
    os: "darwin",
    arch: "arm64",
    version: "0.8.0",
    protocol: MACHINE_PROTOCOL_VERSION,
    workspace: "/Users/w/agentes",
    exec: true,
  });
  await f.db
    .update(schema.agents)
    .set({ machineId: paired.machineId, brain: "claude_code" })
    .where(eq(schema.agents.id, f.agent.id));
  const status = (id: string): MachineStatus => ({
    id,
    orgId: f.org.id,
    name: "MacBook",
    online: true,
    execAllowed: true,
    os: "darwin",
    protocol: MACHINE_PROTOCOL_VERSION,
    executors: {
      claude: { version: "2.1.300", loggedIn: true },
      detectedAt: new Date().toISOString(),
    },
  });
  let call = 0;
  const seen: {
    prompt: string;
    system: string;
    thisTurn: string;
    resume: boolean;
    sessionId: string | undefined;
    runId: string;
  }[] = [];
  const brain: Brain = {
    kind: "claude_code",
    async *run(turn) {
      const idx = call++;
      const t = turn as Parameters<Brain["run"]>[0] & { thisTurn?: string; thisTurnFound?: string };
      seen.push({
        prompt: computerPrompt(t),
        system: turn.system,
        thisTurn: t.thisTurn ?? "",
        resume: Boolean(turn.session?.resume),
        sessionId: turn.session?.id,
        runId: turn.runId,
      });
      yield* onTurn(idx, t);
    },
  };
  const handlers = createJobHandlers({
    ...f.jobDeps,
    brains: { claude_code: () => brain },
    machines: { status: async (id) => status(id) },
  });
  return { paired, handlers, seen };
}

describe("1. Wiki Index-First + same-session (pageId, version) deduplication", () => {
  test("search hits render as compact index lines; explicit links & agentContext keep full body preview", async () => {
    f = await setup();
    const longBody =
      "O deploy do backend roda pelo script deploy.sh no pipeline de deploy de produção. Antes do deploy do backend, valide migrations, health checks, rollback automático, variáveis de ambiente e logs de deploy no cluster principal para garantir zero downtime durante o deploy de produção.";
    const deploy = await createWikiPage(wikiDeps(), person(f.owner.id), f.org.id, {
      title: "Guia de deploy",
      folder: "Engenharia",
      body: longBody,
    });
    const pinned = await createWikiPage(wikiDeps(), person(f.owner.id), f.org.id, {
      title: "Regras gerais",
      body: "Sempre rodar testes antes de subir para produção.",
    });
    await setWikiPageAgentContext(wikiDeps(), f.owner.id, f.org.id, pinned.id, true);
    await drainOutbox(f.db, f.handlers);

    // Search hit (not explicitly [[linked]]): index-only line, no full body dump.
    const searched = await retrieveWikiForRun(wikiDeps(), {
      orgId: f.org.id,
      text: "como faço o deploy do backend?",
      reader: agentReader,
    });
    expect(searched.pageIds).toEqual([pinned.id, deploy.id]);
    expect(searched.pageVersions).toEqual({ [pinned.id]: 1, [deploy.id]: 1 });
    // Always-in-context page keeps full heading + body preview.
    expect(searched.text).toContain("## [[Regras gerais]] (regras-gerais, v1)");
    expect(searched.text).toContain("Sempre rodar testes antes de subir para produção.");
    // First full-text search hit renders ONLY as a compact index line with read_wiki_page hint.
    expect(searched.text).toContain("- [[Guia de deploy]] (Engenharia/guia-de-deploy, v1):");
    expect(searched.text).toContain("[read it with read_wiki_page]");
    expect(searched.text).not.toContain("## [[Guia de deploy]]");

    // Explicit [[link]] in message: gets full body preview.
    const linked = await retrieveWikiForRun(wikiDeps(), {
      orgId: f.org.id,
      text: "veja [[Guia de deploy]]",
      reader: agentReader,
    });
    expect(linked.text).toContain("## [[Guia de deploy]] (Engenharia/guia-de-deploy, v1)");
  });

  test("alreadyInjected skips unchanged (pageId, version) and re-injects when page version upgrades", async () => {
    f = await setup();
    const doc = await createWikiPage(wikiDeps(), person(f.owner.id), f.org.id, {
      title: "Política de reembolso",
      folder: "Financeiro",
      body: "Clientes podem pedir reembolso em até 7 dias após a compra.",
    });
    await drainOutbox(f.db, f.handlers);

    const first = await retrieveWikiForRun(wikiDeps(), {
      orgId: f.org.id,
      text: "como funciona o reembolso?",
      reader: agentReader,
    });
    expect(first.pageIds).toEqual([doc.id]);
    expect(first.pageVersions).toEqual({ [doc.id]: 1 });

    // Same session, same version -> skipped completely.
    const second = await retrieveWikiForRun(wikiDeps(), {
      orgId: f.org.id,
      text: "como funciona o reembolso?",
      reader: agentReader,
      alreadyInjected: first.pageVersions,
    });
    expect(second.pageIds).toEqual([]);
    expect(second.pageVersions).toEqual({});
    expect(second.text).toBe("");

    // Upgrade page to version 2 -> re-injected with v2.
    await updateWikiPage(wikiDeps(), person(f.owner.id), f.org.id, doc.id, {
      baseVersion: 1,
      body: "Clientes podem pedir reembolso em até 14 dias após a compra.",
    });
    await drainOutbox(f.db, f.handlers);

    const third = await retrieveWikiForRun(wikiDeps(), {
      orgId: f.org.id,
      text: "como funciona o reembolso?",
      reader: agentReader,
      alreadyInjected: first.pageVersions,
    });
    expect(third.pageIds).toEqual([doc.id]);
    expect(third.pageVersions).toEqual({ [doc.id]: 2 });
    expect(third.text).toContain("v2");
    expect(third.text).toContain("14 dias");
  });
});

describe("2. Dynamic blocks 8KB total budget + resumed session found dedup", () => {
  test("trims low-priority dynamic blocks to 8KB while preserving essential # This turn metadata and critical notices", () => {
    expect(DYNAMIC_BLOCKS_BUDGET_CHARS).toBe(8_192);
    const system: ContextBlock[] = [
      { text: "# Now\nTue, Dec 15, 2026, 10:00 (UTC).", turn: true, now: { zone: "UTC", who: "Ana", gapMs: null } },
      { text: "# Where you are\nChannel #general.", turn: true },
      { text: sessionLostNote("repos/acme/app"), turn: true, found: true },
      { text: `# Organization wiki (trusted source)\n${"w".repeat(3500)}`, turn: true, found: true, wiki: true },
      { text: `# What you know (memory)\n${"m".repeat(7000)}`, turn: true, found: true },
    ];
    const rendered = thisTurnText(system, new Date("2026-12-15T10:00:00Z"));
    expect(rendered.length).toBeLessThanOrEqual(DYNAMIC_BLOCKS_BUDGET_CHARS);
    // Essential metadata & critical notice preserved untouched.
    expect(rendered).toContain("## Now");
    expect(rendered).toContain("## Where you are");
    expect(rendered).toContain("## Your session");
    // Trimmed marker present on trimmed dynamic block.
    expect(rendered).toContain(DYNAMIC_BUDGET_TRIM_MARKER);
  });

  test("supports CONTEXT_DYNAMIC_BUDGET_CHARS env override and never truncates trigger message in turnNotes", () => {
    const prev = process.env.CONTEXT_DYNAMIC_BUDGET_CHARS;
    try {
      process.env.CONTEXT_DYNAMIC_BUDGET_CHARS = "1200";
      expect(dynamicBlocksBudgetChars()).toBe(1200);
      const triggerBody = `IMPORTANT TRIGGER PAYLOAD: ${"T".repeat(1500)}`;
      const blocks: ContextBlock[] = [
        { text: "Core safety rules: never leak secrets.", cache: true },
        { text: "# Where you are\nChannel #general.", turn: true },
        { text: `# What you know (memory)\n${"m".repeat(4000)}`, turn: true, found: true },
      ];
      const res = turnNotes(blocks, 0, [{ role: "user", content: triggerBody }]);
      expect(res.notes).toBeDefined();
      expect((res.notes?.text ?? "").length).toBeLessThanOrEqual(1200);
      expect(res.notes?.text).toContain(DYNAMIC_BUDGET_TRIM_MARKER);
      // Trigger message itself is never modified/truncated when it has no (current message) prefix.
      expect(res.messages).toBeUndefined();
      // Safety system block remains intact.
      expect(res.system[0]?.text).toBe("Core safety rules: never leak secrets.");
    } finally {
      if (prev === undefined) delete process.env.CONTEXT_DYNAMIC_BUDGET_CHARS;
      else process.env.CONTEXT_DYNAMIC_BUDGET_CHARS = prev;
    }
  });

  test("resumed session skips unchanged found blocks via seenFoundHashes and sends only new/changed ones", () => {
    const mem1 = "# What you know (memory)\nDeploy runs on Fridays.";
    const wiki1 =
      "# Organization wiki (trusted source)\n- [[Deploy]] (deploy, v1): script deploy.sh [read it with read_wiki_page]";
    const newMem = "# What you know (memory)\nDeploy runs on Fridays.\nHotfix branch is release/2.4.";
    const baseSystem: ContextBlock[] = [
      { text: "# Now\nTue, Dec 15, 2026, 10:00 (UTC).", turn: true, now: { zone: "UTC", who: null, gapMs: null } },
      { text: "# Where you are\nChannel #general.", turn: true },
      { text: mem1, turn: true, found: true },
      { text: wiki1, turn: true, found: true, wiki: true },
    ];
    const seen = new Set([foundBlockFingerprint(mem1), foundBlockFingerprint(wiki1)]);

    // Unchanged found blocks are skipped; minimal # This turn metadata stays.
    const unchanged = thisTurnParts(baseSystem, new Date("2026-12-15T10:05:00Z"), {
      found: true,
      seenFoundHashes: seen,
    });
    expect(unchanged.head).toContain("## Now");
    expect(unchanged.head).toContain("## Where you are");
    expect(unchanged.found).toBe("");

    // Changed memory block has a new fingerprint -> only the changed block is injected.
    const changed = thisTurnParts(
      [...baseSystem.slice(0, 2), { text: newMem, turn: true, found: true }, baseSystem[3] as ContextBlock],
      new Date("2026-12-15T10:06:00Z"),
      { found: true, seenFoundHashes: seen },
    );
    expect(changed.found).toContain("Hotfix branch is release/2.4.");
    expect(changed.found).not.toContain("Organization wiki");
  });
});

describe("3. Safe Hard/Soft Key split", () => {
  test("hardPromptKeyOf ignores soft keys (skills, team) and changes on hard keys (agent, org)", () => {
    expect([...SOFT_PROMPT_KEYS].sort()).toEqual(["skills", "team"]);
    const base = {
      rules: "r1",
      org: "o1",
      agent: "a1",
      team: "t1",
      skills: "s1",
      repositories: "repo1",
      grants: "g1",
    };
    const softChanged = { ...base, team: "t2", skills: "s2" };
    const hardChanged = { ...base, agent: "a2" };
    const orgChanged = { ...base, org: "o2" };
    expect(hardPromptKeyOf(softChanged)).toBe(hardPromptKeyOf(base));
    expect(hardPromptKeyOf(hardChanged)).not.toBe(hardPromptKeyOf(base));
    expect(hardPromptKeyOf(orgChanged)).not.toBe(hardPromptKeyOf(base));

    const delta = softRefreshForSession(
      [
        { text: "Org info updated", softKey: "org" },
        { text: "# Available skills\n- deploy: Run deploys", softKey: "skills" },
      ],
      ["skills"],
    );
    expect(delta).toContain("# Updated context");
    expect(delta).not.toContain("Org info updated");
    expect(delta).toContain("### Available skills");
  });

  test("reuses hot session with delta on org/team soft change; cold-starts on agent hard change", async () => {
    f = await setup();
    const { handlers, seen } = await setupComputerBrain(async function* () {
      yield { type: "usage", input: 50, output: 10, source: "plan", model: "claude-sonnet-5-5" };
      yield { type: "done", text: "ok" };
    });

    const q = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "@dev oi",
    });
    await drainOutbox(f.db, handlers);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.resume).toBe(false);

    // Soft key change: org.context updated -> session MUST be reused with delta in # This turn!
    await f.db
      .update(schema.organizations)
      .set({ context: "We now build electric bikes." })
      .where(eq(schema.organizations.id, f.org.id));
    await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "@dev e agora?",
      threadId: q.id,
    });
    await drainOutbox(f.db, handlers);
    expect(seen).toHaveLength(2);
    // org is a hard key: a changed org context starts a fresh session, and the new one reads it.
    expect(seen[1]?.resume).toBe(false);
    expect(seen[1]?.sessionId).not.toBe(seen[0]?.sessionId);
    expect(seen[1]?.thisTurn).not.toContain("## Updated context");

    // Soft key change: new teammate agent added -> session still reused!
    await createAgent(
      f.db,
      f.owner.id,
      f.org.id,
      { name: "QA", handle: "qa", role: "Testing", instructions: "Test everything.", credentialId: f.credential.id },
      { model: "claude-sonnet-5-5" },
    );
    await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "@dev quem mais está no time?",
      threadId: q.id,
    });
    await drainOutbox(f.db, handlers);
    expect(seen).toHaveLength(3);
    expect(seen[2]?.resume).toBe(true);
    expect(seen[2]?.sessionId).toBe(seen[1]?.sessionId);

    // Hard key change: agent.instructions edited -> MUST cold start with notPickedUp: ["agent"]!
    await f.db
      .update(schema.agents)
      .set({ instructions: "Always reply in strict JSON." })
      .where(eq(schema.agents.id, f.agent.id));
    await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "@dev confirme o formato",
      threadId: q.id,
    });
    await drainOutbox(f.db, handlers);
    expect(seen).toHaveLength(4);
    expect(seen[3]?.resume).toBe(false);
    expect(seen[3]?.sessionId).not.toBe(seen[2]?.sessionId);
    const [coldRun] = await f.db
      .select({ transcript: schema.agentRuns.transcript })
      .from(schema.agentRuns)
      .where(eq(schema.agentRuns.id, seen[3]?.runId ?? ""));
    expect((coldRun?.transcript as { notPickedUp?: string[] } | null)?.notPickedUp).toEqual(["agent"]);
  });
});

describe("4. session_lost recent history backfill", () => {
  test("trimHistoryWindow enforces safe character cap keeping the newest messages", () => {
    const msgs = [
      { role: "user", content: "old-1 ".repeat(100) },
      { role: "assistant", content: "old-2 ".repeat(100) },
      { role: "user", content: "recent question about auth v2.4" },
      { role: "assistant", content: "recent answer about auth v2.4" },
    ];
    const trimmed = trimHistoryWindow(msgs, 200);
    expect(trimmed.trimmed).toBe(true);
    expect(trimmed.messages.map((m) => m.content)).toEqual([
      "recent question about auth v2.4",
      "recent answer about auth v2.4",
    ]);
    expect(SESSION_LOST_HISTORY_MAX_CHARS).toBe(12_000);

    const prompt = computerPrompt({
      runId: "r1",
      orgId: "o1",
      agentId: "a1",
      channelId: "c1",
      threadRootId: null,
      system: "",
      tools: [],
      trigger: "What version are we deploying?",
      thisTurn: `# This turn\n\n${sessionLostNote("repos/acme/app").replace(/^# /, "## ")}`,
      messages: [{ role: "user", content: "What version are we deploying?" }],
      sessionLostHistory: [
        { role: "user", content: "We are deploying service-auth v2.4" },
        { role: "assistant", content: "Got it, tracking service-auth v2.4." },
      ],
    });
    expect(prompt).toContain("## Your session");
    expect(prompt).toContain("The conversation so far:");
    expect(prompt).toContain("We are deploying service-auth v2.4");
    expect(prompt).toContain("Now answer this:\n\nWhat version are we deploying?");
  });

  test("executor backfills recent conversation history when sessionLost forces a fresh session", async () => {
    f = await setup();
    const { handlers, seen } = await setupComputerBrain(async function* (n) {
      if (n === 0) {
        yield { type: "usage", input: 50, output: 10, source: "plan", model: "claude-sonnet-5-5" };
        yield { type: "done", text: "Understood, tracking service-auth v2.4." };
        return;
      }
      if (n === 1) {
        yield {
          type: "error",
          code: "bad_request",
          message: "The folder repos/acme/app doesn't exist",
          retryable: false,
        };
        return;
      }
      yield { type: "usage", input: 60, output: 10, source: "plan", model: "claude-sonnet-5-5" };
      yield { type: "done", text: "We are deploying service-auth v2.4." };
    });

    const root = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "Release thread for today",
    });
    await drainOutbox(f.db, handlers);

    await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "@dev We are deploying service-auth v2.4 today.",
      threadId: root.id,
    });
    await drainOutbox(f.db, handlers);

    await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "@dev What version are we deploying?",
      threadId: root.id,
    });
    await drainOutbox(f.db, handlers);

    // Call 0: initial session; Call 1: resumed attempt fails with missing folder; Call 2: fresh fallback with history!
    expect(seen).toHaveLength(3);
    expect(seen[1]?.resume).toBe(true);
    expect(seen[2]?.resume).toBe(false);
    expect(seen[2]?.prompt).toContain("## Your session");
    expect(seen[2]?.prompt).toContain("The conversation so far:");
    expect(seen[2]?.prompt).toContain("We are deploying service-auth v2.4 today.");
    expect(seen[2]?.prompt).toContain("Understood, tracking service-auth v2.4.");
    expect(seen[2]?.prompt).toContain("What version are we deploying?");
  });
});
