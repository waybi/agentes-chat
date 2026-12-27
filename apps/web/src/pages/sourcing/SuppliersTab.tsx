import {
  Button,
  Checkbox,
  Chip,
  Disclosure,
  EmptyState,
  GroupHeading,
  Icon,
  SearchField,
  Select,
  Toolbar,
} from "@agenteschat/ui";
import { useEffect, useId, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { ErrorState, LoadingList } from "@/components/Loading";
import { offlineKindOf, offlineText, type SourcingClient, type SourcingSupplier, useSourcingQuery } from "./api";

const PAGE_SIZE = 25;
const priceFormat = (locale: string) =>
  new Intl.NumberFormat(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const formatPrice = (value: number | null, locale: string) =>
  value === null ? "—" : priceFormat(locale).format(value);

/** The supplier base: filters, CSV export and factory rows that open in place (1688 links, style rows, linked products). */
export function SuppliersTab({
  api,
  onOpenProduct,
}: {
  api: SourcingClient;
  onOpenProduct?: (productId: string) => void;
}) {
  const { t } = useTranslation();
  const missingId = useId();
  const [search, setSearch] = useState("");
  const [appliedSearch, setAppliedSearch] = useState("");
  const [stage, setStage] = useState("");
  const [region, setRegion] = useState("");
  const [category, setCategory] = useState("");
  const [missingName, setMissingName] = useState(false);
  const [page, setPage] = useState(1);

  useEffect(() => {
    const timer = setTimeout(() => {
      setAppliedSearch(search.trim());
      setPage(1);
    }, 250);
    return () => clearTimeout(timer);
  }, [search]);

  const query = useSourcingQuery(
    (signal) =>
      api.suppliers(
        {
          q: appliedSearch || undefined,
          stage: stage || undefined,
          region: region || undefined,
          category: category || undefined,
          nameIsPlaceholder: missingName || undefined,
          page,
          pageSize: PAGE_SIZE,
        },
        signal,
      ),
    [api, appliedSearch, stage, region, category, missingName, page],
  );

  const suppliers = query.data?.suppliers ?? [];
  const total = query.data?.total ?? 0;
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const offline = offlineKindOf(query.error);

  const stages = useMemo(
    () => [...new Set([...(query.data?.stages ?? []), ...suppliers.map((item) => item.stage ?? "").filter(Boolean)])],
    [query.data?.stages, suppliers],
  );
  const regions = useMemo(
    () => [...new Set([...(query.data?.regions ?? []), ...suppliers.map((item) => item.region ?? "").filter(Boolean)])],
    [query.data?.regions, suppliers],
  );
  const categories = useMemo(
    () => [
      ...new Set([...(query.data?.categories ?? []), ...suppliers.map((item) => item.category ?? "").filter(Boolean)]),
    ],
    [query.data?.categories, suppliers],
  );

  const filterParams = {
    q: appliedSearch || undefined,
    stage: stage || undefined,
    region: region || undefined,
    category: category || undefined,
    nameIsPlaceholder: missingName || undefined,
  };

  return (
    <div className="sourcing-stack">
      <Toolbar
        label={t("sourcing.tabs.suppliers")}
        search={
          <SearchField
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder={t("sourcing.suppliers.search")}
            aria-label={t("sourcing.suppliers.search")}
            onClear={() => setSearch("")}
            clearLabel={t("common.close")}
          />
        }
        actions={
          <>
            <Button size="sm" variant="ghost" icon="refresh" onClick={() => query.reload()}>
              {t("sourcing.actions.refresh")}
            </Button>
            <Button asChild size="sm" icon="download">
              <a href={api.exportCsvUrl(filterParams)} download>
                {t("sourcing.suppliers.export")}
              </a>
            </Button>
          </>
        }
      >
        <Select
          value={stage}
          onValueChange={(value) => {
            setStage(value);
            setPage(1);
          }}
          size="sm"
          aria-label={t("sourcing.suppliers.stage")}
          options={[
            { value: "", label: t("sourcing.suppliers.stageAll") },
            ...stages.map((value) => ({ value, label: value })),
          ]}
        />
        <Select
          value={region}
          onValueChange={(value) => {
            setRegion(value);
            setPage(1);
          }}
          size="sm"
          aria-label={t("sourcing.suppliers.region")}
          options={[
            { value: "", label: t("sourcing.suppliers.regionAll") },
            ...regions.map((value) => ({ value, label: value })),
          ]}
        />
        <Select
          value={category}
          onValueChange={(value) => {
            setCategory(value);
            setPage(1);
          }}
          size="sm"
          aria-label={t("sourcing.suppliers.category")}
          options={[
            { value: "", label: t("sourcing.suppliers.categoryAll") },
            ...categories.map((value) => ({ value, label: value })),
          ]}
        />
        <label className="sourcing-check" htmlFor={missingId}>
          <Checkbox
            id={missingId}
            checked={missingName}
            onCheckedChange={(checked) => {
              setMissingName(checked);
              setPage(1);
            }}
          />
          <span>{t("sourcing.suppliers.missingName")}</span>
        </label>
      </Toolbar>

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
        <LoadingList count={5} />
      ) : query.error && !query.data && !offline ? (
        <ErrorState error={query.error} onRetry={() => query.reload()} />
      ) : query.data && suppliers.length === 0 ? (
        <EmptyState size="panel" icon="layers" title={t("sourcing.suppliers.emptyTitle")}>
          {t("sourcing.suppliers.emptyBody")}
        </EmptyState>
      ) : suppliers.length > 0 ? (
        <>
          <div className="sourcing-suppliers">
            {suppliers.map((supplier) => (
              <SupplierRow key={supplier.id} api={api} supplier={supplier} onOpenProduct={onOpenProduct} />
            ))}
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
  );
}

function SupplierRow({
  api,
  supplier,
  onOpenProduct,
}: {
  api: SourcingClient;
  supplier: SourcingSupplier;
  onOpenProduct?: (productId: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const [open, setOpen] = useState(false);
  const detail = useSourcingQuery(
    (signal) => api.supplier(supplier.id, signal),
    [api, supplier.id],
    open && !supplier.hasDetail,
  );
  const detailed = detail.data ?? supplier;
  const metaParts = [
    detailed.stage,
    detailed.region,
    detailed.category,
    detailed.offerCount !== null ? `${detailed.offerCount} 条 1688 链接` : null,
  ].filter(Boolean);
  const meta = metaParts.join(" · ") || "—";
  const offline = offlineKindOf(detail.error);

  return (
    <Disclosure
      className="sourcing-supplier"
      open={open}
      onOpenChange={setOpen}
      face={
        <span className="sourcing-supplier__face">
          <Icon name="layers" size={16} />
        </span>
      }
      summary={<span className="sourcing-supplier__name">{supplier.name}</span>}
      meta={<span className="sourcing-supplier__meta">{meta}</span>}
      end={
        supplier.nameIsPlaceholder ? (
          <Chip size="sm" tone="waiting" icon="alert">
            {t("sourcing.suppliers.missingName")}
          </Chip>
        ) : null
      }
    >
      <div className="sourcing-supplier__detail">
        {open && !supplier.hasDetail && detail.loading ? (
          <LoadingList count={2} avatar={false} />
        ) : open && offline ? (
          <div className="sourcing-banner" role="status" aria-live="polite">
            <Icon name="alert" size={16} />
            <span className="sourcing-banner__text">{offlineText(t, offline)}</span>
            <Button size="sm" variant="ghost" icon="refresh" onClick={() => detail.reload()}>
              {t("common.retry")}
            </Button>
          </div>
        ) : open && detail.error && !detail.data ? (
          <ErrorState error={detail.error} onRetry={() => detail.reload()} />
        ) : (
          <>
            {detailed.profile.length > 0 ? (
              <section className="sourcing-section">
                <GroupHeading level={4} title={t("sourcing.suppliers.factory")} />
                <dl className="sourcing-profile">
                  {detailed.profile.map((line) => (
                    <div key={line.label} className="sourcing-profile__row">
                      <dt>{line.label}</dt>
                      <dd>{line.value}</dd>
                    </div>
                  ))}
                </dl>
              </section>
            ) : null}

            <section className="sourcing-section">
              <GroupHeading level={4} title={t("sourcing.suppliers.links")} count={detailed.links.length} />
              {detailed.links.length === 0 ? (
                <p className="sourcing-muted">{t("sourcing.suppliers.noLinks")}</p>
              ) : (
                <ul className="sourcing-links">
                  {detailed.links.map((link) => (
                    <li key={link}>
                      <a className="sourcing-link" href={link} target="_blank" rel="noreferrer">
                        <Icon name="external" size={14} />
                        {link}
                      </a>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            <section className="sourcing-section">
              <GroupHeading level={4} title={t("sourcing.suppliers.styleRows")} count={detailed.styles.length} />
              {detailed.styles.length === 0 ? (
                <p className="sourcing-muted">{t("sourcing.suppliers.stylesEmpty")}</p>
              ) : (
                <div className="sourcing-rows">
                  <div className="sourcing-rows__head sourcing-rows__head--supplier">
                    <span>{t("sourcing.drawer.styleRow")}</span>
                    <span className="sourcing-num">{t("sourcing.drawer.quote")}</span>
                    <span className="sourcing-num">{t("sourcing.negotiatedFloor")}</span>
                    <span>{t("sourcing.drawer.risk")}</span>
                  </div>
                  {detailed.styles.map((row) => (
                    <div key={row.id} className="sourcing-rows__row sourcing-rows__row--supplier">
                      <span className="sourcing-rows__style">
                        <span>{row.styleName}</span>
                        {row.matchedSkuName !== row.styleName ? <small>{row.matchedSkuName}</small> : null}
                      </span>
                      <span className="sourcing-num">{formatPrice(row.quote, i18n.language)}</span>
                      <span className="sourcing-num sourcing-num--strong">
                        {formatPrice(row.negotiatedFloor, i18n.language)}
                      </span>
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
                    </div>
                  ))}
                </div>
              )}
            </section>

            <section className="sourcing-section">
              <GroupHeading level={4} title={t("sourcing.suppliers.products")} count={detailed.products.length} />
              {detailed.products.length === 0 ? (
                <p className="sourcing-muted">{t("sourcing.suppliers.noProducts")}</p>
              ) : (
                <ul className="sourcing-linked">
                  {detailed.products.map((product, index) => (
                    <li key={product.id ?? product.noonSku ?? index}>
                      {product.id && onOpenProduct ? (
                        <Button variant="link" size="sm" onClick={() => onOpenProduct(product.id as string)}>
                          {product.noonSku ?? "—"} · {product.title ?? "查看详情"}
                        </Button>
                      ) : (
                        <>
                          <span className="sourcing-product__sku">{product.noonSku ?? "—"}</span>
                          <span>{product.title ?? "—"}</span>
                        </>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </>
        )}
      </div>
    </Disclosure>
  );
}
