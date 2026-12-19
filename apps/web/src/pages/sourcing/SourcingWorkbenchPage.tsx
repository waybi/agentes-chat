import {
  Button,
  Card,
  Checkbox,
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
  type MonitorFilter,
  type MonitorTier,
  type OfflineKind,
  offlineKindOf,
  offlineText,
  type ProductSortKey,
  type RichnessFilter,
  ROUGH_MARGIN_DISCLAIMER,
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
type PageSizeOption = "25" | "50" | "100";

const priceFormat = (locale: string) =>
  new Intl.NumberFormat(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const formatCurrency = (value: number | null, prefix: string, locale: string) =>
  value === null ? "—" : `${prefix} ${priceFormat(locale).format(value)}`;

/** The workbench module: full-catalog KPI strip, four tabs, inline tier & bulk controls, and product drawer. */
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
  const [monitorFilter, setMonitorFilter] = useState<MonitorFilter>("all");
  const [richnessFilter, setRichnessFilter] = useState<RichnessFilter>("all");
  const [sortBy, setSortBy] = useState<ProductSortKey>("default");
  const [pageSize, setPageSize] = useState<PageSizeOption>("25");
  const [page, setPage] = useState(1);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [updatingTierId, setUpdatingTierId] = useState<string | null>(null);
  const [bulkBusy, setBulkBusy] = useState(false);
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

  const numericPageSize = Number(pageSize);
  const config = useSourcingQuery((signal) => api.config(signal), [api]);
  const listEnabled = config.data?.configured === true;
  const products = useSourcingQuery(
    (signal) =>
      api.products(
        {
          q: appliedSearch || undefined,
          verify: verifyFilter === "all" ? undefined : verifyFilter,
          monitor: monitorFilter === "all" ? undefined : monitorFilter,
          richness: richnessFilter,
          sort: sortBy,
          page,
          pageSize: numericPageSize,
        },
        signal,
      ),
    [api, appliedSearch, verifyFilter, monitorFilter, richnessFilter, sortBy, page, numericPageSize],
    listEnabled,
  );

  const configOffline = offlineKindOf(config.error);
  const listOffline = offlineKindOf(products.error);
  const bannerKind: OfflineKind | null =
    configOffline ?? (config.data?.configured === false ? "notConfigured" : null) ?? listOffline;
  const productsList = products.data?.products ?? [];
  const total = products.data?.total ?? 0;
  const stats = products.data?.stats;
  const pages = Math.max(1, Math.ceil(total / numericPageSize));

  const catalogTotal = stats?.total ?? total;
  const verifiedCount = stats?.verified ?? productsList.filter((product) => product.verified).length;
  const monitoredActiveCount = stats?.monitoredActive ?? productsList.filter((product) => product.monitorTier !== "off").length;
  const monitoredCoreCount = stats?.monitoredCore ?? productsList.filter((product) => product.monitorTier === "core").length;
  const richDataCount = stats?.richData ?? 0;
  const alertsCount = Math.max(pendingAlerts, stats?.pendingAlerts ?? 0);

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

  const handleInlineTierChange = async (product: SourcingProduct, nextTier: MonitorTier) => {
    if (nextTier === product.monitorTier) return;
    setUpdatingTierId(product.id);
    try {
      await api.updateMonitor(product.id, {
        tier: nextTier,
        threshold: product.monitorThreshold,
        searchTerms: product.searchTerms,
        excludeTerms: product.excludeTerms,
      });
      toast.show(`已将 ${product.noonSku} 监控档位调整为「${t(`sourcing.tier.${nextTier}`)}」`, "info");
      products.reload();
    } catch (caught) {
      toast.show(sourcingErrorText(t, caught), "error");
    } finally {
      setUpdatingTierId(null);
    }
  };

  const handleBulkTier = async (nextTier: MonitorTier) => {
    if (selectedIds.size === 0) return;
    const targets = productsList.filter((p) => selectedIds.has(p.id));
    if (targets.length === 0) return;
    setBulkBusy(true);
    let okCount = 0;
    try {
      for (const product of targets) {
        await api.updateMonitor(product.id, {
          tier: nextTier,
          threshold: product.monitorThreshold,
          searchTerms: product.searchTerms,
          excludeTerms: product.excludeTerms,
        });
        okCount++;
      }
      toast.show(`已批量将 ${okCount} 个品种设为「${t(`sourcing.tier.${nextTier}`)}」`, "info");
      setSelectedIds(new Set());
      products.reload();
    } catch (caught) {
      toast.show(sourcingErrorText(t, caught), "error");
    } finally {
      setBulkBusy(false);
    }
  };

  const allOnPageSelected = productsList.length > 0 && productsList.every((p) => selectedIds.has(p.id));
  const toggleSelectAllPage = (checked: boolean) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      for (const p of productsList) {
        if (checked) next.add(p.id);
        else next.delete(p.id);
      }
      return next;
    });
  };

  const toggleSelectOne = (productId: string, checked: boolean) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (checked) next.add(productId);
      else next.delete(productId);
      return next;
    });
  };

  const resetAllFilters = () => {
    setTab("workbench");
    setVerifyFilter("all");
    setMonitorFilter("all");
    setRichnessFilter("all");
    setSortBy("default");
    setPage(1);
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
        <button
          type="button"
          className="sourcing-kpi-btn"
          data-active={tab === "workbench" && verifyFilter === "all" && monitorFilter === "all" ? "true" : undefined}
          onClick={resetAllFilters}
        >
          <Card padded className="sourcing-kpi">
            <span className="sourcing-kpi__value">{catalogTotal}</span>
            <span className="sourcing-kpi__label">{t("sourcing.kpi.products")}</span>
            <span className="sourcing-kpi__sub">含 {richDataCount} 个有图/有价</span>
          </Card>
        </button>

        <button
          type="button"
          className="sourcing-kpi-btn"
          data-active={tab === "workbench" && verifyFilter === "verified" ? "true" : undefined}
          onClick={() => {
            setTab("workbench");
            setVerifyFilter((prev) => (prev === "verified" ? "all" : "verified"));
            setMonitorFilter("all");
            setPage(1);
          }}
        >
          <Card padded className="sourcing-kpi" data-tone="done">
            <span className="sourcing-kpi__value">{verifiedCount}</span>
            <span className="sourcing-kpi__label">{t("sourcing.kpi.verified")}</span>
            <span className="sourcing-kpi__sub">点击只看已核真</span>
          </Card>
        </button>

        <button
          type="button"
          className="sourcing-kpi-btn"
          data-active={tab === "workbench" && monitorFilter !== "all" && monitorFilter !== "off" ? "true" : undefined}
          onClick={() => {
            setTab("workbench");
            const preferred: MonitorFilter = monitoredCoreCount > 0 ? "core" : "watch";
            setMonitorFilter((prev) => (prev === preferred ? "all" : preferred));
            setVerifyFilter("all");
            setPage(1);
          }}
        >
          <Card padded className="sourcing-kpi">
            <span className="sourcing-kpi__value">{monitoredActiveCount}</span>
            <span className="sourcing-kpi__label">监控池品种</span>
            <span className="sourcing-kpi__sub">
              核心 {monitoredCoreCount} · 关注 {Math.max(0, monitoredActiveCount - monitoredCoreCount)}
            </span>
          </Card>
        </button>

        <button
          type="button"
          className="sourcing-kpi-btn"
          data-active={tab === "sentinel" ? "true" : undefined}
          onClick={() => setTab("sentinel")}
        >
          <Card padded className="sourcing-kpi" data-tone={alertsCount > 0 ? "waiting" : undefined}>
            <span className="sourcing-kpi__value">{alertsCount}</span>
            <span className="sourcing-kpi__label">{t("sourcing.kpi.alerts")}</span>
            <span className="sourcing-kpi__sub">点击查看低价哨兵</span>
          </Card>
        </button>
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
              <Select<MonitorFilter>
                value={monitorFilter}
                onValueChange={(value) => {
                  setMonitorFilter(value);
                  setPage(1);
                }}
                size="sm"
                aria-label={t("sourcing.columns.monitor")}
                options={[
                  { value: "all", label: "全部监控档位" },
                  { value: "core", label: t("sourcing.tier.core") },
                  { value: "watch", label: t("sourcing.tier.watch") },
                  { value: "off", label: t("sourcing.tier.off") },
                ]}
              />
              <Select<RichnessFilter>
                value={richnessFilter}
                onValueChange={(value) => {
                  setRichnessFilter(value);
                  setPage(1);
                }}
                size="sm"
                aria-label="数据完整度"
                options={[
                  { value: "all", label: "全部数据" },
                  { value: "rich", label: "仅看有图/有价" },
                ]}
              />
              <Select<ProductSortKey>
                value={sortBy}
                onValueChange={(value) => {
                  setSortBy(value);
                  setPage(1);
                }}
                size="sm"
                aria-label="排序方式"
                options={[
                  { value: "default", label: "默认：已核真与有图优先" },
                  { value: "margin_desc", label: "预估净利率：高 → 低" },
                  { value: "floor_asc", label: "实谈底价：低 → 高" },
                  { value: "checked_desc", label: "最近核价时间" },
                ]}
              />
            </Toolbar>

            {selectedIds.size > 0 ? (
              <div className="sourcing-bulk-bar" role="region" aria-label="批量操作">
                <span className="sourcing-bulk-bar__count">已选 {selectedIds.size} 个品种</span>
                <div className="sourcing-bulk-bar__actions">
                  <Button size="sm" disabled={bulkBusy} onClick={() => void handleBulkTier("core")}>
                    批量设为{t("sourcing.tier.core")}
                  </Button>
                  <Button size="sm" disabled={bulkBusy} onClick={() => void handleBulkTier("watch")}>
                    批量设为{t("sourcing.tier.watch")}
                  </Button>
                  <Button size="sm" disabled={bulkBusy} onClick={() => void handleBulkTier("off")}>
                    批量关闭监控
                  </Button>
                  <Button size="sm" variant="ghost" disabled={bulkBusy} onClick={() => setSelectedIds(new Set())}>
                    取消选择
                  </Button>
                </div>
              </div>
            ) : null}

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
                  verifyFilter !== "all" || monitorFilter !== "all" || richnessFilter !== "all" || appliedSearch ? (
                    <Button onClick={resetAllFilters}>清空筛选条件</Button>
                  ) : (
                    <Button variant="primary" icon="plus" onClick={() => setCheckOpen(true)}>
                      {t("sourcing.newCheck")}
                    </Button>
                  )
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
                        <th scope="col" className="sourcing-col-check">
                          <Checkbox
                            checked={allOnPageSelected}
                            onCheckedChange={(checked) => toggleSelectAllPage(checked)}
                            aria-label="全选当前页"
                          />
                        </th>
                        <th scope="col">{t("sourcing.columns.product")}</th>
                        <th scope="col" className="sourcing-num">
                          锚定售价 (SAR)
                        </th>
                        <th scope="col" className="sourcing-num">
                          公开地板价 (¥)
                        </th>
                        <th scope="col" className="sourcing-num">
                          实谈底价 (¥)
                        </th>
                        <th scope="col" className="sourcing-num" title={ROUGH_MARGIN_DISCLAIMER}>
                          <span className="sourcing-th-tip">
                            预估净利率(粗算)
                            <span className="sourcing-th-tip__badge" aria-label={ROUGH_MARGIN_DISCLAIMER}>
                              ?
                            </span>
                          </span>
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
                          selected={selectedIds.has(product.id)}
                          tierBusy={updatingTierId === product.id}
                          onSelect={(checked) => toggleSelectOne(product.id, checked)}
                          onTierChange={(nextTier) => void handleInlineTierChange(product, nextTier)}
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
                    <Select<PageSizeOption>
                      value={pageSize}
                      onValueChange={(value) => {
                        setPageSize(value);
                        setPage(1);
                      }}
                      size="sm"
                      aria-label="每页显示条数"
                      options={[
                        { value: "25", label: "25 条/页" },
                        { value: "50", label: "50 条/页" },
                        { value: "100", label: "100 条/页" },
                      ]}
                    />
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
          <SuppliersTab api={api} onOpenProduct={(productId) => setSelectedId(productId)} />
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

function WorkbenchRow({
  product,
  locale,
  selected,
  tierBusy,
  onSelect,
  onTierChange,
  onOpen,
}: {
  product: SourcingProduct;
  locale: string;
  selected: boolean;
  tierBusy: boolean;
  onSelect: (checked: boolean) => void;
  onTierChange: (tier: MonitorTier) => void;
  onOpen: () => void;
}) {
  const { t } = useTranslation();
  const profit = product.roughProfit;
  const marginTone =
    profit === null ? undefined : profit.netMarginPct >= 25 ? "good" : profit.netMarginPct >= 12 ? "mid" : "low";

  return (
    <tr data-selected={selected ? "true" : undefined}>
      <td className="sourcing-col-check">
        <Checkbox checked={selected} onCheckedChange={onSelect} aria-label={`选择 ${product.noonSku}`} />
      </td>
      <td className="sourcing-table__product">
        <div className="sourcing-product-cell">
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
              <span className="sourcing-product__meta-line">
                <span className="sourcing-product__sku">{product.noonSku}</span>
                {product.category ? <span className="sourcing-product__cat">{product.category}</span> : null}
              </span>
              {product.hasTitle ? (
                <span className="sourcing-product__title">{product.title}</span>
              ) : (
                <span className="sourcing-product__title sourcing-product__title--placeholder">待补中文名</span>
              )}
            </span>
          </Button>
          {product.noonUrl ? (
            <a
              className="sourcing-noon-link"
              href={product.noonUrl}
              target="_blank"
              rel="noreferrer"
              title="在新标签页打开 Noon 商品页"
            >
              Noon ↗
            </a>
          ) : null}
        </div>
      </td>
      <td className="sourcing-num">{formatCurrency(product.anchorPrice, "SAR", locale)}</td>
      <td className="sourcing-num">{formatCurrency(product.publicFloorPrice, "¥", locale)}</td>
      <td className="sourcing-num sourcing-num--strong">
        {formatCurrency(product.negotiatedFloorPrice, "¥", locale)}
      </td>
      <td className="sourcing-num" title={ROUGH_MARGIN_DISCLAIMER}>
        {profit ? (
          <div className="sourcing-margin-cell">
            <span className="sourcing-margin-badge" data-tone={marginTone}>
              预估 ~{profit.netMarginPct.toFixed(1)}%
            </span>
            <span className="sourcing-margin-sub">约 ¥ {profit.netProfitCny.toFixed(1)}</span>
          </div>
        ) : (
          <span className="sourcing-muted">—</span>
        )}
      </td>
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
        <div className="sourcing-inline-tier">
          <Select<MonitorTier>
            value={product.monitorTier}
            onValueChange={onTierChange}
            size="sm"
            disabled={tierBusy}
            aria-label={`${product.noonSku} 监控档位`}
            options={[
              { value: "core", label: t("sourcing.tier.core") },
              { value: "watch", label: t("sourcing.tier.watch") },
              { value: "off", label: t("sourcing.tier.off") },
            ]}
          />
        </div>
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
