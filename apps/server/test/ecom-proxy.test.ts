import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { type Browser, browser, createTestServer, joinByInvitation, seedOrg, signUp, type TestServer } from "./harness";

const OTHER_ORG = "22222222-2222-4222-8222-222222222222";

let t: TestServer;
let owner: Browser;
let member: Browser;
let orgId: string;
let upstreamCalls: { url: string; init: RequestInit }[] = [];
const realFetch = globalThis.fetch;
const savedEnv = {
  allowed: process.env.ECOM_ALLOWED_ORG_ID,
  origin: process.env.ECOM_API_ORIGIN,
  legacy: process.env.ECOM_LEGACY_UI_URL,
};

type Stub = (url: string, init: RequestInit) => Response | Promise<Response>;

/** Replaces global fetch with an upstream stub that records every call; no network is reached. */
function stubFetch(stub: Stub) {
  upstreamCalls = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    upstreamCalls.push({ url, init: init ?? {} });
    return stub(url, init ?? {});
  }) as typeof globalThis.fetch;
}

const restoreEnv = () => {
  for (const [key, value] of [
    ["ECOM_ALLOWED_ORG_ID", savedEnv.allowed],
    ["ECOM_API_ORIGIN", savedEnv.origin],
    ["ECOM_LEGACY_UI_URL", savedEnv.legacy],
  ] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
};

beforeEach(async () => {
  t = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
  owner = browser(t);
  await signUp(owner, "owner@example.com");
  ({ orgId } = await seedOrg(owner));
  member = await joinByInvitation(t, owner, orgId, "member@example.com");
  process.env.ECOM_ALLOWED_ORG_ID = orgId;
  process.env.ECOM_API_ORIGIN = "http://127.0.0.1:3101";
  delete process.env.ECOM_LEGACY_UI_URL;
  upstreamCalls = [];
});

afterEach(async () => {
  globalThis.fetch = realFetch;
  restoreEnv();
  await t.close();
});

const ecom = (path = "") => `/api/app/organizations/${orgId}/ecom${path}`;
const bodyOf = async (res: Response) => (await res.json()) as { error?: { code?: string; message?: string } };

describe("session and organization guards", () => {
  test("without a session, reads and writes answer 401 before anything runs", async () => {
    const anon = browser(t);
    const read = await anon(ecom("/api/sourcing/products"));
    expect(read.status).toBe(401);
    const write = await anon(ecom("/api/sourcing/products"), { json: { noonSku: "A1" } });
    expect(write.status).toBe(401);
    expect(upstreamCalls).toHaveLength(0);
  });

  test("a signed-in person outside the organization gets 403 on config, reads and writes", async () => {
    const stranger = browser(t);
    await signUp(stranger, "stranger@example.com");
    expect((await stranger(ecom("/config"))).status).toBe(403);
    expect((await stranger(ecom("/api/sourcing/products"))).status).toBe(403);
    expect((await stranger(ecom("/api/sourcing/products"), { json: {} })).status).toBe(403);
    expect(upstreamCalls).toHaveLength(0);
  });

  test("a member who can read but has no post permission gets 403 on writes only", async () => {
    const revoked = await owner(`/api/app/organizations/${orgId}/permissions/post`, {
      method: "PUT",
      json: { everyone: 0, roles: [] },
    });
    expect(revoked.status).toBe(200);
    stubFetch(() => Response.json({ ok: true }));

    const read = await member(ecom("/api/sourcing/products"));
    expect(read.status).toBe(200);
    const write = await member(ecom("/api/sourcing/products"), { json: { noonSku: "A1" } });
    expect(write.status).toBe(403);
    expect(upstreamCalls).toHaveLength(1);
  });
});

describe("organization whitelist", () => {
  test("missing or empty ECOM_ALLOWED_ORG_ID answers 503 ecom_not_configured and config reports unconfigured", async () => {
    delete process.env.ECOM_ALLOWED_ORG_ID;
    const config = await owner(ecom("/config"));
    expect(config.status).toBe(200);
    expect(await config.json()).toEqual({ configured: false, legacyUiUrl: null });

    const read = await owner(ecom("/api/sourcing/products"));
    expect(read.status).toBe(503);
    expect((await bodyOf(read)).error?.code).toBe("ecom_not_configured");

    process.env.ECOM_ALLOWED_ORG_ID = " , ";
    const write = await owner(ecom("/api/sourcing/products"), { json: {} });
    expect(write.status).toBe(503);
    expect((await bodyOf(write)).error?.code).toBe("ecom_not_configured");
    expect(upstreamCalls).toHaveLength(0);
  });

  test("an organization outside the whitelist gets 403 ecom_org_forbidden", async () => {
    process.env.ECOM_ALLOWED_ORG_ID = OTHER_ORG;
    const config = await owner(ecom("/config"));
    expect(config.status).toBe(403);
    expect((await bodyOf(config)).error?.code).toBe("ecom_org_forbidden");
    const read = await owner(ecom("/api/sourcing/products"));
    expect(read.status).toBe(403);
    expect((await bodyOf(read)).error?.code).toBe("ecom_org_forbidden");
    expect(upstreamCalls).toHaveLength(0);
  });

  test("a comma-separated whitelist admits the listed organization", async () => {
    process.env.ECOM_ALLOWED_ORG_ID = `${OTHER_ORG}, ${orgId}`;
    stubFetch(() => Response.json({ ok: true }));
    const read = await owner(ecom("/api/selection-hub/noon/radar"));
    expect(read.status).toBe(200);
  });
});

describe("path guard and JSON-only writes", () => {
  test("paths outside the three prefixes, dot traversal, encoded traversal, backslashes and protocols answer 403", async () => {
    stubFetch(() => Response.json({ ok: true }));
    const bad = [
      "/api/other/secret",
      "/api/sourcingx/list",
      "/api/selection-hubx/list",
      "/api/sourcing-extra/list",
      "/api/sourcing/../secret",
      "/api/sourcing/%2e%2e/secret",
      "/api/sourcing/a/%2e%2e%2fb",
      "/api/sourcing/%2e%2e%5csecret",
      "/api/sourcing/..%2fsecret",
      "/api/sourcing/%252e%252e/secret",
      "/api/sourcing/a%5c..%5cb",
      "/api/sourcing//double",
      "/api/sourcing/malformed%zz",
      "/api/sourcing/http:%2f%2fevil.example",
      "/http%3a%2f%2fevil.example",
    ];
    for (const path of bad) {
      const res = await owner(ecom(path));
      expect({ path, status: res.status }).toEqual({ path, status: 403 });
      expect({ path, code: (await bodyOf(res)).error?.code }).toEqual({ path, code: "ecom_path_forbidden" });
    }
    expect(upstreamCalls).toHaveLength(0);
  });

  test("a non-JSON POST is refused with 415 before reaching upstream", async () => {
    stubFetch(() => Response.json({ ok: true }));
    const res = await owner(ecom("/api/sourcing/products"), {
      method: "POST",
      body: JSON.stringify({ noonSku: "A1" }),
      headers: { "content-type": "text/plain" },
    });
    expect(res.status).toBe(415);
    expect(upstreamCalls).toHaveLength(0);
  });
});

describe("upstream forwarding and error mapping", () => {
  test("a GET forwards to the configured origin with its query string and required headers only", async () => {
    process.env.ECOM_API_ORIGIN = "http://ecom.internal:4101/base";
    const seen: { timeout?: number } = {};
    const realTimeout = AbortSignal.timeout;
    AbortSignal.timeout = ((ms: number) => {
      seen.timeout = ms;
      return realTimeout.call(AbortSignal, ms);
    }) as typeof AbortSignal.timeout;
    try {
      stubFetch(() =>
        Response.json(
          { items: [{ id: "p1" }] },
          { headers: { "content-type": "application/json", "x-upstream-secret": "nope" } },
        ),
      );
      const res = await owner(ecom("/api/sourcing/products?page=2&q=red%20dress"), {
        headers: { "x-client-secret": "nope" },
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ items: [{ id: "p1" }] });
      expect(res.headers.get("x-upstream-secret")).toBeNull();
      expect(upstreamCalls).toHaveLength(1);
      const call = upstreamCalls[0];
      expect(call).toBeDefined();
      if (!call) return;
      expect(call.url).toBe("http://ecom.internal:4101/api/sourcing/products?page=2&q=red%20dress");
      expect(call.init.method).toBe("GET");
      expect(call.init.redirect).toBe("manual");
      expect(call.init.body).toBeUndefined();
      const headers = new Headers(call.init.headers);
      expect(headers.get("x-client-secret")).toBeNull();
      expect(headers.get("idempotency-key")).toBeNull();
      expect(seen.timeout).toBe(15000);
    } finally {
      AbortSignal.timeout = realTimeout;
    }
  });

  test("a POST forwards JSON, Content-Type and Idempotency-Key and passes the upstream status back", async () => {
    stubFetch(() => Response.json({ id: "job-1" }, { status: 201 }));
    const res = await owner(ecom("/api/sourcing/products"), {
      json: { noonSku: "A1", title: "Red dress" },
      headers: { "idempotency-key": "idem-123" },
    });
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ id: "job-1" });
    const call = upstreamCalls[0];
    expect(call).toBeDefined();
    if (!call) return;
    expect(call.url).toBe("http://127.0.0.1:3101/api/sourcing/products");
    expect(call.init.method).toBe("POST");
    const headers = new Headers(call.init.headers);
    expect(headers.get("content-type")).toBe("application/json");
    expect(headers.get("idempotency-key")).toBe("idem-123");
    expect(Buffer.from(call.init.body as ArrayBuffer).toString("utf8")).toBe(
      JSON.stringify({ noonSku: "A1", title: "Red dress" }),
    );
  });

  test("CSV export is forwarded with its 30 second timeout and its response headers", async () => {
    const seen: { timeout?: number } = {};
    const realTimeout = AbortSignal.timeout;
    AbortSignal.timeout = ((ms: number) => {
      seen.timeout = ms;
      return realTimeout.call(AbortSignal, ms);
    }) as typeof AbortSignal.timeout;
    try {
      stubFetch(
        () =>
          new Response("sku,price\nA1,12.50\n", {
            status: 200,
            headers: {
              "content-type": "text/csv; charset=utf-8",
              "content-disposition": 'attachment; filename="sourcing-export.csv"',
            },
          }),
      );
      const res = await owner(ecom("/api/sourcing/export.csv?tier=core"));
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("text/csv; charset=utf-8");
      expect(res.headers.get("content-disposition")).toBe('attachment; filename="sourcing-export.csv"');
      expect(await res.text()).toBe("sku,price\nA1,12.50\n");
      expect(upstreamCalls[0]?.url).toBe("http://127.0.0.1:3101/api/sourcing/export.csv?tier=core");
      expect(seen.timeout).toBe(30000);
    } finally {
      AbortSignal.timeout = realTimeout;
    }
  });

  test("upstream refusal answers 503 ecom_upstream_offline", async () => {
    stubFetch(() => {
      throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } });
    });
    const res = await owner(ecom("/api/sourcing/products"));
    expect(res.status).toBe(503);
    expect((await bodyOf(res)).error?.code).toBe("ecom_upstream_offline");
  });

  test("upstream timeout answers 504 ecom_upstream_timeout", async () => {
    stubFetch(() => {
      throw new DOMException("The operation timed out.", "TimeoutError");
    });
    const res = await owner(ecom("/api/sourcing/products"));
    expect(res.status).toBe(504);
    expect((await bodyOf(res)).error?.code).toBe("ecom_upstream_timeout");
  });

  test("any other upstream failure answers 502 ecom_upstream_error", async () => {
    stubFetch(() => {
      throw new Error("socket hang up");
    });
    const res = await owner(ecom("/api/sourcing/products"));
    expect(res.status).toBe(502);
    expect((await bodyOf(res)).error?.code).toBe("ecom_upstream_error");
  });
});

describe("config endpoint", () => {
  test("reports configured with the legacy link only when ECOM_LEGACY_UI_URL is an absolute http(s) URL", async () => {
    process.env.ECOM_LEGACY_UI_URL = "https://legacy.example.com/sourcing?tab=1";
    let res = await owner(ecom("/config"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      configured: true,
      legacyUiUrl: "https://legacy.example.com/sourcing?tab=1",
    });
    process.env.ECOM_LEGACY_UI_URL = "http://127.0.0.1:8080/old";
    expect(await (await owner(ecom("/config"))).json()).toEqual({
      configured: true,
      legacyUiUrl: "http://127.0.0.1:8080/old",
    });
    for (const invalid of ["", "   ", "/relative/path", "not a url", "javascript:alert(1)", "ftp://example.com/x"]) {
      process.env.ECOM_LEGACY_UI_URL = invalid;
      res = await owner(ecom("/config"));
      expect({ invalid, body: await res.json() }).toEqual({ invalid, body: { configured: true, legacyUiUrl: null } });
    }
  });
});
