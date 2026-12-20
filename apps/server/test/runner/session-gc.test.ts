import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import type { EventEmitter } from "node:events";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { AGY_SIGN_IN_FILE, agyHomeLockDir } from "../../runner/agy-home";
import { antigravityChatsLockDir } from "../../runner/brain-antigravity";
import { antigravitySessionGcDays, antigravityTrashDir, gcAntigravitySessions } from "../../runner/session-gc";
import { removeDirs, tempDir } from "./helpers";

const dirs: string[] = [];
afterEach(() => {
  removeDirs(dirs);
});

const DAY_MS = 86_400_000;
const NOW = Date.parse("2026-12-15T12:00:00Z");
const posix = process.platform !== "win32";

function writeFileAt(file: string, content: string, at: number) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
  const when = new Date(at);
  utimesSync(file, when, when);
}

function ageTree(target: string, at: number) {
  const st = lstatSync(target);
  if (st.isDirectory()) {
    for (const child of readdirSync(target)) ageTree(path.join(target, child), at);
  }
  const when = new Date(at);
  utimesSync(target, when, when);
}

/** Relative paths, kinds and file contents of a folder tree (mtimes excluded: the lock briefly creates `.run`). */
function snapshotTree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      const rel = path.relative(root, full);
      const st = lstatSync(full);
      if (st.isDirectory()) {
        out[rel] = "dir";
        walk(full);
      } else {
        out[rel] = `file:${readFileSync(full, "utf8")}`;
      }
    }
  };
  walk(root);
  return out;
}

function trashNames(home: string): string[] {
  const dir = antigravityTrashDir(home);
  return existsSync(dir) ? readdirSync(dir).sort() : [];
}

describe("runner local Antigravity session GC", () => {
  test("moves stale whitelisted entries to .trash, keeps active/referenced/fresh entries and protected files untouched", () => {
    const home = tempDir("agy-gc-");
    dirs.push(home);
    const old = NOW - 12 * DAY_MS;
    const recent = NOW - 1 * DAY_MS;

    // Stale cache entries in the three whitelisted session folders.
    writeFileAt(path.join(home, ".gemini/antigravity/conversations/stale-conv/a.txt"), "12345", old);
    ageTree(path.join(home, ".gemini/antigravity/conversations/stale-conv"), old);
    writeFileAt(path.join(home, ".gemini/antigravity/brain/stale-brain.json"), "abcdef", old);
    writeFileAt(path.join(home, ".gemini/antigravity/implicit/stale-implicit"), "xyz", old);

    // Kept entries: active turn, live chatsFile reference, and a fresh one.
    writeFileAt(path.join(home, ".gemini/antigravity/conversations/active-chat/a.txt"), "active", old);
    ageTree(path.join(home, ".gemini/antigravity/conversations/active-chat"), old);
    writeFileAt(path.join(home, ".gemini/antigravity/conversations/referenced-chat/a.txt"), "ref", old);
    ageTree(path.join(home, ".gemini/antigravity/conversations/referenced-chat"), old);
    writeFileAt(path.join(home, ".gemini/antigravity/conversations/fresh-chat/a.txt"), "fresh", recent);
    ageTree(path.join(home, ".gemini/antigravity/conversations/fresh-chat"), recent);

    // Sensitive config, sign-in, keychain and agents paths: all old and never candidates.
    const protectedFiles: Record<string, string> = {
      ".gemini/antigravity-cli/settings.json": '{"auth":{"type":"oauth-personal"}}',
      [AGY_SIGN_IN_FILE]: '{"access_token":"secret-access","refresh_token":"secret-refresh"}',
      ".gemini/config/mcp_config.json": '{"mcpServers":{"agenteschat":{}}}',
      ".gemini/config/agents/agenteschat-chat/agent.md": "---\nname: agenteschat-chat\n---\n",
      "Library/Keychains/login.keychain-db": "keychain-bytes",
      ".gemini/antigravity/settings.json": '{"rootSetting":true}',
      ".gemini/antigravity/oauth.json": '{"oauth":"token"}',
      ".gemini/antigravity/agents/evil/agent.md": "root agents untouched",
    };
    for (const [rel, content] of Object.entries(protectedFiles)) writeFileAt(path.join(home, rel), content, old);
    for (const dir of [".gemini/config/agents", ".gemini/config", ".gemini/antigravity-cli"]) {
      ageTree(path.join(home, dir), old);
    }

    // Existing trash: two old entries past retention and one recent one; dead-chat maps to an old trash entry.
    const trashDir = antigravityTrashDir(home);
    writeFileAt(path.join(trashDir, `${NOW - 4 * DAY_MS}-dead-chat`), "dead", NOW);
    writeFileAt(path.join(trashDir, `${NOW - 4 * DAY_MS}-old-trash`), "old", NOW);
    writeFileAt(path.join(trashDir, `${NOW - 1 * DAY_MS}-recent-trash`), "recent", NOW);
    ageTree(trashDir, NOW);

    const chatsFile = path.join(home, "brain", "antigravity-chats.json");
    writeFileAt(
      chatsFile,
      JSON.stringify({
        "acc:s1": "referenced-chat",
        "acc:s2": "dead-chat",
        "acc:s3": "active-chat",
      }),
      NOW,
    );

    const result = gcAntigravitySessions({
      home,
      chatsFile,
      activeChatIds: new Set(["active-chat"]),
      maxAgeDays: 7,
      trashRetainDays: 3,
      now: () => NOW,
    });

    expect(result).toMatchObject({
      dryRun: false,
      scannedEntries: 6,
      eligibleEntries: 3,
      eligibleBytes: 5 + 6 + 3,
      movedEntries: 3,
      movedBytes: 5 + 6 + 3,
      keptActive: 1,
      keptReferenced: 1,
      keptFresh: 1,
      eligibleTrashEntries: 2,
      purgedTrashEntries: 2,
      cleanedMappings: 1,
      failures: 0,
    });

    // Stale entries left their original folders and now live in .trash with a timestamp prefix.
    for (const rel of [
      ".gemini/antigravity/conversations/stale-conv",
      ".gemini/antigravity/brain/stale-brain.json",
      ".gemini/antigravity/implicit/stale-implicit",
    ]) {
      expect(existsSync(path.join(home, rel))).toBe(false);
    }
    const names = trashNames(home);
    expect(names.filter((name) => /^\d+-stale-conv$/.test(name))).toHaveLength(1);
    expect(names.filter((name) => /^\d+-stale-brain\.json$/.test(name))).toHaveLength(1);
    expect(names.filter((name) => /^\d+-stale-implicit$/.test(name))).toHaveLength(1);
    const movedConv = names.find((name) => /^\d+-stale-conv$/.test(name));
    expect(readFileSync(path.join(trashDir, movedConv as string, "a.txt"), "utf8")).toBe("12345");

    // Trash past 3 days is gone; recent trash and newly trashed entries remain.
    expect(names.filter((name) => name.endsWith("-old-trash"))).toEqual([]);
    expect(names.filter((name) => name.endsWith("-dead-chat"))).toEqual([]);
    expect(names.filter((name) => name.endsWith("-recent-trash"))).toHaveLength(1);

    // Active, referenced and fresh entries stay.
    expect(existsSync(path.join(home, ".gemini/antigravity/conversations/active-chat/a.txt"))).toBe(true);
    expect(existsSync(path.join(home, ".gemini/antigravity/conversations/referenced-chat/a.txt"))).toBe(true);
    expect(existsSync(path.join(home, ".gemini/antigravity/conversations/fresh-chat/a.txt"))).toBe(true);

    // Protected files are byte-for-byte untouched.
    for (const [rel, content] of Object.entries(protectedFiles)) {
      expect(readFileSync(path.join(home, rel), "utf8")).toBe(content);
    }

    // The dead mapping is gone; live mappings remain; both cross-process locks left nothing behind.
    expect(JSON.parse(readFileSync(chatsFile, "utf8"))).toEqual({
      "acc:s1": "referenced-chat",
      "acc:s3": "active-chat",
    });
    expect(existsSync(agyHomeLockDir(home))).toBe(false);
    expect(existsSync(antigravityChatsLockDir(chatsFile))).toBe(false);
  });

  test("dryRun counts recoverable entries and bytes without writing anything to disk", () => {
    const home = tempDir("agy-gc-dry-");
    dirs.push(home);
    const old = NOW - 20 * DAY_MS;
    writeFileAt(path.join(home, ".gemini/antigravity/conversations/stale-conv/data.bin"), "1234567890", old);
    ageTree(path.join(home, ".gemini/antigravity/conversations/stale-conv"), old);
    writeFileAt(path.join(home, ".gemini/antigravity-conversations/unrelated/old"), "outside", old);
    const trashDir = antigravityTrashDir(home);
    writeFileAt(path.join(trashDir, `${NOW - 5 * DAY_MS}-old-trash`), "old", old);
    ageTree(trashDir, old);
    const chatsFile = path.join(home, "brain", "antigravity-chats.json");
    writeFileAt(chatsFile, JSON.stringify({ "acc:s1": "old-trash" }), NOW);

    const before = snapshotTree(home);
    const result = gcAntigravitySessions({
      home,
      chatsFile,
      maxAgeDays: 7,
      trashRetainDays: 3,
      dryRun: true,
      now: () => NOW,
    });

    expect(result).toMatchObject({
      dryRun: true,
      eligibleEntries: 1,
      eligibleBytes: 10,
      movedEntries: 0,
      movedBytes: 0,
      eligibleTrashEntries: 1,
      purgedTrashEntries: 0,
      cleanedMappings: 1,
    });
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]?.trashedTo).toBeUndefined();
    expect(snapshotTree(home)).toEqual(before);
    expect(JSON.parse(readFileSync(chatsFile, "utf8"))).toEqual({ "acc:s1": "old-trash" });
    expect(existsSync(path.join(trashDir, `${NOW - 5 * DAY_MS}-old-trash`))).toBe(true);
  });

  test("purges .trash entries past retention and leaves newer ones in place", () => {
    const home = tempDir("agy-gc-trash-");
    dirs.push(home);
    const trashDir = antigravityTrashDir(home);
    const oldEntry = path.join(trashDir, `${NOW - 4 * DAY_MS}-old-session`);
    const edgeEntry = path.join(trashDir, `${NOW - 3 * DAY_MS}-edge-session`);
    const newEntry = path.join(trashDir, `${NOW - 1 * DAY_MS}-new-session`);
    writeFileAt(path.join(oldEntry, "file.txt"), "old", NOW);
    writeFileAt(path.join(edgeEntry, "file.txt"), "edge", NOW);
    writeFileAt(path.join(newEntry, "file.txt"), "new", NOW);

    const result = gcAntigravitySessions({
      home,
      maxAgeDays: 7,
      trashRetainDays: 3,
      now: () => NOW,
    });

    expect(result.purgedTrashEntries).toBe(1);
    expect(existsSync(oldEntry)).toBe(false);
    expect(existsSync(edgeEntry)).toBe(true);
    expect(existsSync(newEntry)).toBe(true);
    expect(readFileSync(path.join(newEntry, "file.txt"), "utf8")).toBe("new");
  });

  test("scans .gemini/antigravity-cli/{brain,conversations} alongside .gemini/antigravity while protecting config/auth/active/referenced files", () => {
    const home = tempDir("agy-gc-cli-");
    dirs.push(home);
    const old = NOW - 12 * DAY_MS;
    const recent = NOW - 1 * DAY_MS;

    // Stale entries under .gemini/antigravity-cli/{brain,conversations} and legacy .gemini/antigravity/conversations.
    writeFileAt(path.join(home, ".gemini/antigravity-cli/brain/stale-cli-brain/state.json"), "1234", old);
    ageTree(path.join(home, ".gemini/antigravity-cli/brain/stale-cli-brain"), old);
    writeFileAt(path.join(home, ".gemini/antigravity-cli/conversations/stale-cli-conv.pb"), "56789", old);
    writeFileAt(path.join(home, ".gemini/antigravity/conversations/stale-legacy-conv/a.txt"), "abc", old);
    ageTree(path.join(home, ".gemini/antigravity/conversations/stale-legacy-conv"), old);

    // Kept entries under .gemini/antigravity-cli: active, referenced, and fresh.
    writeFileAt(path.join(home, ".gemini/antigravity-cli/conversations/active-cli.pb"), "active", old);
    writeFileAt(path.join(home, ".gemini/antigravity-cli/brain/referenced-cli/data.bin"), "ref", old);
    ageTree(path.join(home, ".gemini/antigravity-cli/brain/referenced-cli"), old);
    writeFileAt(path.join(home, ".gemini/antigravity-cli/conversations/fresh-cli.pb"), "fresh", recent);

    // Protected files & non-whitelisted directories under .gemini/antigravity-cli must never be touched.
    const protectedFiles: Record<string, string> = {
      ".gemini/antigravity-cli/settings.json": '{"theme":"dark"}',
      ".gemini/antigravity-cli/oauth-token": '{"token":"secret"}',
      ".gemini/antigravity-cli/auth/credentials.json": '{"refresh":"secret"}',
      ".gemini/antigravity-cli/implicit/unlisted-cache": "not-whitelisted-under-cli",
    };
    for (const [rel, content] of Object.entries(protectedFiles)) writeFileAt(path.join(home, rel), content, old);
    ageTree(path.join(home, ".gemini/antigravity-cli/auth"), old);
    ageTree(path.join(home, ".gemini/antigravity-cli/implicit"), old);

    const chatsFile = path.join(home, "brain", "antigravity-chats.json");
    writeFileAt(chatsFile, JSON.stringify({ "acc:s1": "referenced-cli", "acc:s2": "active-cli" }), NOW);

    const result = gcAntigravitySessions({
      home,
      chatsFile,
      activeChatIds: new Set(["active-cli"]),
      maxAgeDays: 7,
      trashRetainDays: 3,
      now: () => NOW,
    });

    expect(result).toMatchObject({
      dryRun: false,
      scannedEntries: 6,
      eligibleEntries: 3,
      eligibleBytes: 4 + 5 + 3,
      movedEntries: 3,
      movedBytes: 4 + 5 + 3,
      keptActive: 1,
      keptReferenced: 1,
      keptFresh: 1,
      failures: 0,
    });

    // Stale entries from both roots were moved to .trash.
    expect(existsSync(path.join(home, ".gemini/antigravity-cli/brain/stale-cli-brain"))).toBe(false);
    expect(existsSync(path.join(home, ".gemini/antigravity-cli/conversations/stale-cli-conv.pb"))).toBe(false);
    expect(existsSync(path.join(home, ".gemini/antigravity/conversations/stale-legacy-conv"))).toBe(false);
    const names = trashNames(home);
    expect(names.some((name) => /^\d+-stale-cli-brain$/.test(name))).toBe(true);
    expect(names.some((name) => /^\d+-stale-cli-conv\.pb$/.test(name))).toBe(true);
    expect(names.some((name) => /^\d+-stale-legacy-conv$/.test(name))).toBe(true);

    // Active, referenced, fresh, and all protected/non-whitelisted files remain untouched.
    expect(existsSync(path.join(home, ".gemini/antigravity-cli/conversations/active-cli.pb"))).toBe(true);
    expect(existsSync(path.join(home, ".gemini/antigravity-cli/brain/referenced-cli/data.bin"))).toBe(true);
    expect(existsSync(path.join(home, ".gemini/antigravity-cli/conversations/fresh-cli.pb"))).toBe(true);
    for (const [rel, content] of Object.entries(protectedFiles)) {
      expect(readFileSync(path.join(home, rel), "utf8")).toBe(content);
    }
  });

  test("parses RUNNER_SESSION_GC_DAYS (default 7, 0 disables)", () => {
    expect(antigravitySessionGcDays({})).toBe(7);
    expect(antigravitySessionGcDays({ RUNNER_SESSION_GC_DAYS: "0" })).toBe(0);
    expect(antigravitySessionGcDays({ RUNNER_SESSION_GC_DAYS: "14" })).toBe(14);
    expect(antigravitySessionGcDays({ RUNNER_SESSION_GC_DAYS: "nope" })).toBe(7);
  });

  test.skipIf(!posix)("waits for the account home cross-process lock while moving stale sessions", async () => {
    const home = tempDir("agy-gc-lock-");
    dirs.push(home);
    const old = NOW - 20 * DAY_MS;
    writeFileAt(path.join(home, ".gemini/antigravity/conversations/stale-conv/a.txt"), "123", old);
    ageTree(path.join(home, ".gemini/antigravity/conversations/stale-conv"), old);
    const lockDir = agyHomeLockDir(home);
    const readyFile = path.join(home, "child-ready");
    const releasedFile = path.join(home, "child-released");
    const script = `
      import { mkdirSync, writeFileSync, rmSync } from "node:fs";
      import path from "node:path";
      const lockDir = process.argv[1];
      mkdirSync(lockDir, { mode: 0o700, recursive: true });
      writeFileSync(path.join(lockDir, "meta.json"), JSON.stringify({
        pid: process.pid,
        createdAt: Date.now(),
        token: "child-token",
      }));
      writeFileSync(process.argv[2], String(process.pid));
      setTimeout(() => {
        rmSync(lockDir, { recursive: true, force: true });
        writeFileSync(process.argv[3], String(Date.now()));
      }, 180);
    `;
    const child = spawn(process.execPath, ["-e", script, lockDir, readyFile, releasedFile], { stdio: "ignore" });
    const childDone = new Promise<void>((resolve) => {
      (child as unknown as EventEmitter).once("close", () => resolve());
    });
    try {
      const deadline = Date.now() + 3_000;
      while (!existsSync(readyFile) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(existsSync(readyFile)).toBe(true);
      const startedAt = Date.now();
      const result = gcAntigravitySessions({ home, maxAgeDays: 7, now: () => NOW });
      const waited = Date.now() - startedAt;
      expect(waited).toBeGreaterThanOrEqual(80);
      expect(result.movedEntries).toBe(1);
      expect(existsSync(path.join(home, ".gemini/antigravity/conversations/stale-conv"))).toBe(false);
      expect(existsSync(releasedFile)).toBe(true);
    } finally {
      await childDone;
    }
  });
});
