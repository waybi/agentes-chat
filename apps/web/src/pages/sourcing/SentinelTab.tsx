import {
  Button,
  Card,
  Chip,
  Dialog,
  DialogBody,
  DialogFooter,
  EmptyState,
  FactLine,
  Field,
  FormStack,
  GroupHeading,
  Icon,
  Input,
  Locked,
  Select,
  Textarea,
} from "@agenteschat/ui";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ErrorState, LoadingList } from "@/components/Loading";
import {
  offlineKindOf,
  offlineText,
  type SentinelTierRole,
  type SourcingAlert,
  type SourcingClient,
  type SourcingProduct,
  sourcingErrorText,
  useSourcingQuery,
} from "./api";

const priceFormat = (locale: string) =>
  new Intl.NumberFormat(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const formatPrice = (value: number | null, locale: string) =>
  value === null ? "—" : priceFormat(locale).format(value);
function formatWhen(value: string | null, locale: string): string {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat(locale, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }).format(
    date,
  );
}

/** Low-price sentinel: pending alert queue, monitor pool with quick scan, inspection runs and circuit alerts. */
export function SentinelTab({
  api,
  onPendingAlerts,
  onOpenProduct,
}: {
  api: SourcingClient;
  onPendingAlerts: (count: number) => void;
  onOpenProduct: (productId: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const [confirming, setConfirming] = useState<SourcingAlert | null>(null);
  const [dismissing, setDismissing] = useState<SourcingAlert | null>(null);
  const [scanningId, setScanningId] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [actionError, setActionError] = useState<unknown>(null);

  const query = useSourcingQuery(
    async (signal) => {
      const [sentinel, page] = await Promise.all([api.sentinel(signal), api.products({ pageSize: 100 }, signal)]);
      const productAlerts = page.products.flatMap((product) => product.alerts);
      const seen = new Set<string>();
      const alerts = [...sentinel.alerts, ...productAlerts]
        .filter((alert) => alert.status === "pending_verify" || alert.status === "pending")
        .filter((alert) => {
          if (seen.has(alert.id)) return false;
          seen.add(alert.id);
          return true;
        });
      const pool = sentinel.pool.length > 0 ? sentinel.pool : page.products.filter((p) => p.monitorTier !== "off");
      return { ...sentinel, alerts, pool };
    },
    [api],
  );

  const alertsCount = query.data?.alerts.length ?? 0;
  useEffect(() => {
    if (query.data) onPendingAlerts(alertsCount);
  }, [query.data, alertsCount, onPendingAlerts]);

  const offline = offlineKindOf(query.error);
  const alerts = query.data?.alerts ?? [];
  const pool = query.data?.pool ?? [];
  const runs = query.data?.runs ?? [];
  const circuits = query.data?.circuits ?? [];

  const quickScan = async (productId: string) => {
    setScanningId(productId);
    setActionError(null);
    setNote(t("sourcing.jobs.started"));
    try {
      const accepted = await api.deltaScan(productId);
      if (accepted.jobId) await api.waitJob(accepted.jobId);
      setNote(t("sourcing.jobs.done"));
      query.reload();
    } catch (caught) {
      setActionError(caught);
      setNote(null);
    } finally {
      setScanningId(null);
    }
  };

  return (
    <div className="sourcing-stack">
      {offline ? (
        <div className="sourcing-banner" role="status" aria-live="polite">
          <Icon name="alert" size={16} />
          <span className="sourcing-banner__text">{offlineText(t, offline)}</span>
          <Button size="sm" variant="ghost" icon="refresh" onClick={() => query.reload()}>
            {t("common.retry")}
          </Button>
        </div>
      ) : null}

      {query.loading && !query.data ? (
        <LoadingList count={4} />
      ) : query.error && !query.data && !offline ? (
        <ErrorState error={query.error} onRetry={() => query.reload()} />
      ) : query.data ? (
        <>
          {note ? (
            <p className="sourcing-note" role="status" aria-live="polite">
              {note}
            </p>
          ) : null}
          {actionError !== null ? (
            <p className="sourcing-error" role="alert">
              {sourcingErrorText(t, actionError)}
            </p>
          ) : null}

          <section className="sourcing-section">
            <GroupHeading level={2} title={t("sourcing.sentinel.pendingTitle")} count={alerts.length} />
            {alerts.length === 0 ? (
              <EmptyState size="panel" icon="shield" title={t("sourcing.sentinel.pendingEmpty")} />
            ) : (
              <div className="sourcing-alerts">
                {alerts.map((alert) => (
                  <Card padded key={alert.id} className="sourcing-alert">
                    <div className="sourcing-alert__text">
                      <span className="sourcing-alert__title">
                        {alert.productTitle ?? alert.noonSku ?? alert.styleName ?? "—"}
                      </span>
                      <span className="sourcing-alert__meta">
                        {[alert.noonSku, alert.styleName].filter(Boolean).join(" · ") || "—"}
                      </span>
                      <FactLine
                        facts={[
                          {
                            key: "discovered",
                            icon: "coin",
                            text: `${t("sourcing.sentinel.discovered")} ${formatPrice(alert.discoveredPrice, i18n.language)}`,
                            tone: "warn",
                          },
                          {
                            key: "floor",
                            icon: "chart",
                            text: `${t("sourcing.sentinel.floor")} ${formatPrice(alert.currentFloorPrice, i18n.language)}`,
                          },
                          {
                            key: "drop",
                            icon: "arrowDown",
                            text: (
                              <>
                                {t("sourcing.sentinel.drop")}{" "}
                                {t("sourcing.sentinel.dropValue", {
                                  amount: formatPrice(alert.dropAmount, i18n.language),
                                  percent: alert.dropPercent ?? "—",
                                })}
                              </>
                            ),
                          },
                          {
                            key: "at",
                            icon: "clock",
                            text: `${t("sourcing.sentinel.foundAt")} ${formatWhen(alert.createdAt, i18n.language)}`,
                          },
                        ]}
                      />
                    </div>
                    <div className="sourcing-alert__actions">
                      <Button size="sm" variant="primary" icon="check" onClick={() => setConfirming(alert)}>
                        {t("sourcing.sentinel.confirm")}
                      </Button>
                      <Button size="sm" icon="close" onClick={() => setDismissing(alert)}>
                        {t("sourcing.sentinel.dismiss")}
                      </Button>
                    </div>
                  </Card>
                ))}
              </div>
            )}
          </section>

          <section className="sourcing-section">
            <GroupHeading level={2} title={t("sourcing.sentinel.poolTitle")} count={pool.length} />
            {pool.length === 0 ? (
              <p className="sourcing-muted">{t("sourcing.sentinel.poolEmpty")}</p>
            ) : (
              <div className="sourcing-pool-list">
                {pool.map((product) => (
                  <PoolRow
                    key={product.id}
                    product={product}
                    locale={i18n.language}
                    scanning={scanningId === product.id}
                    disabled={scanningId !== null && scanningId !== product.id}
                    onOpen={() => onOpenProduct(product.id)}
                    onScan={() => void quickScan(product.id)}
                  />
                ))}
              </div>
            )}
          </section>

          <section className="sourcing-section">
            <GroupHeading level={2} title={t("sourcing.sentinel.runsTitle")} count={runs.length} />
            {runs.length === 0 ? (
              <p className="sourcing-muted">{t("sourcing.sentinel.runsEmpty")}</p>
            ) : (
              <div className="sourcing-runs">
                {runs.map((run) => (
                  <div key={run.id} className="sourcing-run">
                    <span className="sourcing-run__when">{formatWhen(run.startedAt, i18n.language)}</span>
                    <Chip
                      size="sm"
                      tone={run.circuitBroken ? "waiting" : "neutral"}
                      icon={run.circuitBroken ? "alert" : undefined}
                    >
                      {run.circuitBroken ? t("sourcing.sentinel.circuitBroken") : run.status}
                    </Chip>
                    <span className="sourcing-run__meta">
                      {t("sourcing.sentinel.scanned")} {run.scanned} · {t("sourcing.sentinel.alerts")} {run.alerts}
                    </span>
                    {run.message ? <span className="sourcing-run__message">{run.message}</span> : null}
                  </div>
                ))}
              </div>
            )}
          </section>

          <section className="sourcing-section">
            <GroupHeading level={2} title={t("sourcing.sentinel.circuitTitle")} count={circuits.length} />
            {circuits.length === 0 ? (
              <p className="sourcing-muted">{t("sourcing.sentinel.circuitNone")}</p>
            ) : (
              <div className="sourcing-circuits">
                {circuits.map((circuit) => (
                  <div key={circuit.id} className="sourcing-circuit">
                    <Chip size="sm" tone="waiting" icon="alert">
                      {t("sourcing.sentinel.circuitBroken")}
                    </Chip>
                    <span className="sourcing-circuit__text">{circuit.message ?? circuit.status ?? "—"}</span>
                    <span className="sourcing-muted">{formatWhen(circuit.at, i18n.language)}</span>
                  </div>
                ))}
              </div>
            )}
          </section>
        </>
      ) : null}

      <ConfirmAlertDialog
        alert={confirming}
        onOpenChange={(open) => {
          if (!open) setConfirming(null);
        }}
        api={api}
        onSaved={() => {
          setConfirming(null);
          setNote(t("sourcing.saved"));
          query.reload();
        }}
      />
      <DismissAlertDialog
        alert={dismissing}
        onOpenChange={(open) => {
          if (!open) setDismissing(null);
        }}
        api={api}
        onSaved={() => {
          setDismissing(null);
          setNote(t("sourcing.saved"));
          query.reload();
        }}
      />
    </div>
  );
}

function PoolRow({
  product,
  locale,
  scanning,
  disabled,
  onOpen,
  onScan,
}: {
  product: SourcingProduct;
  locale: string;
  scanning: boolean;
  disabled: boolean;
  onOpen: () => void;
  onScan: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="sourcing-pool-row">
      <span className="sourcing-pool-row__text">
        <Button variant="link" size="sm" onClick={onOpen}>
          {product.title}
        </Button>
        <span className="sourcing-pool-row__meta">
          {product.noonSku} · {formatPrice(product.publicFloorPrice, locale)}
        </span>
      </span>
      <Chip size="sm">{t(`sourcing.tier.${product.monitorTier}`)}</Chip>
      <Button size="sm" icon="refresh" loading={scanning} disabled={disabled || scanning} onClick={onScan}>
        {t("sourcing.sentinel.quickScan")}
      </Button>
    </div>
  );
}

function ConfirmAlertDialog({
  alert,
  onOpenChange,
  api,
  onSaved,
}: {
  alert: SourcingAlert | null;
  onOpenChange: (open: boolean) => void;
  api: SourcingClient;
  onSaved: () => void;
}) {
  const { t } = useTranslation();
  const [styleName, setStyleName] = useState("");
  const [tierRole, setTierRole] = useState<SentinelTierRole>("primary");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [nameMissing, setNameMissing] = useState(false);
  const [tierMissing, setTierMissing] = useState(false);

  useEffect(() => {
    if (!alert) return;
    setStyleName("");
    setTierRole("primary");
    setSaving(false);
    setError(null);
    setNameMissing(false);
    setTierMissing(false);
  }, [alert]);

  const save = async () => {
    if (!alert) return;
    const missingName = !styleName.trim();
    const missingTier = !tierRole;
    setNameMissing(missingName);
    setTierMissing(missingTier);
    if (missingName || missingTier) return;
    setError(null);
    setSaving(true);
    try {
      await api.resolveAlert(alert.id, {
        action: "confirm",
        matchedSkuName: styleName.trim(),
        tierRole,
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
      open={alert !== null}
      onOpenChange={(next) => {
        if (!saving) onOpenChange(next);
      }}
      title={t("sourcing.sentinel.confirmTitle")}
      description={t("sourcing.sentinel.confirmDesc")}
      size="sm"
    >
      <Locked when={saving}>
        <DialogBody>
          <FormStack>
            <Field
              label={t("sourcing.sentinel.styleName")}
              error={nameMissing ? t("sourcing.sentinel.styleNameRequired") : undefined}
            >
              <Input
                value={styleName}
                onChange={(event) => setStyleName(event.target.value)}
                placeholder={alert?.styleName ?? undefined}
              />
            </Field>
            <Field
              label={t("sourcing.sentinel.tierRole")}
              error={tierMissing ? t("sourcing.sentinel.tierRoleRequired") : undefined}
            >
              <Select<SentinelTierRole>
                value={tierRole}
                onValueChange={(value) => {
                  setTierRole(value);
                  setTierMissing(false);
                }}
                options={[
                  { value: "primary", label: t("sourcing.sentinel.tier.primary") },
                  { value: "watch", label: t("sourcing.tier.watch") },
                  { value: "pending", label: t("sourcing.sentinel.tier.pending") },
                ]}
              />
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
        <Button variant="primary" icon="check" loading={saving} disabled={saving} onClick={() => void save()}>
          {t("sourcing.sentinel.confirm")}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

function DismissAlertDialog({
  alert,
  onOpenChange,
  api,
  onSaved,
}: {
  alert: SourcingAlert | null;
  onOpenChange: (open: boolean) => void;
  api: SourcingClient;
  onSaved: () => void;
}) {
  const { t } = useTranslation();
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [missing, setMissing] = useState(false);

  useEffect(() => {
    if (!alert) return;
    setReason("");
    setSaving(false);
    setError(null);
    setMissing(false);
  }, [alert]);

  const save = async () => {
    if (!alert) return;
    if (!reason.trim()) {
      setMissing(true);
      return;
    }
    setMissing(false);
    setError(null);
    setSaving(true);
    try {
      await api.resolveAlert(alert.id, { action: "dismiss", reason: reason.trim() });
      onSaved();
    } catch (caught) {
      setError(caught);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      open={alert !== null}
      onOpenChange={(next) => {
        if (!saving) onOpenChange(next);
      }}
      title={t("sourcing.sentinel.dismiss")}
      size="sm"
    >
      <Locked when={saving}>
        <DialogBody>
          <FormStack>
            <Field
              label={t("sourcing.sentinel.dismissReason")}
              error={missing ? t("sourcing.sentinel.dismissReasonRequired") : undefined}
            >
              <Textarea rows={3} value={reason} onChange={(event) => setReason(event.target.value)} />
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
          {t("sourcing.sentinel.dismiss")}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
