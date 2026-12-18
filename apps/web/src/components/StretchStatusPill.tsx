import { useStopStretch, useStretchLive } from "@agenteschat/client";
import { useEffect, useState } from "react";
import "./stretch-status-pill.css";

function formatTokens(n: number): string {
  if (n >= 1_000_000) {
    const m = n / 1_000_000;
    return `${m >= 10 ? Math.round(m) : Number(m.toFixed(1))}M`;
  }
  if (n >= 1_000) {
    const k = n / 1_000;
    return `${k >= 100 ? Math.round(k) : Number(k.toFixed(k >= 10 ? 0 : 1))}K`;
  }
  return String(n);
}

/**
 * Compact header indicator showing the current conversation stretch's live token usage, delegation hop depth,
 * and a two-click circuit-breaker button to stop all active runs in the stretch. Renders nothing when inactive
 * with zero accumulated tokens.
 */
export function StretchStatusPill({ orgId, channelId }: { orgId: string; channelId: string }) {
  const { data } = useStretchLive(orgId, channelId);
  const stopStretch = useStopStretch(orgId, channelId);
  const [confirming, setConfirming] = useState(false);

  useEffect(() => {
    if (!confirming) return;
    const timer = window.setTimeout(() => setConfirming(false), 4_000);
    return () => window.clearTimeout(timer);
  }, [confirming]);

  useEffect(() => {
    if (!data?.active) setConfirming(false);
  }, [data?.active]);

  if (!data?.active) return null;

  const hasTokenLimit = data.maxTotalInputTokens > 0;
  const ratio = hasTokenLimit ? data.totalInputTokens / data.maxTotalInputTokens : 0;
  const tone = ratio >= 0.85 ? "danger" : ratio >= 0.6 ? "warn" : "normal";
  const canStop = data.active && data.stoppableRunIds.length > 0;
  const tokenText = hasTokenLimit
    ? `${formatTokens(data.totalInputTokens)} / ${formatTokens(data.maxTotalInputTokens)} tok`
    : `${formatTokens(data.totalInputTokens)} tok`;
  const hopText = data.maxHop > 0 ? ` · H${data.maxHop}` : "";
  const title = hasTokenLimit
    ? `Stretch: ${data.totalInputTokens.toLocaleString()} / ${data.maxTotalInputTokens.toLocaleString()} input tokens, ${data.runCount} runs (${data.activeRuns} active), max hop ${data.maxHop}`
    : `Stretch: ${data.totalInputTokens.toLocaleString()} input tokens (unlimited), ${data.runCount} runs (${data.activeRuns} active), max hop ${data.maxHop}`;

  const handleStopClick = () => {
    if (!canStop || stopStretch.isPending) return;
    if (!confirming) {
      setConfirming(true);
      return;
    }
    stopStretch.mutate(undefined, {
      onSettled: () => setConfirming(false),
    });
  };

  return (
    <div
      className="stretch-pill"
      data-tone={tone}
      data-active={data.active || undefined}
      title={title}
      role="status"
      aria-live="polite"
    >
      <span className="stretch-pill__dot" aria-hidden="true" />
      <span className="stretch-pill__label">
        {tokenText}
        {hopText}
      </span>
      {canStop && (
        <button
          type="button"
          className="stretch-pill__stop"
          data-confirm={confirming || undefined}
          disabled={stopStretch.isPending}
          onClick={handleStopClick}
          aria-label={confirming ? "Confirm stop all active runs in this stretch" : "Stop active stretch"}
          title={confirming ? "Click again to stop all active runs" : "Stop active runs in this stretch"}
        >
          {stopStretch.isPending ? "…" : confirming ? "Confirm" : "Stop"}
        </button>
      )}
    </div>
  );
}
