import { and, type Database, desc, eq, gt, isNull, ne, or, schema, sql } from "@agenteschat/db";
import { transcriptKeys } from "./authority";
import { caches } from "./cache";
import { isConfidentialRun } from "./confidential";
import { cutText } from "./format";
import { JevOffError } from "./jev-key";
import type { Judge, JudgeGroup } from "./judge";
import { askedFromOutside } from "./outsider";
import { isPlatformCapError, PLATFORM_CAP } from "./platform-cap";
import { inChannelRun } from "./run-scope";
import { replyThreadOf } from "./runs";
import {
  DIRECTORY_MAX_CHARS,
  DIRECTORY_MAX_TOOLS,
  deferrableGroups,
  isCore,
  sizeOf,
  type ToolGroup,
  toolGroupKey,
} from "./tools/directory";
import type { ToolDefinition } from "./tools/types";

/**
 * Tools on demand (ADR 0043): a run starts with the core tools (conversation,
 * memory, skills, reading the wiki) and the groups the judge expects it to
 * need for this message; every other tool stays one `find_tools` away. The
 * judge only picks what is listed up front: permissions don't change, and a
 * wrong guess costs a search, never a capability. The choice is made once per
 * run and kept on the transcript (`toolGroups`), so the tool list, and with
 * it the prompt cache, stays the same for the whole run. Some groups go
 * without asking (`keptToolGroups`): those the previous run here actually used,
 * plus small judge-selected sets within the hour.
 */

/** A group is loaded up front at this probability or more (a miss costs a search; a load costs every call). */
export const TOOL_GROUP_THRESHOLD = 0.3;
/** The judge answers within this, or the run falls back to `keep` plus role defaults (`chooseToolGroups`). */
export const TOOL_GROUPS_TIMEOUT_MS = 2500;
/** Default hard cap on non-core tool groups loaded up front (`MAX_LOADED_GROUPS` overrides). */
export const DEFAULT_MAX_LOADED_GROUPS = 4;
/** Default soft cap on total tools loaded up front (`MAX_LOADED_TOOLS` overrides; lifted when `MAX_LOADED_GROUPS` > 4). */
export const DEFAULT_SOFT_MAX_TOOLS = 45;
/** Maximum role-default non-core groups added on judge timeout or error. */
export const ROLE_FALLBACK_MAX_GROUPS = 2;
/** Tool names per group shown to the judge. */
const NAMES_PER_GROUP = 20;

const keepListedLegacy = () => process.env.TOOL_PRUNE_KEEP_LISTED === "1";

/** Hard cap on non-core groups loaded up front (`MAX_LOADED_GROUPS=99` restores unbounded loading). */
export function maxLoadedGroups(): number {
  const raw = process.env.MAX_LOADED_GROUPS;
  if (raw === undefined || raw.trim() === "") return DEFAULT_MAX_LOADED_GROUPS;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : DEFAULT_MAX_LOADED_GROUPS;
}

/** Soft cap on total loaded tools (core + selected non-core + on-demand directory pair). */
export function softMaxLoadedTools(): number {
  const raw = process.env.MAX_LOADED_TOOLS;
  if (raw !== undefined && raw.trim() !== "") {
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 1) return Math.floor(n);
  }
  return maxLoadedGroups() > DEFAULT_MAX_LOADED_GROUPS ? Number.POSITIVE_INFINITY : DEFAULT_SOFT_MAX_TOOLS;
}

const legacyFallbackAll = () => keepListedLegacy() && maxLoadedGroups() >= 99;

const ROLE_GROUP_HINTS: readonly [RegExp, readonly string[]][] = [
  [
    /\b(dev|developer|eng|engineer|software|code|coding|backend|frontend|fullstack|infra|devops|sre|tech)\b|研发|开发|程序员|工程|技术|架构|运维/i,
    ["sandbox", "github", "issues", "sentry", "linear"],
  ],
  [
    /\b(ops|operations|duty|dispatch|control|store|shop|support|oncall|lead|manager)\b|门店|值班|总控|运营|调度|客服|店长|老k/i,
    ["issues", "dashboards", "schedule", "files", "drive"],
  ],
  [
    /\b(assistant|secretary|chief of staff|ea|pa|admin|coordinator|executive)\b|助理|秘书|老板|行政|协调/i,
    ["calendar", "schedule", "issues", "drive", "files"],
  ],
  [
    /\b(data|analytics|analyst|bi|finance|accounting|metrics|report)\b|数据|分析|财务|报表|看板/i,
    ["dashboards", "files", "drive", "sandbox"],
  ],
  [
    /\b(qa|test|tester|research|researcher|browser|web|scrape|marketing|growth)\b|测试|调研|浏览器|市场|增长/i,
    ["browser", "issues", "files", "drive"],
  ],
  [/\b(doc|docs|wiki|writer|knowledge|editor|content)\b|文档|知识库|编辑|内容/i, ["wiki", "drive", "files"]],
];

/**
 * Picks up to `max` (default 2) non-core groups matching the agent's role and instructions when the judge times out or
 * fails, so a fallback never dumps all 12 groups into the prompt.
 */
export function roleDefaultGroups(
  agent: { name: string; role: string; instructions: string },
  candidates: readonly ToolGroup[],
  max = ROLE_FALLBACK_MAX_GROUPS,
): string[] {
  if (candidates.length === 0 || max <= 0) return [];
  const profile = `${agent.role} ${agent.name} ${cutText(agent.instructions, 1000)}`;
  const roleHeader = `${agent.role} ${agent.name}`;
  if (!profile.trim()) return [];
  const hintWeights = new Map<string, number>();
  for (const [pattern, keys] of ROLE_GROUP_HINTS) {
    const inRole = pattern.test(roleHeader);
    const inProfile = inRole || pattern.test(profile);
    if (!inProfile) continue;
    const base = inRole ? 10 : 4;
    keys.forEach((k, idx) => {
      const score = base - idx;
      if (score > (hintWeights.get(k) ?? 0)) hintWeights.set(k, score);
    });
  }
  const lower = profile.toLowerCase();
  const scored = candidates.map((g, index) => {
    let score = hintWeights.get(g.key) ?? 0;
    const bareKey = g.key.replace(/^custom:/, "").toLowerCase();
    if (bareKey.length >= 3 && lower.includes(bareKey)) score += 6;
    const labelWords = g.label
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length >= 4);
    for (const w of labelWords) {
      if (lower.includes(w)) {
        score += 3;
        break;
      }
    }
    return { key: g.key, score, index };
  });
  return scored
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .slice(0, max)
    .map((s) => s.key);
}

/**
 * The connections `presentTools` folds into their two directory tools (`*_find_tools` / `*_use_tool`), by the same
 * size rule it uses.
 */
function foldedConnections(tools: readonly ToolDefinition[]): Set<string> {
  const byConnection = new Map<string, ToolDefinition[]>();
  for (const t of tools) {
    if (!t.connectionId) continue;
    const group = byConnection.get(t.connectionId) ?? [];
    group.push(t);
    byConnection.set(t.connectionId, group);
  }
  const folded = new Set<string>();
  for (const [id, group] of byConnection) {
    const chars = group.reduce((n, t) => n + sizeOf(t), 0);
    if (group.length > DIRECTORY_MAX_TOOLS || chars > DIRECTORY_MAX_CHARS) folded.add(id);
  }
  return folded;
}

/** What a group costs in the prompt: a folded connection's whole set counts as the two tools that stand for it. */
function presentedCount(group: ToolGroup, folded: ReadonlySet<string>): number {
  let count = 0;
  const counted = new Set<string>();
  for (const t of group.tools) {
    if (t.connectionId && folded.has(t.connectionId)) {
      if (!counted.has(t.connectionId)) {
        counted.add(t.connectionId);
        count += 2;
      }
    } else count += 1;
  }
  return count;
}

/**
 * Enforces the hard cap on non-core groups (`maxLoadedGroups`, default 4) and the soft cap on total loaded tools
 * (`softMaxLoadedTools`, default 45; at least one priority group is allowed even if oversized).
 */
export function capLoadedGroups(
  keptKeys: readonly string[],
  pickedKeys: readonly string[],
  all: readonly ToolGroup[],
  tools: readonly ToolDefinition[],
): string[] {
  const maxGroups = maxLoadedGroups();
  const softMax = softMaxLoadedTools();
  const byKey = new Map(all.map((g) => [g.key, g]));
  const folded = foldedConnections(tools);
  const coreCount = tools.filter((t) => isCore(t)).length;
  const selected: string[] = [];
  const seen = new Set<string>();
  let toolCount = coreCount;
  for (const key of [...keptKeys, ...pickedKeys]) {
    if (selected.length >= maxGroups) break;
    if (seen.has(key)) continue;
    const group = byKey.get(key);
    if (!group) continue;
    seen.add(key);
    const directoryPair = selected.length + 1 < all.length ? 2 : 0;
    const cost = presentedCount(group, folded);
    const nextTotal = toolCount + cost + directoryPair;
    if (selected.length > 0 && nextTotal > softMax) continue;
    selected.push(key);
    toolCount += cost;
  }
  const keptSet = new Set(keptKeys);
  const keptSelected = selected.filter((k) => keptSet.has(k));
  const pickedSet = new Set(selected.filter((k) => !keptSet.has(k)));
  const orderedPicked = all.filter((g) => pickedSet.has(g.key)).map((g) => g.key);
  return [...keptSelected, ...orderedPicked];
}
export const TOOL_GROUP_SOURCES = ["judge", "timeout", "error", "none"] as const;

/** Why a run loaded what it did, for its `context` step. */
export interface ToolGroupChoice {
  groups: string[];
  /** Each group's probability; empty when the judge didn't answer. */
  scores: Record<string, number>;
  /**
   * "judge", or why it fell back: to `keep` plus role defaults ("timeout"); to the core tools and `keep` ("none", and
   * "error" on a server with no Jev key); to `keep` plus role defaults ("error" otherwise: the judge refused or failed).
   */
  source: (typeof TOOL_GROUP_SOURCES)[number];
  /** Groups loaded without asking (`keptToolGroups`). */
  kept: string[];
  /** "error": what the judge said (`platform_cap`: the workspace's platform AI for the month is used up). */
  reason?: string;
}

const describeGroup = (g: ToolGroup) =>
  `${g.label}: ${g.tools
    .slice(0, NAMES_PER_GROUP)
    .map((t) => t.name)
    .join(", ")}${g.tools.length > NAMES_PER_GROUP ? `, and ${g.tools.length - NAMES_PER_GROUP} more` : ""}`;

/**
 * The tool groups a run loads up front: `keep`, and one calibrated yes/no per
 * other group the agent may use ("will it need these for this message?"), all
 * in one judge request, bounded by `maxLoadedGroups()` (4) and `softMaxLoadedTools()` (45).
 * Without an answer in time or when the judge fails, `keep` plus up to 2 role-default groups
 * (every other tool stays reachable via `find_tools` / `use_tool`), unless legacy rollback
 * env vars (`TOOL_PRUNE_KEEP_LISTED=1` and `MAX_LOADED_GROUPS=99`) are set.
 */
export async function chooseToolGroups(
  judge: Judge,
  input: {
    orgId: string;
    /** The agent and run, for the judge's usage record. */
    agentId?: string;
    runId?: string;
    /** The agent's role and instructions, short. */
    agent: { name: string; role: string; instructions: string };
    /** What the run answers. */
    message: string;
    /** The latest messages where it answers, oldest first ("person: text"). */
    recent: string[];
    tools: ToolDefinition[];
    /** Groups loaded without asking the judge (`keptToolGroups`). */
    keep?: string[];
    /** The groups the previous run in this conversation listed (`previousRunHere`): legacy timeout fallback. */
    previous?: string[] | null;
    timeoutMs?: number;
    /** Asked with the run's other start judgments (`JudgeGroup`). */
    group?: JudgeGroup;
    /** A run another agent started (a note or a question between agents): a judge that fails loads only `keep`. */
    lean?: boolean;
    /**
     * The same work every time (a routine's prompt, as `chooseAutoModel` keys it): what the judge chose for these
     * groups stands for a day, unasked.
     */
    cacheKey?: string;
  },
): Promise<ToolGroupChoice> {
  const all = deferrableGroups(input.tools);
  // `keep` comes in priority order (what this message needs first, then what the previous run used, then what it
  // listed): a cap that drops the tail must drop the least needed group, so the order is kept, not the directory's.
  const granted = new Set(all.map((g) => g.key));
  const rawKept = [...new Set((input.keep ?? []).filter((k) => granted.has(k)))];
  const kept = capLoadedGroups(rawKept, [], all, input.tools);
  const groups = all.filter((g) => !kept.includes(g.key));
  const none = (source: ToolGroupChoice["source"]): ToolGroupChoice => ({ groups: kept, scores: {}, source, kept });
  if (groups.length === 0 || kept.length >= maxLoadedGroups()) {
    input.group?.skip("tool_groups");
    return none("none");
  }
  if (input.cacheKey) {
    let asked = false;
    const key = `${input.cacheKey}:${groups.map((g) => g.key).join(",")}`;
    const judged = (await caches.routineToolGroups.getOrLoad(
      key,
      () => {
        asked = true;
        return askToolGroups(judge, input, groups, kept);
      },
      (c) => (c as ToolGroupChoice).source === "judge",
    )) as ToolGroupChoice;
    if (!asked) input.group?.skip("tool_groups");
    if (judged.source !== "judge") return judged;
    const picked = judged.groups
      .filter((g) => !judged.kept.includes(g))
      .sort((a, b) => (judged.scores[b] ?? 0) - (judged.scores[a] ?? 0));
    return { ...judged, groups: capLoadedGroups(kept, picked, all, input.tools), kept };
  }
  return askToolGroups(judge, input, groups, kept);
}

async function askToolGroups(
  judge: Judge,
  input: Omit<Parameters<typeof chooseToolGroups>[1], "cacheKey">,
  groups: ToolGroup[],
  kept: string[],
): Promise<ToolGroupChoice> {
  const none = (source: ToolGroupChoice["source"]): ToolGroupChoice => ({ groups: kept, scores: {}, source, kept });
  const all = deferrableGroups(input.tools);
  const questions = Object.fromEntries(
    groups.map((g, i) => [
      `g${i}`,
      {
        type: "noul" as const,
        instructions: `An AI agent of a team (\`agent\`) is about to answer \`message\` in a chat thread (\`recent\` is what was said before it). Will it need these tools to do what the message asks, or to look into it before answering? ${describeGroup(g)}`,
        criteria: {
          true: "It will likely use these tools for this message: the message (or the thread it continues) is about what they do.",
          false: "It won't need them for this message.",
        },
      },
    ]),
  );
  /**
   * No judge answer: `keep` plus the agent's role-default groups when any match; when none do (unfamiliar groups), the
   * first groups in directory order, still bounded by the hard group cap so a failure never dumps all of them.
   */
  const fallbackGroups = (defaults: string[]): string[] => {
    if (input.lean) return kept;
    if (defaults.length > 0) return capLoadedGroups(kept, defaults, all, input.tools);
    // No role hint matched these groups: keep the previous behaviour (every group; the executor caps for the endpoint).
    return [...kept, ...groups.map((g) => g.key)];
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), input.timeoutMs ?? TOOL_GROUPS_TIMEOUT_MS);
  });
  try {
    const answers = await Promise.race([
      judge.ask({
        orgId: input.orgId,
        agentId: input.agentId,
        runId: input.runId,
        kind: "tool_groups",
        calibrated: true,
        ...(input.group ? { group: input.group } : {}),
        state: {
          agent: {
            name: input.agent.name,
            role: input.agent.role,
            instructions: cutText(input.agent.instructions, 1500),
          },
          message: cutText(input.message, 2000),
          recent: input.recent.map((m) => cutText(m, 400)).join("\n"),
        },
        questions,
      }),
      timeout,
    ]);
    if (answers === "timeout") {
      if (legacyFallbackAll()) {
        const had = all.some((g) => input.previous?.includes(g.key));
        const more = groups.filter((g) => !had || input.previous?.includes(g.key)).map((g) => g.key);
        return { groups: [...kept, ...more], scores: {}, source: "timeout", kept };
      }
      const defaults = input.lean ? [] : roleDefaultGroups(input.agent, all, ROLE_FALLBACK_MAX_GROUPS);
      return { groups: fallbackGroups(defaults), scores: {}, source: "timeout", kept };
    }
    const scores: Record<string, number> = {};
    const passed: { key: string; score: number; index: number }[] = [];
    groups.forEach((g, i) => {
      const p = answers[`g${i}`]?.noul ?? 0;
      const rounded = Math.round(p * 1000) / 1000;
      scores[g.key] = rounded;
      if (p >= TOOL_GROUP_THRESHOLD) passed.push({ key: g.key, score: rounded, index: i });
    });
    passed.sort((a, b) => b.score - a.score || a.index - b.index);
    const chosen = capLoadedGroups(
      kept,
      passed.map((p) => p.key),
      all,
      input.tools,
    );
    return { groups: chosen, scores, source: "judge", kept };
  } catch (error) {
    // A confidential thread's run is never judged (ADR 0190): its refusal is no outage.
    if (error instanceof JevOffError || isConfidentialRun(input.runId)) return none("error");
    // Past the platform AI, the workspace's own key refusing the small model is the cap too (ADR 0079).
    const reason = isPlatformCapError(error)
      ? PLATFORM_CAP
      : cutText(error instanceof Error ? error.message : String(error), 200);
    // Another agent's words name the task, and every group would be most of a wake's prompt (each note pays it).
    if (input.lean) return { ...none("error"), reason };
    if (legacyFallbackAll()) {
      return { groups: [...kept, ...groups.map((g) => g.key)], scores: {}, source: "error", kept, reason };
    }
    const defaults = roleDefaultGroups(input.agent, all, ROLE_FALLBACK_MAX_GROUPS);
    return { groups: fallbackGroups(defaults), scores: {}, source: "error", kept, reason };
  } finally {
    clearTimeout(timer);
  }
}

/** Messages the judge reads before the one the run answers. */
const RECENT_MESSAGES = 6;

/**
 * The latest messages where the run answers, oldest first, for the judge:
 * the thread when it has replies, else the channel's top level (never for an
 * agent asked from outside the channel, `askedFromOutside`). Only the last week (the table is partitioned by time).
 */
export async function recentForJudge(
  db: Database,
  run: { orgId: string; agentId: string; channelId: string; threadRootId: string; triggerMessageId: string },
): Promise<string[]> {
  const m = schema.messages;
  const since = gt(m.createdAt, new Date(Date.now() - 7 * 24 * 3600_000));
  const pick = { body: m.body, authorType: m.authorType, id: m.id };
  const base = and(eq(m.orgId, run.orgId), eq(m.channelId, run.channelId), since, isNull(m.deletedAt));
  let rows = await db
    .select(pick)
    .from(m)
    .where(and(base, or(eq(m.threadId, run.threadRootId), eq(m.id, run.threadRootId))))
    .orderBy(desc(m.createdAt))
    .limit(RECENT_MESSAGES + 1);
  if (rows.length <= 1 && !(await askedFromOutside(db, run))) {
    rows = await db
      .select(pick)
      .from(m)
      .where(and(base, isNull(m.threadId)))
      .orderBy(desc(m.createdAt))
      .limit(RECENT_MESSAGES + 1);
  }
  return rows
    .filter((r) => r.id !== run.triggerMessageId)
    .slice(0, RECENT_MESSAGES)
    .reverse()
    .map((r) => `${r.authorType}: ${r.body.replace(/\s+/g, " ")}`);
}

/**
 * The groups a run keeps without asking the judge (ADR 0043, token-trim B1): by default, only the groups of the tools
 * the agent's previous run in this conversation actually called (`used`). Previously listed groups (`listed`) are
 * inherited within `KEEP_LOADED_MS` only when that run's choice came from `judge`, or from `none` (it kept what it
 * had and never asked, which is a capped set too), and stayed within `maxLoadedGroups()` (4). That prevents a single
 * timeout/error fallback from locking all 12 groups in for an hour, without dropping a warm set every other run.
 * Setting `TOOL_PRUNE_KEEP_LISTED=1` restores unconditional `listed` inheritance.
 */
export function keptToolGroups(
  previous: PreviousRun | null,
  tools: ToolDefinition[],
  now = Date.now(),
): { used: string[]; listed: string[] } {
  if (!previous) return { used: [], listed: [] };
  const names = new Set(previous.calledTools);
  const warm = now - previous.updatedAt.getTime() < KEEP_LOADED_MS;
  const prevGroups = previous.toolGroups ?? [];
  const trusted = previous.toolGroupSource === "judge" || previous.toolGroupSource === "none";
  const inheritListed =
    warm && (keepListedLegacy() || (trusted && !prevGroups.includes("*") && prevGroups.length <= maxLoadedGroups()));
  const listed = new Set(inheritListed ? prevGroups : []);
  const used = new Set(tools.filter((t) => names.has(t.name)).map(toolGroupKey));
  return {
    used: [...used],
    listed: [...new Set(tools.map(toolGroupKey).filter((g) => listed.has(g) && !used.has(g)))],
  };
}

/** The agent's previous run in this conversation, as the next run's start reads it (`previousRunHere`). */
export interface PreviousRun {
  id: string;
  /** When it ended (else its last change): the provider's prompt cache of it lives an hour from its last call. */
  updatedAt: Date;
  /** The groups it listed (`Transcript.toolGroups`). */
  toolGroups: string[] | null;
  /** How `toolGroups` was chosen on that run (`context` step's `toolGroups.source`). */
  toolGroupSource?: ToolGroupChoice["source"] | null;
  /** Its "Automático" choice (`Transcript.autoModel`). */
  autoModel: { tier?: unknown; effort?: unknown; source?: unknown; chosenAt?: unknown } | null;
  /** The tools it called (at most 200 names). */
  calledTools: string[];
}

const isToolGroupSource = (v: unknown): v is ToolGroupChoice["source"] =>
  v === "judge" || v === "timeout" || v === "error" || v === "none";

/** The agent's previous run in this conversation: the thread; in a channel's or DM's main timeline, its last run there. */
export async function previousRunHere(
  db: Database,
  run: {
    id: string;
    orgId: string;
    agentId: string;
    channelId: string;
    threadRootId: string;
    triggerMessageId: string;
    replyInThread: boolean;
  },
): Promise<PreviousRun | null> {
  const r = schema.agentRuns;
  const st = schema.agentRunSteps;
  const [row] = await db
    .select({
      id: r.id,
      updatedAt: sql<Date>`coalesce(${r.finishedAt}, ${r.updatedAt})`.mapWith(r.updatedAt),
      transcript: transcriptKeys("toolGroups", "autoModel"),
      // `agent_runs.id` spelled out: a column in a select renders unqualified, and would resolve to the steps' own `id`.
      calledTools: sql<string[]>`array(select distinct ${st.data}->>'name' from ${st}
        where ${st.runId} = agent_runs.id and ${st.kind} = 'tool_call' limit 200)`,
      toolGroupSource: sql<string | null>`(select ${st.data}->'toolGroups'->>'source' from ${st}
        where ${st.runId} = agent_runs.id and ${st.kind} = 'context' and ${st.data} ? 'toolGroups'
        order by ${st.seq} asc limit 1)`,
    })
    .from(r)
    .where(
      and(
        eq(r.orgId, run.orgId),
        eq(r.agentId, run.agentId),
        eq(r.channelId, run.channelId),
        replyThreadOf(run) ? eq(r.threadRootId, run.threadRootId) : inChannelRun(sql`${r}`),
        ne(r.id, run.id),
      ),
    )
    .orderBy(desc(r.createdAt))
    .limit(1);
  if (!row) return null;
  const { toolGroups, autoModel } = row.transcript ?? {};
  const groups = Array.isArray(toolGroups) ? toolGroups.filter((g): g is string => typeof g === "string") : null;
  const auto = autoModel && typeof autoModel === "object" ? (autoModel as PreviousRun["autoModel"]) : null;
  const toolGroupSource = isToolGroupSource(row.toolGroupSource) ? row.toolGroupSource : null;
  return {
    id: row.id,
    updatedAt: row.updatedAt,
    toolGroups: groups,
    toolGroupSource,
    autoModel: auto,
    calledTools: row.calledTools,
  };
}

/** How long a run keeps judge-picked groups from the previous run: the prompt cache's longest life (`cacheTtl` 1h). */
export const KEEP_LOADED_MS = 60 * 60_000;
