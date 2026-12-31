import { describe, expect, test } from "bun:test";
import { nativeFiles } from "../apps/server/src/native";
import { PGlite } from "../packages/db/node_modules/@electric-sql/pglite";
import {
  buildBatchInsertSql,
  buildUpdatedPlist,
  isJsonPgType,
  type JsonbCheckRow,
  PG16_SAFE_CONCURRENCY,
  resolveSafeBatchLimit,
  resolveTidBlockStride,
  type TableSpec,
  verifyJsonbNotDoubleEncoded,
} from "./migrate-pglite-to-pg";

describe("migrate-pglite-to-pg streaming helpers", () => {
  test("buildUpdatedPlist replaces native.ts with --env-file + main.ts and applies 16GB-safe concurrency", () => {
    const dataDir = "/tmp/fake-agentes-data";
    const original = {
      Label: "chat.agentes.server",
      ProgramArguments: [
        "/Users/waybi/.bun/bin/bun",
        "/Users/waybi/Doubao/projects/agentes-chat/apps/server/src/native.ts",
        "--data",
        dataDir,
      ],
      EnvironmentVariables: {
        ALLOW_SIGNUP: "false",
        WEB_DIR: "/Users/waybi/Doubao/projects/agentes-chat/apps/web/dist",
      },
    };

    const next = buildUpdatedPlist(original, "postgres://waybi@127.0.0.1:5432/agentes", {
      dataDir,
      port: "4310",
    });

    expect(next.ProgramArguments).toEqual([
      "/Users/waybi/.bun/bin/bun",
      `--env-file=${nativeFiles(dataDir).env}`,
      "/Users/waybi/Doubao/projects/agentes-chat/apps/server/src/main.ts",
    ]);
    expect(next.EnvironmentVariables?.DATABASE_URL).toBe("postgres://waybi@127.0.0.1:5432/agentes");
    expect(next.EnvironmentVariables?.FILES_DIR).toBe(nativeFiles(dataDir).files);
    expect(next.EnvironmentVariables?.HOST).toBe("127.0.0.1");
    expect(next.EnvironmentVariables?.NODE_ENV).toBe("production");
    expect(next.EnvironmentVariables?.INSTALL_MODE).toBe("native");
    expect(next.EnvironmentVariables?.EXTRA_TRUSTED_ORIGINS).toBe("http://127.0.0.1:4310");
    expect(next.EnvironmentVariables?.DATABASE_POOL_MAX).toBe(PG16_SAFE_CONCURRENCY.DATABASE_POOL_MAX);
    expect(next.EnvironmentVariables?.OUTBOX_MAX_IN_FLIGHT).toBe(PG16_SAFE_CONCURRENCY.OUTBOX_MAX_IN_FLIGHT);
    expect(next.EnvironmentVariables?.OUTBOX_MAX_IN_FLIGHT_CEILING).toBe(
      PG16_SAFE_CONCURRENCY.OUTBOX_MAX_IN_FLIGHT_CEILING,
    );
    expect(next.EnvironmentVariables?.OUTBOX_QUICK_SLOTS).toBe(PG16_SAFE_CONCURRENCY.OUTBOX_QUICK_SLOTS);
    expect(next.EnvironmentVariables?.ALLOW_SIGNUP).toBe("false");
  });

  test("buildBatchInsertSql quotes identifiers and emits text-first casts for jsonb and direct casts otherwise", () => {
    const sql = buildBatchInsertSql(
      "public",
      "search_documents",
      [
        { name: "id", pgType: "uuid" },
        { name: "embedding", pgType: "vector(1024)" },
        { name: "meta", pgType: "jsonb" },
      ],
      2,
    );
    expect(sql).toBe(
      'INSERT INTO "public"."search_documents" ("id", "embedding", "meta") VALUES ($1::uuid, $2::vector(1024), $3::text::jsonb), ($4::uuid, $5::vector(1024), $6::text::jsonb)',
    );
  });

  test("isJsonPgType and buildBatchInsertSql bind json/jsonb (and arrays) as text first, others unchanged", () => {
    const jsonTypes = ["jsonb", "json", "jsonb[]", "json[]", " JSONB "];
    for (const pgType of jsonTypes) {
      expect(isJsonPgType(pgType)).toBe(true);
    }

    const columns = [
      { name: "j1", pgType: "jsonb" },
      { name: "j2", pgType: "json" },
      { name: "j3", pgType: "jsonb[]" },
      { name: "j4", pgType: "json[]" },
      { name: "c_uuid", pgType: "uuid" },
      { name: "c_text", pgType: "text" },
      { name: "c_ts", pgType: "timestamp with time zone" },
      { name: "c_vec", pgType: "vector(1536)" },
      { name: "c_bytes", pgType: "bytea" },
      { name: "c_int", pgType: "integer" },
    ];
    for (const c of columns.slice(4)) {
      expect(isJsonPgType(c.pgType)).toBe(false);
    }

    const sql = buildBatchInsertSql("public", "mixed_types", columns, 1);
    expect(sql).toBe(
      'INSERT INTO "public"."mixed_types" ("j1", "j2", "j3", "j4", "c_uuid", "c_text", "c_ts", "c_vec", "c_bytes", "c_int") VALUES ($1::text::jsonb, $2::text::json, $3::text::jsonb[], $4::text::json[], $5::uuid, $6::text, $7::timestamp with time zone, $8::vector(1536), $9::bytea, $10::integer)',
    );
  });

  test("PGlite round-trip via $n::text::jsonb preserves object, array, string, boolean and SQL NULL without double encoding", async () => {
    const pg = new PGlite();
    try {
      await pg.query("CREATE TABLE json_roundtrip (id integer PRIMARY KEY, doc jsonb)");
      const insertDocSql = buildBatchInsertSql(
        "public",
        "json_roundtrip",
        [
          { name: "id", pgType: "integer" },
          { name: "doc", pgType: "jsonb" },
        ],
        1,
      );

      const samples: Array<[number, string]> = [
        [1, '{"a":1}'],
        [2, '[{"id":"s1"}]'],
        [3, '"hello"'],
        [4, "true"],
      ];
      for (const [id, text] of samples) {
        await pg.query(insertDocSql, [id, text]);
      }
      await pg.query(insertDocSql, [5, null]);

      const res = await pg.query<{
        id: number;
        t: string | null;
        val: unknown;
        is_null: boolean;
      }>("SELECT id, jsonb_typeof(doc) AS t, doc AS val, doc IS NULL AS is_null FROM json_roundtrip ORDER BY id");
      expect(res.rows.slice(0, 4).map((r) => r.t)).toEqual(["object", "array", "string", "boolean"]);
      expect(res.rows.slice(0, 4).map((r) => r.val)).toEqual([{ a: 1 }, [{ id: "s1" }], "hello", true]);
      expect(res.rows[4]?.is_null).toBe(true);
      expect(res.rows[4]?.t).toBeNull();
    } finally {
      await pg.close();
    }
  });

  test("resolveSafeBatchLimit clamps by 20,000 bind param budget and heavy-table cap", () => {
    expect(resolveSafeBatchLimit(10, false)).toBe(400);
    expect(resolveSafeBatchLimit(10, true)).toBe(50);
    expect(resolveSafeBatchLimit(100, false)).toBe(200);
    expect(resolveSafeBatchLimit(50000, false)).toBe(1);
  });

  test("resolveTidBlockStride keeps 128 blocks for normal tables and tightens for TOAST-heavy tables", () => {
    expect(resolveTidBlockStride(81_494_016, 197_320_704)).toBe(128);
    expect(resolveTidBlockStride(7_217_152, 1_398_947_840)).toBe(4);
    expect(resolveTidBlockStride(19_062_784, 138_084_352)).toBe(64);
  });
});

describe("verifyJsonbNotDoubleEncoded", () => {
  const sourceTables: TableSpec[] = [
    {
      schema: "public",
      name: "agent_works",
      isPartition: false,
      parentName: null,
      partitionBound: null,
      heapBytes: 8192,
      tableBytes: 8192,
      columns: [
        { name: "id", pgType: "uuid" },
        { name: "plan", pgType: "jsonb" },
        { name: "payload", pgType: " json " },
        { name: "plans", pgType: "jsonb[]" },
      ],
    },
  ];

  test("passes when target is clean and never triggers source count queries", async () => {
    const targetQueries: string[] = [];
    const sourceQueries: string[] = [];
    await verifyJsonbNotDoubleEncoded(
      {
        queryTarget: async (sqlText) => {
          targetQueries.push(sqlText);
          return [];
        },
        querySource: async (sqlText) => {
          sourceQueries.push(sqlText);
          return [{ cnt: "0" }];
        },
      },
      sourceTables,
    );

    // Only the two scalar json/jsonb columns are probed; uuid and jsonb[] are skipped, and only on target with LIMIT 1.
    expect(targetQueries).toHaveLength(2);
    for (const q of targetQueries) {
      expect(q).toContain("LIMIT 1");
      expect(q).not.toContain("count(*)");
      expect(q).not.toContain('"id"');
      expect(q).not.toContain('"plans"');
    }
    expect(targetQueries.some((q) => q.includes("json_typeof"))).toBe(true);
    expect(targetQueries.some((q) => q.includes("jsonb_typeof"))).toBe(true);
    expect(sourceQueries).toEqual([]);
  });

  test("passes without false positive when source already has legitimate {...} string scalars in equal counts", async () => {
    const sourceQueries: string[] = [];
    await verifyJsonbNotDoubleEncoded(
      {
        queryTarget: async (sqlText) => {
          if (sqlText.includes("LIMIT 1")) return [{ hit: 1 }];
          return [{ cnt: "2" }];
        },
        querySource: async (sqlText) => {
          sourceQueries.push(sqlText);
          return [{ cnt: "2" }];
        },
      },
      sourceTables,
    );
    // Source counts are queried only after a target probe hit.
    expect(sourceQueries).toHaveLength(2);
  });

  test("throws with table and column names when target double-encoded count exceeds source", async () => {
    let caught: unknown;
    try {
      await verifyJsonbNotDoubleEncoded(
        {
          queryTarget: async (sqlText) => {
            if (sqlText.includes("LIMIT 1")) return [{ hit: 1 }];
            return [{ cnt: "5" }];
          },
          querySource: async () => [{ cnt: "1" }],
        },
        sourceTables,
      );
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    const message = (caught as Error).message;
    expect(message).toContain("agent_works.plan");
    expect(message).toContain("agent_works.payload");
    expect(message).toContain("sourceSuspect=1");
    expect(message).toContain("targetSuspect=5");
  });

  test("verifies suspect SQL predicates against real PGlite jsonb/json rows (ignores objects and plain strings)", async () => {
    const pg = new PGlite();
    try {
      await pg.query("CREATE TABLE jcheck (plan jsonb, payload json)");
      // Source: one legitimate object and one plain string (no suspects).
      await pg.query("INSERT INTO jcheck (plan, payload) VALUES ($1::text::jsonb, $2::text::json)", [
        '{"broken":true}',
        '"hello"',
      ]);
      // Target: same legitimate rows plus double-encoded string scalars in both jsonb and json columns.
      await pg.query("CREATE TABLE jcheck_target AS SELECT * FROM jcheck");
      await pg.query(
        "INSERT INTO jcheck_target (plan, payload) VALUES (to_jsonb($1::text), to_jsonb($2::text)::json)",
        ['[{"id":"s1","state":"doing"}]', '{"k":1}'],
      );

      const runRows =
        (tableName: string) =>
        async (sqlText: string): Promise<readonly JsonbCheckRow[]> => {
          const res = await pg.query<JsonbCheckRow>(sqlText.replaceAll('"jcheck"', tableName));
          return res.rows;
        };

      await expect(
        verifyJsonbNotDoubleEncoded(
          {
            queryTarget: runRows('"jcheck_target"'),
            querySource: runRows('"jcheck"'),
          },
          [
            {
              schema: "public",
              name: "jcheck",
              isPartition: false,
              parentName: null,
              partitionBound: null,
              heapBytes: 0,
              tableBytes: 0,
              columns: [
                { name: "plan", pgType: "jsonb" },
                { name: "payload", pgType: "json" },
              ],
            },
          ],
        ),
      ).rejects.toThrow(/jcheck\.plan.*jcheck\.payload/);
    } finally {
      await pg.close();
    }
  });
});
