import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PERMISSION_TOOL } from "@agenteschat/adapters/machine-protocol";
import {
  DEFAULT_MCP_RESULT_MAX_CHARS,
  type DelegatedSurface,
  handleMcpMessage,
  truncateMcpResultText,
} from "../../runner/mcp";

const tempDirs: string[] = [];
const originalEnv = process.env.MCP_RESULT_MAX_CHARS;

function makeTempDir() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "mcp-trunc-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  if (originalEnv === undefined) delete process.env.MCP_RESULT_MAX_CHARS;
  else process.env.MCP_RESULT_MAX_CHARS = originalEnv;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("truncateMcpResultText", () => {
  test("returns text unchanged when within default limit", () => {
    const dir = makeTempDir();
    const text = "a".repeat(DEFAULT_MCP_RESULT_MAX_CHARS);
    const res = truncateMcpResultText(text, { spillDir: dir, toolName: "read_wiki_page" });
    expect(res.truncated).toBe(false);
    expect(res.spillPath).toBeUndefined();
    expect(res.text).toBe(text);
  });

  test("truncates oversized text, keeps head+tail, and spills full text to 0o600 temp file", () => {
    const dir = makeTempDir();
    const headMarker = "HEAD_START_".padEnd(7_000, "H");
    const middle = "M".repeat(20_000);
    const tailMarker = `${"T".repeat(2_990)}_TAIL_END!`;
    const full = `${headMarker}${middle}${tailMarker}`;

    const res = truncateMcpResultText(full, { spillDir: dir, toolName: "web/fetch:page" });
    expect(res.truncated).toBe(true);
    expect(res.spillPath).toBeDefined();
    expect(res.text.length).toBeLessThanOrEqual(DEFAULT_MCP_RESULT_MAX_CHARS + 500);
    expect(res.text.startsWith(headMarker)).toBe(true);
    expect(res.text.endsWith(tailMarker)).toBe(true);
    expect(res.text).toContain(String(full.length));
    expect(res.text).toContain(res.spillPath as string);
    expect(readFileSync(res.spillPath as string, "utf8")).toBe(full);
    if (process.platform !== "win32") {
      expect(statSync(res.spillPath as string).mode & 0o777).toBe(0o600);
    }
  });

  test("respects small custom maxChars and stays within maxChars + 500", () => {
    const dir = makeTempDir();
    const full = "X".repeat(5_000);
    const res = truncateMcpResultText(full, { maxChars: 600, spillDir: dir, toolName: "small_cap" });
    expect(res.truncated).toBe(true);
    expect(res.text.length).toBeLessThanOrEqual(600 + 500);
    expect(res.spillPath).toBeDefined();
    expect(readFileSync(res.spillPath as string, "utf8")).toBe(full);
  });

  test("disables truncation when maxChars <= 0 or MCP_RESULT_MAX_CHARS=0", () => {
    const dir = makeTempDir();
    const full = "Z".repeat(25_000);
    expect(truncateMcpResultText(full, { maxChars: 0, spillDir: dir }).truncated).toBe(false);

    process.env.MCP_RESULT_MAX_CHARS = "0";
    const envDisabled = truncateMcpResultText(full, { spillDir: dir });
    expect(envDisabled.truncated).toBe(false);
    expect(envDisabled.text).toBe(full);

    process.env.MCP_RESULT_MAX_CHARS = "1500";
    const envCustom = truncateMcpResultText(full, { spillDir: dir });
    expect(envCustom.truncated).toBe(true);
    expect(envCustom.text.length).toBeLessThanOrEqual(1500 + 500);
  });

  test("degrades gracefully without throwing when spill directory cannot be written", () => {
    const dir = makeTempDir();
    const blockingFile = path.join(dir, "not-a-dir");
    writeFileSync(blockingFile, "x", "utf8");
    const full = "B".repeat(20_000);
    const res = truncateMcpResultText(full, { spillDir: blockingFile, toolName: "broken_disk" });
    expect(res.truncated).toBe(true);
    expect(res.spillPath).toBeUndefined();
    expect(res.text.length).toBeLessThanOrEqual(DEFAULT_MCP_RESULT_MAX_CHARS + 500);
    expect(res.text).toContain("spill file unavailable");
  });
});

describe("handleMcpMessage tools/call truncation", () => {
  test("truncates regular and delegated tool_result text, but never truncates PERMISSION_TOOL", async () => {
    process.env.MCP_RESULT_MAX_CHARS = "200";
    const bigText = `START_${"A".repeat(2_000)}_END`;
    const list = async () => [
      { name: "big_tool", description: "returns big text", inputSchema: { type: "object", properties: {} } },
      { name: PERMISSION_TOOL, description: "permission prompt", inputSchema: { type: "object", properties: {} } },
    ];

    // 1. Regular call
    const regularRes = (await handleMcpMessage(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "big_tool", arguments: {} } },
      async () => ({ ok: true, text: bigText }),
      undefined,
      list,
    )) as { result: { content: Array<{ type: string; text: string }> } };
    const regularText = regularRes.result.content[0]?.text ?? "";
    expect(regularText.length).toBeLessThanOrEqual(200 + 500);
    expect(regularText).toContain("[MCP tool_result truncated:");

    // 2. Delegated call
    const delegated: DelegatedSurface = {
      tools: [{ name: "del_tool", description: "delegated", inputSchema: { type: "object", properties: {} } }],
      scope: { cwd: "/tmp", folders: ["/tmp"] },
      profile: "work",
      call: async () => ({
        content: [
          { type: "text", text: bigText },
          { type: "image", data: "Zm9v", mimeType: "image/png" },
        ],
        isError: false,
      }),
      cancel: () => {},
    };
    const delegatedRes = (await handleMcpMessage(
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "del_tool", arguments: {} } },
      async () => ({ ok: true, text: "" }),
      undefined,
      list,
      "work",
      { delegated },
    )) as { result: { content: Array<{ type: string; text?: string; data?: string }> } };
    expect(delegatedRes.result.content[0]?.text).toContain("[MCP tool_result truncated:");
    expect(delegatedRes.result.content[1]?.data).toBe("Zm9v");

    // 3. PERMISSION_TOOL must NEVER be truncated even when JSON > MCP_RESULT_MAX_CHARS
    process.env.MCP_RESULT_MAX_CHARS = "40";
    const bigInput = { command: `echo ${"hello ".repeat(30)}` };
    const permRes = (await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: PERMISSION_TOOL, arguments: { tool_name: "Bash", input: bigInput } },
      },
      async () => ({ ok: true, text: JSON.stringify({ behavior: "allow" }) }),
      undefined,
      list,
    )) as { result: { content: Array<{ type: string; text: string }> } };
    const permText = permRes.result.content[0]?.text ?? "";
    expect(permText.length).toBeGreaterThan(40);
    const parsed = JSON.parse(permText) as { behavior: string; updatedInput?: unknown };
    expect(parsed.behavior).toBe("allow");
    expect(parsed.updatedInput).toEqual(bigInput);
  });
});
