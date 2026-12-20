import { requirePermission } from "@agenteschat/engine";
import type { Context } from "hono";
import { apiError, domainErrorResponse } from "../../http/errors";
import { type AppDeps, type AppEnv, createAppRouter, requireSession } from "./context";

const DEFAULT_UPSTREAM = "http://127.0.0.1:3101";
const READ_METHODS = new Set(["GET", "HEAD"]);
const ALLOWED_PATH = /^\/api\/(?:sourcing|selection-hub|selection-monitor)(?:\/|$)/;
const CSV_PATH = "/api/sourcing/export.csv";
const DEFAULT_TIMEOUT_MS = 15_000;
const CSV_TIMEOUT_MS = 30_000;

/** Organizations allowed to use the sourcing proxy, read per request (`ECOM_ALLOWED_ORG_ID`, comma separated). */
function allowedOrgs(): string[] {
  return (process.env.ECOM_ALLOWED_ORG_ID ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);
}

/** The fixed upstream origin (`ECOM_API_ORIGIN`, defaulting to the local sourcing service). Never a client's host. */
function upstreamOrigin(): string {
  const raw = (process.env.ECOM_API_ORIGIN ?? "").trim() || DEFAULT_UPSTREAM;
  try {
    const url = new URL(raw);
    if (url.protocol === "http:" || url.protocol === "https:") return url.origin;
  } catch {
    // Fall back to the local sourcing service below.
  }
  return new URL(DEFAULT_UPSTREAM).origin;
}

/** The legacy dashboard link, only when `ECOM_LEGACY_UI_URL` is an absolute http(s) address. */
function legacyUiUrl(): string | null {
  const raw = (process.env.ECOM_LEGACY_UI_URL ?? "").trim();
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol === "http:" || url.protocol === "https:") return raw;
  } catch {
    // Not a URL: never expose a dead or unsafe link.
  }
  return null;
}

/** The suffix after `/organizations/<orgId>/ecom` in a request path, still percent-encoded. */
function suffixOf(path: string): string | null {
  const match = /\/organizations\/[^/]+\/ecom(\/.*)?$/.exec(path);
  if (!match) return null;
  return match[1] ?? "";
}

/**
 * Normalizes and checks an upstream path: rejects malformed escapes, dot segments, backslashes, null bytes,
 * protocol tricks and anything outside the three allowed API prefixes. Returns the re-encoded path or null.
 */
function safePath(raw: string): string | null {
  if (!raw.startsWith("/") || raw.startsWith("//")) return null;
  if (raw.includes("\\") || raw.includes("\0") || raw.includes("://")) return null;
  if (/^\/(?:https?|wss?|ftp|file|data):/i.test(raw)) return null;
  const rawSegments = raw.slice(1).split("/");
  if (rawSegments.some((segment) => segment === "")) return null;
  const decoded: string[] = [];
  for (const segment of rawSegments) {
    let value: string;
    try {
      value = decodeURIComponent(segment);
    } catch {
      return null;
    }
    if (value === "." || value === "..") return null;
    if (value.includes("/") || value.includes("\\") || value.includes("\0") || value.includes("://")) return null;
    if (/^[a-z][a-z0-9+.-]*:$/i.test(value)) return null;
    // A second decode that would turn into traversal or another segment is refused as well.
    let twice = value;
    try {
      twice = decodeURIComponent(value);
    } catch {
      // Keep the once-decoded value: a literal percent is legal inside a path segment.
    }
    if (twice === "." || twice === ".." || twice.includes("/") || twice.includes("\\") || twice.includes("\0"))
      return null;
    decoded.push(value);
  }
  const normalized = `/${decoded.map(encodeURIComponent).join("/")}`;
  if (!ALLOWED_PATH.test(raw) || !ALLOWED_PATH.test(normalized)) return null;
  return normalized;
}

function isTimeout(error: unknown): boolean {
  const name = (error as { name?: string } | null)?.name;
  return name === "TimeoutError" || name === "AbortError";
}

function isOffline(error: unknown): boolean {
  const err = error as { cause?: { code?: string }; code?: string; message?: string } | null;
  const code = err?.cause?.code ?? err?.code;
  if (code === "ECONNREFUSED") return true;
  const message = err?.message ?? "";
  return /ECONNREFUSED|ConnectionRefused|Unable to connect/i.test(message);
}

/** The sourcing module behind the workspace's session: auth, organization whitelist, path guard and timeout mapping. */
export function ecomProxyRoutes(deps: AppDeps) {
  const app = createAppRouter(deps);
  app.use("/organizations/*", requireSession(deps.auth));

  const checkPermission = async (c: Context<AppEnv>, orgId: string, permission: "read" | "post") => {
    try {
      await requirePermission(deps.db, c.get("user").id, orgId, permission);
      return null;
    } catch (error) {
      return domainErrorResponse(error, c) ?? null;
    }
  };

  /** Read-only configuration the page uses to decide whether to show the offline banner or the legacy link. */
  app.get("/organizations/:orgId/ecom/config", async (c) => {
    const orgId = c.req.param("orgId");
    const denied = await checkPermission(c, orgId, "read");
    if (denied) return denied;
    const orgs = allowedOrgs();
    if (orgs.length === 0) return c.json({ configured: false, legacyUiUrl: null }, 200);
    if (!orgs.includes(orgId)) return apiError(c, 403, "ecom_org_forbidden", "This workspace can't use sourcing");
    return c.json({ configured: true, legacyUiUrl: legacyUiUrl() }, 200);
  });

  app.all("/organizations/:orgId/ecom/*", async (c) => {
    const orgId = c.req.param("orgId");
    const method = c.req.method.toUpperCase();
    const write = !READ_METHODS.has(method);
    if (
      method !== "GET" &&
      method !== "HEAD" &&
      method !== "POST" &&
      method !== "PATCH" &&
      method !== "PUT" &&
      method !== "DELETE"
    )
      return apiError(c, 405, "method_not_allowed", "Method not allowed");

    const denied = await checkPermission(c, orgId, write ? "post" : "read");
    if (denied) return denied;

    const orgs = allowedOrgs();
    if (orgs.length === 0) return apiError(c, 503, "ecom_not_configured", "Sourcing isn't configured here");
    if (!orgs.includes(orgId)) return apiError(c, 403, "ecom_org_forbidden", "This workspace can't use sourcing");

    const pathname = new URL(c.req.url).pathname;
    const rawSuffix = suffixOf(pathname);
    const safe = rawSuffix === null ? null : safePath(rawSuffix);
    if (safe === null) return apiError(c, 403, "ecom_path_forbidden", "This path can't be forwarded");

    const search = new URL(c.req.url).search;
    const target = `${upstreamOrigin()}${safe}${search}`;
    const headers = new Headers();
    if (write) headers.set("content-type", "application/json");
    const idempotencyKey = c.req.header("idempotency-key");
    if (idempotencyKey) headers.set("Idempotency-Key", idempotencyKey);

    const init: RequestInit = {
      method,
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(safe === CSV_PATH ? CSV_TIMEOUT_MS : DEFAULT_TIMEOUT_MS),
    };
    if (write) {
      const body = await c.req.arrayBuffer();
      if (body.byteLength > 0) init.body = body;
    }

    let upstream: Response;
    try {
      upstream = await fetch(target, init);
    } catch (error) {
      if (isTimeout(error))
        return apiError(c, 504, "ecom_upstream_timeout", "The sourcing service took too long to answer");
      if (isOffline(error)) return apiError(c, 503, "ecom_upstream_offline", "The sourcing service is offline");
      return apiError(c, 502, "ecom_upstream_error", "The sourcing service couldn't be reached");
    }

    if (upstream.status >= 300 && upstream.status < 400)
      return apiError(c, 502, "ecom_upstream_error", "The sourcing service answered with a redirect");

    const out = new Headers();
    const contentType = upstream.headers.get("content-type");
    if (contentType) out.set("Content-Type", contentType);
    const disposition = upstream.headers.get("content-disposition");
    if (disposition) out.set("Content-Disposition", disposition);
    const noBody = method === "HEAD" || upstream.status === 204 || upstream.status === 304;
    let body: ArrayBuffer | null = null;
    try {
      body = noBody ? null : await upstream.arrayBuffer();
    } catch (error) {
      if (isTimeout(error))
        return apiError(c, 504, "ecom_upstream_timeout", "The sourcing service took too long to answer");
      if (isOffline(error)) return apiError(c, 503, "ecom_upstream_offline", "The sourcing service is offline");
      return apiError(c, 502, "ecom_upstream_error", "The sourcing service couldn't be reached");
    }
    return new Response(body, { status: upstream.status, headers: out });
  });

  return app;
}
