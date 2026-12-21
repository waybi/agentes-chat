import { ApiError, NetworkError } from "@agenteschat/client";
import { errorText } from "@agenteschat/client/lib/errors";
import type { TFunction } from "i18next";
import { useCallback, useEffect, useRef, useState } from "react";

/**
 * The sourcing module's browser client: same-origin calls through the workspace's thin authenticated proxy
 * (`/api/app/organizations/:orgId/ecom/*`), plain fetch with the session cookie. Every write sends JSON and an
 * Idempotency-Key; upstream errors arrive as `{ error: { code, message } }` and become ApiErrors.
 */

export interface SourcingConfig {
  configured: boolean;
  legacyUiUrl: string | null;
}

export type MonitorTier = "off" | "watch" | "core";
export type MonitorFilter = "all" | MonitorTier;
export type VerifyFilter = "all" | "verified" | "pending";
export type RichnessFilter = "all" | "rich";
export type ProductSortKey = "default" | "margin_desc" | "floor_asc" | "checked_desc";
export type StyleGroup = "a_stable" | "floor" | "b_pending" | "excluded";
export type VisualFeedbackAction = "reused" | "rejected_different_model" | "forced_research";
export type SentinelTierRole = "primary" | "watch" | "pending";

export const DEFAULT_ROUGH_PROFIT_ASSUMPTIONS = {
  fxRate: 1.92,
  commissionAndFulfillmentRate: 0.34,
  firstLegCny: 18,
} as const;

export const ROUGH_MARGIN_DISCLAIMER =
  "按默认汇率 1.92、佣金与履约 34%、头程 ¥18 粗算，未含广告投流、退货损耗与汇损，仅用于初筛与谈价参考，不作为财务结算口径。";

export interface RoughNetProfitEstimate {
  revenueCny: number;
  netProfitCny: number;
  netMarginPct: number;
  costBasisCny: number;
  costSource: "negotiated" | "public";
}

export function estimateRoughNetProfit(
  anchorPriceSar: number | null,
  costCny: number | null,
  options: {
    fxRate?: number;
    feeRate?: number;
    firstLegCny?: number;
    costSource?: "negotiated" | "public";
  } = {},
): RoughNetProfitEstimate | null {
  if (anchorPriceSar === null || !Number.isFinite(anchorPriceSar) || anchorPriceSar <= 0) return null;
  if (costCny === null || !Number.isFinite(costCny) || costCny <= 0) return null;
  const fxRate = options.fxRate ?? DEFAULT_ROUGH_PROFIT_ASSUMPTIONS.fxRate;
  const feeRate = options.feeRate ?? DEFAULT_ROUGH_PROFIT_ASSUMPTIONS.commissionAndFulfillmentRate;
  const firstLegCny = options.firstLegCny ?? DEFAULT_ROUGH_PROFIT_ASSUMPTIONS.firstLegCny;
  const revenueCny = anchorPriceSar * fxRate;
  if (revenueCny <= 0) return null;
  const netProfitCny = revenueCny * (1 - feeRate) - costCny - firstLegCny;
  const netMarginPct = (netProfitCny / revenueCny) * 100;
  return {
    revenueCny: Math.round(revenueCny * 10) / 10,
    netProfitCny: Math.round(netProfitCny * 10) / 10,
    netMarginPct: Math.round(netMarginPct * 10) / 10,
    costBasisCny: costCny,
    costSource: options.costSource ?? "negotiated",
  };
}

export function roughProfitForProduct(
  product: Pick<SourcingProduct, "anchorPrice" | "negotiatedFloorPrice" | "publicFloorPrice">,
): RoughNetProfitEstimate | null {
  if (product.negotiatedFloorPrice !== null && product.negotiatedFloorPrice > 0) {
    return estimateRoughNetProfit(product.anchorPrice, product.negotiatedFloorPrice, { costSource: "negotiated" });
  }
  if (product.publicFloorPrice !== null && product.publicFloorPrice > 0) {
    return estimateRoughNetProfit(product.anchorPrice, product.publicFloorPrice, { costSource: "public" });
  }
  return null;
}

export interface StyleRow {
  id: string;
  styleId: string;
  offerId: string;
  supplierName: string;
  styleName: string;
  matchedSkuName: string;
  url1688: string | null;
  quote: number | null;
  negotiatedFloor: number | null;
  riskTags: string[];
  group: StyleGroup;
}

export interface StyleGroups {
  a_stable: StyleRow[];
  floor: StyleRow[];
  b_pending: StyleRow[];
  excluded: StyleRow[];
}

export interface PriceSnapshot {
  at: string;
  price: number;
}

export interface SourcingAlert {
  id: string;
  productId: string | null;
  productTitle: string | null;
  noonSku: string | null;
  styleId: string | null;
  styleName: string | null;
  offerId: string | null;
  discoveredPrice: number | null;
  currentFloorPrice: number | null;
  dropAmount: number | null;
  dropPercent: number | null;
  status: string;
  createdAt: string | null;
  reason: string | null;
}

export interface Cm3Conclusion {
  conclusion: string | null;
  score: number | null;
}

export interface SourcingProduct {
  id: string;
  noonSku: string;
  title: string;
  hasTitle: boolean;
  noonUrl: string | null;
  imageUrl: string | null;
  anchorPrice: number | null;
  publicFloorPrice: number | null;
  negotiatedFloorPrice: number | null;
  verified: boolean;
  monitorTier: MonitorTier;
  monitorThreshold: number | null;
  lastCheckedAt: string | null;
  category: string | null;
  specKey: string | null;
  sameModelCriteria: string | null;
  searchTerms: string[];
  excludeTerms: string[];
  styles: StyleRow[];
  groups: StyleGroups;
  snapshots: PriceSnapshot[];
  alerts: SourcingAlert[];
  cm3: Cm3Conclusion | null;
  roughProfit: RoughNetProfitEstimate | null;
}

export interface CatalogStats {
  total: number;
  verified: number;
  monitoredCore: number;
  monitoredActive: number;
  richData: number;
  pendingAlerts: number;
}

export interface ProductsPage {
  products: SourcingProduct[];
  total: number;
  stats: CatalogStats;
  facets: Record<string, unknown>;
}

export interface ProductsQuery {
  q?: string;
  verify?: Exclude<VerifyFilter, "all">;
  monitor?: Exclude<MonitorFilter, "all">;
  richness?: RichnessFilter;
  sort?: ProductSortKey;
  page?: number;
  pageSize?: number;
}

export interface SupplierStyleRow {
  id: string;
  styleName: string;
  matchedSkuName: string;
  quote: number | null;
  negotiatedFloor: number | null;
  riskTags: string[];
}

export interface LinkedProduct {
  id: string | null;
  noonSku: string | null;
  title: string | null;
}

export interface SourcingSupplier {
  id: string;
  name: string;
  nameIsPlaceholder: boolean;
  stage: string | null;
  region: string | null;
  category: string | null;
  contactNote: string | null;
  offerCount: number | null;
  links: string[];
  styles: SupplierStyleRow[];
  products: LinkedProduct[];
  profile: { label: string; value: string }[];
  hasDetail: boolean;
}

export interface SuppliersPage {
  suppliers: SourcingSupplier[];
  total: number;
  stages: string[];
  regions: string[];
  categories: string[];
}

export interface SuppliersQuery {
  q?: string;
  stage?: string;
  region?: string;
  category?: string;
  nameIsPlaceholder?: boolean;
  page?: number;
  pageSize?: number;
}

export interface SentinelRun {
  id: string;
  startedAt: string | null;
  finishedAt: string | null;
  status: string;
  scanned: number;
  alerts: number;
  circuitBroken: boolean;
  message: string | null;
}

export interface CircuitAlert {
  id: string;
  message: string | null;
  status: string | null;
  at: string | null;
}

export interface SentinelData {
  alerts: SourcingAlert[];
  runs: SentinelRun[];
  pool: SourcingProduct[];
  circuits: CircuitAlert[];
}

export interface CheckDuplicateInput {
  noonSku?: string;
  noonUrl?: string;
  title?: string;
  price?: number;
  imageBase64?: string;
  imageMimeType?: string;
}

export interface VisualPoolItem {
  supplier: string | null;
  styleName: string | null;
  price: number | null;
}

export interface VisualMatchInfo {
  queryImageUrl: string | null;
  queryImageSha256: string;
  candidateProductId: string;
  candidateTitle: string | null;
  hitImageUrl: string | null;
  hammingDistance: number | null;
  matchLevel: string | null;
  pool: VisualPoolItem[];
}

export interface CheckDuplicateResult {
  matched: boolean;
  productId: string | null;
  visual: VisualMatchInfo | null;
  jobId: string | null;
  message: string | null;
  detail: { sku: string | null; title: string | null; price: number | null } | null;
}

export interface JobAccepted {
  jobId: string | null;
  raw: unknown;
}

export interface JobState {
  status: string;
  jobId: string;
  result: unknown;
  circuitBroken: boolean;
  message: string | null;
}

export interface RadarItem {
  key: string;
  title: string | null;
  sku: string | null;
  url: string | null;
  imageUrl: string | null;
  price: number | null;
  keyword: string | null;
  note: string | null;
  raw: Record<string, unknown>;
}

export interface MonitorInput {
  tier: MonitorTier;
  threshold: number | null;
  searchTerms: string[];
  excludeTerms: string[];
}

export interface NegotiationInput {
  productId: string;
  styleId?: string;
  matchedSkuName?: string;
  negotiatedFloor: number;
}

export interface AlertResolveInput {
  action: "confirm" | "dismiss";
  matchedSkuName?: string;
  tierRole?: SentinelTierRole;
  reason?: string;
}

export class SourcingImageError extends Error {
  readonly reason: "decode" | "too_large";
  constructor(reason: "decode" | "too_large") {
    super(reason);
    this.name = "SourcingImageError";
    this.reason = reason;
  }
}

export const MAX_IMAGE_BYTES = 2 * 1024 * 1024;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);
const asRecord = (value: unknown): Record<string, unknown> | null => (isRecord(value) ? value : null);
const asArray = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const asString = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value.trim() : null);
const asNumber = (value: unknown): number | null => {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const n = Number(value.replace(/,/g, ""));
    if (Number.isFinite(n)) return n;
  }
  return null;
};
const asBool = (value: unknown): boolean | null => {
  if (typeof value === "boolean") return value;
  if (value === 1 || value === "1" || value === "true") return true;
  if (value === 0 || value === "0" || value === "false") return false;
  return null;
};
const pick = (rec: Record<string, unknown>, keys: readonly string[]): unknown => {
  for (const key of keys) if (rec[key] !== undefined && rec[key] !== null) return rec[key];
  return undefined;
};
const asNumberFromFen = (
  rec: Record<string, unknown>,
  cnyKeys: readonly string[],
  fenKeys: readonly string[],
): number | null => {
  const direct = asNumber(pick(rec, cnyKeys));
  if (direct !== null) return direct;
  const fen = asNumber(pick(rec, fenKeys));
  return fen !== null ? Math.round(fen) / 100 : null;
};
const safeHttpUrl = (value: unknown): string | null => {
  const raw = asString(value);
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol === "http:" || url.protocol === "https:") return url.href;
  } catch {
    // Not an absolute URL: never rendered as a link.
  }
  return null;
};
/** Pictures may also be same-origin paths or inline image data (never links a person clicks through to). */
const safeImageUrl = (value: unknown): string | null => {
  const raw = asString(value);
  if (!raw) return null;
  if (raw.startsWith("/") && !raw.startsWith("//")) return raw;
  if (/^data:image\/(?:png|jpe?g|webp|gif|svg\+xml);/i.test(raw)) return raw;
  return safeHttpUrl(raw);
};
const stringList = (value: unknown): string[] => {
  if (Array.isArray(value)) return value.flatMap((item) => stringList(item));
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return [];
    if ((trimmed.startsWith("[") && trimmed.endsWith("]")) || (trimmed.startsWith("{") && trimmed.endsWith("}"))) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (parsed !== value) return stringList(parsed);
      } catch {
        // Fall through to plain delimiter split.
      }
    }
    return trimmed
      .split(/[,，\n]/)
      .map((part) => part.trim())
      .filter(Boolean);
  }
  if (isRecord(value)) return Object.values(value).flatMap((item) => stringList(item));
  return [];
};
const unique = (items: string[]) => [...new Set(items)];
const idOr = (value: unknown, fallback: string) => asString(value) ?? fallback;

function normalizeConfig(raw: unknown): SourcingConfig {
  const rec = asRecord(raw) ?? {};
  return { configured: rec.configured === true, legacyUiUrl: safeHttpUrl(rec.legacyUiUrl) };
}

function normalizeTier(raw: unknown): MonitorTier {
  if (typeof raw === "string") {
    const value = raw.trim().toLowerCase();
    if (value === "core" || value === "focus" || value === "重点" || value === "核心") return "core";
    if (value === "watch" || value === "monitor" || value === "关注") return "watch";
  }
  return "off";
}

function normalizeGroup(raw: unknown): StyleGroup {
  const value = asString(raw)?.toLowerCase() ?? "";
  if (value.startsWith("floor") || value === "anchor_floor") return "floor";
  if (
    value.startsWith("b_pending") ||
    value.startsWith("pending") ||
    value.startsWith("b_") ||
    value === "watch" ||
    value === "backup"
  ) {
    return "b_pending";
  }
  if (value.startsWith("excluded") || value.startsWith("exclude") || value === "rejected") return "excluded";
  return "a_stable";
}

function normalizeStyleRow(raw: unknown, fallbackGroup?: StyleGroup, index = 0): StyleRow {
  const rec = asRecord(raw) ?? {};
  const supplier = asRecord(rec.supplier);
  const styleName =
    asString(
      pick(rec, [
        "matchedSkuName",
        "matched_sku_name",
        "matchedSku",
        "matched_sku",
        "styleName",
        "style_name",
        "name",
        "title",
        "skuName",
      ]),
    ) ?? "—";
  const styleId = asString(pick(rec, ["styleId", "style_id", "id"])) ?? `style-${index}`;
  const groupSource =
    fallbackGroup ??
    normalizeGroup(pick(rec, ["group", "bucket", "status", "groupKey", "group_key", "tierRole", "tier_role"]));
  const url1688 = safeHttpUrl(
    pick(rec, [
      "url1688",
      "url_1688",
      "link1688",
      "link_1688",
      "offerUrl",
      "offer_url",
      "alibabaUrl",
      "alibaba_url",
      "1688Url",
      "url",
      "link",
    ]),
  );
  return {
    id: asString(rec.id) ?? styleId,
    styleId,
    offerId: asString(pick(rec, ["offerId", "offer_id", "offerID", "id"])) ?? styleId,
    supplierName:
      asString(pick(rec, ["supplierName", "supplier_name", "shopName", "shop_name", "companyName", "company_name"])) ??
      asString(pick(supplier ?? {}, ["name", "shopName", "supplierName", "companyName", "company_name"])) ??
      "—",
    styleName,
    matchedSkuName:
      asString(
        pick(rec, ["matchedSkuName", "matched_sku_name", "matchedSku", "matched_sku", "styleName", "style_name"]),
      ) ?? styleName,
    url1688,
    quote: asNumberFromFen(
      rec,
      ["quote", "quotePrice", "quote_price", "real_unit_price_cny", "display_price_cny", "price", "cost", "costPrice"],
      ["real_unit_price_fen", "display_price_fen"],
    ),
    negotiatedFloor: asNumberFromFen(
      rec,
      [
        "negotiatedFloor",
        "negotiated_floor",
        "negotiatedFloorPrice",
        "negotiated_floor_price",
        "negotiated_price_cny",
        "effective_price_cny",
        "actualFloor",
        "actual_floor",
        "negotiatedPrice",
      ],
      ["negotiated_price_fen", "effective_price_fen"],
    ),
    riskTags: unique(stringList(pick(rec, ["riskTags", "risk_tags", "risk_tags_json", "risks", "risk", "flags"]))),
    group: groupSource,
  };
}

function groupStyles(styles: StyleRow[]): StyleGroups {
  const groups: StyleGroups = { a_stable: [], floor: [], b_pending: [], excluded: [] };
  for (const row of styles) groups[row.group].push(row);
  return groups;
}

function stylesFromRelationalEnvelope(envelope: Record<string, unknown>): StyleRow[] | null {
  const rawStyles = asArray(envelope.styles);
  const rawOffers = asArray(envelope.offers);
  const rawSuppliers = asArray(envelope.suppliers);
  const rawLinks = asArray(envelope.links);
  if (rawOffers.length === 0 && rawLinks.length === 0) return null;
  if (rawStyles.length === 0) return null;

  const supplierById = new Map<string, Record<string, unknown>>();
  for (const item of rawSuppliers) {
    const rec = asRecord(item);
    const id = rec ? asString(pick(rec, ["supplier_id", "supplierId", "id"])) : null;
    if (rec && id) supplierById.set(id, rec);
  }

  const offerById = new Map<string, Record<string, unknown>>();
  for (const item of rawOffers) {
    const rec = asRecord(item);
    const id = rec ? asString(pick(rec, ["offer_id", "offerId", "id"])) : null;
    if (rec && id) offerById.set(id, rec);
  }

  const linkByStyleId = new Map<string, Record<string, unknown>>();
  const linkByOfferId = new Map<string, Record<string, unknown>>();
  for (const item of rawLinks) {
    const rec = asRecord(item);
    if (!rec) continue;
    const sid = asString(pick(rec, ["style_id", "styleId"]));
    const oid = asString(pick(rec, ["offer_id", "offerId"]));
    if (sid) linkByStyleId.set(sid, rec);
    if (oid && !linkByOfferId.has(oid)) linkByOfferId.set(oid, rec);
  }

  return rawStyles.map((item, index) => {
    const styleRec = asRecord(item) ?? {};
    const styleId = asString(pick(styleRec, ["style_id", "styleId", "id"])) ?? `style-${index}`;
    const offerId = asString(pick(styleRec, ["offer_id", "offerId"])) ?? styleId;
    const offer = offerById.get(offerId);
    const supplierId = offer ? asString(pick(offer, ["supplier_id", "supplierId"])) : null;
    const supplier = supplierId ? supplierById.get(supplierId) : undefined;
    const link = linkByStyleId.get(styleId) ?? linkByOfferId.get(offerId);

    const supplierName =
      asString(pick(supplier ?? {}, ["company_name", "companyName", "name", "shopName"])) ??
      asString(pick(styleRec, ["supplierName", "supplier_name"])) ??
      "—";
    const url1688 = safeHttpUrl(
      pick(offer ?? {}, ["offer_url", "offerUrl", "url1688", "url"]) ?? pick(styleRec, ["url1688", "offer_url", "url"]),
    );
    const matchedSkuName =
      asString(pick(styleRec, ["matched_sku_name", "matchedSkuName", "style_name", "styleName"])) ??
      asString(pick(offer ?? {}, ["title"])) ??
      "—";
    const styleName =
      asString(pick(styleRec, ["style_name", "styleName", "matched_sku_name", "matchedSkuName"])) ??
      asString(pick(offer ?? {}, ["title"])) ??
      matchedSkuName;

    const quote = asNumberFromFen(
      styleRec,
      ["quote", "quote_price", "real_unit_price_cny", "display_price_cny", "price"],
      ["real_unit_price_fen", "display_price_fen"],
    );
    const negotiatedFloor =
      asNumberFromFen(
        styleRec,
        ["negotiatedFloor", "negotiated_floor", "negotiated_price_cny"],
        ["negotiated_price_fen"],
      ) ?? (link ? asNumberFromFen(link, ["effective_price_cny", "effectivePriceCny"], ["effective_price_fen"]) : null);

    const globalExcluded = asBool(offer?.global_exclude_flag) === true;
    const excludeReason =
      asString(link?.exclude_reason) ?? asString(offer?.global_exclude_reason) ?? asString(styleRec.exclude_reason);
    const tierRole = asString(pick(link ?? styleRec, ["tier_role", "tierRole", "group", "bucket", "status"]));
    const group: StyleGroup =
      globalExcluded || excludeReason ? "excluded" : tierRole ? normalizeGroup(tierRole) : "a_stable";

    const riskTags = unique([
      ...stringList(pick(styleRec, ["risk_tags_json", "risk_tags", "riskTags"])),
      ...(excludeReason ? [excludeReason] : []),
    ]);

    return {
      id: styleId,
      styleId,
      offerId,
      supplierName,
      styleName,
      matchedSkuName,
      url1688,
      quote,
      negotiatedFloor,
      riskTags,
      group,
    };
  });
}

function stylesFromRaw(rec: Record<string, unknown>, envelope?: Record<string, unknown>): StyleRow[] {
  if (envelope) {
    const relational = stylesFromRelationalEnvelope(envelope);
    if (relational && relational.length > 0) return relational;
  }
  const relationalSelf = stylesFromRelationalEnvelope(rec);
  if (relationalSelf && relationalSelf.length > 0) return relationalSelf;

  const rows: StyleRow[] = [];
  const buckets =
    asRecord(rec.groups) ??
    asRecord(rec.styleGroups) ??
    asRecord(rec.style_groups) ??
    asRecord(rec.supplierGroups) ??
    asRecord(rec.supplier_groups);
  const readBuckets = (source: Record<string, unknown>) => {
    for (const [key, value] of Object.entries(source)) {
      if (!Array.isArray(value)) continue;
      const group = normalizeGroup(key);
      for (const [index, item] of value.entries()) rows.push(normalizeStyleRow(item, group, rows.length + index));
    }
  };
  if (buckets) readBuckets(buckets);
  const flat = pick(rec, ["styles", "styleRows", "style_rows", "supplierStyles", "supplier_styles", "sourcingStyles"]);
  if (Array.isArray(flat)) {
    for (const [index, item] of flat.entries()) rows.push(normalizeStyleRow(item, undefined, index));
  } else if (isRecord(flat)) readBuckets(flat);
  return rows;
}

function normalizeAlert(
  raw: unknown,
  fallback?: { productId?: string | null; productTitle?: string | null; noonSku?: string | null },
): SourcingAlert {
  const rec = asRecord(raw) ?? {};
  const discoveredPrice = asNumberFromFen(
    rec,
    ["discoveredPrice", "discovered_price", "foundPrice", "found_price", "detectedPrice", "price", "offerPrice"],
    ["discovered_price_fen", "found_price_fen"],
  );
  const currentFloorPrice = asNumberFromFen(
    rec,
    [
      "currentFloorPrice",
      "current_floor_price",
      "publicFloorPrice",
      "public_floor_price",
      "floorPrice",
      "currentFloor",
    ],
    ["current_floor_price_fen", "floor_price_fen"],
  );
  let dropAmount = asNumberFromFen(
    rec,
    ["dropAmount", "drop_amount", "drop", "delta", "amount"],
    ["drop_amount_fen", "drop_fen"],
  );
  let dropPercent = asNumber(pick(rec, ["dropPercent", "drop_percent", "dropPct", "drop_pct", "percent"]));
  if (discoveredPrice !== null && currentFloorPrice !== null) {
    if (dropAmount === null) dropAmount = Math.round((currentFloorPrice - discoveredPrice) * 100) / 100;
    if (dropPercent === null && currentFloorPrice > 0)
      dropPercent = Math.round(((currentFloorPrice - discoveredPrice) / currentFloorPrice) * 1000) / 10;
  }
  const productId = asString(pick(rec, ["productId", "product_id"])) ?? fallback?.productId ?? null;
  const styleName = asString(
    pick(rec, ["styleName", "style_name", "matchedSkuName", "matched_sku_name", "matchedSku", "skuName"]),
  );
  const noonSku = asString(pick(rec, ["noonSku", "noon_sku", "sku"])) ?? fallback?.noonSku ?? null;
  const id =
    asString(pick(rec, ["id", "alertId", "alert_id"])) ??
    `${productId ?? "alert"}-${styleName ?? noonSku ?? "pending"}-${discoveredPrice ?? 0}`;
  return {
    id,
    productId,
    productTitle: asString(pick(rec, ["productTitle", "product_title", "title"])) ?? fallback?.productTitle ?? null,
    noonSku,
    styleId: asString(pick(rec, ["styleId", "style_id"])),
    styleName,
    offerId: asString(pick(rec, ["offerId", "offer_id"])),
    discoveredPrice,
    currentFloorPrice,
    dropAmount,
    dropPercent,
    status: asString(pick(rec, ["status", "state"])) ?? "pending_verify",
    createdAt: asString(pick(rec, ["createdAt", "created_at", "foundAt", "found_at", "detectedAt", "at"])),
    reason: asString(pick(rec, ["reason", "note", "message"])),
  };
}

function normalizeSnapshot(raw: unknown): PriceSnapshot | null {
  const record = typeof raw === "number" ? { price: raw } : asRecord(raw);
  if (!record) return null;
  const price = asNumberFromFen(
    record,
    ["price", "value", "amount", "floorPrice", "floor_price", "effective_price_cny"],
    ["price_fen", "floor_price_fen", "effective_price_fen"],
  );
  if (price === null) return null;
  return {
    at: asString(pick(record, ["at", "time", "checkedAt", "checked_at", "createdAt", "created_at", "date"])) ?? "",
    price,
  };
}

function normalizeCm3(raw: unknown, rec?: Record<string, unknown>): Cm3Conclusion | null {
  if (raw !== null && raw !== undefined) {
    if (typeof raw === "string") {
      const text = asString(raw);
      return text ? { conclusion: text, score: null } : null;
    }
    const obj = asRecord(raw);
    if (obj) {
      const conclusion = asString(
        pick(obj, ["conclusion", "summary", "verdict", "text", "result", "label", "note", "message"]),
      );
      const score = asNumber(pick(obj, ["score", "value", "margin", "ratio", "cm3", "percent"]));
      if (conclusion || score !== null) return { conclusion, score };
    }
  }
  if (rec) {
    const verdict = asString(pick(rec, ["cm3_verdict", "cm3Verdict"]));
    const note = asString(pick(rec, ["cm3_note", "cm3Note"]));
    if (verdict || note) {
      const verdictLabel =
        verdict === "PASS"
          ? "初筛通过"
          : verdict === "CONDITIONAL"
            ? "条件可行"
            : verdict === "FAIL" || verdict === "REJECT"
              ? "利润偏紧"
              : verdict;
      const combined = verdictLabel && note ? `【${verdictLabel}】${note}` : (note ?? verdictLabel);
      return { conclusion: combined, score: null };
    }
  }
  return null;
}

function normalizeProduct(raw: unknown, envelope?: Record<string, unknown>, basePath?: string): SourcingProduct {
  const rec = asRecord(raw) ?? {};
  const merged = envelope ? { ...envelope, ...rec } : rec;
  const noonSku = asString(pick(rec, ["noonSku", "noon_sku", "sku", "skuId", "sku_id"])) ?? "—";
  const id = idOr(pick(rec, ["id", "productId", "product_id"]), noonSku);
  const rawTitle = asString(pick(rec, ["title", "productTitle", "product_title", "name", "noonTitle"]));
  const hasTitle = rawTitle !== null && rawTitle !== noonSku && !/^SKU:/i.test(rawTitle);
  const title = rawTitle ?? noonSku;
  const styles = stylesFromRaw(rec, envelope);
  const alertsRaw = asArray(
    pick(merged, ["alerts", "pendingAlerts", "pending_alerts", "priceAlerts", "lowPriceAlerts"]),
  );
  const snapshotsRaw = asArray(
    pick(merged, ["snapshots", "priceSnapshots", "price_snapshots", "priceHistory", "price_history", "history"]),
  );
  const verifyState = asString(
    pick(rec, [
      "verification_status",
      "verificationStatus",
      "verifyState",
      "verify_state",
      "verificationState",
      "verification_state",
    ]),
  );
  const explicitVerified = asBool(rec.verified) ?? asBool(rec.isVerified);
  const verified =
    explicitVerified ?? (verifyState !== null ? /^(verified|done|true|已核真)$/i.test(verifyState) : false);

  const anchorPrice = asNumber(
    pick(rec, ["anchorPrice", "anchor_price", "noon_price_sar", "noonPriceSar", "noonPrice", "noon_price", "price"]),
  );
  const publicFloorPrice = asNumberFromFen(
    rec,
    [
      "publicFloorPrice",
      "public_floor_price",
      "public_floor_price_cny",
      "publicFloor",
      "public_floor",
      "floorPrice",
      "floor_price",
    ],
    ["public_floor_price_fen", "publicFloorPriceFen"],
  );
  const negotiatedFloorPrice = asNumberFromFen(
    rec,
    [
      "negotiatedFloorPrice",
      "negotiated_floor_price",
      "effective_floor_price_cny",
      "effectiveFloorPriceCny",
      "negotiatedFloor",
      "negotiated_floor",
      "actualFloor",
      "actual_floor",
    ],
    ["effective_floor_price_fen", "effectiveFloorPriceFen", "negotiated_floor_price_fen"],
  );

  const product: SourcingProduct = {
    id,
    noonSku,
    title,
    hasTitle,
    noonUrl: safeHttpUrl(pick(rec, ["noonUrl", "noon_url", "noonLink", "noon_link"])),
    imageUrl:
      safeImageUrl(pick(rec, ["imageUrl", "image_url", "image", "thumbnail", "thumbnailUrl", "mainImage"])) ??
      (basePath &&
      id !== "—" &&
      asString(pick(rec, ["image_path", "imagePath", "anchor_image_path", "anchorImagePath"]))
        ? `${basePath}/api/sourcing/products/${encodeURIComponent(id)}/image`
        : null),
    anchorPrice,
    publicFloorPrice,
    negotiatedFloorPrice,
    verified,
    monitorTier: normalizeTier(pick(rec, ["monitorTier", "monitor_tier", "tier", "monitorLevel", "monitor"])),
    monitorThreshold: asNumberFromFen(
      rec,
      ["monitorThreshold", "monitor_threshold", "alert_drop_cny", "alertDropCny", "threshold"],
      ["alert_drop_fen", "alertDropFen"],
    ),
    lastCheckedAt: asString(
      pick(rec, [
        "lastCheckedAt",
        "last_checked_at",
        "last_sourced_at",
        "lastSourcedAt",
        "last_delta_scan_at",
        "lastDeltaScanAt",
        "lastPricedAt",
        "last_priced_at",
        "checkedAt",
      ]),
    ),
    category: asString(pick(rec, ["category", "categoryName", "category_name"])),
    specKey: asString(pick(rec, ["specKey", "spec_key"])),
    sameModelCriteria: asString(pick(rec, ["sameModelCriteria", "same_model_criteria"])),
    searchTerms: unique(
      stringList(pick(merged, ["searchTerms", "search_terms", "search_keywords", "search_keywords_json", "keywords"])),
    ),
    excludeTerms: unique(
      stringList(
        pick(merged, [
          "excludeTerms",
          "exclude_terms",
          "exclude_keywords",
          "exclude_keywords_json",
          "negativeKeywords",
          "negative_keywords",
        ]),
      ),
    ),
    styles,
    groups: groupStyles(styles),
    snapshots: snapshotsRaw.map(normalizeSnapshot).filter((s): s is PriceSnapshot => s !== null),
    alerts: alertsRaw.map((alert) => normalizeAlert(alert, { productId: id, productTitle: title, noonSku })),
    cm3: normalizeCm3(pick(rec, ["cm3", "cm3Conclusion", "cm3_conclusion", "cm3Result", "cm3_result"]), rec),
    roughProfit: null,
  };
  product.roughProfit = roughProfitForProduct(product);
  return product;
}

function computeCatalogStats(products: SourcingProduct[], totalOverride?: number): CatalogStats {
  let verified = 0;
  let monitoredCore = 0;
  let monitoredActive = 0;
  let richData = 0;
  let pendingAlerts = 0;
  for (const p of products) {
    if (p.verified) verified++;
    if (p.monitorTier === "core") monitoredCore++;
    if (p.monitorTier !== "off") monitoredActive++;
    if (p.verified || p.imageUrl || p.anchorPrice !== null || p.hasTitle) richData++;
    for (const alert of p.alerts) {
      if (alert.status === "pending_verify" || alert.status === "pending") pendingAlerts++;
    }
  }
  return {
    total: totalOverride ?? products.length,
    verified,
    monitoredCore,
    monitoredActive,
    richData,
    pendingAlerts,
  };
}

function richnessScore(p: SourcingProduct): number {
  let score = 0;
  if (p.verified) score += 100;
  if (p.negotiatedFloorPrice !== null || p.publicFloorPrice !== null) score += 30;
  if (p.imageUrl) score += 20;
  if (p.anchorPrice !== null) score += 15;
  if (p.hasTitle) score += 10;
  if (p.monitorTier === "core") score += 8;
  else if (p.monitorTier === "watch") score += 4;
  return score;
}

function sortProducts(list: SourcingProduct[], sort: ProductSortKey = "default"): SourcingProduct[] {
  const copy = [...list];
  if (sort === "margin_desc") {
    copy.sort((a, b) => {
      const ma = a.roughProfit?.netMarginPct ?? -999999;
      const mb = b.roughProfit?.netMarginPct ?? -999999;
      if (mb !== ma) return mb - ma;
      return richnessScore(b) - richnessScore(a);
    });
    return copy;
  }
  if (sort === "floor_asc") {
    copy.sort((a, b) => {
      const fa = a.negotiatedFloorPrice ?? a.publicFloorPrice ?? Number.POSITIVE_INFINITY;
      const fb = b.negotiatedFloorPrice ?? b.publicFloorPrice ?? Number.POSITIVE_INFINITY;
      if (fa !== fb) return fa - fb;
      return richnessScore(b) - richnessScore(a);
    });
    return copy;
  }
  if (sort === "checked_desc") {
    copy.sort((a, b) => {
      const ta = a.lastCheckedAt ? Date.parse(a.lastCheckedAt) || 0 : 0;
      const tb = b.lastCheckedAt ? Date.parse(b.lastCheckedAt) || 0 : 0;
      if (tb !== ta) return tb - ta;
      return richnessScore(b) - richnessScore(a);
    });
    return copy;
  }
  // Smart default: verified first -> rich Noon photo/title/SAR price -> bare backfill SKUs last.
  copy.sort((a, b) => {
    const diff = richnessScore(b) - richnessScore(a);
    if (diff !== 0) return diff;
    const ta = a.lastCheckedAt ? Date.parse(a.lastCheckedAt) || 0 : 0;
    const tb = b.lastCheckedAt ? Date.parse(b.lastCheckedAt) || 0 : 0;
    return tb - ta;
  });
  return copy;
}

function normalizeProductsPage(raw: unknown, params: ProductsQuery = {}, basePath?: string): ProductsPage {
  const isRawArray = Array.isArray(raw);
  const rec = asRecord(raw) ?? {};
  const items = isRawArray ? raw : asArray(pick(rec, ["products", "items", "data", "rows", "list", "results"]));
  const allProducts = items.map((item) => normalizeProduct(item, undefined, basePath));
  const rawTotal = asNumber(pick(rec, ["total", "count", "totalCount", "total_count"])) ?? allProducts.length;
  const stats = computeCatalogStats(allProducts, rawTotal);

  if (isRawArray || allProducts.length > (params.pageSize ?? Number.POSITIVE_INFINITY)) {
    let filtered = allProducts;
    if (params.q) {
      const needle = params.q.toLowerCase();
      filtered = filtered.filter(
        (p) =>
          p.noonSku.toLowerCase().includes(needle) ||
          p.title.toLowerCase().includes(needle) ||
          (p.category?.toLowerCase().includes(needle) ?? false) ||
          p.searchTerms.some((term) => term.toLowerCase().includes(needle)),
      );
    }
    if (params.verify === "verified") filtered = filtered.filter((p) => p.verified);
    else if (params.verify === "pending") filtered = filtered.filter((p) => !p.verified);

    if (params.monitor) filtered = filtered.filter((p) => p.monitorTier === params.monitor);

    if (params.richness === "rich") {
      filtered = filtered.filter((p) => p.verified || Boolean(p.imageUrl) || p.anchorPrice !== null || p.hasTitle);
    }

    const sorted = sortProducts(filtered, params.sort ?? "default");
    const total = sorted.length;
    const pageSize = params.pageSize && params.pageSize > 0 ? params.pageSize : sorted.length || 1;
    const page = Math.max(1, params.page ?? 1);
    const start = (page - 1) * pageSize;
    const paged = params.pageSize ? sorted.slice(start, start + pageSize) : sorted;
    return { products: paged, total, stats, facets: asRecord(rec.facets) ?? {} };
  }

  return { products: allProducts, total: rawTotal, stats, facets: asRecord(rec.facets) ?? {} };
}

function normalizeSupplierStyleRow(raw: unknown, index: number): SupplierStyleRow {
  const rec = asRecord(raw) ?? {};
  const styleName =
    asString(
      pick(rec, ["styleName", "style_name", "matchedSkuName", "matched_sku_name", "name", "title", "skuName"]),
    ) ?? "—";
  const id = asString(pick(rec, ["id", "styleId", "style_id", "offer_id", "offerId"])) ?? `style-${index}`;
  const excludeReason = asString(pick(rec, ["global_exclude_reason", "exclude_reason"]));
  return {
    id,
    styleName,
    matchedSkuName: asString(pick(rec, ["matchedSkuName", "matched_sku_name", "styleName", "style_name"])) ?? styleName,
    quote: asNumberFromFen(
      rec,
      ["quote", "price", "cost", "quotePrice", "real_unit_price_cny"],
      ["real_unit_price_fen", "display_price_fen"],
    ),
    negotiatedFloor: asNumberFromFen(
      rec,
      [
        "negotiatedFloor",
        "negotiated_floor",
        "negotiatedFloorPrice",
        "negotiated_floor_price",
        "actualFloor",
        "effective_price_cny",
      ],
      ["negotiated_price_fen", "effective_price_fen"],
    ),
    riskTags: unique([
      ...stringList(pick(rec, ["riskTags", "risk_tags", "risk_tags_json", "risks", "risk"])),
      ...(excludeReason ? [excludeReason] : []),
    ]),
  };
}

function normalizeSupplier(raw: unknown, envelope?: Record<string, unknown>): SourcingSupplier {
  const rec = asRecord(raw) ?? {};
  const merged = envelope ? { ...envelope, ...rec } : rec;
  const name =
    asString(
      pick(rec, ["company_name", "companyName", "name", "shopName", "shop_name", "supplierName", "supplier_name"]),
    ) ?? "—";
  const id = idOr(pick(rec, ["supplier_id", "supplierId", "id"]), name);
  const offersRaw = asArray(pick(merged, ["offers"]));
  const rawLinks = asArray(
    pick(merged, ["links", "links1688", "links_1688", "urls", "urls1688", "urls_1688", "allLinks"]),
  );
  const offerLinks = offersRaw
    .map((offer) => {
      const offerRec = asRecord(offer);
      return offerRec ? safeHttpUrl(pick(offerRec, ["offer_url", "offerUrl", "url", "url1688"])) : null;
    })
    .filter((u): u is string => u !== null);
  const links = unique([
    ...rawLinks.flatMap((item) => {
      if (typeof item === "string") return [safeHttpUrl(item)].filter((u): u is string => u !== null);
      const linkRec = asRecord(item);
      if (!linkRec) return [];
      const url = safeHttpUrl(pick(linkRec, ["url", "href", "link", "url1688", "offer_url"]));
      return url ? [url] : [];
    }),
    ...offerLinks,
  ]);
  const stylesRaw = asArray(pick(merged, ["styles", "styleRows", "style_rows", "skuRows", "sku_rows"]));
  const styles =
    stylesRaw.length > 0 ? stylesRaw.map(normalizeSupplierStyleRow) : offersRaw.map(normalizeSupplierStyleRow);
  const productsRaw = asArray(
    pick(merged, ["products", "noonProducts", "noon_products", "linkedProducts", "linked_products"]),
  );
  const contactNote = asString(pick(rec, ["contact_note", "contactNote", "note"]));
  const offerCount =
    asNumber(pick(rec, ["offer_count", "offerCount"])) ?? (offersRaw.length > 0 ? offersRaw.length : null);
  const profileRecord = asRecord(pick(merged, ["profile", "factoryProfile", "factory_profile", "factory"])) ?? {};
  const profile = [
    ...(contactNote ? [{ label: "联系备注", value: contactNote }] : []),
    ...(offerCount !== null ? [{ label: "关联链接数", value: String(offerCount) }] : []),
    ...Object.entries(profileRecord)
      .map(([label, value]) => {
        if (typeof value === "string" || typeof value === "number") return { label, value: String(value) };
        return null;
      })
      .filter((item): item is { label: string; value: string } => item !== null),
  ].slice(0, 12);
  const explicitPlaceholder = asBool(pick(rec, ["nameIsPlaceholder", "name_is_placeholder", "placeholderName"]));
  const nameIsPlaceholder =
    explicitPlaceholder ?? (name === "—" || name === "" || /placeholder|待补|缺店名/i.test(name));
  const rawCategories = stringList(pick(rec, ["main_categories_json", "mainCategories", "categories"]));
  const category =
    asString(pick(rec, ["category", "categoryName", "category_name", "mainCategory"])) ??
    (rawCategories.length > 0 ? rawCategories.join(" / ") : null);
  return {
    id,
    name,
    nameIsPlaceholder,
    stage: asString(pick(rec, ["stage", "cooperationStage", "cooperation_stage", "partnerStage"])),
    region: asString(pick(rec, ["region", "area", "province", "city"])),
    category,
    contactNote,
    offerCount,
    links,
    styles,
    products: productsRaw.map((item) => {
      const productRec = asRecord(item) ?? {};
      return {
        id: asString(pick(productRec, ["id", "productId", "product_id"])),
        noonSku: asString(pick(productRec, ["noonSku", "noon_sku", "sku"])),
        title: asString(pick(productRec, ["title", "name", "productTitle", "product_title"])),
      };
    }),
    profile,
    hasDetail:
      asBool(pick(rec, ["hasDetail", "has_detail"])) ??
      Boolean(pick(merged, ["profile", "factory", "styles", "styleRows", "skuRows", "links", "products", "offers"])),
  };
}

function normalizeSuppliersPage(raw: unknown, params: SuppliersQuery = {}): SuppliersPage {
  const isRawArray = Array.isArray(raw);
  const rec = asRecord(raw) ?? {};
  const items = isRawArray ? raw : asArray(pick(rec, ["suppliers", "items", "data", "rows", "list", "results"]));
  const allSuppliers = items.map((item) => normalizeSupplier(item));
  const facets = asRecord(pick(rec, ["facets", "filters"])) ?? rec;
  const facetList = (keys: string[]) => unique(stringList(pick(facets, keys)));

  const allStages = unique([
    ...facetList(["stages", "stageOptions", "stage_options", "cooperationStages"]),
    ...allSuppliers.map((s) => s.stage ?? "").filter(Boolean),
  ]);
  const allRegions = unique([
    ...facetList(["regions", "regionOptions", "region_options", "areas"]),
    ...allSuppliers.map((s) => s.region ?? "").filter(Boolean),
  ]);
  const allCategories = unique([
    ...facetList(["categories", "categoryOptions", "category_options"]),
    ...allSuppliers.map((s) => s.category ?? "").filter(Boolean),
  ]);

  if (isRawArray || allSuppliers.length > (params.pageSize ?? Number.POSITIVE_INFINITY)) {
    let filtered = allSuppliers;
    if (params.q) {
      const needle = params.q.toLowerCase();
      filtered = filtered.filter(
        (s) =>
          s.name.toLowerCase().includes(needle) ||
          (s.region?.toLowerCase().includes(needle) ?? false) ||
          (s.category?.toLowerCase().includes(needle) ?? false) ||
          (s.contactNote?.toLowerCase().includes(needle) ?? false),
      );
    }
    if (params.stage) filtered = filtered.filter((s) => s.stage === params.stage);
    if (params.region) filtered = filtered.filter((s) => s.region === params.region);
    if (params.category) filtered = filtered.filter((s) => s.category === params.category);
    if (params.nameIsPlaceholder) filtered = filtered.filter((s) => s.nameIsPlaceholder);

    filtered = [...filtered].sort((a, b) => {
      if (a.nameIsPlaceholder !== b.nameIsPlaceholder) return a.nameIsPlaceholder ? 1 : -1;
      const oa = a.offerCount ?? 0;
      const ob = b.offerCount ?? 0;
      if (ob !== oa) return ob - oa;
      return a.name.localeCompare(b.name);
    });

    const total = filtered.length;
    const pageSize = params.pageSize && params.pageSize > 0 ? params.pageSize : filtered.length || 1;
    const page = Math.max(1, params.page ?? 1);
    const start = (page - 1) * pageSize;
    const paged = params.pageSize ? filtered.slice(start, start + pageSize) : filtered;
    return {
      suppliers: paged,
      total,
      stages: allStages,
      regions: allRegions,
      categories: allCategories,
    };
  }

  const total = asNumber(pick(rec, ["total", "count", "totalCount", "total_count"])) ?? allSuppliers.length;
  return {
    suppliers: allSuppliers,
    total,
    stages: allStages,
    regions: allRegions,
    categories: allCategories,
  };
}

function normalizeRun(raw: unknown, index: number): SentinelRun {
  const rec = asRecord(raw) ?? {};
  const status = asString(pick(rec, ["status", "state", "result"])) ?? "done";
  const circuitBroken =
    asBool(pick(rec, ["circuitBroken", "circuit_broken", "circuitOpen", "circuit_open"])) ?? /circuit/i.test(status);
  return {
    id: asString(pick(rec, ["id", "runId", "run_id", "batchId", "batch_id"])) ?? `run-${index}`,
    startedAt: asString(pick(rec, ["startedAt", "started_at", "createdAt", "created_at", "at", "time"])),
    finishedAt: asString(pick(rec, ["finishedAt", "finished_at", "endedAt", "ended_at"])),
    status,
    scanned: asNumber(pick(rec, ["scanned", "scannedCount", "scanned_count", "count", "total", "checked"])) ?? 0,
    alerts: asNumber(pick(rec, ["alerts", "alertsFound", "alerts_found", "alertsCount", "hitCount"])) ?? 0,
    circuitBroken,
    message: asString(pick(rec, ["message", "note", "reason", "error"])),
  };
}

function normalizeCircuits(raw: unknown): CircuitAlert[] {
  return asArray(raw).map((item, index) => {
    if (typeof item === "string") return { id: `circuit-${index}`, message: item, status: null, at: null };
    const rec = asRecord(item) ?? {};
    return {
      id: asString(pick(rec, ["id", "circuitId", "circuit_id"])) ?? `circuit-${index}`,
      message: asString(pick(rec, ["message", "reason", "note", "error", "description"])),
      status: asString(pick(rec, ["status", "state"])),
      at: asString(pick(rec, ["at", "createdAt", "created_at", "openedAt", "opened_at", "time"])),
    };
  });
}

function normalizeSentinel(raw: unknown, basePath?: string): SentinelData {
  if (Array.isArray(raw)) {
    const runs = raw.map(normalizeRun);
    const circuits = runs
      .filter((run) => run.circuitBroken)
      .map((run) => ({ id: `circuit-${run.id}`, message: run.message, status: run.status, at: run.startedAt }));
    return { alerts: [], runs, pool: [], circuits };
  }
  const rec = asRecord(raw) ?? {};
  const alertsRaw = asArray(
    pick(rec, ["alerts", "pendingAlerts", "pending_alerts", "pendingVerify", "pending_verify", "queue"]),
  );
  const alerts = alertsRaw
    .map((item) => normalizeAlert(item))
    .filter((alert) => alert.status === "pending_verify" || alert.status === "pending" || alert.status === "");
  const runs = asArray(pick(rec, ["runs", "runsHistory", "history", "batches", "sentinelRuns"])).map(normalizeRun);
  const poolRaw = asArray(pick(rec, ["pool", "monitorPool", "monitor_pool", "monitored", "monitorProducts"]));
  const pool = poolRaw.map((item) => normalizeProduct(item, undefined, basePath));
  let circuits = normalizeCircuits(
    pick(rec, ["circuits", "circuitAlerts", "circuit_alerts", "circuitBreakers", "breakers"]),
  );
  if (circuits.length === 0)
    circuits = runs
      .filter((run) => run.circuitBroken)
      .map((run) => ({ id: `circuit-${run.id}`, message: run.message, status: run.status, at: run.startedAt }));
  return { alerts, runs, pool, circuits };
}

function normalizeRadarItem(raw: unknown, index: number): RadarItem {
  const rec = asRecord(raw) ?? {};
  const title = asString(pick(rec, ["title", "name", "noteTitle", "note_title", "productTitle", "product_title"]));
  const sku = asString(pick(rec, ["noonSku", "noon_sku", "sku", "skuId"]));
  const keyword = asString(pick(rec, ["keyword", "term", "word", "query"]));
  const note = asString(pick(rec, ["note", "content", "desc", "description", "summary", "text"]));
  return {
    key: asString(pick(rec, ["id", "noonSku", "noon_sku", "sku", "keyword"])) ?? `${index}`,
    title: title ?? note ?? keyword ?? sku,
    sku,
    url: safeHttpUrl(pick(rec, ["noonUrl", "noon_url", "url", "link"])),
    imageUrl: safeImageUrl(pick(rec, ["imageUrl", "image_url", "image", "thumbnail", "cover", "coverUrl"])),
    price: asNumber(pick(rec, ["price", "currentPrice", "current_price", "salePrice", "sale_price"])),
    keyword,
    note,
    raw: rec,
  };
}

function normalizeRadarList(raw: unknown): RadarItem[] {
  if (Array.isArray(raw)) return raw.map(normalizeRadarItem);
  const rec = asRecord(raw);
  if (!rec) return [];
  const list = pick(rec, [
    "items",
    "list",
    "rows",
    "radar",
    "notes",
    "keywords",
    "candidates",
    "runs",
    "results",
    "data",
  ]);
  if (Array.isArray(list)) return list.map(normalizeRadarItem);
  if (Object.keys(rec).length === 0) return [];
  return [normalizeRadarItem(rec, 0)];
}

function normalizeCheckDuplicate(raw: unknown): CheckDuplicateResult {
  const rec = asRecord(raw) ?? {};
  const data = asRecord(rec.data) ?? rec;
  const visualRec = asRecord(
    pick(data, ["visualMatch", "visual_match", "visual", "visualCandidate", "candidateVisual"]) ??
      (asString(pick(data, ["duplicateType", "duplicate_type", "matchType", "match_type"]))?.includes("visual")
        ? data
        : null),
  );
  const productRec = asRecord(pick(data, ["product", "matchedProduct", "matched_product", "existing", "candidate"]));
  const productId =
    asString(pick(data, ["productId", "product_id", "matchedProductId", "matched_product_id", "existingProductId"])) ??
    asString(pick(productRec ?? {}, ["id", "productId", "product_id"])) ??
    null;
  const visualCandidateId =
    asString(pick(visualRec ?? {}, ["candidateProductId", "candidate_product_id", "productId", "product_id"])) ??
    productId;
  const poolRaw = asArray(
    pick(visualRec ?? {}, [
      "pool",
      "sources",
      "historicalSources",
      "historical_sources",
      "supplierPool",
      "supplier_pool",
    ]) ?? pick(data, ["pool", "sources", "historicalSources"]),
  );
  const pool: VisualPoolItem[] = poolRaw.map((item) => {
    const row = asRecord(item) ?? {};
    return {
      supplier: asString(pick(row, ["supplierName", "supplier_name", "supplier", "shopName", "name", "company_name"])),
      styleName: asString(
        pick(row, ["styleName", "style_name", "matchedSkuName", "matched_sku_name", "name", "title"]),
      ),
      price: asNumberFromFen(
        row,
        ["price", "quote", "negotiatedFloor", "negotiated_floor", "floorPrice"],
        ["effective_price_fen", "negotiated_price_fen"],
      ),
    };
  });
  const queryImageSha256 =
    asString(
      pick(visualRec ?? {}, ["queryImageSha256", "query_image_sha256", "imageSha256", "image_sha256", "querySha256"]),
    ) ??
    asString(pick(data, ["queryImageSha256", "query_image_sha256", "imageSha256"])) ??
    "";
  const visual: VisualMatchInfo | null =
    visualRec || queryImageSha256
      ? {
          queryImageUrl: safeImageUrl(
            pick(visualRec ?? {}, ["queryImageUrl", "query_image_url"]) ??
              pick(data, ["queryImageUrl", "query_image_url"]),
          ),
          queryImageSha256,
          candidateProductId: visualCandidateId ?? productId ?? "",
          candidateTitle:
            asString(pick(visualRec ?? {}, ["candidateTitle", "candidate_title", "title"])) ??
            asString(pick(productRec ?? {}, ["title", "name"])),
          hitImageUrl: safeImageUrl(
            pick(visualRec ?? {}, [
              "hitImageUrl",
              "hit_image_url",
              "candidateImageUrl",
              "candidate_image_url",
              "imageUrl",
            ]) ?? pick(data, ["hitImageUrl", "hit_image_url", "candidateImageUrl"]),
          ),
          hammingDistance: asNumber(
            pick(visualRec ?? {}, ["hammingDistance", "hamming_distance", "distance", "hamming"]) ??
              pick(data, ["hammingDistance", "hamming_distance"]),
          ),
          matchLevel: asString(pick(visualRec ?? {}, ["matchLevel", "match_level", "level", "grade"])),
          pool,
        }
      : null;
  const matchedFlag =
    asBool(pick(data, ["matched", "hit", "duplicate", "exists", "isDuplicate"])) ??
    (asString(pick(data, ["result", "status"])) === "matched" ? true : null);
  const matched = matchedFlag ?? Boolean(productId || visual);
  const candidateRec = asRecord(pick(data, ["candidate", "info", "detail", "productInfo"])) ?? productRec ?? data;
  const detail = {
    sku:
      asString(pick(candidateRec, ["noonSku", "noon_sku", "sku"])) ??
      asString(pick(data, ["noonSku", "noon_sku", "sku"])),
    title: asString(pick(candidateRec, ["title", "name", "productTitle"])) ?? asString(pick(data, ["title"])),
    price:
      asNumber(pick(candidateRec, ["price", "anchorPrice", "anchor_price", "noon_price_sar"])) ??
      asNumber(pick(data, ["price"])),
  };
  return {
    matched,
    productId,
    visual,
    jobId: asString(pick(data, ["jobId", "job_id"])),
    message: asString(pick(data, ["message", "msg", "note"])),
    detail: detail.sku || detail.title || detail.price !== null ? detail : null,
  };
}

function normalizeJobAccepted(raw: unknown): JobAccepted {
  const rec = asRecord(raw) ?? {};
  const data = asRecord(rec.data) ?? rec;
  const jobId =
    asString(pick(data, ["jobId", "job_id", "id", "taskId", "task_id"])) ??
    (asNumber(pick(data, ["jobId", "job_id"])) !== null ? String(asNumber(pick(data, ["jobId", "job_id"]))) : null);
  return { jobId, raw };
}

function normalizeJob(raw: unknown, fallbackId: string): JobState {
  const rec = asRecord(raw) ?? {};
  const data = asRecord(rec.job) ?? rec;
  const statusRaw = asString(pick(data, ["status", "state"])) ?? "";
  const status = statusRaw.toLowerCase();
  const circuitBroken =
    asBool(pick(data, ["circuitBroken", "circuit_broken", "circuitOpen", "circuit_open"])) ??
    status.includes("circuit");
  const errorValue = data.error;
  const message =
    asString(pick(data, ["message", "note", "detail"])) ??
    (typeof errorValue === "string" ? errorValue : asString(pick(asRecord(errorValue) ?? {}, ["code", "message"])));
  return {
    status: status || (circuitBroken ? "circuit_broken" : "running"),
    jobId: idOr(pick(data, ["jobId", "job_id", "id"]), fallbackId),
    result: data.result ?? data.output ?? null,
    circuitBroken,
    message,
  };
}

function newIdempotencyKey(): string {
  const cryptoApi = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (cryptoApi?.randomUUID) return cryptoApi.randomUUID();
  return `sourcing-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function queryString(params: Record<string, string | number | boolean | undefined | null>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === "") continue;
    search.set(key, String(value));
  }
  const text = search.toString();
  return text ? `?${text}` : "";
}

function wait(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Same-origin client for the sourcing module; the base URL goes through the workspace's authenticated proxy. */
export class SourcingClient {
  readonly base: string;
  private readonly fetcher: (input: string, init: RequestInit) => Promise<Response>;

  constructor(
    readonly orgId: string,
    fetcher?: (input: string, init: RequestInit) => Promise<Response>,
  ) {
    this.base = `/api/app/organizations/${encodeURIComponent(orgId)}/ecom`;
    this.fetcher = fetcher ?? ((input, init) => globalThis.fetch(input, init));
  }

  private path(path: string, query?: Record<string, string | number | boolean | undefined | null>): string {
    return `${this.base}${path}${query ? queryString(query) : ""}`;
  }

  private async request<T>(
    method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
    path: string,
    options: {
      json?: unknown;
      query?: Record<string, string | number | boolean | undefined | null>;
      signal?: AbortSignal;
      idempotencyKey?: string;
    } = {},
  ): Promise<T> {
    const headers: Record<string, string> = { Accept: "application/json" };
    const init: RequestInit = {
      method,
      headers,
      credentials: "same-origin",
      signal: options.signal,
    };
    if (method !== "GET") {
      headers["Content-Type"] = "application/json";
      headers["Idempotency-Key"] = options.idempotencyKey ?? newIdempotencyKey();
      init.body = JSON.stringify(options.json ?? {});
    }
    let response: Response;
    try {
      response = await this.fetcher(this.path(path, options.query), init);
    } catch (cause) {
      if (options.signal?.aborted) throw cause;
      throw new NetworkError(cause);
    }
    const text = await response.text();
    let data: unknown;
    if (text) {
      try {
        data = JSON.parse(text) as unknown;
      } catch {
        data = text;
      }
    }
    if (!response.ok) {
      const outer = asRecord(data);
      const inner = asRecord(outer?.error);
      const detail = inner ?? outer ?? {};
      const code = asString(detail.code) ?? `http_${response.status}`;
      const message = asString(detail.message) ?? response.statusText ?? "Request failed";
      const params = asRecord(detail.params) ?? undefined;
      const retryAfter = Number(response.headers.get("retry-after"));
      throw new ApiError(
        response.status,
        code,
        message,
        params,
        Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : undefined,
      );
    }
    return data as T;
  }

  async config(signal?: AbortSignal): Promise<SourcingConfig> {
    return normalizeConfig(await this.request<unknown>("GET", "/config", { signal }));
  }

  async products(params: ProductsQuery = {}, signal?: AbortSignal): Promise<ProductsPage> {
    const raw = await this.request<unknown>("GET", "/api/sourcing/products", {
      signal,
      query: {
        q: params.q,
        verify: params.verify,
        page: params.page,
        pageSize: params.pageSize,
      },
    });
    return normalizeProductsPage(raw, params, this.base);
  }

  async product(id: string, signal?: AbortSignal): Promise<SourcingProduct> {
    const raw = await this.request<unknown>("GET", `/api/sourcing/products/${encodeURIComponent(id)}`, { signal });
    const rec = asRecord(raw) ?? {};
    const inner = pick(rec, ["product", "data", "item"]);
    const source = asRecord(inner) ?? rec;
    return normalizeProduct(source, rec, this.base);
  }

  async checkDuplicate(input: CheckDuplicateInput, signal?: AbortSignal): Promise<CheckDuplicateResult> {
    const payload: Record<string, unknown> = {};
    if (input.noonSku) payload.noonSku = input.noonSku;
    if (input.noonUrl) payload.noonUrl = input.noonUrl;
    if (input.title) payload.title = input.title;
    if (input.price !== undefined && Number.isFinite(input.price)) payload.price = input.price;
    if (input.imageBase64) payload.imageBase64 = input.imageBase64;
    if (input.imageMimeType) payload.imageMimeType = input.imageMimeType;
    const raw = await this.request<unknown>("POST", "/api/sourcing/check-duplicate", { json: payload, signal });
    return normalizeCheckDuplicate(raw);
  }

  async visualFeedback(
    input: {
      queryImageSha256: string;
      candidateProductId: string;
      userAction: VisualFeedbackAction;
      styleId?: string;
      note?: string;
    },
    signal?: AbortSignal,
  ): Promise<void> {
    const payload: Record<string, unknown> = {
      queryImageSha256: input.queryImageSha256,
      candidateProductId: input.candidateProductId,
      userAction: input.userAction,
    };
    if (input.styleId) payload.styleId = input.styleId;
    if (input.note) payload.note = input.note;
    await this.request<unknown>("POST", "/api/sourcing/visual-feedback", { json: payload, signal });
  }

  async findSuppliers(
    productId: string,
    options: { force?: boolean; signal?: AbortSignal } = {},
  ): Promise<JobAccepted> {
    const raw = await this.request<unknown>(
      "POST",
      `/api/sourcing/products/${encodeURIComponent(productId)}/find-suppliers`,
      { json: { force: options.force === true }, signal: options.signal },
    );
    return normalizeJobAccepted(raw);
  }

  async deltaScan(productId: string, options: { signal?: AbortSignal } = {}): Promise<JobAccepted> {
    const raw = await this.request<unknown>(
      "POST",
      `/api/sourcing/products/${encodeURIComponent(productId)}/delta-scan`,
      {
        json: {},
        signal: options.signal,
      },
    );
    return normalizeJobAccepted(raw);
  }

  async job(jobId: string, signal?: AbortSignal): Promise<JobState> {
    const raw = await this.request<unknown>("GET", `/api/sourcing/jobs/${encodeURIComponent(jobId)}`, { signal });
    return normalizeJob(raw, jobId);
  }

  /** Polls a 202 job until it finishes, fails or trips the upstream circuit. */
  async waitJob(
    jobId: string,
    options: { signal?: AbortSignal; intervalMs?: number; attempts?: number; onUpdate?: (job: JobState) => void } = {},
  ): Promise<JobState> {
    const interval = options.intervalMs ?? 900;
    const attempts = options.attempts ?? 120;
    for (let i = 0; i < attempts; i++) {
      const job = await this.job(jobId, options.signal);
      options.onUpdate?.(job);
      if (job.circuitBroken || job.status === "circuit_broken" || job.status === "circuit_open")
        throw new ApiError(502, "ecom_circuit_broken", "The sourcing service paused new jobs");
      if (["succeeded", "success", "done", "completed", "ok"].includes(job.status)) return job;
      if (["failed", "error", "canceled", "cancelled"].includes(job.status))
        throw new ApiError(502, "ecom_job_failed", "The sourcing job failed");
      await wait(interval, options.signal);
    }
    throw new ApiError(504, "ecom_job_timeout", "The sourcing job took too long");
  }

  async updateMonitor(productId: string, input: MonitorInput, signal?: AbortSignal): Promise<void> {
    await this.request<unknown>("PATCH", `/api/sourcing/products/${encodeURIComponent(productId)}/monitor`, {
      json: {
        tier: input.tier,
        threshold: input.threshold,
        searchTerms: input.searchTerms,
        excludeTerms: input.excludeTerms,
      },
      signal,
    });
  }

  async recordNegotiation(offerId: string, input: NegotiationInput, signal?: AbortSignal): Promise<void> {
    await this.request<unknown>("PATCH", `/api/sourcing/offers/${encodeURIComponent(offerId)}/negotiation`, {
      json: input,
      signal,
    });
  }

  async suppliers(params: SuppliersQuery = {}, signal?: AbortSignal): Promise<SuppliersPage> {
    const raw = await this.request<unknown>("GET", "/api/sourcing/suppliers", {
      signal,
      query: {
        q: params.q,
        stage: params.stage,
        region: params.region,
        category: params.category,
        nameIsPlaceholder: params.nameIsPlaceholder === true ? "true" : undefined,
        page: params.page,
        pageSize: params.pageSize,
      },
    });
    return normalizeSuppliersPage(raw, params);
  }

  async supplier(id: string, signal?: AbortSignal): Promise<SourcingSupplier> {
    const raw = await this.request<unknown>("GET", `/api/sourcing/suppliers/${encodeURIComponent(id)}`, { signal });
    const rec = asRecord(raw) ?? {};
    const inner = pick(rec, ["supplier", "data", "item"]);
    return normalizeSupplier(inner ?? rec, rec);
  }

  exportCsvUrl(params: SuppliersQuery = {}): string {
    return this.path("/api/sourcing/export.csv", {
      q: params.q,
      stage: params.stage,
      region: params.region,
      category: params.category,
      nameIsPlaceholder: params.nameIsPlaceholder === true ? "true" : undefined,
    });
  }

  async sentinel(signal?: AbortSignal): Promise<SentinelData> {
    return normalizeSentinel(await this.request<unknown>("GET", "/api/sourcing/sentinel/runs", { signal }), this.base);
  }

  async resolveAlert(alertId: string, input: AlertResolveInput, signal?: AbortSignal): Promise<void> {
    await this.request<unknown>("POST", `/api/sourcing/alerts/${encodeURIComponent(alertId)}/resolve`, {
      json: input,
      signal,
    });
  }

  private async hub<T>(path: string, signal?: AbortSignal): Promise<T> {
    const raw = await this.request<unknown>("GET", path, { signal });
    const rec = asRecord(raw);
    if (rec && Object.hasOwn(rec, "code")) {
      const code = rec.code;
      const ok =
        code === 0 ||
        code === 200 ||
        code === "0" ||
        code === "200" ||
        code === "ok" ||
        code === "success" ||
        code === true;
      if (!ok) throw new ApiError(502, "selection_hub_error", asString(rec.msg) ?? "Selection hub error");
    }
    return (rec && Object.hasOwn(rec, "data") ? rec.data : raw) as T;
  }

  async radarNoon(signal?: AbortSignal): Promise<RadarItem[]> {
    return normalizeRadarList(await this.hub<unknown>("/api/selection-hub/noon/radar", signal));
  }

  async radarAllCategories(signal?: AbortSignal): Promise<RadarItem[]> {
    return normalizeRadarList(await this.hub<unknown>("/api/selection-hub/noon/allcat", signal));
  }

  async radarKeywords(signal?: AbortSignal): Promise<RadarItem[]> {
    return normalizeRadarList(await this.hub<unknown>("/api/selection-hub/xhs/keywords", signal));
  }

  async radarNotes(signal?: AbortSignal): Promise<RadarItem[]> {
    return normalizeRadarList(await this.hub<unknown>("/api/selection-hub/xhs/notes", signal));
  }

  async selectionOverview(signal?: AbortSignal): Promise<unknown> {
    return this.hub<unknown>("/api/selection-hub/overview", signal);
  }

  async monitorRuns(signal?: AbortSignal): Promise<RadarItem[]> {
    return normalizeRadarList(await this.hub<unknown>("/api/selection-monitor/runs", signal));
  }

  async monitorCandidates(signal?: AbortSignal): Promise<RadarItem[]> {
    return normalizeRadarList(await this.hub<unknown>("/api/selection-monitor/candidates", signal));
  }
}

/** The sourcing error's words: known proxy/job codes first, the app's own errors otherwise. */
export function sourcingErrorText(t: TFunction, error: unknown): string {
  if (error instanceof SourcingImageError) return t("sourcing.errors.image");
  if (error instanceof ApiError) {
    if (error.code === "ecom_not_configured") return t("sourcing.offline.notConfigured");
    if (error.code === "ecom_upstream_offline" || error.code === "ecom_upstream_error")
      return t("sourcing.offline.body");
    if (error.code === "ecom_upstream_timeout") return t("sourcing.offline.timeout");
    if (error.code === "ecom_org_forbidden") return t("sourcing.errors.forbidden");
    if (error.code === "ecom_job_failed" || error.code === "ecom_job_timeout") return t("sourcing.errors.job");
    if (error.code === "ecom_circuit_broken") return t("sourcing.errors.circuit");
    if (error.code === "selection_hub_error") return t("sourcing.radar.offline");
  }
  return errorText(t, error);
}

export type OfflineKind = "notConfigured" | "offline" | "timeout" | "upstream";

/** Whether the error means the sourcing service is unconfigured or unreachable (the page shows its offline banner). */
export function offlineKindOf(error: unknown): OfflineKind | null {
  if (error instanceof ApiError) {
    if (error.code === "ecom_not_configured") return "notConfigured";
    if (error.code === "ecom_upstream_offline") return "offline";
    if (error.code === "ecom_upstream_timeout") return "timeout";
    if (error.code === "ecom_upstream_error") return "upstream";
    return null;
  }
  if (error instanceof NetworkError || error instanceof TypeError) return "offline";
  return null;
}

export function offlineText(t: TFunction, kind: OfflineKind): string {
  if (kind === "notConfigured") return t("sourcing.offline.notConfigured");
  if (kind === "timeout") return t("sourcing.offline.timeout");
  return t("sourcing.offline.body");
}

export interface SourcingQueryState<T> {
  data: T | undefined;
  error: unknown;
  loading: boolean;
  reload: () => void;
}

/** A small async resource with cancellation and a reload trigger (the page has a few independent reads). */
export function useSourcingQuery<T>(
  load: (signal: AbortSignal) => Promise<T>,
  deps: readonly unknown[],
  enabled = true,
): SourcingQueryState<T> {
  const [state, setState] = useState<{ data?: T; error?: unknown; loading: boolean }>({ loading: enabled });
  const [nonce, setNonce] = useState(0);
  const loadRef = useRef(load);
  loadRef.current = load;
  useEffect(() => {
    // The nonce is the reload trigger: bumping it re-runs this effect with the caller's keys.
    void nonce;
    if (!enabled) {
      setState({ data: undefined, loading: false });
      return;
    }
    const controller = new AbortController();
    setState((prev) => ({ data: prev.data, loading: true }));
    loadRef.current(controller.signal).then(
      (data) => {
        if (!controller.signal.aborted) setState({ data, loading: false });
      },
      (error: unknown) => {
        if (!controller.signal.aborted) setState((prev) => ({ data: prev.data, error, loading: false }));
      },
    );
    return () => controller.abort();
  }, [enabled, nonce, ...deps]);
  const reload = useCallback(() => setNonce((n) => n + 1), []);
  return { data: state.data, error: state.error, loading: state.loading, reload };
}

async function decodeImage(file: File): Promise<{
  source: CanvasImageSource;
  width: number;
  height: number;
  release: () => void;
}> {
  if (typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(file);
      return { source: bitmap, width: bitmap.width, height: bitmap.height, release: () => bitmap.close() };
    } catch {
      // Fall through to an Image element: some browsers refuse blobs createImageBitmap takes.
    }
  }
  if (typeof Image === "undefined" || typeof URL === "undefined" || typeof URL.createObjectURL !== "function")
    throw new SourcingImageError("decode");
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    const loaded = new Promise<void>((resolve, reject) => {
      image.onload = () => resolve();
      image.onerror = () => reject(new SourcingImageError("decode"));
    });
    image.src = url;
    await loaded;
    const width = image.naturalWidth || image.width;
    const height = image.naturalHeight || image.height;
    if (!width || !height) throw new SourcingImageError("decode");
    return { source: image, width, height, release: () => URL.revokeObjectURL(url) };
  } catch (error) {
    URL.revokeObjectURL(url);
    throw error instanceof SourcingImageError ? error : new SourcingImageError("decode");
  }
}

function canvasToBlob(canvas: HTMLCanvasElement, type: string, quality: number): Promise<Blob | null> {
  return new Promise((resolve) => canvas.toBlob((blob) => resolve(blob), type, quality));
}

async function blobToBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/**
 * Shrinks a chosen picture with Canvas and encodes the result as base64 JPEG under 2 MiB, so the JSON request to
 * check-duplicate never carries an oversized image. Throws SourcingImageError when it can't decode or still too big.
 */
export async function compressImageToBase64(
  file: File,
): Promise<{ imageBase64: string; imageMimeType: string; bytes: number }> {
  const decoded = await decodeImage(file);
  try {
    if (typeof document === "undefined" || typeof document.createElement !== "function")
      throw new SourcingImageError("decode");
    const canvas = document.createElement("canvas");
    if (typeof canvas.toBlob !== "function") throw new SourcingImageError("decode");
    const context = canvas.getContext("2d");
    if (!context) throw new SourcingImageError("decode");
    const longest = Math.max(decoded.width, decoded.height);
    const scales = [1, 0.8, 0.62, 0.48, 0.36, 0.26];
    const qualities = [0.9, 0.78, 0.66, 0.54, 0.42, 0.3];
    for (const baseScale of scales) {
      const scale = Math.min(baseScale, 2400 / longest);
      const width = Math.max(1, Math.round(decoded.width * scale));
      const height = Math.max(1, Math.round(decoded.height * scale));
      canvas.width = width;
      canvas.height = height;
      context.fillStyle = "white";
      context.fillRect(0, 0, width, height);
      context.drawImage(decoded.source, 0, 0, width, height);
      for (const quality of qualities) {
        const blob = await canvasToBlob(canvas, "image/jpeg", quality);
        if (!blob || blob.size > MAX_IMAGE_BYTES) continue;
        return { imageBase64: await blobToBase64(blob), imageMimeType: "image/jpeg", bytes: blob.size };
      }
    }
    throw new SourcingImageError("too_large");
  } finally {
    decoded.release();
  }
}
