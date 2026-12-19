import { Button, Card, EmptyState, FactLine, GroupHeading, Icon, Segmented } from "@agenteschat/ui";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ErrorState, LoadingList } from "@/components/Loading";
import {
  type CheckDuplicateResult,
  offlineKindOf,
  offlineText,
  type RadarItem,
  type SourcingClient,
  sourcingErrorText,
  useSourcingQuery,
  type VisualMatchInfo,
} from "./api";

type RadarSource = "noonRadar" | "allCat" | "xhsKeywords" | "xhsNotes" | "monitor";

const priceFormat = (locale: string) =>
  new Intl.NumberFormat(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const formatPrice = (value: number | null, locale: string) =>
  value === null ? "—" : priceFormat(locale).format(value);

/** Read-only sourcing radar: SelectionHub and SelectionMonitor feeds, each candidate sent to check-duplicate. */
export function RadarTab({
  api,
  onOpenProduct,
  onOpenVisualMatch,
}: {
  api: SourcingClient;
  onOpenProduct: (productId: string) => void;
  onOpenVisualMatch: (info: VisualMatchInfo) => void;
}) {
  const { t, i18n } = useTranslation();
  const [source, setSource] = useState<RadarSource>("noonRadar");
  const [sendingKey, setSendingKey] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [detail, setDetail] = useState<CheckDuplicateResult | null>(null);

  const query = useSourcingQuery(
    async (signal) => {
      if (source === "noonRadar") return { items: await api.radarNoon(signal), runs: [] as RadarItem[] };
      if (source === "allCat") return { items: await api.radarAllCategories(signal), runs: [] as RadarItem[] };
      if (source === "xhsKeywords") return { items: await api.radarKeywords(signal), runs: [] as RadarItem[] };
      if (source === "xhsNotes") return { items: await api.radarNotes(signal), runs: [] as RadarItem[] };
      const [runs, candidates] = await Promise.all([api.monitorRuns(signal), api.monitorCandidates(signal)]);
      return { items: candidates, runs };
    },
    [api, source],
  );

  const offline = offlineKindOf(query.error);
  const items = query.data?.items ?? [];
  const runs = query.data?.runs ?? [];

  const send = async (item: RadarItem) => {
    setSendingKey(item.key);
    setError(null);
    setNotice(null);
    setDetail(null);
    try {
      const result = await api.checkDuplicate({
        noonSku: item.sku ?? undefined,
        noonUrl: item.url ?? undefined,
        title: item.title ?? undefined,
        price: item.price ?? undefined,
      });
      if (result.jobId) await api.waitJob(result.jobId);
      if (result.visual) {
        setNotice(t("sourcing.radar.sent"));
        onOpenVisualMatch(result.visual);
        return;
      }
      if (result.matched && result.productId) {
        setNotice(t("sourcing.radar.sent"));
        onOpenProduct(result.productId);
        return;
      }
      setDetail(result);
      setNotice(t("sourcing.radar.notMatched"));
    } catch (caught) {
      setError(caught);
    } finally {
      setSendingKey(null);
    }
  };

  return (
    <div className="sourcing-stack">
      <div className="sourcing-radar__bar">
        <Segmented<RadarSource>
          value={source}
          onValueChange={(value) => {
            setSource(value);
            setError(null);
            setNotice(null);
            setDetail(null);
          }}
          label={t("sourcing.radar.source")}
          options={[
            { value: "noonRadar", label: t("sourcing.radar.noonRadar") },
            { value: "allCat", label: t("sourcing.radar.allCat") },
            { value: "xhsKeywords", label: t("sourcing.radar.xhsKeywords") },
            { value: "xhsNotes", label: t("sourcing.radar.xhsNotes") },
            { value: "monitor", label: t("sourcing.radar.monitorRuns") },
          ]}
        />
        <Button size="sm" variant="ghost" icon="refresh" onClick={() => query.reload()}>
          {t("sourcing.actions.refresh")}
        </Button>
      </div>

      {offline ? (
        <div className="sourcing-banner" role="status" aria-live="polite">
          <Icon name="alert" size={16} />
          <span className="sourcing-banner__text">{offlineText(t, offline)}</span>
          <Button size="sm" variant="ghost" icon="refresh" onClick={() => query.reload()}>
            {t("common.retry")}
          </Button>
        </div>
      ) : null}

      {notice ? (
        <p className="sourcing-note" role="status" aria-live="polite">
          {notice}
        </p>
      ) : null}
      {error !== null ? (
        <p className="sourcing-error" role="alert">
          {sourcingErrorText(t, error)}
        </p>
      ) : null}
      {detail ? (
        <Card padded className="sourcing-radar__result">
          {detail.message ? <p className="sourcing-radar__result-text">{detail.message}</p> : null}
          {detail.detail ? (
            <FactLine
              facts={[
                ...(detail.detail.sku
                  ? [{ key: "sku", icon: "document" as const, text: `${t("sourcing.check.sku")} ${detail.detail.sku}` }]
                  : []),
                ...(detail.detail.title ? [{ key: "title", icon: "link" as const, text: detail.detail.title }] : []),
                ...(detail.detail.price !== null
                  ? [
                      {
                        key: "price",
                        icon: "coin" as const,
                        text: `${t("sourcing.check.price")} ${formatPrice(detail.detail.price, i18n.language)}`,
                      },
                    ]
                  : []),
              ]}
            />
          ) : null}
        </Card>
      ) : null}

      {query.loading && !query.data ? (
        <LoadingList count={4} />
      ) : query.error && !query.data && !offline ? (
        <ErrorState error={query.error} onRetry={() => query.reload()} />
      ) : query.data && items.length === 0 && runs.length === 0 ? (
        <EmptyState size="panel" icon="layers" title={t("sourcing.radar.empty")} />
      ) : query.data ? (
        <>
          <div className="sourcing-radar__list">
            {items.map((item) => (
              <RadarRow
                key={item.key}
                item={item}
                locale={i18n.language}
                sending={sendingKey === item.key}
                disabled={sendingKey !== null && sendingKey !== item.key}
                onSend={() => void send(item)}
              />
            ))}
          </div>
          {runs.length > 0 ? (
            <section className="sourcing-section">
              <GroupHeading level={3} title={t("sourcing.radar.monitorRuns")} count={runs.length} />
              <div className="sourcing-runs">
                {runs.map((run) => (
                  <div key={run.key} className="sourcing-run">
                    <span className="sourcing-run__when">{run.title ?? run.sku ?? "—"}</span>
                    {run.note ? <span className="sourcing-run__message">{run.note}</span> : null}
                  </div>
                ))}
              </div>
            </section>
          ) : null}
        </>
      ) : null}
    </div>
  );
}

function RadarRow({
  item,
  locale,
  sending,
  disabled,
  onSend,
}: {
  item: RadarItem;
  locale: string;
  sending: boolean;
  disabled: boolean;
  onSend: () => void;
}) {
  const { t } = useTranslation();
  const facts = [
    ...(item.sku ? [{ key: "sku", icon: "document" as const, text: item.sku }] : []),
    ...(item.keyword ? [{ key: "keyword", icon: "search" as const, text: item.keyword }] : []),
    ...(item.price !== null
      ? [
          {
            key: "price",
            icon: "coin" as const,
            text: `${t("sourcing.check.price")} ${formatPrice(item.price, locale)}`,
          },
        ]
      : []),
    ...(item.note && item.note !== item.title ? [{ key: "note", icon: "note" as const, text: item.note }] : []),
  ];
  return (
    <Card padded className="sourcing-radar__item">
      {item.imageUrl ? (
        <img
          className="sourcing-thumb"
          src={item.imageUrl}
          alt={item.title ?? t("sourcing.tabs.radar")}
          loading="lazy"
        />
      ) : (
        <span className="sourcing-thumb sourcing-thumb--empty">
          <Icon name="image" size={18} />
        </span>
      )}
      <span className="sourcing-radar__text">
        <span className="sourcing-radar__title">{item.title ?? item.sku ?? "—"}</span>
        {facts.length > 0 ? <FactLine facts={facts} /> : null}
      </span>
      <Button size="sm" icon="search" loading={sending} disabled={disabled || sending} onClick={onSend}>
        {t("sourcing.radar.send")}
      </Button>
    </Card>
  );
}
