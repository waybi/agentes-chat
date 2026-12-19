import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, within } from "storybook/test";
import { ORG_ID, screen } from "../app";

const meta = {
  title: "Web/Sourcing/Sourcing workbench",
  parameters: {
    covers: {
      route: "/org/$orgId/sourcing",
      files: [
        "pages/sourcing/SourcingWorkbenchPage.tsx",
        "pages/sourcing/ProductDetailDrawer.tsx",
        "pages/sourcing/VisualMatchModal.tsx",
        "pages/sourcing/SuppliersTab.tsx",
        "pages/sourcing/SentinelTab.tsx",
        "pages/sourcing/RadarTab.tsx",
      ],
    },
  },
} satisfies Meta;
export default meta;

const path = `/org/${ORG_ID}/sourcing`;
const page = () => within(document.body);

const svg = (label: string, bg: string, ink: string) =>
  `data:image/svg+xml;utf8,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 480 360"><rect width="480" height="360" fill="${bg}"/><rect x="120" y="80" width="240" height="200" rx="14" fill="${ink}" opacity="0.16"/><text x="240" y="190" font-family="sans-serif" font-size="22" text-anchor="middle" fill="${ink}">${label}</text></svg>`,
  )}`;

const PRODUCT_IMAGE = svg("Linen trousers", "#e9eef4", "#23405f");
const SECOND_IMAGE = svg("Knit cardigan", "#f1ece6", "#5a4634");
const QUERY_IMAGE = svg("Query photo", "#e8eef5", "#1f3a5f");
const HIT_IMAGE = svg("Matched photo", "#eef2ea", "#35502c");

const STYLES = [
  {
    id: "p1-s1",
    styleId: "style-1",
    offerId: "offer-1",
    supplierName: "Ningbo Hanyu Apparel",
    styleName: "Wide-leg linen trousers / sand",
    matchedSkuName: "Wide-leg linen trousers",
    url1688: "https://detail.1688.com/offer/1001.html",
    quote: 42.5,
    negotiatedFloor: 39.8,
    riskTags: ["Stable"],
    group: "a_stable",
  },
  {
    id: "p1-s2",
    styleId: "style-2",
    offerId: "offer-2",
    supplierName: "Hangzhou Linge Textile",
    styleName: "Wide-leg linen trousers / sand",
    matchedSkuName: "Wide-leg linen trousers",
    url1688: "https://detail.1688.com/offer/1002.html",
    quote: 38.6,
    negotiatedFloor: 36.0,
    riskTags: ["Low quote"],
    group: "floor",
  },
  {
    id: "p1-s3",
    styleId: "style-3",
    offerId: "offer-3",
    supplierName: "Shaoxing Ruilan",
    styleName: "Summer wide-leg trousers",
    matchedSkuName: "Wide-leg linen trousers",
    url1688: "https://detail.1688.com/offer/1003.html",
    quote: 34.2,
    negotiatedFloor: null,
    riskTags: ["Pending"],
    group: "b_pending",
  },
  {
    id: "p1-s4",
    styleId: "style-4",
    offerId: "offer-4",
    supplierName: "Guangzhou Mingfeng",
    styleName: "Cotton cargo trousers",
    matchedSkuName: "Wide-leg linen trousers",
    url1688: "https://detail.1688.com/offer/1004.html",
    quote: 31.0,
    negotiatedFloor: null,
    riskTags: ["Different fabric"],
    group: "excluded_fabric",
  },
];

const P1 = {
  id: "p-1",
  noonSku: "N100200300",
  title: "Linen blend wide-leg trousers",
  noonUrl: "https://www.noon.com/u/en/p/N100200300",
  imageUrl: PRODUCT_IMAGE,
  anchorPrice: 129.0,
  publicFloorPrice: 86.5,
  negotiatedFloorPrice: 79.0,
  verified: true,
  monitorTier: "core",
  monitorThreshold: 80,
  searchTerms: ["linen trousers", "wide leg"],
  excludeTerms: ["kids", "linen dress"],
  lastCheckedAt: "2026-12-18T09:30:00.000Z",
  styles: STYLES,
  snapshots: [
    { at: "2026-11-20T08:00:00.000Z", price: 96.0 },
    { at: "2026-11-27T08:00:00.000Z", price: 92.0 },
    { at: "2026-12-04T08:00:00.000Z", price: 89.5 },
    { at: "2026-12-11T08:00:00.000Z", price: 87.0 },
    { at: "2026-12-18T08:00:00.000Z", price: 86.5 },
  ],
  alerts: [
    {
      id: "p1-alert-1",
      productId: "p-1",
      productTitle: "Linen blend wide-leg trousers",
      noonSku: "N100200300",
      styleName: "Wide-leg linen trousers",
      discoveredPrice: 61.0,
      currentFloorPrice: 86.5,
      dropAmount: 25.5,
      dropPercent: 29.5,
      status: "pending_verify",
      createdAt: "2026-12-18T08:10:00.000Z",
    },
  ],
  cm3: { conclusion: "Contribution margin stays above target at the verified floor.", score: 0.38 },
};

const P2 = {
  id: "p-2",
  noonSku: "N100200301",
  title: "Cropped knit cardigan",
  noonUrl: "https://www.noon.com/u/en/p/N100200301",
  imageUrl: SECOND_IMAGE,
  anchorPrice: 89.0,
  publicFloorPrice: 54.0,
  negotiatedFloorPrice: null,
  verified: false,
  verifyState: "backfilled",
  monitorTier: "watch",
  searchTerms: ["knit cardigan", "cropped cardigan"],
  excludeTerms: ["wool"],
  lastCheckedAt: "2026-12-17T15:20:00.000Z",
  styles: [],
  snapshots: [
    { at: "2026-12-01T08:00:00.000Z", price: 58.0 },
    { at: "2026-12-17T08:00:00.000Z", price: 54.0 },
  ],
  alerts: [],
  cm3: null,
};

const SUPPLIERS = [
  {
    id: "s-1",
    name: "Ningbo Hanyu Apparel Co.",
    stage: "Active partner",
    region: "Zhejiang",
    category: "Apparel",
    links: [
      "https://hanyu-apparel.1688.com/page/offerlist.htm",
      "https://detail.1688.com/offer/1001.html",
      "https://detail.1688.com/offer/1002.html",
    ],
    styles: [
      {
        id: "s-1-style-1",
        styleName: "Wide-leg linen trousers / sand",
        matchedSkuName: "Wide-leg linen trousers",
        quote: 42.5,
        negotiatedFloor: 39.8,
        riskTags: ["Stable"],
      },
      {
        id: "s-1-style-2",
        styleName: "Wide-leg linen trousers / ivory",
        matchedSkuName: "Wide-leg linen trousers",
        quote: 43.2,
        negotiatedFloor: null,
        riskTags: [],
      },
    ],
    products: [{ id: "p-1", noonSku: "N100200300", title: "Linen blend wide-leg trousers" }],
    profile: { Years: "12", Lines: "8", MOQ: "200 pcs", Certification: "BSCI" },
    hasDetail: true,
  },
  {
    id: "s-2",
    name: "—",
    nameIsPlaceholder: true,
    stage: "Sample stage",
    region: "Guangdong",
    category: "Accessories",
    links: [],
    styles: [],
    products: [],
    profile: {},
    hasDetail: true,
  },
];

const ALERTS = [
  {
    id: "a-1",
    productId: "p-1",
    productTitle: "Linen blend wide-leg trousers",
    noonSku: "N100200300",
    styleName: "Wide-leg linen trousers",
    discoveredPrice: 61.0,
    currentFloorPrice: 86.5,
    dropAmount: 25.5,
    dropPercent: 29.5,
    status: "pending_verify",
    createdAt: "2026-12-18T08:10:00.000Z",
  },
  {
    id: "a-2",
    productId: "p-2",
    productTitle: "Cropped knit cardigan",
    noonSku: "N100200301",
    styleName: "Cropped knit cardigan / cream",
    discoveredPrice: 42.0,
    currentFloorPrice: 54.0,
    dropAmount: 12.0,
    dropPercent: 22.2,
    status: "pending_verify",
    createdAt: "2026-12-18T07:45:00.000Z",
  },
];

const RUNS = [
  {
    id: "run-148",
    startedAt: "2026-12-18T08:00:00.000Z",
    finishedAt: "2026-12-18T08:06:00.000Z",
    status: "completed",
    scanned: 14,
    alerts: 2,
  },
  {
    id: "run-147",
    startedAt: "2026-12-17T20:00:00.000Z",
    status: "circuit_broken",
    scanned: 3,
    alerts: 0,
    circuitBroken: true,
    message: "Upstream paused the run after repeated timeouts.",
  },
];

const RADAR_ITEMS = [
  {
    noonSku: "N200300400",
    title: "Cropped knit cardigan",
    price: 89.0,
    imageUrl: SECOND_IMAGE,
    noonUrl: "https://www.noon.com/u/en/p/N200300400",
  },
  {
    noonSku: "N200300401",
    title: "Relaxed linen shirt",
    price: 74.0,
    imageUrl: PRODUCT_IMAGE,
    noonUrl: "https://www.noon.com/u/en/p/N200300401",
  },
];

const XHS_KEYWORDS = [
  { keyword: "linen wide leg", score: 92 },
  { keyword: "cropped cardigan", score: 81 },
];

const XHS_NOTES = [
  { title: "Five linen trousers to watch this summer", note: "Breathable blend, wide leg silhouette", likes: 4200 },
  { title: "Cardigan layering ideas", note: "Short knit layers for transitional weather", likes: 3100 },
];

const MONITOR_RUNS = [
  { id: "mr-12", name: "Noon daily radar run", status: "completed", scanned: 24 },
  { id: "mr-11", name: "Noon daily radar run", status: "completed", scanned: 24 },
];

const MONITOR_CANDIDATES = [
  { noonSku: "N300400500", title: "Linen blend midi skirt", price: 98.0 },
  { noonSku: "N300400501", title: "Textured knit vest", price: 66.0 },
];

type MockOptions = {
  configured?: boolean;
  legacyUiUrl?: string | null;
  offline?: boolean;
  checkDuplicate?: "visual" | "matched" | "none";
};

let mock: MockOptions = {};
let installed = false;
const realFetch = globalThis.fetch;

function respond(url: URL, method: string): Response {
  const pathname = url.pathname;
  const options: MockOptions = mock;
  if (pathname.endsWith("/ecom/config")) {
    return Response.json({
      configured: options.configured !== false,
      legacyUiUrl: options.configured === false ? null : (options.legacyUiUrl ?? null),
    });
  }
  if (options.offline) {
    return Response.json({ error: { code: "ecom_upstream_offline", message: "offline" } }, { status: 503 });
  }
  if (pathname.includes("/api/sourcing/check-duplicate")) {
    if (options.checkDuplicate === "visual") {
      return Response.json({
        matched: true,
        visualMatch: {
          queryImageUrl: QUERY_IMAGE,
          queryImageSha256: "a4f1c9",
          candidateProductId: "p-2",
          candidateTitle: "Cropped knit cardigan",
          hitImageUrl: HIT_IMAGE,
          hammingDistance: 6,
          matchLevel: "L2",
          pool: [
            { supplierName: "Ningbo Hanyu Apparel", styleName: "Wide-leg linen trousers / sand", price: 42.5 },
            { supplierName: "Hangzhou Linge Textile", styleName: "Wide-leg linen trousers / sand", price: 38.6 },
          ],
        },
      });
    }
    if (options.checkDuplicate === "matched") return Response.json({ matched: true, productId: "p-1" });
    return Response.json({ matched: false, message: "No existing product" });
  }
  if (pathname.includes("/api/sourcing/visual-feedback")) return Response.json({ ok: true });
  if (pathname.includes("/api/sourcing/products/") && pathname.endsWith("/find-suppliers")) {
    return Response.json({ jobId: "job-find" }, { status: 202 });
  }
  if (pathname.includes("/api/sourcing/products/") && pathname.endsWith("/delta-scan")) {
    return Response.json({ jobId: "job-scan" }, { status: 202 });
  }
  if (pathname.includes("/api/sourcing/jobs/")) {
    return Response.json({ status: "succeeded", result: { suppliersFound: 3 } });
  }
  if (pathname.includes("/api/sourcing/alerts/") && pathname.endsWith("/resolve")) {
    return Response.json({ ok: true });
  }
  if (pathname.includes("/api/sourcing/products/") && pathname.endsWith("/monitor")) {
    return Response.json({ ok: true });
  }
  if (pathname.includes("/api/sourcing/offers/") && pathname.endsWith("/negotiation")) {
    return Response.json({ ok: true });
  }
  if (pathname.endsWith("/api/sourcing/products")) {
    return Response.json({ products: [P1, P2], total: 2 });
  }
  if (pathname.includes("/api/sourcing/products/")) {
    const id = pathname.split("/").pop();
    return Response.json({ product: id === "p-2" ? P2 : P1 });
  }
  if (pathname.includes("/api/sourcing/suppliers/")) return Response.json({ supplier: SUPPLIERS[0] });
  if (pathname.endsWith("/api/sourcing/suppliers")) {
    return Response.json({
      suppliers: SUPPLIERS,
      total: 2,
      stages: ["Active partner", "Sample stage"],
      regions: ["Zhejiang", "Guangdong"],
      categories: ["Apparel", "Accessories"],
    });
  }
  if (pathname.endsWith("/api/sourcing/sentinel/runs")) {
    return Response.json({ alerts: ALERTS, pool: [P1, P2], runs: RUNS });
  }
  if (pathname.includes("/api/selection-hub/noon/radar")) return Response.json({ code: 0, data: RADAR_ITEMS });
  if (pathname.includes("/api/selection-hub/noon/allcat")) {
    return Response.json({ code: 0, data: [{ category: "Women apparel", candidates: 42 }] });
  }
  if (pathname.includes("/api/selection-hub/xhs/keywords")) return Response.json({ code: 0, data: XHS_KEYWORDS });
  if (pathname.includes("/api/selection-hub/xhs/notes")) return Response.json({ code: 0, data: XHS_NOTES });
  if (pathname.includes("/api/selection-monitor/runs")) {
    return Response.json({ code: 0, data: MONITOR_RUNS });
  }
  if (pathname.includes("/api/selection-monitor/candidates")) {
    return Response.json({ code: 0, data: MONITOR_CANDIDATES });
  }
  if (method === "GET") return Response.json({ ok: true });
  return Response.json({ ok: true });
}

function installMock(options: MockOptions) {
  mock = options;
  if (installed) return;
  installed = true;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(raw, "http://localhost");
    if (!url.pathname.includes("/ecom/"))
      return (realFetch as (input: string | URL | Request, init?: RequestInit) => Promise<Response>)(input, init);
    return respond(url, (init?.method ?? "GET").toUpperCase());
  }) as typeof fetch;
}

const story = (options: MockOptions = {}, play?: StoryObj["play"]): StoryObj =>
  screen(path, {
    prepare: () => {
      installMock(options);
    },
    ...(play ? { play } : {}),
  });

export const DefaultWorkbench: StoryObj = story({}, async () => {
  await expect(await page().findByRole("button", { name: /Linen blend wide-leg trousers/ })).toBeVisible();
  await expect(page().getByText("Backfilled, needs verification")).toBeVisible();
});

export const LegacyLink: StoryObj = story({ legacyUiUrl: "https://legacy.example.com/sourcing" }, async () => {
  const link = await page().findByRole("link", { name: "Legacy dashboard" });
  await expect(link).toBeVisible();
  await expect(link.getAttribute("href")).toBe("https://legacy.example.com/sourcing");
});

export const NotConfigured: StoryObj = story({ configured: false }, async () => {
  await expect(await page().findByText(/Sourcing isn't configured in this workspace yet/)).toBeVisible();
  await expect(page().queryByRole("link", { name: "Legacy dashboard" })).toBeNull();
});

export const UpstreamOffline: StoryObj = story({ offline: true }, async () => {
  await expect(await page().findByText(/The sourcing service is offline or unreachable/)).toBeVisible();
  await expect(page().queryByRole("link", { name: "Legacy dashboard" })).toBeNull();
});

export const DetailDrawer: StoryObj = story({}, async () => {
  await userEvent.click(await page().findByRole("button", { name: /Linen blend wide-leg trousers/ }));
  await expect(await page().findByRole("button", { name: /Find suppliers/ })).toBeVisible();
  await expect(page().getByRole("heading", { name: "Same-model rule" })).toBeVisible();
  await expect(page().getByText("Contribution margin stays above target at the verified floor.")).toBeVisible();
});

export const VisualMatch: StoryObj = story({ checkDuplicate: "visual" }, async () => {
  await userEvent.click(await page().findByRole("button", { name: "New / duplicate check" }));
  const dialog = await page().findByRole("dialog", { name: "New / duplicate check" });
  await userEvent.type(within(dialog).getByRole("textbox", { name: "Noon SKU" }), "N100200300");
  await userEvent.click(within(dialog).getByRole("button", { name: "Check duplicates" }));
  await expect(await page().findByRole("button", { name: "Reuse historical source" })).toBeVisible();
  await expect(page().getByRole("button", { name: "Different model, search anyway" })).toBeVisible();
  await expect(page().getByRole("img", { name: "Query image" })).toBeVisible();
  await expect(page().getByRole("img", { name: "Matched image" })).toBeVisible();
});

export const SuppliersExpanded: StoryObj = story({}, async () => {
  await userEvent.click(await page().findByRole("tab", { name: "Supplier catalog" }));
  const name = await page().findByText("Ningbo Hanyu Apparel Co.");
  await userEvent.click(name);
  await expect(await page().findByText("Factory profile")).toBeVisible();
  await expect(page().getByText("BSCI")).toBeVisible();
});

export const SentinelQueue: StoryObj = story({}, async () => {
  await userEvent.click(await page().findByRole("tab", { name: "Low-price sentinel" }));
  await expect(await page().findByText("Low-price alerts to verify")).toBeVisible();
  await expect(page().getAllByRole("button", { name: "Verify and add" }).length).toBeGreaterThan(0);
  await expect(page().getByText("Circuit open")).toBeVisible();
});

export const RadarReadonly: StoryObj = story({}, async () => {
  await userEvent.click(await page().findByRole("tab", { name: "Sourcing radar" }));
  await expect(await page().findByText("Cropped knit cardigan")).toBeVisible();
  await expect(page().getAllByRole("button", { name: "Send to workbench and check" }).length).toBeGreaterThan(0);
});
