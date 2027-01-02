#!/usr/bin/env node
// A fake `geminidock` for runner tests (ADR 0354): answers `check --json`, `resolve-mount`, `pool-free`, `ensure-pool`,
// `setup-connector`, and the worker protocol (`submit`, `followup`, `status`, `cancel`). Every invocation is appended
// to $FAKE_GEMINIDOCK_LOG as one JSON line `{ argv, t }`.
//
// Env:
// - FAKE_GEMINIDOCK_STATE: folder for run records and result files (required for worker commands).
// - FAKE_GEMINIDOCK_MODE: success (default) | partial | plan_limit | timeout | empty | needs_attention | fail | slow.
// - FAKE_GEMINIDOCK_CHECK: JSON merged over the default `check --json` answer.
// - FAKE_GEMINIDOCK_MOUNT: JSON printed by `resolve-mount`.
// - FAKE_GEMINIDOCK_FREE: `free_count` of `pool-free` (default 1).
// - FAKE_GEMINIDOCK_CONNECTOR_FROM=missing: `check` answers `connector: "missing"` until `setup-connector` ran.
// - FAKE_GEMINIDOCK_FAIL_FOLLOWUP=1: `worker followup` fails like a lost conversation.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const argv = process.argv.slice(2);
if (process.env.FAKE_GEMINIDOCK_LOG) {
  appendFileSync(
    process.env.FAKE_GEMINIDOCK_LOG,
    `${JSON.stringify({ argv, t: Date.now(), env: { allowFolderMenu: process.env.GEMINI_APP_RUN_ALLOW_FOLDER_MENU === "1" } })}\n`,
  );
}
const say = (value, code = 0) => {
  process.stdout.write(JSON.stringify(value));
  process.exit(code);
};
const flag = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const state = process.env.FAKE_GEMINIDOCK_STATE || "";
const ensureState = () => {
  if (state) mkdirSync(state, { recursive: true });
};
const cmd = argv[0];

if (cmd === "check") {
  const connectorFromMissing =
    process.env.FAKE_GEMINIDOCK_CONNECTOR_FROM === "missing" && !existsSync(path.join(state, "connector-set"));
  const base = {
    ok: true,
    version: "0.9.0-fake",
    appVersion: "1.159.4.1815",
    signedIn: true,
    activeUser: "user1",
    connectedFolders: 2,
    slotsFree: 1,
    connector: connectorFromMissing ? "missing" : "ready",
    axPermission: true,
  };
  const merged = process.env.FAKE_GEMINIDOCK_CHECK
    ? { ...base, ...JSON.parse(process.env.FAKE_GEMINIDOCK_CHECK) }
    : base;
  say(merged);
}

if (cmd === "resolve-mount") {
  if (process.env.FAKE_GEMINIDOCK_MOUNT) say(JSON.parse(process.env.FAKE_GEMINIDOCK_MOUNT));
  say({ ok: true, folder_mode: "exact", mount_dir: flag("--dir") || "" });
}

if (cmd === "pool-free") {
  const free = Number(process.env.FAKE_GEMINIDOCK_FREE ?? "1");
  say({ ok: free > 0, free_count: free, busy_count: 0, total_for_mount: free, mount_dir: flag("--dir") || "" });
}

if (cmd === "ensure-pool") {
  const free = Number(process.env.FAKE_GEMINIDOCK_FREE ?? "1");
  say({ ok: true, free_count: free });
}

if (cmd === "setup-connector") {
  ensureState();
  writeFileSync(path.join(state, "connector-set"), "1");
  say({ ok: true, connector: "ready" });
}

if (cmd === "limit-check") {
  const text = process.env.FAKE_GEMINIDOCK_LIMIT_TEXT || "";
  say({ ok: true, limit: Boolean(text), text });
}

if (cmd === "worker") {
  ensureState();
  const action = argv[1];
  if (action === "submit" || action === "followup") {
    if (action === "followup" && process.env.FAKE_GEMINIDOCK_FAIL_FOLLOWUP === "1") {
      say({ ok: false, error: "conversation not found for this worker" }, 1);
    }
    const runId = `r_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const workerId = flag("--worker-id") || `w_${Math.random().toString(36).slice(2, 10)}`;
    const convId = `conv_${Math.random().toString(36).slice(2, 10)}`;
    const doneToken = `<<GEMINIDOCK_DONE:${runId}>>`;
    const resultPath = path.join(state, `result-${runId}.md`);
    const record = {
      run_id: runId,
      worker_id: workerId,
      conv_id: convId,
      done_token: doneToken,
      result_path: resultPath,
      polls: 0,
      cancelled: false,
      mode: process.env.FAKE_GEMINIDOCK_MODE || "success",
    };
    writeFileSync(path.join(state, `${runId}.json`), JSON.stringify(record));
    say({
      ok: true,
      run: {
        run_id: runId,
        worker_id: workerId,
        conv_id: convId,
        done_token: doneToken,
        result_path: resultPath,
      },
    });
  }
  if (action === "status") {
    const runId = flag("--run-id");
    const file = path.join(state, `${runId}.json`);
    if (!existsSync(file)) say({ ok: false, error: `run not found: ${runId}` }, 1);
    const rec = JSON.parse(readFileSync(file, "utf8"));
    rec.polls += 1;
    const mode = rec.mode;
    if (rec.cancelled) {
      writeFileSync(file, JSON.stringify(rec));
      say({ ok: true, run: { run_id: runId, status: "cancelled", result_path: rec.result_path } });
    }
    if (mode === "slow") {
      writeFileSync(file, JSON.stringify(rec));
      say({ ok: true, run: { run_id: runId, status: "running", substate: "running", result_path: rec.result_path } });
    }
    if (rec.polls === 1) {
      writeFileSync(rec.result_path, "Hello ");
      writeFileSync(file, JSON.stringify(rec));
      say({
        ok: true,
        run: { run_id: runId, status: "running", substate: "running", result_path: rec.result_path },
      });
    }
    const finish = (run, text) => {
      if (text !== undefined) writeFileSync(rec.result_path, text);
      writeFileSync(file, JSON.stringify(rec));
      say({ ok: true, run: { run_id: runId, result_path: rec.result_path, ...run } });
    };
    if (mode === "success")
      finish(
        { status: "succeeded", result_text: `Hello world\n${rec.done_token}\n` },
        `Hello world\n${rec.done_token}\n`,
      );
    if (mode === "partial")
      finish(
        { status: "partial", result_text: `Half an answer\n${rec.done_token}` },
        `Half an answer\n${rec.done_token}`,
      );
    if (mode === "plan_limit")
      finish({ status: "failed", error_code: "plan_limit", error: "You've reached your limit. It resets in 3 hours." });
    if (mode === "timeout") finish({ status: "timed_out", error: "The task timed out after 10 minutes." });
    if (mode === "empty") finish({ status: "succeeded", result_text: "" }, "");
    if (mode === "needs_attention")
      finish({
        status: "failed",
        error_code: "needs_attention",
        error: "A confirmation card is waiting in Gemini App.",
      });
    if (mode === "fail") finish({ status: "failed", error: "the driver exploded" });
    finish({ status: "failed", error: `unknown mode ${mode}` });
  }
  if (action === "cancel") {
    const runId = flag("--run-id");
    const file = path.join(state, `${runId}.json`);
    if (existsSync(file)) {
      const rec = JSON.parse(readFileSync(file, "utf8"));
      rec.cancelled = true;
      writeFileSync(file, JSON.stringify(rec));
    }
    say({ ok: true, run: { run_id: runId, status: "cancelled" } });
  }
}

process.stderr.write(`fake-geminidock: unknown command ${argv.join(" ")}\n`);
process.exit(2);
