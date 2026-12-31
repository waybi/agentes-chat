import { describe, expect, test } from "bun:test";
import { nativeFiles } from "../apps/server/src/native";
import {
  buildBatchInsertSql,
  buildUpdatedPlist,
  PG16_SAFE_CONCURRENCY,
  resolveSafeBatchLimit,
  resolveTidBlockStride,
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

  test("buildBatchInsertSql quotes identifiers and emits explicit PostgreSQL casts per column", () => {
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
      'INSERT INTO "public"."search_documents" ("id", "embedding", "meta") VALUES ($1::uuid, $2::vector(1024), $3::jsonb), ($4::uuid, $5::vector(1024), $6::jsonb)',
    );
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
