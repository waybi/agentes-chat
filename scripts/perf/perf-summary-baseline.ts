#!/usr/bin/env bun
/**
 * Read-only performance telemetry baseline exporter.
 *
 * Mode A (pre-deploy / live PGlite safe snapshot):
 *   bun scripts/perf/perf-summary-baseline.ts \
 *     --pglite-snapshot-from /Users/waybi/.agentes/db \
 *     --hours 24 --label p0-baseline-24h
 *
 * Mode B (post-deploy HTTP endpoint):
 *   AGENTES_SESSION_COOKIE='...' bun scripts/perf/perf-summary-baseline.ts \
 *     --url http://127.0.0.1:4310 --org <orgId> \
 *     --hours 24 --label p0-baseline-24h
 */
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { createDatabase, pgliteUrl, rowsOf, sql } from "../../packages/db/src";
import {
  PERF_SUMMARY_BRAINS,
  type PerfSummary,
  type PerfSummaryBrain,
  type PerfSummaryOptions,
  queryPerfSummary,
} from "../../packages/engine/src/perf-summary";

const DEFAULT_OUT_DIR = "/Users/waybi/agentes/shared/var/gate0-perf-summary";

function fmtNum(v: number | null | undefined, suffix = ""): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "n/a";
  return `${v.toLocaleString("en-US")}${suffix}`;
}

function fmtPct(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "n/a";
  return `${(v * 100).toFixed(1)}%`;
}

function fmtDist(
  d: {
    count: number;
    avg: number | null;
    p50: number | null;
    p90: number | null;
    p99: number | null;
    max: number | null;
  },
  unit = "",
): string {
  if (d.count === 0) return "n=0";
  const u = unit ? ` ${unit}` : "";
  return `n=${d.count}, avg=${fmtNum(d.avg)}${u}, p50=${fmtNum(d.p50)}${u}, p90=${fmtNum(d.p90)}${u}, p99=${fmtNum(d.p99)}${u}, max=${fmtNum(d.max)}${u}`;
}

export function renderBaselineMarkdown(summary: PerfSummary, label: string): string {
  const lines: string[] = [];
  const { overview, sessions, toolLoading, stretchBrake, contextAndLatency, tokens, toolErrors, limitations } = summary;
  const ag = sessions.byBrain.find((b) => b.brain === "antigravity");

  lines.push(`# Perf Summary Baseline: ${label}`);
  lines.push("");
  lines.push(`- Generated at: ${summary.generatedAt}`);
  lines.push(`- Organization: \`${summary.orgId}\``);
  lines.push(`- Window: ${summary.window.since} -> ${summary.window.until} (${summary.window.hours}h)`);
  lines.push(
    `- Filters: agentId=${summary.window.filters.agentId ?? "all"}, brain=${summary.window.filters.brain ?? "all"}, includeBackground=${summary.window.filters.includeBackground}`,
  );
  lines.push("");

  lines.push("## Overview");
  lines.push("");
  lines.push(
    `- Runs: total=${overview.totalRuns} (done=${overview.doneRuns}, failed=${overview.failedRuns}, canceled=${overview.canceledRuns}, active=${overview.activeRuns})`,
  );
  lines.push(
    `- Conversation vs Background: conversation=${overview.conversationRuns}, background=${overview.backgroundRuns}`,
  );
  lines.push(
    `- Failure rates: terminal=${fmtPct(overview.terminalFailureRate)}, overall=${fmtPct(overview.overallFailureRate)}`,
  );
  lines.push(`- Hop >= 2 runs: ${overview.hopGe2Runs} (${fmtPct(overview.hopGe2Share)})`);
  lines.push(`- Turns/run: ${fmtDist(overview.turnsPerRun)}`);
  lines.push(`- Run duration: ${fmtDist(overview.runDurationMs, "ms")}`);
  lines.push(`- Active duration: ${fmtDist(overview.activeDurationMs, "ms")}`);
  if (overview.topFailureReasons.length > 0) {
    lines.push(
      `- Top failure reasons: ${overview.topFailureReasons.map((r) => `\`${r.error}\` (${r.count})`).join(", ")}`,
    );
  }
  lines.push("");

  lines.push("## Sessions (Reuse / Cold Starts / Context)");
  lines.push("");
  lines.push(`- Session max input threshold: ${fmtNum(sessions.sessionMaxInputTokens)} tokens`);
  lines.push(
    `- All brains: runsWithSession=${sessions.totals.runsWithSession}, distinctSessions=${sessions.totals.distinctSessions}, avgRunsPerSession=${fmtNum(sessions.totals.avgRunsPerSession)}, reuseRate=${fmtPct(sessions.totals.reuseRate)}, conversationReuseRate=${fmtPct(sessions.totals.conversationReuseRate)} (${sessions.totals.conversationReusedRuns} reused / ${sessions.totals.conversationColdStartRuns} cold)`,
  );
  if (ag) {
    lines.push(
      `- Antigravity: totalRuns=${ag.totalRuns}, runsWithSession=${ag.runsWithSession}, distinctSessions=${ag.distinctSessions}, avgRunsPerSession=${fmtNum(ag.avgRunsPerSession)}, conversationReuseRate=${fmtPct(ag.conversationReuseRate)} (${ag.conversationReusedRuns} reused / ${ag.conversationColdStartRuns} cold), notPickedUpRuns=${ag.notPickedUpRuns}`,
    );
    lines.push(
      `- Antigravity lastContext: coverage=${fmtPct(ag.lastContextCoverage)} (${ag.stepsWithLastContext}/${ag.modelCallSteps}), overLimit=${ag.lastContextOverLimitCount}, ${fmtDist(ag.lastContextTokens, "tok")}`,
    );
  }
  const topNotPickedUp = Object.entries(sessions.totals.notPickedUpReasons).sort((a, b) => b[1] - a[1]);
  lines.push(
    `- notPickedUp reasons (total runs=${sessions.totals.notPickedUpRuns}): ${topNotPickedUp.length > 0 ? topNotPickedUp.map(([k, v]) => `\`${k}\`=${v}`).join(", ") : "none"}`,
  );
  lines.push(
    `- All brains model_call lastContext: coverage=${fmtPct(sessions.totals.lastContextCoverage)} (${sessions.totals.stepsWithLastContext}/${sessions.totals.modelCallSteps}), overLimit=${sessions.totals.lastContextOverLimitCount}, ${fmtDist(sessions.totals.lastContextTokens, "tok")}`,
  );
  lines.push("");

  if (sessions.byBrain.length > 0) {
    lines.push("| Brain | Runs | With Session | Distinct | Conv Reuse | Cold | NotPickedUp | LastCtx Cov |");
    lines.push("| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
    for (const b of sessions.byBrain) {
      lines.push(
        `| ${b.brain} | ${b.totalRuns} | ${b.runsWithSession} | ${b.distinctSessions} | ${fmtPct(b.conversationReuseRate)} | ${b.conversationColdStartRuns} | ${b.notPickedUpRuns} | ${fmtPct(b.lastContextCoverage)} |`,
      );
    }
    lines.push("");
  }

  lines.push("## Tool Loading");
  lines.push("");
  lines.push(
    `- Thresholds: groupCap=${toolLoading.thresholds.groupCap}, softToolCap=${toolLoading.thresholds.softToolCap}, judgeThreshold=${toolLoading.thresholds.judgeThreshold}`,
  );
  lines.push(`- Context steps with tools: ${toolLoading.contextStepsWithTools}`);
  lines.push(
    `- Sources: judge=${toolLoading.sourceCounts.judge}, timeout=${toolLoading.sourceCounts.timeout}, error=${toolLoading.sourceCounts.error}, none=${toolLoading.sourceCounts.none}, everyTool=${toolLoading.sourceCounts.everyTool}, absent=${toolLoading.sourceCounts.absent}`,
  );
  lines.push(`- Groups count: ${fmtDist(toolLoading.groupsCount)}`);
  lines.push(`- Tools count: ${fmtDist(toolLoading.toolsCount)}`);
  lines.push(
    `- Cap hits: groupCapReached=${toolLoading.capHits.groupCapReached} (exceeded=${toolLoading.capHits.groupCapExceeded}), softToolCapReached=${toolLoading.capHits.softToolCapReached} (exceeded=${toolLoading.capHits.softToolCapExceeded}), judgeTruncatedExact=${toolLoading.capHits.judgeTruncatedExact}/${toolLoading.capHits.judgeEvaluated} (${fmtPct(toolLoading.capHits.judgeTruncatedRate)}), fallback=${toolLoading.capHits.fallbackApplied} (${fmtPct(toolLoading.capHits.fallbackRate)})`,
  );
  if (toolLoading.topJudgeErrors.length > 0) {
    lines.push(
      `- Top judge errors: ${toolLoading.topJudgeErrors.map((e) => `\`${e.reason}\` (${e.count})`).join(", ")}`,
    );
  }
  lines.push("");

  lines.push("## Stretch Brake");
  lines.push("");
  lines.push(
    `- Active config: runs=${stretchBrake.activeConfig.runs}, unattendedRuns=${stretchBrake.activeConfig.unattendedRuns}, maxTotalInputTokens=${fmtNum(stretchBrake.activeConfig.maxTotalInputTokens)}, budgetShare=${stretchBrake.activeConfig.budgetShare}`,
  );
  lines.push(
    `- Pause cards: total=${stretchBrake.cards.total} (paused=${stretchBrake.cards.paused}, continued=${stretchBrake.cards.continued}, distinctStretches=${stretchBrake.cards.distinctStretches}, heldWakeups=${stretchBrake.cards.heldWakeupsTotal}); byReason: runs=${stretchBrake.cards.byReason.runs}, tokens=${stretchBrake.cards.byReason.tokens}, spend=${stretchBrake.cards.byReason.spend}, other=${stretchBrake.cards.byReason.other}`,
  );
  lines.push(
    `- Tool refusals (\`stretch.limit\`): total=${stretchBrake.toolRefusals.total}${stretchBrake.toolRefusals.byTool.length > 0 ? ` (${stretchBrake.toolRefusals.byTool.map((t) => `${t.name}=${t.count}`).join(", ")})` : ""}`,
  );
  lines.push(
    `- Hop distribution (maxHop=${stretchBrake.maxHop}): ${stretchBrake.hopDistribution.map((h) => `hop${h.hop}=${h.runs}`).join(", ") || "none"}`,
  );
  lines.push(
    `- Hop >= 2 tokens: runs=${tokens.hopGe2.runs}, inputTokens=${fmtNum(tokens.hopGe2.inputTokens)} (${fmtPct(tokens.hopGe2.inputTokenShare)})`,
  );
  lines.push("");

  lines.push("## Context, Latency & Queue Wait");
  lines.push("");
  lines.push(
    `- Context steps: ${contextAndLatency.context.contextSteps}, truncatedRuns=${contextAndLatency.context.truncatedRuns}`,
  );
  lines.push(`- System chars: ${fmtDist(contextAndLatency.context.systemChars, "chars")}`);
  lines.push(`- History messages: ${fmtDist(contextAndLatency.context.historyMessages)}`);
  lines.push(
    `- Wiki pages: ${fmtDist(contextAndLatency.context.wikiPages)} (runsWithWiki=${contextAndLatency.context.wikiPages.runsWithWiki}, share=${fmtPct(contextAndLatency.context.wikiPages.wikiRunShare)})`,
  );
  lines.push(`- Memory items: ${fmtDist(contextAndLatency.context.memoryItems)}`);
  lines.push(
    `- Turns (profiledRuns=${contextAndLatency.turns.profiledRuns}, claims=${contextAndLatency.turns.profiledClaims}): count=${contextAndLatency.turns.turnCount}, errors=${contextAndLatency.turns.turnErrorCount}`,
  );
  lines.push(`- Turn latency: ${fmtDist(contextAndLatency.turns.turnMs, "ms")}`);
  lines.push(`- First event: ${fmtDist(contextAndLatency.turns.firstEventMs, "ms")}`);
  lines.push(`- First text: ${fmtDist(contextAndLatency.turns.firstTextMs, "ms")}`);
  lines.push(
    `- Runner starts: total=${contextAndLatency.turns.runnerStarts.total}, warm=${contextAndLatency.turns.runnerStarts.warm}, cold=${contextAndLatency.turns.runnerStarts.cold}, warmRate=${fmtPct(contextAndLatency.turns.runnerStarts.warmRate)}`,
  );
  lines.push(
    `- Queue wait (busy steps): count=${contextAndLatency.queueWait.busyStepWaits.count}, runsWaited=${contextAndLatency.queueWait.busyStepWaits.runsWaited}, ${fmtDist(contextAndLatency.queueWait.busyStepWaits.ms, "ms")}`,
  );
  lines.push(
    `- Queue wait (profile room_wait): count=${contextAndLatency.queueWait.profileRoomWait.count}, ${fmtDist(contextAndLatency.queueWait.profileRoomWait.ms, "ms")}`,
  );
  lines.push(
    `- Live waiting snapshot: count=${contextAndLatency.queueWait.liveWaitingSnapshot.count}, oldestWaitMs=${fmtNum(contextAndLatency.queueWait.liveWaitingSnapshot.oldestWaitMs, " ms")}`,
  );
  lines.push("");

  if (contextAndLatency.turns.stageMs.length > 0) {
    lines.push("| Stage | Count | p50 (ms) | p90 (ms) | max (ms) |");
    lines.push("| --- | ---: | ---: | ---: | ---: |");
    for (const s of contextAndLatency.turns.stageMs) {
      lines.push(`| ${s.stage} | ${s.count} | ${fmtNum(s.p50)} | ${fmtNum(s.p90)} | ${fmtNum(s.max)} |`);
    }
    lines.push("");
  }

  lines.push("## Tokens & Tool Errors");
  lines.push("");
  lines.push(
    `- Usage totals: calls=${tokens.totals.calls} (partial=${tokens.totals.partialCalls}), totalInput=${fmtNum(tokens.totals.totalInputTokens)} (uncached=${fmtNum(tokens.totals.uncachedInputTokens)}, cacheRead=${fmtNum(tokens.totals.cacheReadTokens)}, cacheWrite=${fmtNum(tokens.totals.cacheWriteTokens)}), output=${fmtNum(tokens.totals.outputTokens)}, cacheHitRate=${fmtPct(tokens.totals.cacheHitRate)}`,
  );
  lines.push(`- Per-run input tokens: ${fmtDist(tokens.perRunInputTokens, "tok")}`);
  if (tokens.byBilledTo.length > 0) {
    lines.push(
      `- By billedTo: ${tokens.byBilledTo.map((b) => `${b.billedTo}: calls=${b.calls}, in=${fmtNum(b.totalInputTokens)}, out=${fmtNum(b.outputTokens)}`).join(" | ")}`,
    );
  }
  lines.push(
    `- Tool results: total=${toolErrors.totalResults}, errors=${toolErrors.errorCount} (${fmtPct(toolErrors.errorRate)})`,
  );
  if (toolErrors.topErrorTools.length > 0) {
    lines.push("");
    lines.push("| Tool | Errors | Total | Error Rate |");
    lines.push("| --- | ---: | ---: | ---: |");
    for (const t of toolErrors.topErrorTools) {
      lines.push(`| ${t.name} | ${t.errors} | ${t.total} | ${fmtPct(t.errorRate)} |`);
    }
  }
  lines.push("");

  lines.push("## Limitations");
  lines.push("");
  if (limitations.length === 0) {
    lines.push("- None");
  } else {
    for (const item of limitations) lines.push(`- ${item}`);
  }
  lines.push("");

  return lines.join("\n");
}

function clonePgliteDir(srcDir: string, dstDir: string) {
  const cow = Bun.spawnSync(["cp", "-cR", srcDir, dstDir], { stdout: "pipe", stderr: "pipe" });
  if (cow.exitCode === 0) return "apfs-cow";
  rmSync(dstDir, { recursive: true, force: true });
  const copy = Bun.spawnSync(["cp", "-R", srcDir, dstDir], { stdout: "pipe", stderr: "pipe" });
  if (copy.exitCode !== 0) {
    throw new Error(`Failed to copy PGlite snapshot: ${copy.stderr.toString().trim()}`);
  }
  return "copy";
}

async function runPgliteSnapshotMode(
  srcPath: string,
  orgArg: string | undefined,
  options: PerfSummaryOptions,
): Promise<{ summary: PerfSummary; copyMode: string }> {
  const srcDir = resolve(srcPath);
  if (!existsSync(srcDir)) {
    throw new Error(`PGlite source directory does not exist: ${srcDir}`);
  }
  const tmpRoot = join(tmpdir(), `agentes-pglite-ro-${process.pid}-${Date.now()}`);
  const tmpDb = join(tmpRoot, "db");
  mkdirSync(tmpRoot, { recursive: true });

  let handle: ReturnType<typeof createDatabase> | null = null;
  try {
    const copyMode = clonePgliteDir(srcDir, tmpDb);
    const pidFile = join(tmpDb, "postmaster.pid");
    if (existsSync(pidFile)) {
      rmSync(pidFile, { force: true });
    }
    handle = createDatabase({ url: pgliteUrl(tmpDb), poolMax: 1 });

    let orgId = orgArg;
    if (!orgId) {
      const orgRows = await handle.db.transaction(async (tx) => {
        await tx.execute(sql`set transaction read only`);
        await tx.execute(sql`set local statement_timeout = '10s'`);
        return tx.execute(sql`select id::text as id, name from organizations order by created_at asc`);
      });
      const orgs = rowsOf<{ id: string; name: string }>(orgRows);
      if (orgs.length === 1 && orgs[0]) {
        orgId = orgs[0].id;
      } else if (orgs.length === 0) {
        throw new Error("No organizations found in PGlite snapshot");
      } else {
        throw new Error(
          `Multiple organizations (${orgs.length}) found; pass --org <uuid>: ${orgs.map((o) => o.id).join(", ")}`,
        );
      }
    }

    const summary = await queryPerfSummary(handle.db, orgId, options);
    return { summary, copyMode };
  } finally {
    if (handle) {
      await handle.close().catch(() => {});
    }
    rmSync(tmpRoot, { recursive: true, force: true });
  }
}

async function runHttpMode(baseUrl: string, orgId: string, options: PerfSummaryOptions): Promise<PerfSummary> {
  const cookie = process.env.AGENTES_SESSION_COOKIE?.trim();
  if (!cookie) {
    throw new Error("AGENTES_SESSION_COOKIE environment variable is required for --url mode");
  }
  const params = new URLSearchParams();
  if (options.hours !== undefined) params.set("hours", String(options.hours));
  if (options.since) params.set("since", options.since.toISOString());
  if (options.until) params.set("until", options.until.toISOString());
  if (options.agentId) params.set("agentId", options.agentId);
  if (options.brain) params.set("brain", options.brain);
  if (options.includeBackground !== undefined) {
    params.set("includeBackground", String(options.includeBackground));
  }
  const endpoint = `${baseUrl.replace(/\/+$/, "")}/api/app/organizations/${orgId}/usage/perf-summary?${params.toString()}`;
  const res = await fetch(endpoint, {
    method: "GET",
    headers: { cookie, accept: "application/json" },
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} from perf-summary endpoint`);
  }
  return (await res.json()) as PerfSummary;
}

async function main() {
  const { values } = parseArgs({
    args: Bun.argv.slice(2),
    options: {
      "pglite-snapshot-from": { type: "string" },
      url: { type: "string" },
      org: { type: "string" },
      hours: { type: "string" },
      since: { type: "string" },
      until: { type: "string" },
      brain: { type: "string" },
      agent: { type: "string" },
      "include-background": { type: "string" },
      "out-dir": { type: "string" },
      label: { type: "string" },
    },
    strict: true,
  });

  const snapshotFrom = values["pglite-snapshot-from"];
  const url = values.url;
  if (Boolean(snapshotFrom) === Boolean(url)) {
    throw new Error("Specify exactly one of --pglite-snapshot-from <dir> or --url <baseUrl>");
  }

  const options: PerfSummaryOptions = {};
  if (values.hours !== undefined) {
    const parsed = Number(values.hours);
    if (!Number.isInteger(parsed)) throw new Error("--hours must be an integer");
    options.hours = parsed;
  }
  if (values.since !== undefined) options.since = new Date(values.since);
  if (values.until !== undefined) options.until = new Date(values.until);
  if (values.agent !== undefined) options.agentId = values.agent;
  if (values.brain !== undefined) {
    if (!PERF_SUMMARY_BRAINS.includes(values.brain as PerfSummaryBrain)) {
      throw new Error(`--brain must be one of: ${PERF_SUMMARY_BRAINS.join(", ")}`);
    }
    options.brain = values.brain as PerfSummaryBrain;
  }
  if (values["include-background"] !== undefined) {
    if (values["include-background"] === "true") options.includeBackground = true;
    else if (values["include-background"] === "false") options.includeBackground = false;
    else throw new Error("--include-background must be true or false");
  }

  let summary: PerfSummary;
  let modeInfo: string;
  if (snapshotFrom) {
    const res = await runPgliteSnapshotMode(snapshotFrom, values.org, options);
    summary = res.summary;
    modeInfo = `pglite-snapshot (${res.copyMode})`;
  } else {
    if (!values.org) throw new Error("--org <uuid> is required in --url mode");
    summary = await runHttpMode(url as string, values.org, options);
    modeInfo = `http (${url})`;
  }

  const outDir = resolve(values["out-dir"] ?? DEFAULT_OUT_DIR);
  const label = values.label ?? `p0-baseline-${options.hours ?? 24}h`;
  mkdirSync(outDir, { recursive: true });

  const jsonPath = join(outDir, `${label}.json`);
  const mdPath = join(outDir, `${label}.md`);
  writeFileSync(jsonPath, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
  writeFileSync(mdPath, renderBaselineMarkdown(summary, label), "utf8");

  console.log(
    JSON.stringify({
      ok: true,
      mode: modeInfo,
      orgId: summary.orgId,
      window: summary.window,
      totalRuns: summary.overview.totalRuns,
      jsonPath,
      mdPath,
    }),
  );
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
