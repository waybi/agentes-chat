import { Button, Chip, Dialog, DialogBody, DialogFooter, GroupHeading, Icon, Locked } from "@agenteschat/ui";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { type SourcingClient, sourcingErrorText, type VisualMatchInfo } from "./api";

/** What a visual match's two decisions lead to (the drawer's reuse and forced search, or a tab's simple fallback). */
export interface VisualMatchActions {
  onReused: () => void;
  forceSearch: () => Promise<void>;
}

const priceFormat = (locale: string) =>
  new Intl.NumberFormat(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const formatPrice = (value: number | null, locale: string) =>
  value === null ? "—" : priceFormat(locale).format(value);

/**
 * L2 visual same-model confirmation: query image beside the matched image, the Hamming distance, the match level and
 * the historical source pool, with Reuse historical source (reused) and Different model, search anyway
 * (rejected_different_model, then a forced supplier search).
 */
export function VisualMatchModal({
  api,
  match,
  onOpenChange,
  onReused,
  onForceSearch,
}: {
  api: SourcingClient;
  match: VisualMatchInfo | null;
  onOpenChange: (open: boolean) => void;
  onReused: () => void;
  onForceSearch: () => Promise<void>;
}) {
  const { t, i18n } = useTranslation();
  const [reusing, setReusing] = useState(false);
  const [rejecting, setRejecting] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const open = match !== null;
  const busy = reusing || rejecting;

  useEffect(() => {
    if (!match) return;
    setReusing(false);
    setRejecting(false);
    setError(null);
  }, [match]);

  const reuse = async () => {
    if (!match || busy) return;
    setError(null);
    setReusing(true);
    try {
      await api.visualFeedback({
        queryImageSha256: match.queryImageSha256,
        candidateProductId: match.candidateProductId,
        userAction: "reused",
      });
      onReused();
      onOpenChange(false);
    } catch (caught) {
      setError(caught);
    } finally {
      setReusing(false);
    }
  };

  const reject = async () => {
    if (!match || busy) return;
    setError(null);
    setRejecting(true);
    try {
      // Record the person's decision as a different model, then let the forced search run with that feedback in place.
      await api.visualFeedback({
        queryImageSha256: match.queryImageSha256,
        candidateProductId: match.candidateProductId,
        userAction: "rejected_different_model",
      });
      await onForceSearch();
      onOpenChange(false);
    } catch (caught) {
      setError(caught);
    } finally {
      setRejecting(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!busy) onOpenChange(next);
      }}
      title={t("sourcing.visual.title")}
      description={t("sourcing.visual.desc")}
      size="lg"
    >
      {match ? (
        <>
          <DialogBody>
            <div className="sourcing-visual">
              <div className="sourcing-visual__images">
                <figure className="sourcing-visual__figure">
                  <div className="sourcing-visual__frame">
                    {match.queryImageUrl ? (
                      <img src={match.queryImageUrl} alt={t("sourcing.visual.query")} />
                    ) : (
                      <span className="sourcing-visual__placeholder">
                        <Icon name="image" size={20} />
                      </span>
                    )}
                  </div>
                  <figcaption>{t("sourcing.visual.query")}</figcaption>
                </figure>
                <figure className="sourcing-visual__figure">
                  <div className="sourcing-visual__frame">
                    {match.hitImageUrl ? (
                      <img src={match.hitImageUrl} alt={t("sourcing.visual.hit")} />
                    ) : (
                      <span className="sourcing-visual__placeholder">
                        <Icon name="image" size={20} />
                      </span>
                    )}
                  </div>
                  <figcaption>{match.candidateTitle ?? t("sourcing.visual.hit")}</figcaption>
                </figure>
              </div>

              <div className="sourcing-visual__facts">
                <Chip size="sm" icon="chart">
                  视觉相似度{" "}
                  <span className="sourcing-num">
                    {match.hammingDistance !== null
                      ? `${Math.max(0, Math.min(100, Math.round((1 - match.hammingDistance / 64) * 100)))}%`
                      : "—"}
                  </span>
                </Chip>
                <Chip size="sm" tone="info">
                  {t("sourcing.visual.level")} {match.matchLevel ?? "—"}
                </Chip>
              </div>

              <section className="sourcing-section">
                <GroupHeading level={3} title={t("sourcing.visual.pool")} count={match.pool.length} />
                {match.pool.length === 0 ? (
                  <p className="sourcing-muted">{t("sourcing.visual.poolEmpty")}</p>
                ) : (
                  <div className="sourcing-pool">
                    {match.pool.map((item, index) => (
                      <div key={`${item.supplier ?? "pool"}-${item.styleName ?? index}`} className="sourcing-pool__row">
                        <span className="sourcing-pool__supplier">{item.supplier ?? "—"}</span>
                        <span className="sourcing-pool__style">{item.styleName ?? "—"}</span>
                        <span className="sourcing-num">{formatPrice(item.price, i18n.language)}</span>
                      </div>
                    ))}
                  </div>
                )}
              </section>

              {error !== null ? (
                <p className="sourcing-error" role="alert">
                  {sourcingErrorText(t, error)}
                </p>
              ) : null}
            </div>
          </DialogBody>
          <DialogFooter>
            <Locked when={busy}>
              <span className="sourcing-visual__actions">
                <Button variant="primary" loading={reusing} disabled={busy} onClick={() => void reuse()}>
                  {t("sourcing.visual.reuse")}
                </Button>
                <Button loading={rejecting} disabled={busy} onClick={() => void reject()}>
                  {t("sourcing.visual.reject")}
                </Button>
              </span>
            </Locked>
          </DialogFooter>
        </>
      ) : null}
    </Dialog>
  );
}
