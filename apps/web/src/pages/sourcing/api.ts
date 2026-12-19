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
export type VerifyFilter = "all" | "verified" | "pending";
export type StyleGroup = "a_stable" | "floor" | "b_pending" | "excluded";
export type VisualFeedbackAction = "reused" | "rejected_different_model" | "forced_research";
export type SentinelTierRole = "primary" | "watch" | "pending";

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
  noonUrl: string | null;
  imageUrl: string | null;
  anchorPrice: number | null;
  publicFloorPrice: number | null;
  negotiatedFloorPrice: number | null;
  verified: boolean;
  monitorTier: MonitorTier;
  monitorThreshold: number | null;
  lastCheckedAt: string | null;
  searchTerms: string[];
  excludeTerms: string[];
  styles: StyleRow[];
  groups: StyleGroups;
  snapshots: PriceSnapshot[];
  alerts: SourcingAlert[];
  cm3: Cm3Conclusion | null;
}

export interface ProductsPage {
  products: SourcingProduct[];
  total: number;
  facets: Record<string, unknown>;
}

export interface ProductsQuery {
  q?: string;
  verify?: Exclude<VerifyFilter, "all">;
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
const asBool = (value: unknown): boolean | null => (typeof value === "boolean" ? value : null);
const pick = (rec: Record<string, unknown>, keys: readonly string[]): unknown => {
  for (const key of keys) if (rec[key] !== undefined && rec[key] !== null) return rec[key];
  return undefined;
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
    return value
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
    if (value === "core" || value === "focus" || value === "重点") return "core";
    if (value === "watch" || value === "monitor" || value === "关注") return "watch";
  }
  return "off";
}

function normalizeGroup(raw: unknown): StyleGroup {
  const value = asString(raw)?.toLowerCase() ?? "";
  if (value.startsWith("floor")) return "floor";
  if (value.startsWith("b_pending") || value.startsWith("pending") || value.startsWith("b_")) return "b_pending";
  if (value.startsWith("excluded") || value.startsWith("exclude")) return "excluded";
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
    pick(rec, ["url1688", "url_1688", "link1688", "link_1688", "alibabaUrl", "alibaba_url", "1688Url", "url", "link"]),
  );
  return {
    id: asString(rec.id) ?? styleId,
    styleId,
    offerId: asString(pick(rec, ["offerId", "offer_id", "offerID", "id"])) ?? styleId,
    supplierName:
      asString(pick(rec, ["supplierName", "supplier_name", "shopName", "shop_name", "companyName"])) ??
      asString(pick(supplier ?? {}, ["name", "shopName", "supplierName"])) ??
      "—",
    styleName,
    matchedSkuName:
      asString(
        pick(rec, ["matchedSkuName", "matched_sku_name", "matchedSku", "matched_sku", "styleName", "style_name"]),
      ) ?? styleName,
    url1688,
    quote: asNumber(pick(rec, ["quote", "quotePrice", "quote_price", "price", "cost", "costPrice"])),
    negotiatedFloor: asNumber(
      pick(rec, [
        "negotiatedFloor",
        "negotiated_floor",
        "negotiatedFloorPrice",
        "negotiated_floor_price",
        "actualFloor",
        "actual_floor",
        "negotiatedPrice",
      ]),
    ),
    riskTags: unique(stringList(pick(rec, ["riskTags", "risk_tags", "risks", "risk", "flags"]))),
    group: groupSource,
  };
}

function groupStyles(styles: StyleRow[]): StyleGroups {
  const groups: StyleGroups = { a_stable: [], floor: [], b_pending: [], excluded: [] };
  for (const row of styles) groups[row.group].push(row);
  return groups;
}

function stylesFromRaw(rec: Record<string, unknown>): StyleRow[] {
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
  const discoveredPrice = asNumber(
    pick(rec, [
      "discoveredPrice",
      "discovered_price",
      "foundPrice",
      "found_price",
      "detectedPrice",
      "price",
      "offerPrice",
    ]),
  );
  const currentFloorPrice = asNumber(
    pick(rec, [
      "currentFloorPrice",
      "current_floor_price",
      "publicFloorPrice",
      "public_floor_price",
      "floorPrice",
      "currentFloor",
    ]),
  );
  let dropAmount = asNumber(pick(rec, ["dropAmount", "drop_amount", "drop", "delta", "amount"]));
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
  const price = asNumber(pick(record, ["price", "value", "amount", "floorPrice", "floor_price"]));
  if (price === null) return null;
  return {
    at: asString(pick(record, ["at", "time", "checkedAt", "checked_at", "createdAt", "created_at", "date"])) ?? "",
    price,
  };
}

function normalizeCm3(raw: unknown): Cm3Conclusion | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "string") return asString(raw) ? { conclusion: asString(raw), score: null } : null;
  const rec = asRecord(raw);
  if (!rec) return null;
  const conclusion = asString(
    pick(rec, ["conclusion", "summary", "verdict", "text", "result", "label", "note", "message"]),
  );
  const score = asNumber(pick(rec, ["score", "value", "margin", "ratio", "cm3", "percent"]));
  if (!conclusion && score === null) return null;
  return { conclusion, score };
}

function normalizeProduct(raw: unknown): SourcingProduct {
  const rec = asRecord(raw) ?? {};
  const noonSku = asString(pick(rec, ["noonSku", "noon_sku", "sku", "skuId", "sku_id"])) ?? "—";
  const id = idOr(pick(rec, ["id", "productId", "product_id"]), noonSku);
  const title = asString(pick(rec, ["title", "productTitle", "product_title", "name", "noonTitle"])) ?? noonSku;
  const styles = stylesFromRaw(rec);
  const alertsRaw = asArray(pick(rec, ["alerts", "pendingAlerts", "pending_alerts", "priceAlerts", "lowPriceAlerts"]));
  const snapshotsRaw = asArray(
    pick(rec, ["snapshots", "priceSnapshots", "price_snapshots", "priceHistory", "price_history", "history"]),
  );
  const verifyState = asString(pick(rec, ["verifyState", "verify_state", "verificationState", "verification_state"]));
  const explicitVerified = asBool(rec.verified) ?? asBool(rec.isVerified);
  const verified =
    explicitVerified ?? (verifyState !== null ? /^(verified|done|true|已核真)$/i.test(verifyState) : false);
  return {
    id,
    noonSku,
    title,
    noonUrl: safeHttpUrl(pick(rec, ["noonUrl", "noon_url", "noonLink", "noon_link"])),
    imageUrl: safeImageUrl(pick(rec, ["imageUrl", "image_url", "image", "thumbnail", "thumbnailUrl", "mainImage"])),
    anchorPrice: asNumber(pick(rec, ["anchorPrice", "anchor_price", "noonPrice", "noon_price", "price"])),
    publicFloorPrice: asNumber(
      pick(rec, ["publicFloorPrice", "public_floor_price", "publicFloor", "public_floor", "floorPrice", "floor_price"]),
    ),
    negotiatedFloorPrice: asNumber(
      pick(rec, [
        "negotiatedFloorPrice",
        "negotiated_floor_price",
        "negotiatedFloor",
        "negotiated_floor",
        "actualFloor",
        "actual_floor",
      ]),
    ),
    verified,
    monitorTier: normalizeTier(pick(rec, ["monitorTier", "monitor_tier", "tier", "monitorLevel", "monitor"])),
    monitorThreshold: asNumber(pick(rec, ["monitorThreshold", "monitor_threshold", "threshold"])),
    lastCheckedAt: asString(
      pick(rec, ["lastCheckedAt", "last_checked_at", "lastPricedAt", "last_priced_at", "checkedAt"]),
    ),
    searchTerms: unique(stringList(pick(rec, ["searchTerms", "search_terms", "keywords"]))),
    excludeTerms: unique(
      stringList(pick(rec, ["excludeTerms", "exclude_terms", "negativeKeywords", "negative_keywords"])),
    ),
    styles,
    groups: groupStyles(styles),
    snapshots: snapshotsRaw.map(normalizeSnapshot).filter((s): s is PriceSnapshot => s !== null),
    alerts: alertsRaw.map((alert) => normalizeAlert(alert, { productId: id, productTitle: title, noonSku })),
    cm3: normalizeCm3(pick(rec, ["cm3", "cm3Conclusion", "cm3_conclusion", "cm3Result", "cm3_result"])),
  };
}

function normalizeProductsPage(raw: unknown): ProductsPage {
  const rec = asRecord(raw) ?? {};
  const items = Array.isArray(raw) ? raw : asArray(pick(rec, ["products", "items", "data", "rows", "list", "results"]));
  const products = items.map(normalizeProduct);
  const total = asNumber(pick(rec, ["total", "count", "totalCount", "total_count"])) ?? products.length;
  return { products, total, facets: asRecord(rec.facets) ?? {} };
}

function normalizeSupplierStyleRow(raw: unknown, index: number): SupplierStyleRow {
  const rec = asRecord(raw) ?? {};
  const styleName =
    asString(
      pick(rec, ["styleName", "style_name", "matchedSkuName", "matched_sku_name", "name", "title", "skuName"]),
    ) ?? "—";
  const id = asString(pick(rec, ["id", "styleId", "style_id"])) ?? `style-${index}`;
  return {
    id,
    styleName,
    matchedSkuName: asString(pick(rec, ["matchedSkuName", "matched_sku_name", "styleName", "style_name"])) ?? styleName,
    quote: asNumber(pick(rec, ["quote", "price", "cost", "quotePrice"])),
    negotiatedFloor: asNumber(
      pick(rec, [
        "negotiatedFloor",
        "negotiated_floor",
        "negotiatedFloorPrice",
        "negotiated_floor_price",
        "actualFloor",
      ]),
    ),
    riskTags: unique(stringList(pick(rec, ["riskTags", "risk_tags", "risks", "risk"]))),
  };
}

function normalizeSupplier(raw: unknown): SourcingSupplier {
  const rec = asRecord(raw) ?? {};
  const name =
    asString(pick(rec, ["name", "shopName", "shop_name", "supplierName", "supplier_name", "companyName"])) ?? "—";
  const id = idOr(pick(rec, ["id", "supplierId", "supplier_id"]), name);
  const rawLinks = asArray(
    pick(rec, ["links", "links1688", "links_1688", "urls", "urls1688", "urls_1688", "allLinks"]),
  );
  const links = unique(
    rawLinks.flatMap((item) => {
      if (typeof item === "string") return [safeHttpUrl(item)].filter((u): u is string => u !== null);
      const linkRec = asRecord(item);
      if (!linkRec) return [];
      const url = safeHttpUrl(pick(linkRec, ["url", "href", "link", "url1688"]));
      return url ? [url] : [];
    }),
  );
  const stylesRaw = asArray(pick(rec, ["styles", "styleRows", "style_rows", "skuRows", "sku_rows"]));
  const productsRaw = asArray(
    pick(rec, ["products", "noonProducts", "noon_products", "linkedProducts", "linked_products"]),
  );
  const profileRecord = asRecord(pick(rec, ["profile", "factoryProfile", "factory_profile", "factory"])) ?? {};
  const profile = Object.entries(profileRecord)
    .map(([label, value]) => {
      if (typeof value === "string" || typeof value === "number") return { label, value: String(value) };
      return null;
    })
    .filter((item): item is { label: string; value: string } => item !== null)
    .slice(0, 12);
  const explicitPlaceholder = asBool(pick(rec, ["nameIsPlaceholder", "name_is_placeholder", "placeholderName"]));
  const nameIsPlaceholder =
    explicitPlaceholder ?? (name === "—" || name === "" || /placeholder|待补|缺店名/i.test(name));
  return {
    id,
    name,
    nameIsPlaceholder,
    stage: asString(pick(rec, ["stage", "cooperationStage", "cooperation_stage", "partnerStage"])),
    region: asString(pick(rec, ["region", "area", "province", "city"])),
    category: asString(pick(rec, ["category", "categoryName", "category_name", "mainCategory"])),
    links,
    styles: stylesRaw.map(normalizeSupplierStyleRow),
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
      Boolean(pick(rec, ["profile", "factory", "styles", "styleRows", "skuRows", "links", "products"])),
  };
}

function normalizeSuppliersPage(raw: unknown): SuppliersPage {
  const rec = asRecord(raw) ?? {};
  const items = Array.isArray(raw)
    ? raw
    : asArray(pick(rec, ["suppliers", "items", "data", "rows", "list", "results"]));
  const suppliers = items.map(normalizeSupplier);
  const facets = asRecord(pick(rec, ["facets", "filters"])) ?? rec;
  const facetList = (keys: string[]) => unique(stringList(pick(facets, keys)));
  const total = asNumber(pick(rec, ["total", "count", "totalCount", "total_count"])) ?? suppliers.length;
  return {
    suppliers,
    total,
    stages: facetList(["stages", "stageOptions", "stage_options", "cooperationStages"]),
    regions: facetList(["regions", "regionOptions", "region_options", "areas"]),
    categories: facetList(["categories", "categoryOptions", "category_options"]),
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

function normalizeSentinel(raw: unknown): SentinelData {
  const rec = asRecord(raw) ?? {};
  const alertsRaw = asArray(
    pick(rec, ["alerts", "pendingAlerts", "pending_alerts", "pendingVerify", "pending_verify", "queue"]),
  );
  const alerts = alertsRaw
    .map((item) => normalizeAlert(item))
    .filter((alert) => alert.status === "pending_verify" || alert.status === "pending" || alert.status === "");
  const runs = asArray(pick(rec, ["runs", "runsHistory", "history", "batches", "sentinelRuns"])).map(normalizeRun);
  const poolRaw = asArray(pick(rec, ["pool", "monitorPool", "monitor_pool", "monitored", "monitorProducts"]));
  const pool = poolRaw.map(normalizeProduct);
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
      supplier: asString(pick(row, ["supplierName", "supplier_name", "supplier", "shopName", "name"])),
      styleName: asString(
        pick(row, ["styleName", "style_name", "matchedSkuName", "matched_sku_name", "name", "title"]),
      ),
      price: asNumber(pick(row, ["price", "quote", "negotiatedFloor", "negotiated_floor", "floorPrice"])),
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
    price: asNumber(pick(candidateRec, ["price", "anchorPrice", "anchor_price"])) ?? asNumber(pick(data, ["price"])),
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
    return normalizeProductsPage(raw);
  }

  async product(id: string, signal?: AbortSignal): Promise<SourcingProduct> {
    const raw = await this.request<unknown>("GET", `/api/sourcing/products/${encodeURIComponent(id)}`, { signal });
    const rec = asRecord(raw) ?? {};
    const inner = pick(rec, ["product", "data", "item"]);
    const source = asRecord(inner) ?? rec;
    return normalizeProduct(source);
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
    return normalizeSuppliersPage(raw);
  }

  async supplier(id: string, signal?: AbortSignal): Promise<SourcingSupplier> {
    const raw = await this.request<unknown>("GET", `/api/sourcing/suppliers/${encodeURIComponent(id)}`, { signal });
    const rec = asRecord(raw) ?? {};
    return normalizeSupplier(pick(rec, ["supplier", "data", "item"]) ?? rec);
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
    return normalizeSentinel(await this.request<unknown>("GET", "/api/sourcing/sentinel/runs", { signal }));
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
