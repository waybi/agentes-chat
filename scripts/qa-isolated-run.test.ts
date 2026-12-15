import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const script = join(root, "scripts/qa-isolated-run.sh");
const bash = existsSync("/bin/bash") ? "/bin/bash" : "bash";
const baseDir = mkdtempSync(join(tmpdir(), "qa-isolated-test-"));
const pidDirs = new Set<string>();

afterAll(() => {
  for (const dir of pidDirs) {
    for (const name of ["server-4311.pid.meta", "server-4311.pid"]) {
      const file = join(dir, name);
      if (!existsSync(file)) continue;
      const m = /^data_dir=(.+)$/m.exec(readFileSync(file, "utf8"));
      if (m?.[1]?.startsWith(dir)) rmSync(m[1], { recursive: true, force: true });
    }
  }
  rmSync(baseDir, { recursive: true, force: true });
});

interface Sandbox {
  dir: string;
  state: string;
  tmp: string;
  pidDir: string;
  bin: string;
  card: string;
}

let caseNo = 0;

function alive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  const r = Bun.spawnSync(["ps", "-p", String(pid), "-o", "stat="]);
  if (r.exitCode !== 0) return false;
  const stat = r.stdout.toString().trim();
  return stat.length > 0 && !stat.startsWith("Z");
}

async function waitFor(check: () => boolean, timeoutMs = 5000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (check()) return;
    await Bun.sleep(50);
  }
  if (!check()) throw new Error("timed out waiting for condition");
}

/** Stubs for bun (a fake 4311 server), curl (health) and lsof (listeners), with paths baked into the sandbox. */
function sandbox(health: "ok" | "degraded" | "503" | "down" = "ok"): Sandbox {
  caseNo += 1;
  const dir = mkdtempSync(join(baseDir, `case-${caseNo}-`));
  const state = join(dir, "state");
  const tmp = join(dir, "tmp");
  const pidDir = join(dir, "pids");
  const bin = join(dir, "bin");
  mkdirSync(state);
  mkdirSync(tmp);
  mkdirSync(bin);
  const card = `qa-test-${process.pid}-${caseNo}`;
  if (health === "ok") writeFileSync(join(state, "health-ok"), "");
  if (health === "degraded") writeFileSync(join(state, "health-degraded"), "");
  if (health === "503") writeFileSync(join(state, "health-503"), "");

  const stub = (name: string, body: string) => {
    const file = join(bin, name);
    writeFileSync(file, body.replaceAll("STATE", `'${state}'`));
    chmodSync(file, 0o755);
  };

  stub(
    "lsof",
    `#!/bin/sh
alive() {
  [ -n "$1" ] || return 1
  s=$(ps -p "$1" -o stat= 2>/dev/null | tr -d ' ')
  [ -n "$s" ] || return 1
  case "$s" in Z*) return 1 ;; esac
  return 0
}
for a in "$@"; do
  case "$a" in
    -iTCP:4311)
      p=$(cat STATE/port-4311 2>/dev/null || true)
      if alive "$p"; then printf '%s\\n' "$p"; fi
      exit 0
      ;;
    -iTCP:4310)
      p=$(cat STATE/port-4310 2>/dev/null || true)
      if alive "$p"; then printf '%s\\n' "$p"; fi
      exit 0
      ;;
  esac
done
exit 0
`,
  );
  stub(
    "curl",
    `#!/bin/sh
if [ -f STATE/health-ok ]; then
  printf '{"status":"ok","version":"test","edition":"selfhost","database":"ok","modules":[]}\\n200'
  exit 0
fi
if [ -f STATE/health-degraded ]; then
  printf '{"status":"degraded"}\\n200'
  exit 0
fi
if [ -f STATE/health-503 ]; then
  printf '{"status":"ok"}\\n503'
  exit 0
fi
exit 7
`,
  );
  stub(
    "bun",
    `#!/bin/sh
printf '%s\\n' "$$" > STATE/server.pid
{
  printf 'PORT=%s\\n' "\${PORT:-}"
  printf 'PUBLIC_URL=%s\\n' "\${PUBLIC_URL:-}"
  printf 'TELEMETRY=%s\\n' "\${TELEMETRY:-}"
  printf 'WEB_DIR=%s\\n' "\${WEB_DIR:-}"
  printf 'REFLECT_IDLE_MINUTES=%s\\n' "\${REFLECT_IDLE_MINUTES:-}"
  printf 'PUSH_SENDER=%s\\n' "\${PUSH_SENDER:-}"
  printf 'ARGS=%s\\n' "$*"
} > STATE/server-env
printf '%s\\n' "$$" > STATE/port-4311
if [ -f STATE/server-exits ]; then exit 3; fi
trap 'exit 0' TERM INT
while :; do sleep 0.2; done
`,
  );
  pidDirs.add(pidDir);
  return { dir, state, tmp, pidDir, bin, card };
}

function envFor(s: Sandbox, extra: Record<string, string | undefined> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  for (const key of [
    "QA_ISOLATED_TTL_SECONDS",
    "QA_ISOLATED_BUN",
    "QA_ISOLATED_CURL",
    "QA_ISOLATED_WEB_DIR",
    "QA_ISOLATED_WATCH_INTERVAL",
    "QA_ISOLATED_POLL_INTERVAL",
    "QA_ISOLATED_READY_TIMEOUT",
    "QA_ISOLATED_STOP_GRACE",
  ]) {
    delete env[key];
  }
  env.PATH = `${s.bin}:${process.env.PATH ?? "/usr/bin:/bin"}`;
  env.QA_TEST_STATE = s.state;
  env.TMPDIR = s.tmp;
  env.ROUTA_PID_DIR = s.pidDir;
  env.ROUTA_CARD_ID = s.card;
  env.PORT = "3000";
  env.QA_ISOLATED_WATCH_INTERVAL = "0.2";
  env.QA_ISOLATED_POLL_INTERVAL = "0.1";
  env.QA_ISOLATED_READY_TIMEOUT = "5";
  env.QA_ISOLATED_STOP_GRACE = "1";
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

function run(args: string[], s: Sandbox, extra: Record<string, string | undefined> = {}) {
  const r = Bun.spawnSync([bash, script, ...args], {
    cwd: root,
    env: envFor(s, extra),
    timeout: 20_000,
  });
  return {
    code: r.exitCode,
    stdout: r.stdout.toString(),
    stderr: r.stderr.toString(),
    out: `${r.stdout}${r.stderr}`,
  };
}

function spawnScript(args: string[], s: Sandbox, extra: Record<string, string | undefined> = {}) {
  return Bun.spawn([bash, script, ...args], {
    cwd: root,
    env: envFor(s, extra),
    stdout: "ignore",
    stderr: "ignore",
  });
}

function serverPid(s: Sandbox): number {
  return Number(readFileSync(join(s.state, "server.pid"), "utf8").trim());
}

function killGroup(pid: number) {
  if (!alive(pid)) return;
  Bun.spawnSync(["kill", "-KILL", "--", `-${pid}`]);
  if (alive(pid)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
}

describe("qa-isolated-run.sh", () => {
  test("--dry-run prints the 4311 plan, TTL defaults/overrides, and creates or signals nothing", () => {
    const s = sandbox();
    const plain = run(["--dry-run", "--", "echo", "hi"], s);
    expect(plain.code).toBe(0);
    expect(plain.stdout).toContain("mode=wrapper\n");
    expect(plain.stdout).toContain("port=4311\n");
    expect(plain.stdout).toContain(`pidfile=${s.pidDir}/server-4311.pid\n`);
    expect(plain.stdout).toContain("ttl_seconds=1800\n");
    expect(plain.stdout).toContain("PORT=4311 PUBLIC_URL=http://127.0.0.1:4311 TELEMETRY=off");
    expect(plain.stdout).toContain(`WEB_DIR=${join(root, "apps/web/dist")}`);
    expect(plain.stdout).toContain("REFLECT_IDLE_MINUTES=10000 PUSH_SENDER=off");
    expect(plain.stdout).toContain("qa_cmd=echo hi");
    expect(existsSync(s.pidDir)).toBe(false);
    expect(existsSync(join(s.state, "server-env"))).toBe(false);
    expect(readdirSync(s.tmp)).toEqual([]);

    const envTtl = run(["--dry-run", "--background"], s, { QA_ISOLATED_TTL_SECONDS: "90" });
    expect(envTtl.code).toBe(0);
    expect(envTtl.stdout).toContain("ttl_seconds=90\n");
    const cliTtl = run(["--dry-run", "--background", "--ttl", "45"], s, { QA_ISOLATED_TTL_SECONDS: "90" });
    expect(cliTtl.code).toBe(0);
    expect(cliTtl.stdout).toContain("ttl_seconds=45\n");

    const dryCard = `qa-dry-${process.pid}-${caseNo}`;
    const defaultPid = run(["--dry-run", "--background"], s, {
      ROUTA_PID_DIR: undefined,
      ROUTA_CARD_ID: dryCard,
    });
    expect(defaultPid.code).toBe(0);
    expect(defaultPid.stdout).toContain(`pidfile=/tmp/routa-pids/${dryCard}/server-4311.pid\n`);
    expect(existsSync(`/tmp/routa-pids/${dryCard}`)).toBe(false);
  });

  test("wrapper mode starts 4311 with a clean env, runs the QA command, and removes server and temp dir", () => {
    const s = sandbox();
    const r = run(
      [
        "--",
        "/bin/sh",
        "-c",
        'printf "%s" "$QA_ISOLATED_BASE_URL" > "$QA_TEST_STATE/qa-url"; printf "%s" "$PORT" > "$QA_TEST_STATE/qa-port"',
      ],
      s,
    );
    expect(r.code).toBe(0);
    expect(readFileSync(join(s.state, "qa-url"), "utf8")).toBe("http://127.0.0.1:4311");
    expect(readFileSync(join(s.state, "qa-port"), "utf8")).toBe("3000");
    const envText = readFileSync(join(s.state, "server-env"), "utf8");
    expect(envText).toContain("PORT=4311\n");
    expect(envText).not.toContain("PORT=3000");
    expect(envText).toContain("PUBLIC_URL=http://127.0.0.1:4311\n");
    expect(envText).toContain("TELEMETRY=off\n");
    expect(envText).toContain(`WEB_DIR=${join(root, "apps/web/dist")}\n`);
    expect(envText).toContain("REFLECT_IDLE_MINUTES=10000\n");
    expect(envText).toContain("PUSH_SENDER=off\n");
    expect(envText).toContain("apps/server/src/native.ts");
    expect(alive(serverPid(s))).toBe(false);
    expect(readdirSync(s.tmp)).toEqual([]);
  });

  test("wrapper mode preserves the QA exit code and fails when /api/health is not HTTP 2xx with status ok", () => {
    const s = sandbox();
    const exited = run(["--", "/bin/sh", "-c", "exit 7"], s);
    expect(exited.code).toBe(7);
    expect(alive(serverPid(s))).toBe(false);
    expect(readdirSync(s.tmp)).toEqual([]);

    const degraded = sandbox("degraded");
    const r1 = run(["--", "/bin/sh", "-c", "exit 0"], degraded, { QA_ISOLATED_READY_TIMEOUT: "1" });
    expect(r1.code).not.toBe(0);
    expect(r1.stderr).toContain("did not become healthy");
    const bad = sandbox("503");
    const r2 = run(["--", "/bin/sh", "-c", "exit 0"], bad, { QA_ISOLATED_READY_TIMEOUT: "1" });
    expect(r2.code).not.toBe(0);
    expect(r2.stderr).toContain("did not become healthy");
    expect(alive(serverPid(degraded))).toBe(false);
    expect(alive(serverPid(bad))).toBe(false);
    expect(readdirSync(degraded.tmp)).toEqual([]);
    expect(readdirSync(bad.tmp)).toEqual([]);
  });

  test("wrapper mode fails fast when the 4311 server exits before becoming healthy", () => {
    const s = sandbox("down");
    writeFileSync(join(s.state, "server-exits"), "");
    const r = run(["--", "/bin/sh", "-c", "exit 0"], s);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain("exited");
    expect(readdirSync(s.tmp)).toEqual([]);
  });

  test("wrapper mode's EXIT/TERM trap removes the 4311 server, watchdog and temp dir", async () => {
    const s = sandbox();
    const qa = join(s.dir, "wait.sh");
    writeFileSync(qa, `#!/bin/sh\necho $$ > "$QA_TEST_STATE/qa.pid"\nwhile :; do sleep 0.2; done\n`);
    chmodSync(qa, 0o755);
    const proc = spawnScript(["--", qa], s);
    await waitFor(() => existsSync(join(s.state, "qa.pid")) && existsSync(join(s.state, "server.pid")));
    const spid = serverPid(s);
    const qpid = Number(readFileSync(join(s.state, "qa.pid"), "utf8").trim());
    expect(alive(spid)).toBe(true);
    expect(alive(qpid)).toBe(true);
    proc.kill("SIGTERM");
    const code = await proc.exited;
    expect(code).not.toBe(0);
    await waitFor(() => !alive(spid) && !alive(qpid));
    await waitFor(() => readdirSync(s.tmp).length === 0);
  });

  test("wrapper watchdog kills 4311 and removes the temp dir when its parent is killed hard", async () => {
    const s = sandbox();
    const qa = join(s.dir, "wait.sh");
    writeFileSync(
      qa,
      `#!/bin/sh\necho $$ > "$QA_TEST_STATE/qa.pid"\nwhile [ ! -f "$QA_TEST_STATE/qa-done" ]; do sleep 0.2; done\n`,
    );
    chmodSync(qa, 0o755);
    const proc = spawnScript(["--", qa], s);
    await waitFor(() => existsSync(join(s.state, "qa.pid")) && existsSync(join(s.state, "server.pid")));
    const spid = serverPid(s);
    const qpid = Number(readFileSync(join(s.state, "qa.pid"), "utf8").trim());
    expect(alive(spid)).toBe(true);
    proc.kill("SIGKILL");
    await proc.exited;
    await waitFor(() => !alive(spid), 5000);
    await waitFor(() => readdirSync(s.tmp).length === 0, 5000);
    writeFileSync(join(s.state, "qa-done"), "");
    await waitFor(() => !alive(qpid), 3000);
  });

  test("background mode writes the 4311 pidfile, replaces a verified old instance, and --stop cleans up", () => {
    const s = sandbox();
    const first = run(["--background"], s);
    expect(first.code).toBe(0);
    const pidfile = join(s.pidDir, "server-4311.pid");
    expect(existsSync(pidfile)).toBe(true);
    const pid1 = Number(readFileSync(pidfile, "utf8").trim());
    expect(alive(pid1)).toBe(true);
    const metaPath = `${pidfile}.meta`;
    expect(readFileSync(metaPath, "utf8")).toContain("ttl=1800\n");
    expect(readFileSync(metaPath, "utf8")).toContain("port=4311\n");

    const second = run(["--background", "--ttl", "60"], s);
    expect(second.code).toBe(0);
    const pid2 = Number(readFileSync(pidfile, "utf8").trim());
    expect(pid2).not.toBe(pid1);
    expect(alive(pid1)).toBe(false);
    expect(alive(pid2)).toBe(true);
    expect(readFileSync(metaPath, "utf8")).toContain("ttl=60\n");
    expect(readdirSync(s.pidDir).filter((name) => name.startsWith("agentes-qa-4311."))).toHaveLength(1);

    const stopped = run(["--stop"], s);
    expect(stopped.code).toBe(0);
    expect(alive(pid2)).toBe(false);
    expect(existsSync(pidfile)).toBe(false);
    expect(existsSync(metaPath)).toBe(false);
    expect(readdirSync(s.pidDir).filter((name) => name.startsWith("agentes-qa-4311."))).toEqual([]);
  });

  test("background mode's TTL watcher stops 4311 and removes pidfile, meta and data dir at expiry", async () => {
    const s = sandbox();
    const started = run(["--background", "--ttl", "1"], s);
    expect(started.code).toBe(0);
    const pidfile = join(s.pidDir, "server-4311.pid");
    const metaPath = `${pidfile}.meta`;
    const pid = Number(readFileSync(pidfile, "utf8").trim());
    expect(alive(pid)).toBe(true);
    await waitFor(() => !existsSync(pidfile), 6000);
    await waitFor(() => !alive(pid), 2000);
    await waitFor(() => !existsSync(metaPath), 2000);
    await waitFor(() => readdirSync(s.pidDir).filter((name) => name.startsWith("agentes-qa-4311.")).length === 0, 2000);
    await Bun.sleep(400);
  });

  test("an unverified 4311 pidfile is cleared with an error and its PID is never signalled", () => {
    const s = sandbox();
    mkdirSync(s.pidDir, { recursive: true });
    const dummy = Bun.spawn(["sleep", "30"]);
    const pidfile = join(s.pidDir, "server-4311.pid");
    writeFileSync(pidfile, `${dummy.pid}\n`);
    const r = run(["--stop"], s);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain("cannot prove");
    expect(existsSync(pidfile)).toBe(false);
    expect(alive(dummy.pid)).toBe(true);
    dummy.kill();
  });

  test("a 4311 server that also claims protected port 4310 is refused and never signalled", () => {
    const s = sandbox();
    const started = run(["--background"], s);
    expect(started.code).toBe(0);
    const pidfile = join(s.pidDir, "server-4311.pid");
    const pid = Number(readFileSync(pidfile, "utf8").trim());
    const protectedPidfile = join(s.pidDir, "server-4310.pid");
    writeFileSync(protectedPidfile, "999999\n");
    writeFileSync(join(s.state, "port-4310"), `${pid}\n`);
    const stopped = run(["--stop"], s);
    expect(stopped.code).not.toBe(0);
    expect(stopped.stderr).toContain("protected port 4310");
    expect(existsSync(pidfile)).toBe(false);
    expect(alive(pid)).toBe(true);
    expect(readFileSync(protectedPidfile, "utf8")).toBe("999999\n");
    killGroup(pid);
    rmSync(s.pidDir, { recursive: true, force: true });
  });

  test("wrapper refuses to delete a temp dir with a broken ownership marker and reports cleanup failure", () => {
    const s = sandbox();
    const clean = run(["--", "/bin/sh", "-c", 'rm -f "$TMPDIR"/agentes-qa-4311.*/.qa-isolated-owner'], s);
    expect(clean.code).toBe(1);
    expect(clean.stderr).toContain("refusing to remove unverified directory");
    const leftovers = readdirSync(s.tmp).filter((name) => name.startsWith("agentes-qa-4311."));
    expect(leftovers).toHaveLength(1);
    expect(alive(serverPid(s))).toBe(false);
    for (const name of leftovers) rmSync(join(s.tmp, name), { recursive: true, force: true });

    const failed = sandbox();
    const failedRun = run(
      ["--", "/bin/sh", "-c", 'rm -f "$TMPDIR"/agentes-qa-4311.*/.qa-isolated-owner; exit 7'],
      failed,
    );
    expect(failedRun.code).toBe(7);
    expect(failedRun.stderr).toContain("refusing to remove unverified directory");
    for (const name of readdirSync(failed.tmp)) rmSync(join(failed.tmp, name), { recursive: true, force: true });
  });
});
