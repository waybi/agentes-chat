import { cx } from "../cx";
import type { BadgePresence } from "../presence/badge";

export type { BadgePresence } from "../presence/badge";

export interface PresenceBadgeProps {
  presence: BadgePresence;
  /**
   * `sm` (11 px with its ring, 9 px without) for faces up to 36 px (sidebar, lists, messages);
   * `lg` (16.5 px with its ring, 13.5 px without) for 56 px profile cards and larger.
   */
  size?: "sm" | "lg";
  /** The surface-colored cutout ring (`--presence-ring`); off where the badge stands alone (a row's lead). */
  ring?: boolean;
  className?: string;
}

const SCALE = { sm: 1, lg: 1.5 } as const;

/**
 * Clean circular presence badge: anti-aliased vector dot with a surface cutout ring (`--presence-ring`),
 * minimal white vector marks for busy/away/out/working/waiting, and crisp hollow/dashed outlines for
 * offline and hidden. Colors come from `.ac-presence` in the stylesheet so it follows the theme.
 * Hidden from screen readers: words beside it say the presence.
 */
export function PresenceBadge({ presence, size = "sm", ring = true, className }: PresenceBadgeProps) {
  const baseSide = ring ? 11 : 9;
  const px = baseSide * SCALE[size];
  const vb = ring ? 12 : 9;
  const c = vb / 2;
  const dotR = 4;
  const hollow = presence === "offline" || presence === "hidden";

  return (
    <svg
      className={cx("ac-presence", className)}
      data-presence={presence}
      viewBox={`0 0 ${vb} ${vb}`}
      width={px}
      height={px}
      aria-hidden="true"
      focusable="false"
    >
      {ring && <circle className="ac-presence__ring" cx={c} cy={c} r={vb / 2} />}
      {hollow ? (
        <circle
          className={cx("ac-presence__outline", presence === "hidden" && "ac-presence__outline--dashed")}
          cx={c}
          cy={c}
          r={3.15}
        />
      ) : (
        <circle className="ac-presence__base" cx={c} cy={c} r={dotR} />
      )}
      {presence === "busy" && (
        <rect className="ac-presence__mark" x={c - 2.1} y={c - 0.65} width={4.2} height={1.3} rx={0.65} />
      )}
      {presence === "away" && (
        <path
          className="ac-presence__mark ac-presence__mark--stroke"
          d={`M${c} ${c - 1.95} V${c} L${c + 1.55} ${c + 0.9}`}
          strokeWidth={1.3}
        />
      )}
      {presence === "out" && (
        <path
          className="ac-presence__mark ac-presence__mark--stroke"
          d={`M${c - 1.75} ${c} H${c + 1.6} M${c + 0.45} ${c - 1.25} L${c + 1.7} ${c} L${c + 0.45} ${c + 1.25}`}
          strokeWidth={1.25}
        />
      )}
      {presence === "working" && (
        <>
          <circle className="ac-presence__mark" cx={c - 1.9} cy={c} r={0.65} />
          <circle className="ac-presence__mark" cx={c} cy={c} r={0.65} />
          <circle className="ac-presence__mark" cx={c + 1.9} cy={c} r={0.65} />
        </>
      )}
      {presence === "waiting" && (
        <circle
          className="ac-presence__mark ac-presence__mark--stroke"
          cx={c}
          cy={c}
          r={1.65}
          strokeWidth={1.2}
        />
      )}
    </svg>
  );
}
