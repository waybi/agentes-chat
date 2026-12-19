import { Button, Card, EmptyState, FactLine, GroupHeading, Icon, Segmented, Select } from "@agenteschat/ui";
import { useMemo, useState } from "react";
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
type RadarStatusFilter = "pending" | "all" | "dismissed";

const DISMISSED_STORAGE_KEY = "sourcing.radar.dismissed.v1";

function loadDismissedKeys(): Set<string> {
  try {
    const raw = globalThis.localStorage?.getItem(DISMISSED_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? new Set(parsed.filter((v): v is string => typeof v === "string")) : new Set();
  } catch {
    return new Set();
  }
}

function saveDismissedKeys(keys: Set<string>) {
  try {
    globalThis.localStorage?.setItem(DISMISSED_STORAGE_KEY, JSON.stringify([...keys]));
  } catch {
    // Ignore storage quota errors.
  }
}

const priceFormat = (locale: string) =>
  new Intl.NumberFormat(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const formatPrice = (value: number | null, locale: string) =>
  value === null ? "—" : priceFormat(locale).format(value);

/** Read-only sourcing radar: SelectionHub and SelectionMonitor feeds, each candidate sent to check-duplicate or dismissed. */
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
  const [statusFilter, setStatusFilter] = useState<RadarStatusFilter>("pending");
  const [dismissedKeys, setDismissedKeys] = useState<Set<string>>(() => loadDismissedKeys());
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
  const allItems = query.data?.items ?? [];
  const runs = query.data?.runs ?? [];

  const dismissKeyFor = (item: RadarItem) => `${source}:${item.key}`;

  const toggleDismiss = (item: RadarItem) => {
    const fullKey = dismissKeyFor(item);
    setDismissedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(fullKey)) next.delete(fullKey);
      else next.add(fullKey);
      saveDismissedKeys(next);
      return next;
    });
  };

  const items = useMemo(() => {
    if (statusFilter === "all") return allItems;
    if (statusFilter === "dismissed") return allItems.filter((item) => dismissedKeys.has(`${source}:${item.key}`));
    return allItems.filter((item) => !dismissedKeys.has(`${source}:${item.key}`));
  }, [allItems, dismissedKeys, source, statusFilter]);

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
        <div className="sourcing-radar__bar-right">
          <Select<RadarStatusFilter>
            value={statusFilter}
            onValueChange={setStatusFilter}
            size="sm"
            aria-label="筛选候选状态"
            options={[
              { value: "pending", label: "未处理" },
              { value: "all", label: "全部候选" },
              { value: "dismissed", label: "已淘汰" },
            ]}
          />
          <Button size="sm" variant="ghost" icon="refresh" onClick={() => query.reload()}>
            {t("sourcing.actions.refresh")}
          </Button>
        </div>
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
            {items.map((item) => {
              const isDismissed = dismissedKeys.has(dismissKeyFor(item));
              return (
                <RadarRow
                  key={item.key}
                  item={item}
                  locale={i18n.language}
                  dismissed={isDismissed}
                  sending={sendingKey === item.key}
                  disabled={sendingKey !== null && sendingKey !== item.key}
                  onSend={() => void send(item)}
                  onToggleDismiss={() => toggleDismiss(item)}
                />
              );
            })}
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
  dismissed,
  sending,
  disabled,
  onSend,
  onToggleDismiss,
}: {
  item: RadarItem;
  locale: string;
  dismissed: boolean;
  sending: boolean;
  disabled: boolean;
  onSend: () => void;
  onToggleDismiss: () => void;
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
    <Card padded className="sourcing-radar__item" data-dismissed={dismissed ? "true" : undefined}>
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
      <div className="sourcing-radar__actions">
        <Button size="sm" variant="ghost" disabled={disabled || sending} onClick={onToggleDismiss}>
          {dismissed ? "恢复" : "淘汰"}
        </Button>
        <Button size="sm" icon="search" loading={sending} disabled={disabled || sending} onClick={onSend}>
          {t("sourcing.radar.send")}
        </Button>
      </div>
    </Card>
  );
}
