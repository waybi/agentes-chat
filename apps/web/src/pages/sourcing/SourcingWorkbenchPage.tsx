import {
  Button,
  Card,
  Chip,
  Dialog,
  DialogBody,
  DialogFooter,
  EmptyState,
  Field,
  FormStack,
  Icon,
  Input,
  Locked,
  PageHeader,
  SearchField,
  Select,
  TabPanel,
  Tabs,
  Toolbar,
} from "@agenteschat/ui";
import { useCallback, useEffect, useId, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useFilePicker } from "@/components/artifacts/Upload";
import { ErrorState, LoadingList } from "@/components/Loading";
import { useOrg } from "@/components/org-context";
import { usePageTitle } from "@/lib/page-title";
import { useToast } from "@/lib/toast";
import {
  type CheckDuplicateResult,
  compressImageToBase64,
  type OfflineKind,
  offlineKindOf,
  offlineText,
  SourcingClient,
  type SourcingProduct,
  sourcingErrorText,
  useSourcingQuery,
  type VerifyFilter,
  type VisualMatchInfo,
} from "./api";
import { ProductDetailDrawer } from "./ProductDetailDrawer";
import { RadarTab } from "./RadarTab";
import { SentinelTab } from "./SentinelTab";
import { SuppliersTab } from "./SuppliersTab";
import { VisualMatchModal } from "./VisualMatchModal";
import "./sourcing.css";

type TabKey = "workbench" | "suppliers" | "sentinel" | "radar";
const PAGE_SIZE = 10;

const priceFormat = (locale: string) =>
  new Intl.NumberFormat(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const formatPrice = (value: number | null, locale: string) =>
  value === null ? "—" : priceFormat(locale).format(value);

/** The workbench module: KPI strip, four tabs and the product drawer / visual match modal around them. */
export function SourcingWorkbenchPage() {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const toast = useToast();
  const api = useMemo(() => new SourcingClient(org.id), [org.id]);
  usePageTitle([t("sourcing.title")]);

  const [tab, setTab] = useState<TabKey>("workbench");
  const [search, setSearch] = useState("");
  const [appliedSearch, setAppliedSearch] = useState("");
  const [verifyFilter, setVerifyFilter] = useState<VerifyFilter>("all");
  const [page, setPage] = useState(1);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [checkOpen, setCheckOpen] = useState(false);
  const [pendingAlerts, setPendingAlerts] = useState(0);
  const [visualFlow, setVisualFlow] = useState<{
    info: VisualMatchInfo;
    onReused: () => void;
    forceSearch: () => Promise<void>;
  } | null>(null);

  useEffect(() => {
    const timer = setTimeout(() => {
      setAppliedSearch(search.trim());
      setPage(1);
    }, 250);
    return () => clearTimeout(timer);
  }, [search]);

  const config = useSourcingQuery((signal) => api.config(signal), [api]);
  const listEnabled = config.data?.configured === true;
  const products = useSourcingQuery(
    (signal) =>
      api.products(
        {
          q: appliedSearch || undefined,
          verify: verifyFilter === "all" ? undefined : verifyFilter,
          page,
          pageSize: PAGE_SIZE,
        },
        signal,
      ),
    [api, appliedSearch, verifyFilter, page],
    listEnabled,
  );

  const configOffline = offlineKindOf(config.error);
  const listOffline = offlineKindOf(products.error);
  const bannerKind: OfflineKind | null =
    configOffline ?? (config.data?.configured === false ? "notConfigured" : null) ?? listOffline;
  const productsList = products.data?.products ?? [];
  const total = products.data?.total ?? 0;
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const verifiedCount = productsList.filter((product) => product.verified).length;
  const monitoredCount = productsList.filter((product) => product.monitorTier === "core").length;
  const productAlerts = productsList.reduce(
    (sum, product) => sum + product.alerts.filter((alert) => alert.status === "pending_verify").length,
    0,
  );
  const alertsCount = Math.max(pendingAlerts, productAlerts);

  const retry = () => {
    if (!config.data || config.error) config.reload();
    if (config.data?.configured === true) products.reload();
  };

  const handlePendingAlerts = useCallback((count: number) => setPendingAlerts(count), []);

  const openVisualFromCheck = (info: VisualMatchInfo) => {
    setVisualFlow({
      info,
      onReused: () => {
        toast.show(t("sourcing.visual.reused"), "info");
      },
      forceSearch: async () => {
        toast.show(t("sourcing.visual.rejected"), "info");
        products.reload();
      },
    });
  };

  const openVisualFromTab = (info: VisualMatchInfo) => {
    setVisualFlow({
      info,
      onReused: () => {
        toast.show(t("sourcing.visual.reused"), "info");
        products.reload();
      },
      forceSearch: async () => {
        toast.show(t("sourcing.visual.rejected"), "info");
        products.reload();
      },
    });
  };

  return (
    <div className="page page--list sourcing-page">
      <PageHeader
        title={t("sourcing.title")}
        actions={
          <>
            {config.data?.configured && config.data.legacyUiUrl ? (
              <Button asChild size="sm">
                <a href={config.data.legacyUiUrl} target="_blank" rel="noreferrer">
                  <Icon name="external" size={16} />
                  {t("sourcing.actions.legacyUi")}
                </a>
              </Button>
            ) : null}
            <Button variant="primary" icon="plus" onClick={() => setCheckOpen(true)}>
              {t("sourcing.newCheck")}
            </Button>
          </>
        }
      />

      {bannerKind ? (
        <div className="sourcing-banner" role="status" aria-live="polite">
          <Icon name="alert" size={16} />
          <span className="sourcing-banner__text">{offlineText(t, bannerKind)}</span>
          {bannerKind !== "notConfigured" ? (
            <Button size="sm" variant="ghost" icon="refresh" onClick={retry}>
              {t("common.retry")}
            </Button>
          ) : null}
        </div>
      ) : null}

      <div className="sourcing-kpis">
        <Card padded className="sourcing-kpi">
          <span className="sourcing-kpi__value">{total}</span>
          <span className="sourcing-kpi__label">{t("sourcing.kpi.products")}</span>
        </Card>
        <Card padded className="sourcing-kpi">
          <span className="sourcing-kpi__value">{verifiedCount}</span>
          <span className="sourcing-kpi__label">{t("sourcing.kpi.verified")}</span>
        </Card>
        <Card padded className="sourcing-kpi">
          <span className="sourcing-kpi__value">{monitoredCount}</span>
          <span className="sourcing-kpi__label">{t("sourcing.kpi.monitored")}</span>
        </Card>
        <Card padded className="sourcing-kpi" data-tone={alertsCount > 0 ? "waiting" : undefined}>
          <span className="sourcing-kpi__value">{alertsCount}</span>
          <span className="sourcing-kpi__label">{t("sourcing.kpi.alerts")}</span>
        </Card>
      </div>

      <Tabs
        value={tab}
        onValueChange={(value) => setTab(value as TabKey)}
        label={t("sourcing.title")}
        items={[
          { value: "workbench", label: t("sourcing.tabs.workbench") },
          { value: "suppliers", label: t("sourcing.tabs.suppliers") },
          { value: "sentinel", label: t("sourcing.tabs.sentinel") },
          { value: "radar", label: t("sourcing.tabs.radar") },
        ]}
      >
        <TabPanel value="workbench">
          <div className="sourcing-stack">
            <Toolbar
              label={t("sourcing.columns.verify")}
              search={
                <SearchField
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                  placeholder={t("sourcing.workbench.searchPlaceholder")}
                  aria-label={t("sourcing.workbench.searchPlaceholder")}
                  onClear={() => setSearch("")}
                  clearLabel={t("common.close")}
                />
              }
              actions={
                <Button size="sm" variant="ghost" icon="refresh" onClick={() => products.reload()}>
                  {t("sourcing.actions.refresh")}
                </Button>
              }
            >
              <Select<VerifyFilter>
                value={verifyFilter}
                onValueChange={(value) => {
                  setVerifyFilter(value);
                  setPage(1);
                }}
                size="sm"
                aria-label={t("sourcing.columns.verify")}
                options={[
                  { value: "all", label: t("sourcing.workbench.filterAll") },
                  { value: "verified", label: t("sourcing.verify.verified") },
                  { value: "pending", label: t("sourcing.verify.pending") },
                ]}
              />
            </Toolbar>

            {config.loading && !config.data ? (
              <LoadingList count={6} />
            ) : configOffline || (config.data?.configured === false && !products.error) ? null : config.error &&
              !configOffline ? (
              <ErrorState error={config.error} onRetry={() => config.reload()} />
            ) : products.loading && !products.data && !listOffline ? (
              <LoadingList count={6} />
            ) : products.error && !products.data && !listOffline ? (
              <ErrorState error={products.error} onRetry={() => products.reload()} />
            ) : products.data && productsList.length === 0 && !bannerKind ? (
              <EmptyState
                size="page"
                icon="layers"
                title={t("sourcing.workbench.emptyTitle")}
                actions={
                  <Button variant="primary" icon="plus" onClick={() => setCheckOpen(true)}>
                    {t("sourcing.newCheck")}
                  </Button>
                }
              >
                {t("sourcing.workbench.emptyBody")}
              </EmptyState>
            ) : productsList.length > 0 ? (
              <>
                <div className="sourcing-table-wrap">
                  <table className="sourcing-table">
                    <thead>
                      <tr>
                        <th scope="col">{t("sourcing.columns.product")}</th>
                        <th scope="col" className="sourcing-num">
                          {t("sourcing.columns.anchor")}
                        </th>
                        <th scope="col" className="sourcing-num">
                          {t("sourcing.columns.publicFloor")}
                        </th>
                        <th scope="col" className="sourcing-num">
                          {t("sourcing.negotiatedFloor")}
                        </th>
                        <th scope="col">{t("sourcing.columns.verify")}</th>
                        <th scope="col">{t("sourcing.columns.monitor")}</th>
                        <th scope="col" className="sourcing-num">
                          {t("sourcing.columns.lastChecked")}
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {productsList.map((product) => (
                        <WorkbenchRow
                          key={product.id}
                          product={product}
                          locale={i18n.language}
                          onOpen={() => setSelectedId(product.id)}
                        />
                      ))}
                    </tbody>
                  </table>
                </div>
                <div className="sourcing-pager">
                  <span className="sourcing-pager__info" aria-live="polite">
                    {t("sourcing.pager.info", { page: Math.min(page, pages), pages })} ·{" "}
                    {t("sourcing.pager.total", { total })}
                  </span>
                  <div className="sourcing-pager__actions">
                    <Button
                      size="sm"
                      icon="chevronLeft"
                      disabled={page <= 1}
                      onClick={() => setPage((current) => Math.max(1, current - 1))}
                    >
                      {t("sourcing.pager.prev")}
                    </Button>
                    <Button
                      size="sm"
                      icon="chevronRight"
                      disabled={page >= pages}
                      onClick={() => setPage((current) => Math.min(pages, current + 1))}
                    >
                      {t("sourcing.pager.next")}
                    </Button>
                  </div>
                </div>
              </>
            ) : null}
          </div>
        </TabPanel>
        <TabPanel value="suppliers">
          <SuppliersTab api={api} />
        </TabPanel>
        <TabPanel value="sentinel">
          <SentinelTab
            api={api}
            onPendingAlerts={handlePendingAlerts}
            onOpenProduct={(productId) => setSelectedId(productId)}
          />
        </TabPanel>
        <TabPanel value="radar">
          <RadarTab
            api={api}
            onOpenProduct={(productId) => setSelectedId(productId)}
            onOpenVisualMatch={openVisualFromTab}
          />
        </TabPanel>
      </Tabs>

      <NewCheckDialog
        open={checkOpen}
        onOpenChange={setCheckOpen}
        api={api}
        onMatched={(productId) => {
          setCheckOpen(false);
          setSelectedId(productId);
        }}
        onVisualMatch={(info) => {
          setCheckOpen(false);
          openVisualFromCheck(info);
        }}
      />

      {selectedId ? (
        <ProductDetailDrawer
          key={selectedId}
          api={api}
          productId={selectedId}
          onClose={() => setSelectedId(null)}
          onChanged={() => products.reload()}
          onOpenVisualMatch={(info, actions) =>
            setVisualFlow({ info, onReused: actions.onReused, forceSearch: actions.forceSearch })
          }
        />
      ) : null}

      <VisualMatchModal
        api={api}
        match={visualFlow?.info ?? null}
        onOpenChange={(open) => {
          if (!open) setVisualFlow(null);
        }}
        onReused={() => {
          visualFlow?.onReused();
          setVisualFlow(null);
        }}
        onForceSearch={async () => {
          if (visualFlow) await visualFlow.forceSearch();
        }}
      />
    </div>
  );
}

function WorkbenchRow({ product, locale, onOpen }: { product: SourcingProduct; locale: string; onOpen: () => void }) {
  const { t } = useTranslation();
  return (
    <tr>
      <td className="sourcing-table__product">
        <Button variant="bare" className="sourcing-product" onClick={onOpen}>
          {product.imageUrl ? (
            <img
              className="sourcing-thumb"
              src={product.imageUrl}
              alt={t("sourcing.workbench.thumbAlt", { title: product.title })}
              loading="lazy"
            />
          ) : (
            <span className="sourcing-thumb sourcing-thumb--empty">
              <Icon name="image" size={18} />
            </span>
          )}
          <span className="sourcing-product__text">
            <span className="sourcing-product__sku">{product.noonSku}</span>
            <span className="sourcing-product__title">{product.title}</span>
          </span>
        </Button>
      </td>
      <td className="sourcing-num">{formatPrice(product.anchorPrice, locale)}</td>
      <td className="sourcing-num">{formatPrice(product.publicFloorPrice, locale)}</td>
      <td className="sourcing-num sourcing-num--strong">{formatPrice(product.negotiatedFloorPrice, locale)}</td>
      <td>
        {product.verified ? (
          <Chip size="sm" tone="done" icon="check">
            {t("sourcing.verify.verified")}
          </Chip>
        ) : (
          <Chip size="sm" tone="waiting" icon="clock">
            {t("sourcing.verify.pending")}
          </Chip>
        )}
      </td>
      <td>
        <Chip size="sm">{t(`sourcing.tier.${product.monitorTier}`)}</Chip>
      </td>
      <td className="sourcing-num sourcing-muted">{formatChecked(product.lastCheckedAt, locale)}</td>
    </tr>
  );
}

function formatChecked(value: string | null, locale: string): string {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat(locale, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

function NewCheckDialog({
  open,
  onOpenChange,
  api,
  onMatched,
  onVisualMatch,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  api: SourcingClient;
  onMatched: (productId: string) => void;
  onVisualMatch: (info: VisualMatchInfo) => void;
}) {
  const { t } = useTranslation();
  const fieldId = useId();
  const [sku, setSku] = useState("");
  const [title, setTitle] = useState("");
  const [price, setPrice] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [skuMissing, setSkuMissing] = useState(false);
  const [noMatch, setNoMatch] = useState(false);
  const picker = useFilePicker({
    label: t("sourcing.check.image"),
    accept: "image/*",
    onFiles: (files) => {
      const picked = files[0];
      if (picked) setFile(picked);
    },
  });

  useEffect(() => {
    if (!open) return;
    setSku("");
    setTitle("");
    setPrice("");
    setFile(null);
    setBusy(false);
    setError(null);
    setSkuMissing(false);
    setNoMatch(false);
  }, [open]);

  const submit = async () => {
    if (!sku.trim()) {
      setSkuMissing(true);
      return;
    }
    setSkuMissing(false);
    setNoMatch(false);
    setError(null);
    setBusy(true);
    try {
      let imageBase64: string | undefined;
      let imageMimeType: string | undefined;
      if (file) {
        const compressed = await compressImageToBase64(file);
        imageBase64 = compressed.imageBase64;
        imageMimeType = compressed.imageMimeType;
      }
      const parsedPrice = Number(price);
      const result: CheckDuplicateResult = await api.checkDuplicate({
        noonSku: sku.trim(),
        title: title.trim() || undefined,
        price: price.trim() && Number.isFinite(parsedPrice) ? parsedPrice : undefined,
        imageBase64,
        imageMimeType,
      });
      if (result.visual) {
        onVisualMatch(result.visual);
        return;
      }
      if (result.matched && result.productId) {
        onMatched(result.productId);
        return;
      }
      setNoMatch(true);
    } catch (caught) {
      setError(caught);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!busy) onOpenChange(next);
      }}
      title={t("sourcing.newCheck")}
      description={t("sourcing.check.desc")}
      size="md"
    >
      <Locked when={busy}>
        <DialogBody>
          <FormStack>
            <Field
              label={t("sourcing.check.sku")}
              id={`${fieldId}-sku`}
              error={skuMissing ? t("sourcing.check.skuRequired") : undefined}
            >
              <Input
                value={sku}
                onChange={(event) => setSku(event.target.value)}
                placeholder={t("sourcing.check.skuPlaceholder")}
              />
            </Field>
            <Field label={t("sourcing.check.titleField")} id={`${fieldId}-title`}>
              <Input value={title} onChange={(event) => setTitle(event.target.value)} />
            </Field>
            <Field label={t("sourcing.check.price")} id={`${fieldId}-price`}>
              <Input value={price} onChange={(event) => setPrice(event.target.value)} inputMode="decimal" />
            </Field>
            <Field label={t("sourcing.check.image")} id={`${fieldId}-image`} example={file ? file.name : undefined}>
              <span className="sourcing-file-pick">
                <Button type="button" size="sm" icon="upload" onClick={picker.open}>
                  {t("sourcing.check.chooseImage")}
                </Button>
                {picker.input}
              </span>
            </Field>
            {noMatch ? (
              <p className="sourcing-note" role="status">
                {t("sourcing.check.noMatch")}
              </p>
            ) : null}
            {error !== null ? (
              <p className="sourcing-error" role="alert">
                {sourcingErrorText(t, error)}
              </p>
            ) : null}
          </FormStack>
        </DialogBody>
      </Locked>
      <DialogFooter>
        <Button onClick={() => onOpenChange(false)} disabled={busy}>
          {t("common.cancel")}
        </Button>
        <Button variant="primary" icon="search" loading={busy} disabled={busy} onClick={() => void submit()}>
          {t("sourcing.check.submit")}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
