import {
  Button,
  Checkbox,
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
  DEFAULT_ROUGH_PROFIT_ASSUMPTIONS,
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
type QuickFilterKey = "all" | "verified" | "rich" | "monitored";
type PageSizeOption = "25" | "50" | "100";

const priceFormat = (locale: string) =>
  new Intl.NumberFormat(locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const formatNum = (value: number | null, locale: string) => (value === null ? "—" : priceFormat(locale).format(value));

/** The workbench module: Stripe-style KPI strip, Linear-style quick filters & floating bulk dock, and product drawer. */
export function SourcingWorkbenchPage() {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const toast = useToast();
  const api = useMemo(() => new SourcingClient(org.id), [org.id]);
  usePageTitle([t("sourcing.title")]);

  const [tab, setTab] = useState<TabKey>("workbench");
  const [search, setSearch] = useState("");
  const [appliedSearch, setAppliedSearch] = useState("");
  const [quickFilter, setQuickFilter] = useState<QuickFilterKey>("all");
  const [sortBy, setSortBy] = useState<ProductSortKey>("default");
  const [pageSize, setPageSize] = useState<PageSizeOption>("25");
  const [page, setPage] = useState(1);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [updatingTierId, setUpdatingTierId] = useState<string | null>(null);
  const [tierMenu, setTierMenu] = useState<{ product: SourcingProduct; top: number; left: number } | null>(null);
  const [marginTipOpen, setMarginTipOpen] = useState(false);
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
    }, 220);
    return () => clearTimeout(timer);
  }, [search]);

  useEffect(() => {
    if (!tierMenu && !marginTipOpen) return;
    const onGlobalClick = (event: MouseEvent) => {
      if (event.target instanceof Element && event.target.closest(".sourcing-tip-popover, .sourcing-tier-popover")) {
        return;
      }
      setTierMenu(null);
      setMarginTipOpen(false);
    };
    window.addEventListener("click", onGlobalClick);
    return () => window.removeEventListener("click", onGlobalClick);
  }, [tierMenu, marginTipOpen]);

  const verifyFilter: VerifyFilter = quickFilter === "verified" ? "verified" : "all";
  const richnessFilter: RichnessFilter = quickFilter === "rich" ? "rich" : "all";
  const monitorFilter: MonitorFilter = "all";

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
          page: quickFilter === "monitored" ? 1 : page,
          pageSize: quickFilter === "monitored" ? undefined : numericPageSize,
        },
        signal,
      ),
    [api, appliedSearch, verifyFilter, monitorFilter, richnessFilter, sortBy, page, numericPageSize, quickFilter],
    listEnabled,
  );

  const configOffline = offlineKindOf(config.error);
  const listOffline = offlineKindOf(products.error);
  const bannerKind: OfflineKind | null =
    configOffline ?? (config.data?.configured === false ? "notConfigured" : null) ?? listOffline;

  const rawProductsList = products.data?.products ?? [];
  const filteredMonitored = useMemo(
    () => (quickFilter === "monitored" ? rawProductsList.filter((p) => p.monitorTier !== "off") : rawProductsList),
    [quickFilter, rawProductsList],
  );
  const total = quickFilter === "monitored" ? filteredMonitored.length : (products.data?.total ?? 0);
  const pages = Math.max(1, Math.ceil(total / numericPageSize));
  const productsList = useMemo(() => {
    if (quickFilter !== "monitored") return rawProductsList;
    const start = (page - 1) * numericPageSize;
    return filteredMonitored.slice(start, start + numericPageSize);
  }, [quickFilter, rawProductsList, filteredMonitored, page, numericPageSize]);

  const stats = products.data?.stats;
  const catalogTotal = stats?.total ?? total;
  const verifiedCount = stats?.verified ?? 0;
  const monitoredActiveCount = stats?.monitoredActive ?? 0;
  const monitoredCoreCount = stats?.monitoredCore ?? 0;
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
    setTierMenu(null);
    if (nextTier === product.monitorTier) return;
    setUpdatingTierId(product.id);
    try {
      await api.updateMonitor(product.id, {
        tier: nextTier,
        threshold: product.monitorThreshold,
        searchTerms: product.searchTerms,
        excludeTerms: product.excludeTerms,
      });
      toast.show(`已将 ${product.noonSku} 设为「${t(`sourcing.tier.${nextTier}`)}」`, "info");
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
    setQuickFilter("all");
    setSearch("");
    setAppliedSearch("");
    setSortBy("default");
    setPage(1);
  };

  const quickPills: readonly { id: QuickFilterKey; label: string }[] = [
    { id: "all", label: "全部" },
    { id: "verified", label: "已核真" },
    { id: "rich", label: "有图有价" },
    { id: "monitored", label: "监控中" },
  ];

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

      {/* Stripe-style Unified 4-Column Metric Strip */}
      <section className="sourcing-kpi-strip" aria-label="核心指标总览">
        <button
          type="button"
          className="sourcing-kpi-cell"
          data-active={tab === "workbench" && quickFilter === "all" ? "true" : undefined}
          onClick={resetAllFilters}
        >
          <span className="sourcing-kpi-cell__label">{t("sourcing.kpi.products")}</span>
          <span className="sourcing-kpi-cell__value">{catalogTotal}</span>
          <span className="sourcing-kpi-cell__sub">
            {richDataCount} 有图有价 · {Math.max(0, catalogTotal - richDataCount)} 待补
          </span>
        </button>

        <button
          type="button"
          className="sourcing-kpi-cell"
          data-active={tab === "workbench" && quickFilter === "verified" ? "true" : undefined}
          onClick={() => {
            setTab("workbench");
            setQuickFilter((prev) => (prev === "verified" ? "all" : "verified"));
            setPage(1);
          }}
        >
          <span className="sourcing-kpi-cell__label">{t("sourcing.kpi.verified")}</span>
          <span className="sourcing-kpi-cell__value sourcing-kpi-cell__value--ok">{verifiedCount}</span>
          <span className="sourcing-kpi-cell__sub">点击只看已核真货源</span>
        </button>

        <button
          type="button"
          className="sourcing-kpi-cell"
          data-active={tab === "workbench" && quickFilter === "monitored" ? "true" : undefined}
          onClick={() => {
            setTab("workbench");
            setQuickFilter((prev) => (prev === "monitored" ? "all" : "monitored"));
            setPage(1);
          }}
        >
          <span className="sourcing-kpi-cell__label">监控池品种</span>
          <span className="sourcing-kpi-cell__value sourcing-kpi-cell__value--accent">{monitoredActiveCount}</span>
          <span className="sourcing-kpi-cell__sub">
            核心 {monitoredCoreCount} · 关注 {Math.max(0, monitoredActiveCount - monitoredCoreCount)}
          </span>
        </button>

        <button
          type="button"
          className="sourcing-kpi-cell"
          data-active={tab === "sentinel" ? "true" : undefined}
          onClick={() => setTab("sentinel")}
        >
          <span className="sourcing-kpi-cell__label">{t("sourcing.kpi.alerts")}</span>
          <span className={`sourcing-kpi-cell__value ${alertsCount > 0 ? "sourcing-kpi-cell__value--warn" : ""}`}>
            {alertsCount}
          </span>
          <span className="sourcing-kpi-cell__sub">
            {alertsCount > 0 ? "存在破价待核验 · 点击处理" : "暂无异常破价 · 点击巡检"}
          </span>
        </button>
      </section>

      <Tabs
        value={tab}
        onValueChange={(value) => setTab(value as TabKey)}
        label={t("sourcing.title")}
        items={[
          { value: "workbench", label: `${t("sourcing.tabs.workbench")} (${catalogTotal})` },
          { value: "suppliers", label: t("sourcing.tabs.suppliers") },
          { value: "sentinel", label: `${t("sourcing.tabs.sentinel")} (${monitoredActiveCount})` },
          { value: "radar", label: t("sourcing.tabs.radar") },
        ]}
      >
        <TabPanel value="workbench">
          <div className="sourcing-stack">
            {/* Single-Row Linear-style Quick Filter + Search + Sort Bar */}
            <div className="sourcing-command-bar">
              <fieldset className="sourcing-segmented" aria-label="快捷筛选">
                {quickPills.map((pill) => (
                  <button
                    key={pill.id}
                    type="button"
                    className="sourcing-segmented__btn"
                    data-active={quickFilter === pill.id ? "true" : undefined}
                    onClick={() => {
                      setQuickFilter(pill.id);
                      setPage(1);
                    }}
                  >
                    {pill.label}
                  </button>
                ))}
              </fieldset>

              <div className="sourcing-command-bar__right">
                <div className="sourcing-command-bar__search">
                  <SearchField
                    value={search}
                    onChange={(event) => setSearch(event.target.value)}
                    placeholder={t("sourcing.workbench.searchPlaceholder")}
                    aria-label={t("sourcing.workbench.searchPlaceholder")}
                    onClear={() => setSearch("")}
                    clearLabel={t("common.close")}
                  />
                </div>
                <Select<ProductSortKey>
                  value={sortBy}
                  onValueChange={(value) => {
                    setSortBy(value);
                    setPage(1);
                  }}
                  size="sm"
                  aria-label="排序方式"
                  options={[
                    { value: "default", label: "排序：已核真与有图优先" },
                    { value: "margin_desc", label: "排序：预估净利率高 → 低" },
                    { value: "floor_asc", label: "排序：采购底价低 → 高" },
                    { value: "checked_desc", label: "排序：最近核价时间" },
                  ]}
                />
                <Button size="sm" variant="ghost" icon="refresh" onClick={() => products.reload()}>
                  {t("sourcing.actions.refresh")}
                </Button>
              </div>
            </div>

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
                  quickFilter !== "all" || appliedSearch ? (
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
              <div className="sourcing-surface">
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
                        <th scope="col">商品信息（中文名优先）</th>
                        <th scope="col" className="sourcing-num">
                          {t("sourcing.columns.noonPrice", "Noon 售价")}
                        </th>
                        <th scope="col" className="sourcing-num">
                          采购底价
                        </th>
                        <th scope="col" className="sourcing-num sourcing-th-rel">
                          <button
                            type="button"
                            className="sourcing-th-tip"
                            title={ROUGH_MARGIN_DISCLAIMER}
                            onClick={(e) => {
                              e.stopPropagation();
                              setMarginTipOpen((prev) => !prev);
                            }}
                          >
                            <span>预估净利率(粗算)</span>
                            <span className="sourcing-th-tip__badge">?</span>
                          </button>
                          {marginTipOpen ? (
                            <div className="sourcing-tip-popover" role="tooltip">
                              <div className="sourcing-tip-popover__title">预估净利率（粗算口径）</div>
                              <p className="sourcing-tip-popover__body">{ROUGH_MARGIN_DISCLAIMER}</p>
                            </div>
                          ) : null}
                        </th>
                        <th scope="col">货源状态</th>
                        <th scope="col">监控档位</th>
                        <th scope="col" className="sourcing-num">
                          操作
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
                          onOpenTierMenu={(anchorEl) => {
                            const rect = anchorEl.getBoundingClientRect();
                            setTierMenu({
                              product,
                              top: Math.min(window.innerHeight - 132, rect.bottom + 6),
                              left: Math.min(window.innerWidth - 156, rect.left),
                            });
                          }}
                          onOpen={() => setSelectedId(product.id)}
                        />
                      ))}
                    </tbody>
                  </table>
                </div>

                <div className="sourcing-table-footer">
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
              </div>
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

      {/* Linear-style Floating Obsidian Bulk Action Dock */}
      {selectedIds.size > 0 ? (
        <section className="sourcing-bulk-dock" aria-label="批量操作">
          <span className="sourcing-bulk-dock__count">已选 {selectedIds.size} 项</span>
          <span className="sourcing-bulk-dock__divider" aria-hidden="true" />
          <button
            type="button"
            className="sourcing-bulk-dock__btn sourcing-bulk-dock__btn--core"
            disabled={bulkBusy}
            onClick={() => void handleBulkTier("core")}
          >
            设为核心
          </button>
          <button
            type="button"
            className="sourcing-bulk-dock__btn sourcing-bulk-dock__btn--watch"
            disabled={bulkBusy}
            onClick={() => void handleBulkTier("watch")}
          >
            设为关注
          </button>
          <button
            type="button"
            className="sourcing-bulk-dock__btn"
            disabled={bulkBusy}
            onClick={() => void handleBulkTier("off")}
          >
            关闭监控
          </button>
          <button
            type="button"
            className="sourcing-bulk-dock__close"
            disabled={bulkBusy}
            onClick={() => setSelectedIds(new Set())}
            aria-label="取消选择"
          >
            <Icon name="close" size={14} />
          </button>
        </section>
      ) : null}

      {/* Floating Tier Popover Menu (replaces clunky table <select>) */}
      {tierMenu ? (
        <div className="sourcing-tier-popover" style={{ top: tierMenu.top, left: tierMenu.left }} role="menu">
          <button
            type="button"
            className="sourcing-tier-popover__item"
            data-current={tierMenu.product.monitorTier === "core" ? "true" : undefined}
            onClick={() => void handleInlineTierChange(tierMenu.product, "core")}
          >
            <span className="sourcing-dot sourcing-dot--core" />
            <span>核心监控</span>
            <small>高频</small>
          </button>
          <button
            type="button"
            className="sourcing-tier-popover__item"
            data-current={tierMenu.product.monitorTier === "watch" ? "true" : undefined}
            onClick={() => void handleInlineTierChange(tierMenu.product, "watch")}
          >
            <span className="sourcing-dot sourcing-dot--watch" />
            <span>关注监控</span>
            <small>日巡</small>
          </button>
          <button
            type="button"
            className="sourcing-tier-popover__item"
            data-current={tierMenu.product.monitorTier === "off" ? "true" : undefined}
            onClick={() => void handleInlineTierChange(tierMenu.product, "off")}
          >
            <span className="sourcing-dot sourcing-dot--off" />
            <span>关闭监控</span>
          </button>
        </div>
      ) : null}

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
  onOpenTierMenu,
  onOpen,
}: {
  product: SourcingProduct;
  locale: string;
  selected: boolean;
  tierBusy: boolean;
  onSelect: (checked: boolean) => void;
  onOpenTierMenu: (anchor: HTMLButtonElement) => void;
  onOpen: () => void;
}) {
  const { t } = useTranslation();
  const profit = product.roughProfit;
  const marginTone =
    profit === null ? undefined : profit.netMarginPct >= 25 ? "good" : profit.netMarginPct >= 12 ? "mid" : "low";
  const barWidth = profit ? Math.max(6, Math.min(100, (profit.netMarginPct / 50) * 100)) : 0;

  const costBasis = product.negotiatedFloorPrice ?? product.publicFloorPrice;
  const costKind = product.negotiatedFloorPrice !== null ? "实谈" : product.publicFloorPrice !== null ? "公开" : null;

  return (
    <tr
      className="sourcing-row"
      data-selected={selected ? "true" : undefined}
      onClick={(e) => {
        const target = e.target as HTMLElement;
        if (target.closest("[data-no-drawer]")) return;
        onOpen();
      }}
    >
      <td className="sourcing-col-check" data-no-drawer>
        <Checkbox checked={selected} onCheckedChange={onSelect} aria-label={`选择 ${product.noonSku}`} />
      </td>
      <td className="sourcing-table__product">
        <div className="sourcing-product-lockup">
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
          <div className="sourcing-product__text">
            {product.hasTitle ? (
              <span className="sourcing-product__title">{product.title}</span>
            ) : (
              <span className="sourcing-product__title sourcing-product__title--placeholder">待补中文名</span>
            )}
            <div className="sourcing-product__meta-line">
              <span className="sourcing-product__sku">{product.noonSku}</span>
              {product.category ? <span className="sourcing-product__cat">{product.category}</span> : null}
              {product.noonUrl ? (
                <a
                  className="sourcing-noon-link"
                  href={product.noonUrl}
                  target="_blank"
                  rel="noreferrer"
                  data-no-drawer
                  title={t("sourcing.drawer.openNoonTitle", "在新标签页打开 Noon 商品页")}
                >
                  {t("sourcing.drawer.openNoon", "Noon ↗")}
                </a>
              ) : null}
            </div>
          </div>
        </div>
      </td>

      <td className="sourcing-num">
        {product.anchorPrice !== null ? (
          <div className="sourcing-price-stack">
            <span className="sourcing-price-main">SAR {formatNum(product.anchorPrice, locale)}</span>
            <span className="sourcing-price-sub">
              ≈ ¥ {formatNum(product.anchorPrice * DEFAULT_ROUGH_PROFIT_ASSUMPTIONS.fxRate, locale)}
            </span>
          </div>
        ) : (
          <span className="sourcing-muted">—</span>
        )}
      </td>

      <td className="sourcing-num">
        {costBasis !== null ? (
          <div className="sourcing-price-stack">
            <span className="sourcing-cost-line">
              <span className="sourcing-cost-tag" data-kind={costKind === "实谈" ? "negotiated" : "public"}>
                {costKind}
              </span>
              <span className="sourcing-price-main sourcing-num--strong">¥ {formatNum(costBasis, locale)}</span>
            </span>
            <span className="sourcing-price-sub">
              {product.publicFloorPrice !== null &&
              product.negotiatedFloorPrice !== null &&
              product.publicFloorPrice !== product.negotiatedFloorPrice
                ? `公开 ¥${formatNum(product.publicFloorPrice, locale)}`
                : product.lastCheckedAt
                  ? formatChecked(product.lastCheckedAt, locale)
                  : "待议价"}
            </span>
          </div>
        ) : (
          <span className="sourcing-muted">—</span>
        )}
      </td>

      <td className="sourcing-num" title={ROUGH_MARGIN_DISCLAIMER}>
        {profit ? (
          <div className="sourcing-margin-cell">
            <span className="sourcing-margin-badge" data-tone={marginTone}>
              预估 ~{profit.netMarginPct.toFixed(1)}%
            </span>
            <div className="sourcing-margin-meter">
              <span className="sourcing-margin-bar">
                <span className="sourcing-margin-bar__fill" data-tone={marginTone} style={{ width: `${barWidth}%` }} />
              </span>
              <span className="sourcing-margin-sub">约 ¥{profit.netProfitCny.toFixed(1)}</span>
            </div>
          </div>
        ) : (
          <span className="sourcing-muted">—</span>
        )}
      </td>

      <td>
        {product.verified ? (
          <div className="sourcing-status-cell">
            <span className="sourcing-status-dot sourcing-status-dot--done">
              <span className="sourcing-dot sourcing-dot--core" />
              {t("sourcing.verify.verified")}
            </span>
            <span className="sourcing-price-sub">
              {product.lastCheckedAt ? formatChecked(product.lastCheckedAt, locale) : "已核对 1688"}
            </span>
          </div>
        ) : (
          <div className="sourcing-status-cell">
            <span className="sourcing-status-dot sourcing-status-dot--pending">
              <span className="sourcing-dot sourcing-dot--pending" />
              待核真
            </span>
            <span className="sourcing-price-sub">{product.hasTitle ? "未寻源" : "历史回填"}</span>
          </div>
        )}
      </td>

      <td data-no-drawer>
        <button
          type="button"
          className="sourcing-tier-pill"
          data-tier={product.monitorTier}
          disabled={tierBusy}
          onClick={(e) => {
            e.stopPropagation();
            onOpenTierMenu(e.currentTarget);
          }}
          aria-label={`调整 ${product.noonSku} 监控档位`}
        >
          <span className={`sourcing-dot sourcing-dot--${product.monitorTier}`} />
          <span>{t(`sourcing.tier.${product.monitorTier}`)}</span>
          <span className="sourcing-tier-pill__caret" aria-hidden="true">
            ▾
          </span>
        </button>
      </td>

      <td className="sourcing-num" data-no-drawer>
        <button type="button" className="sourcing-detail-btn" onClick={onOpen}>
          详情 <Icon name="chevronRight" size={14} />
        </button>
      </td>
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
