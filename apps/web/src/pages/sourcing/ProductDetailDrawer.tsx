import {
  Button,
  Chip,
  CloseButton,
  Dialog,
  DialogBody,
  DialogFooter,
  Disclosure,
  FactLine,
  Field,
  FormStack,
  GroupHeading,
  Icon,
  Input,
  Locked,
  Select,
} from "@agenteschat/ui";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { ErrorState, LoadingList } from "@/components/Loading";
import { SidePanel } from "@/components/SidePanel";
import "@/components/threads/threads.css";
import { useEscClose } from "@/hooks/useEscClose";
import {
  type MonitorTier,
  offlineKindOf,
  offlineText,
  type SourcingAlert,
  type SourcingClient,
  type SourcingProduct,
  type StyleGroup,
  type StyleRow,
  sourcingErrorText,
  useSourcingQuery,
  type VisualMatchInfo,
} from "./api";
import type { VisualMatchActions } from "./VisualMatchModal";

const priceFormat = (locale: string) =>
  new Intl.NumberFormat(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const formatPrice = (value: number | null, locale: string) =>
  value === null ? "—" : priceFormat(locale).format(value);

const GROUP_ORDER = [
  { key: "a_stable", labelKey: "sourcing.drawer.groupStable" },
  { key: "floor", labelKey: "sourcing.drawer.groupFloor" },
  { key: "b_pending", labelKey: "sourcing.drawer.groupPending" },
  { key: "excluded", labelKey: "sourcing.drawer.groupExcluded" },
] as const satisfies readonly { key: StyleGroup; labelKey: string }[];

const splitTerms = (value: string) =>
  value
    .split(/[,，\n]/)
    .map((part) => part.trim())
    .filter(Boolean);

/** The right-side detail drawer: anchor image, same-model rule, terms, grouped supplier rows, trend, alerts, CM3. */
export function ProductDetailDrawer({
  api,
  productId,
  onClose,
  onChanged,
  onOpenVisualMatch,
}: {
  api: SourcingClient;
  productId: string;
  onClose: () => void;
  onChanged: () => void;
  onOpenVisualMatch: (info: VisualMatchInfo, actions: VisualMatchActions) => void;
}) {
  const { t, i18n } = useTranslation();
  useEscClose(onClose);
  const detail = useSourcingQuery((signal) => api.product(productId, signal), [api, productId]);
  const reloadDetail = detail.reload;
  const [monitorOpen, setMonitorOpen] = useState(false);
  const [negotiateOpen, setNegotiateOpen] = useState(false);
  const [checking, setChecking] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [actionError, setActionError] = useState<unknown>(null);
  const [actionNote, setActionNote] = useState<string | null>(null);

  const product = detail.data;

  const runFind = useCallback(
    async (force: boolean) => {
      const accepted = await api.findSuppliers(productId, { force });
      if (accepted.jobId) await api.waitJob(accepted.jobId);
      reloadDetail();
      onChanged();
    },
    [api, productId, reloadDetail, onChanged],
  );

  const handleFind = async () => {
    if (!product) return;
    setChecking(true);
    setActionError(null);
    setActionNote(t("sourcing.jobs.started"));
    try {
      const check = await api.checkDuplicate({
        noonSku: product.noonSku !== "—" ? product.noonSku : undefined,
        noonUrl: product.noonUrl ?? undefined,
        title: product.title,
        price: product.anchorPrice ?? undefined,
      });
      if (check.visual) {
        setActionNote(null);
        onOpenVisualMatch(check.visual, {
          onReused: () => {
            setActionNote(t("sourcing.visual.reused"));
            reloadDetail();
            onChanged();
          },
          forceSearch: async () => {
            setActionNote(t("sourcing.jobs.started"));
            try {
              await runFind(true);
              setActionNote(t("sourcing.jobs.done"));
            } catch (caught) {
              setActionNote(null);
              throw caught;
            }
          },
        });
        return;
      }
      await runFind(false);
      setActionNote(t("sourcing.jobs.done"));
    } catch (caught) {
      setActionError(caught);
      setActionNote(null);
    } finally {
      setChecking(false);
    }
  };

  const handleScan = async () => {
    setScanning(true);
    setActionError(null);
    setActionNote(t("sourcing.jobs.started"));
    try {
      const accepted = await api.deltaScan(productId);
      if (accepted.jobId) await api.waitJob(accepted.jobId);
      setActionNote(t("sourcing.jobs.done"));
      reloadDetail();
      onChanged();
    } catch (caught) {
      setActionError(caught);
      setActionNote(null);
    } finally {
      setScanning(false);
    }
  };

  const busyFinding = checking || scanning;
  const offline = offlineKindOf(detail.error);

  return (
    <SidePanel className="sourcing-drawer" label={t("sourcing.drawer.label")} onClose={onClose}>
      <header className="sourcing-drawer__head">
        <div className="sourcing-drawer__titlebar">
          <div className="sourcing-drawer__titles">
            <h2 className="sourcing-drawer__title">{product ? product.title : t("sourcing.drawer.label")}</h2>
            {product ? <p className="sourcing-drawer__sku">{product.noonSku}</p> : null}
          </div>
          <CloseButton label={t("common.close")} onClick={onClose} />
        </div>
        {product ? (
          <>
            <div className="sourcing-drawer__status">
              {product.verified ? (
                <Chip size="sm" tone="done" icon="check">
                  {t("sourcing.verify.verified")}
                </Chip>
              ) : (
                <Chip size="sm" tone="waiting" icon="clock">
                  {t("sourcing.verify.pending")}
                </Chip>
              )}
              <Chip size="sm">{t(`sourcing.tier.${product.monitorTier}`)}</Chip>
            </div>
            <div className="sourcing-drawer__actions">
              <Button
                variant="primary"
                size="sm"
                icon="search"
                loading={checking}
                disabled={busyFinding}
                onClick={() => void handleFind()}
              >
                {t("sourcing.drawer.findSuppliers")}
              </Button>
              <Button
                size="sm"
                icon="refresh"
                loading={scanning}
                disabled={busyFinding}
                onClick={() => void handleScan()}
              >
                {t("sourcing.drawer.deltaScan")}
              </Button>
              <Button size="sm" icon="chart" onClick={() => setMonitorOpen(true)}>
                {t("sourcing.drawer.monitor")}
              </Button>
              <Button
                size="sm"
                icon="edit"
                onClick={() => setNegotiateOpen(true)}
                disabled={product.styles.length === 0}
              >
                {t("sourcing.negotiate.title")}
              </Button>
            </div>
            {actionNote ? (
              <p className="sourcing-note" role="status" aria-live="polite">
                {actionNote}
              </p>
            ) : null}
            {actionError !== null ? (
              <p className="sourcing-error" role="alert">
                {sourcingErrorText(t, actionError)}
              </p>
            ) : null}
          </>
        ) : null}
      </header>

      <div className="sourcing-drawer__body">
        {detail.loading && !product ? (
          <LoadingList count={5} />
        ) : offline ? (
          <div className="sourcing-banner" role="status" aria-live="polite">
            <Icon name="alert" size={16} />
            <span className="sourcing-banner__text">{offlineText(t, offline)}</span>
            <Button size="sm" variant="ghost" icon="refresh" onClick={reloadDetail}>
              {t("common.retry")}
            </Button>
          </div>
        ) : detail.error && !product ? (
          <ErrorState error={detail.error} onRetry={reloadDetail} />
        ) : product ? (
          <>
            <div className="sourcing-anchor">
              {product.imageUrl ? (
                <img className="sourcing-anchor__img" src={product.imageUrl} alt={t("sourcing.drawer.anchor")} />
              ) : (
                <span className="sourcing-anchor__empty">
                  <Icon name="image" size={20} />
                  <span>{t("sourcing.drawer.noImage")}</span>
                </span>
              )}
            </div>

            <section className="sourcing-section">
              <GroupHeading level={3} title={t("sourcing.drawer.ruleTitle")} />
              <p className="sourcing-rule">{t("sourcing.drawer.rule")}</p>
            </section>

            <section className="sourcing-section">
              <div className="sourcing-terms">
                <span className="sourcing-terms__label">{t("sourcing.drawer.searchTerms")}</span>
                <span className="sourcing-terms__values">
                  {product.searchTerms.length > 0 ? (
                    product.searchTerms.map((term) => (
                      <Chip key={term} size="sm">
                        {term}
                      </Chip>
                    ))
                  ) : (
                    <span className="sourcing-muted">{t("sourcing.none")}</span>
                  )}
                </span>
              </div>
              <div className="sourcing-terms">
                <span className="sourcing-terms__label">{t("sourcing.drawer.excludeTerms")}</span>
                <span className="sourcing-terms__values">
                  {product.excludeTerms.length > 0 ? (
                    product.excludeTerms.map((term) => (
                      <Chip key={term} size="sm">
                        {term}
                      </Chip>
                    ))
                  ) : (
                    <span className="sourcing-muted">{t("sourcing.none")}</span>
                  )}
                </span>
              </div>
            </section>

            <section className="sourcing-section">
              <GroupHeading level={3} title={t("sourcing.drawer.suppliers")} count={product.styles.length} />
              {GROUP_ORDER.map((group) => (
                <StyleGroupSection
                  key={group.key}
                  groupKey={group.key}
                  title={t(group.labelKey)}
                  rows={product.groups[group.key]}
                  locale={i18n.language}
                />
              ))}
            </section>

            <section className="sourcing-section">
              <GroupHeading level={3} title={t("sourcing.drawer.trendTitle")} count={product.snapshots.length} />
              <Trend product={product} locale={i18n.language} />
            </section>

            <section className="sourcing-section">
              <GroupHeading
                level={3}
                title={t("sourcing.drawer.alerts")}
                count={
                  product.alerts.filter((alert) => alert.status === "pending_verify" || alert.status === "pending")
                    .length
                }
              />
              <AlertSummary alerts={product.alerts} locale={i18n.language} />
            </section>

            <section className="sourcing-section">
              <GroupHeading level={3} title={t("sourcing.drawer.cm3")} />
              {product.cm3 && (product.cm3.conclusion || product.cm3.score !== null) ? (
                <div className="sourcing-cm3">
                  <FactLine
                    facts={[
                      {
                        key: "cm3",
                        icon: "chart",
                        text: product.cm3.conclusion ?? "—",
                        tone: "bold",
                      },
                      ...(product.cm3.score !== null
                        ? [
                            {
                              key: "score",
                              icon: "sigma" as const,
                              text: formatPrice(product.cm3.score, i18n.language),
                            },
                          ]
                        : []),
                    ]}
                  />
                </div>
              ) : (
                <p className="sourcing-muted">{t("sourcing.drawer.noCm3")}</p>
              )}
            </section>
          </>
        ) : null}
      </div>

      {product ? (
        <>
          <MonitorDialog
            open={monitorOpen}
            onOpenChange={setMonitorOpen}
            api={api}
            product={product}
            onSaved={() => {
              setMonitorOpen(false);
              setActionNote(t("sourcing.saved"));
              reloadDetail();
              onChanged();
            }}
          />
          <NegotiationDialog
            open={negotiateOpen}
            onOpenChange={setNegotiateOpen}
            api={api}
            product={product}
            onSaved={() => {
              setNegotiateOpen(false);
              setActionNote(t("sourcing.saved"));
              reloadDetail();
              onChanged();
            }}
          />
        </>
      ) : null}
    </SidePanel>
  );
}

function StyleGroupSection({
  groupKey,
  title,
  rows,
  locale,
}: {
  groupKey: StyleGroup;
  title: string;
  rows: StyleRow[];
  locale: string;
}) {
  const { t } = useTranslation();
  const body =
    rows.length === 0 ? (
      <p className="sourcing-muted">{t("sourcing.drawer.groupEmpty")}</p>
    ) : (
      <div className="sourcing-rows">
        <div className="sourcing-rows__head">
          <span>{t("sourcing.drawer.supplier")}</span>
          <span>{t("sourcing.drawer.styleRow")}</span>
          <span className="sourcing-num">{t("sourcing.drawer.quote")}</span>
          <span className="sourcing-num">{t("sourcing.negotiatedFloor")}</span>
          <span>{t("sourcing.drawer.risk")}</span>
          <span>{t("sourcing.drawer.link")}</span>
        </div>
        {rows.map((row) => (
          <div key={row.id} className="sourcing-rows__row">
            <span className="sourcing-rows__supplier">{row.supplierName}</span>
            <span className="sourcing-rows__style">
              <span>{row.styleName}</span>
              {row.matchedSkuName !== row.styleName ? <small>{row.matchedSkuName}</small> : null}
            </span>
            <span className="sourcing-num">{formatPrice(row.quote, locale)}</span>
            <span className="sourcing-num sourcing-num--strong">{formatPrice(row.negotiatedFloor, locale)}</span>
            <span className="sourcing-rows__risks">
              {row.riskTags.length > 0 ? (
                row.riskTags.map((tag) => (
                  <Chip key={tag} size="sm" tone="waiting">
                    {tag}
                  </Chip>
                ))
              ) : (
                <span className="sourcing-muted">—</span>
              )}
            </span>
            <span>
              {row.url1688 ? (
                <a className="sourcing-link" href={row.url1688} target="_blank" rel="noreferrer">
                  <Icon name="external" size={14} />
                  {t("sourcing.drawer.link")}
                </a>
              ) : (
                <span className="sourcing-muted">—</span>
              )}
            </span>
          </div>
        ))}
      </div>
    );
  if (groupKey === "excluded") {
    return (
      <div className="sourcing-group">
        <Disclosure
          summary={
            <span className="sourcing-group__summary">
              {title}
              <span className="sourcing-count">{rows.length}</span>
            </span>
          }
        >
          {body}
        </Disclosure>
      </div>
    );
  }
  return (
    <div className="sourcing-group">
      <GroupHeading level={4} title={title} count={rows.length} />
      {body}
    </div>
  );
}

function Trend({ product, locale }: { product: SourcingProduct; locale: string }) {
  const { t } = useTranslation();
  const snapshots = product.snapshots;
  if (snapshots.length === 0) return <p className="sourcing-muted">{t("sourcing.drawer.trendEmpty")}</p>;
  const prices = snapshots.map((snapshot) => snapshot.price);
  const min = Math.min(...prices);
  const max = Math.max(...prices);
  const summary = t("sourcing.drawer.trendSummary", {
    count: snapshots.length,
    min: formatPrice(min, locale),
    max: formatPrice(max, locale),
  });
  if (snapshots.length === 1) return <p className="sourcing-trend-summary">{summary}</p>;
  const span = max - min || 1;
  const points = snapshots
    .map((snapshot, index) => {
      const x = (index / (snapshots.length - 1)) * 240;
      const y = 56 - ((snapshot.price - min) / span) * 48;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");
  return (
    <div className="sourcing-trend">
      <svg
        className="sourcing-trend__chart"
        viewBox="0 0 240 64"
        preserveAspectRatio="none"
        role="img"
        aria-label={t("sourcing.drawer.trendTitle")}
      >
        <polyline fill="none" stroke="currentColor" strokeWidth="2" points={points} />
      </svg>
      <p className="sourcing-trend-summary">{summary}</p>
    </div>
  );
}

function AlertSummary({ alerts, locale }: { alerts: SourcingAlert[]; locale: string }) {
  const { t } = useTranslation();
  const pending = alerts.filter((alert) => alert.status === "pending_verify" || alert.status === "pending");
  if (pending.length === 0) return <p className="sourcing-muted">{t("sourcing.drawer.noAlerts")}</p>;
  return (
    <div className="sourcing-alert-lines">
      {pending.map((alert) => (
        <FactLine
          key={alert.id}
          facts={[
            {
              key: "discovered",
              icon: "coin",
              text: `${t("sourcing.sentinel.discovered")} ${formatPrice(alert.discoveredPrice, locale)}`,
              tone: "warn",
            },
            {
              key: "floor",
              icon: "chart",
              text: `${t("sourcing.sentinel.floor")} ${formatPrice(alert.currentFloorPrice, locale)}`,
            },
            {
              key: "drop",
              icon: "arrowDown",
              text: (
                <>
                  {t("sourcing.sentinel.drop")}{" "}
                  {t("sourcing.sentinel.dropValue", {
                    amount: formatPrice(alert.dropAmount, locale),
                    percent: alert.dropPercent ?? "—",
                  })}
                </>
              ),
            },
          ]}
        />
      ))}
    </div>
  );
}

function MonitorDialog({
  open,
  onOpenChange,
  api,
  product,
  onSaved,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  api: SourcingClient;
  product: SourcingProduct;
  onSaved: () => void;
}) {
  const { t } = useTranslation();
  const [tier, setTier] = useState<MonitorTier>(product.monitorTier);
  const [threshold, setThreshold] = useState(product.monitorThreshold === null ? "" : String(product.monitorThreshold));
  const [searchTerms, setSearchTerms] = useState(product.searchTerms.join(", "));
  const [excludeTerms, setExcludeTerms] = useState(product.excludeTerms.join(", "));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [thresholdError, setThresholdError] = useState(false);

  useEffect(() => {
    if (!open) return;
    setTier(product.monitorTier);
    setThreshold(product.monitorThreshold === null ? "" : String(product.monitorThreshold));
    setSearchTerms(product.searchTerms.join(", "));
    setExcludeTerms(product.excludeTerms.join(", "));
    setSaving(false);
    setError(null);
    setThresholdError(false);
  }, [open, product]);

  const save = async () => {
    const parsed = threshold.trim() ? Number(threshold) : null;
    if (parsed !== null && !Number.isFinite(parsed)) {
      setThresholdError(true);
      return;
    }
    setThresholdError(false);
    setError(null);
    setSaving(true);
    try {
      await api.updateMonitor(product.id, {
        tier,
        threshold: parsed,
        searchTerms: splitTerms(searchTerms),
        excludeTerms: splitTerms(excludeTerms),
      });
      onSaved();
    } catch (caught) {
      setError(caught);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!saving) onOpenChange(next);
      }}
      title={t("sourcing.monitor.title")}
      size="sm"
    >
      <Locked when={saving}>
        <DialogBody>
          <FormStack>
            <Field label={t("sourcing.monitor.tier")}>
              <Select<MonitorTier>
                value={tier}
                onValueChange={setTier}
                options={[
                  { value: "off", label: t("sourcing.tier.off") },
                  { value: "watch", label: t("sourcing.tier.watch") },
                  { value: "core", label: t("sourcing.tier.core") },
                ]}
              />
            </Field>
            <Field
              label={t("sourcing.monitor.threshold")}
              error={thresholdError ? t("sourcing.errors.number") : undefined}
            >
              <Input value={threshold} onChange={(event) => setThreshold(event.target.value)} inputMode="decimal" />
            </Field>
            <Field label={t("sourcing.drawer.searchTerms")} example={t("sourcing.monitor.commaHint")}>
              <Input value={searchTerms} onChange={(event) => setSearchTerms(event.target.value)} />
            </Field>
            <Field label={t("sourcing.drawer.excludeTerms")} example={t("sourcing.monitor.commaHint")}>
              <Input value={excludeTerms} onChange={(event) => setExcludeTerms(event.target.value)} />
            </Field>
            {error !== null ? (
              <p className="sourcing-error" role="alert">
                {sourcingErrorText(t, error)}
              </p>
            ) : null}
          </FormStack>
        </DialogBody>
      </Locked>
      <DialogFooter>
        <Button onClick={() => onOpenChange(false)} disabled={saving}>
          {t("common.cancel")}
        </Button>
        <Button variant="primary" loading={saving} disabled={saving} onClick={() => void save()}>
          {t("common.save")}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

function NegotiationDialog({
  open,
  onOpenChange,
  api,
  product,
  onSaved,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  api: SourcingClient;
  product: SourcingProduct;
  onSaved: () => void;
}) {
  const { t } = useTranslation();
  const styles = useMemo(() => product.styles, [product.styles]);
  const [rowId, setRowId] = useState("");
  const [floor, setFloor] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [rowMissing, setRowMissing] = useState(false);
  const [priceMissing, setPriceMissing] = useState(false);

  useEffect(() => {
    if (!open) return;
    setRowId("");
    setFloor("");
    setSaving(false);
    setError(null);
    setRowMissing(false);
    setPriceMissing(false);
  }, [open]);

  const options = styles.map((row) => ({
    value: row.id,
    label: `${row.supplierName} · ${row.styleName}`,
  }));

  const save = async () => {
    const row = styles.find((item) => item.id === rowId);
    const value = Number(floor);
    const badRow = !row;
    const badPrice = !floor.trim() || !Number.isFinite(value) || value < 0;
    setRowMissing(badRow);
    setPriceMissing(badPrice);
    if (badRow || !row || badPrice) return;
    setError(null);
    setSaving(true);
    try {
      await api.recordNegotiation(row.offerId, {
        productId: product.id,
        styleId: row.styleId,
        matchedSkuName: row.matchedSkuName,
        negotiatedFloor: value,
      });
      onSaved();
    } catch (caught) {
      setError(caught);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!saving) onOpenChange(next);
      }}
      title={t("sourcing.negotiate.title")}
      size="sm"
    >
      <Locked when={saving}>
        <DialogBody>
          <FormStack>
            {styles.length === 0 ? (
              <p className="sourcing-muted">{t("sourcing.negotiate.noStyles")}</p>
            ) : (
              <>
                <p className="sourcing-rule">{t("sourcing.negotiate.styleHint")}</p>
                <Field
                  label={t("sourcing.negotiate.style")}
                  error={rowMissing ? t("sourcing.negotiate.styleRequired") : undefined}
                >
                  <Select
                    value={rowId}
                    onValueChange={(value) => {
                      setRowId(value);
                      setRowMissing(false);
                    }}
                    placeholder={t("sourcing.negotiate.style")}
                    options={options}
                  />
                </Field>
                <Field
                  label={t("sourcing.negotiatedFloor")}
                  error={priceMissing ? t("sourcing.negotiate.priceRequired") : undefined}
                >
                  <Input value={floor} onChange={(event) => setFloor(event.target.value)} inputMode="decimal" />
                </Field>
              </>
            )}
            {error !== null ? (
              <p className="sourcing-error" role="alert">
                {sourcingErrorText(t, error)}
              </p>
            ) : null}
          </FormStack>
        </DialogBody>
      </Locked>
      <DialogFooter>
        <Button onClick={() => onOpenChange(false)} disabled={saving}>
          {t("common.cancel")}
        </Button>
        <Button variant="primary" loading={saving} disabled={saving || styles.length === 0} onClick={() => void save()}>
          {t("common.save")}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
