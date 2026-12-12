/**
 * Opening latency: click → first paint of a conversation, measured in the real app.
 *
 * ```sh
 * bun scripts/perf/open-latency.ts --base http://127.0.0.1:4311 --email me@example.com --password … --runs 6
 * ```
 *
 * Drives a local Chrome through `playwright-core`, which is deliberately not a dependency of this repository: install it
 * anywhere and point `PLAYWRIGHT_HOME` at that folder, or make it resolvable. The account must exist on the target
 * instance (the script only signs in, never creates or changes one).
 *
 * Point it at a disposable copy, never the instance you use: opening conversations marks them read and opens DMs. The
 * default is therefore the copy's port (4311); pass `--base` (or `PERF_BASE_URL`) explicitly for another one.
 *
 * Each sample is the time from the click to the frame that shows the conversation's rows, the `/api/` requests sent
 * before that frame, the requests sent in the second after it, and the longest task inside it. It is also split into the
 * three parts a page can see from outside: the click to the first request leaving, that request to the last response
 * that lands before the rows, and that response to the rows. A fourth split would need timings inside the app
 * (response handled → mounted, mounted → painted), which this deliberately does not add. Writes JSON and a Markdown
 * table under `--out`.
 *
 * Scenarios: a channel and a DM opened cold (fresh page, no query cache) and warm (opened, left, opened again); a thread
 * opened from its line, cold and warm; the sidebar clicked while a thread panel is open (the first click must navigate);
 * and the same thread opened and closed `--toggle` times. The first of those toggles is a thread's first open, so it is
 * dropped and `--toggle` counts only re-opens.
 *
 * `--topic-open` (put it last) runs only the topic-view budget scenarios, each in a fresh context: `direct-messages`
 * (goto the channel URL; navigation start → first `[data-message-id]` plus two frames), `direct-topics` (the same with
 * the conversation view preset to topics in localStorage; records when `threads.list` was sent against the first row's
 * insertion — it must be later), and `switch-topics` (rows already painted, click the channel view's Threads radio;
 * click → first `.topic-workbench__rows .topic-row`, plus the list request's send and response).
 */
import { execSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { arch, cpus, hostname, loadavg, platform } from "node:os";
import { dirname, resolve } from "node:path";

type Chromium = typeof import("playwright-core").chromium;
type Browser = Awaited<ReturnType<Chromium["launch"]>>;
type Page = Awaited<ReturnType<Browser["newPage"]>>;

type Sample = {
  /** Click → the frame that shows the rows. `-1` when they never came. */
  ms: number;
  /** `/api/` requests sent before that frame. */
  requests: number;
  /** `/api/` requests sent in the second after it (the fenced ones, which must not block the first paint). */
  afterPaint: number;
  /** Longest main-thread task between the click and that frame. */
  longMax: number;
  /** Click → the first `/api/` request leaving. `-1` when the click sent none. */
  s1?: number;
  /** That request → the last response that lands before the rows. `-1` when no response did. */
  s2?: number;
  /** That response → the rows. `-1` when no response landed. */
  s3?: number;
  urls: string[];
  closeMs?: number;
  failed?: string;
  /** Page-clock (`performance.now()`) absolutes for the topic scenarios, so ordering can be checked from the JSON. */
  t0?: number;
  rowsAt?: number;
  /** `performance.now()` two frames after the first row was inserted; the direct scenarios end here. */
  paintedAt?: number;
  /** First `/channels/<id>/messages` request: sent / headers landed (page clock, ms from t0). */
  msgAt?: number;
  msgEnd?: number;
  /** Every `/api/` request the scenario sent, with page-clock sent/landed times, so the waterfall is checkable. */
  timings?: { u: string; t: number; end: number }[];
  listAtAbs?: number;
  listEndAbs?: number;
  /** `threads.list` sent / response landed, ms from the scenario's t0. */
  listAt?: number;
  listEnd?: number;
};

const args = new Map<string, string>();
const FLAGS = new Set(["headed", "topic-open"]);
for (let i = 2; i < process.argv.length; i++) {
  const key = process.argv[i]?.replace(/^--/, "");
  if (!key || key === process.argv[i]) continue;
  if (FLAGS.has(key)) {
    args.set(key, "true");
    continue;
  }
  args.set(key, process.argv[i + 1] ?? "");
  i++;
}
const base = (args.get("base") ?? process.env.PERF_BASE_URL ?? "http://127.0.0.1:4311").replace(/\/$/, "");
const email = args.get("email") ?? process.env.PERF_EMAIL ?? "";
const password = args.get("password") ?? process.env.PERF_PASSWORD ?? "";
const runs = Number(args.get("runs") ?? 6);
const toggles = Number(args.get("toggle") ?? 20);
const out = resolve(args.get("out") ?? "perf-out/open-latency");
const headed = args.has("headed");

async function playwright(): Promise<Chromium> {
  try {
    return (await import("playwright-core")).chromium;
  } catch {
    const home = process.env.PLAYWRIGHT_HOME;
    if (!home) {
      throw new Error(
        "playwright-core not found: `mkdir -p /tmp/perf-tools && cd /tmp/perf-tools && bun add playwright-core`, then PLAYWRIGHT_HOME=/tmp/perf-tools",
      );
    }
    return (await import(resolve(home, "node_modules/playwright-core/index.mjs"))).chromium;
  }
}

/** Signs in through the app's own endpoint and returns cookies for the browser. */
async function signIn(): Promise<{ name: string; value: string }[]> {
  if (!email || !password) throw new Error("pass --email and --password (an account of the target instance)");
  const res = await fetch(`${base}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: base },
    body: JSON.stringify({ email, password }),
  });
  if (!res.ok) throw new Error(`sign-in failed: ${res.status} ${await res.text()}`);
  const lines = res.headers.getSetCookie?.() ?? [res.headers.get("set-cookie") ?? ""];
  return lines.filter(Boolean).map((line) => {
    const pair = line.split(";")[0] ?? "";
    const at = pair.indexOf("=");
    return { name: pair.slice(0, at), value: pair.slice(at + 1) };
  });
}

/** Installed before the app: every `/api/` request and every long task, on the page's clock. */
const probe = () => {
  const state = {
    reqs: [] as { u: string; t: number; end: number }[],
    long: [] as { t: number; d: number }[],
    /** Page-clock insertion times: first message row, first topic row. `-1` until seen. */
    rowsAt: -1,
    topicRowAt: -1,
    /** Two frames after the first message row was inserted; stamped in-page so no polling delay sneaks in. */
    paintedAt: -1,
  };
  const watch = () => {
    if (state.rowsAt < 0 && document.querySelector("[data-message-id]")) {
      state.rowsAt = performance.now();
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          if (state.paintedAt < 0) state.paintedAt = performance.now();
        }),
      );
    }
    if (state.topicRowAt < 0 && document.querySelector(".topic-workbench__rows .topic-row")) {
      state.topicRowAt = performance.now();
    }
  };
  try {
    // At document start there is no `documentElement` yet; `document` itself is a Node and receives every mutation.
    new MutationObserver(watch).observe(document.documentElement ?? document, { childList: true, subtree: true });
  } catch {
    // No observer: the rows' times stay -1 and the caller's wait times out honestly.
  }
  Object.assign(window as unknown as { __perf: typeof state }, { __perf: state });
  const original = window.fetch;
  window.fetch = (...call: Parameters<typeof fetch>) => {
    let entry: { u: string; t: number; end: number } | null = null;
    try {
      const input = call[0];
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/")) {
        entry = { u: url.replace(location.origin, ""), t: performance.now(), end: -1 };
        state.reqs.push(entry);
      }
    } catch {
      // A request we cannot read is still a request; it just is not counted.
    }
    const result = original.apply(window, call);
    if (entry) {
      // The response's headers: what `fetch` resolves on. A body still streaming is not waited for.
      const landed = entry;
      const mark = () => {
        if (landed.end < 0) landed.end = performance.now();
      };
      try {
        result.then(mark, mark);
      } catch {
        // Not a promise: no response to time.
      }
    }
    return result;
  };
  try {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) state.long.push({ t: entry.startTime, d: entry.duration });
    }).observe({ entryTypes: ["longtask"] });
  } catch {
    // No longtask support: the other numbers still stand.
  }
};

/** Clicks, waits for what the click opens, returns the page-side measurement. */
async function open(page: Page, selector: string, kind: "conversation" | "thread"): Promise<Sample> {
  return page.evaluate(
    async ({ selector, kind }) => {
      type Perf = { reqs: { u: string; t: number; end: number }[]; long: { t: number; d: number }[] };
      const perf = (window as unknown as { __perf: Perf }).__perf;
      const el = document.querySelector<HTMLElement>(selector);
      if (!el) return { ms: -1, requests: 0, afterPaint: 0, longMax: 0, urls: [], failed: "selector not found" };
      const from = perf.reqs.length;
      // The rows' arrival, seen by the DOM itself: a poll can miss the frame they land in, and a ghost of the panel
      // that just closed (`data-leaving`) is not the one opening.
      const rowsNow = () =>
        kind === "thread"
          ? (document.querySelector(".thread-panel:not([data-leaving])")?.querySelectorAll("[data-message-id]")
              .length ?? 0)
          : document.querySelectorAll("[data-message-id]").length;
      const rowsBox = () => (kind === "thread" ? ".thread-panel:not([data-leaving])" : ":root");
      const firstRowId = () =>
        document.querySelector(`${rowsBox()} [data-message-id]`)?.getAttribute("data-message-id") ?? "";
      const idAtClick = firstRowId();
      let rowsAt = -1;
      const observer = new MutationObserver(() => {
        // A different first row: the conversation the click asked for, not the one it is leaving (whose rows can be
        // as many as the new one's, so a count would not tell them apart).
        if (rowsAt >= 0 || rowsNow() === 0) return;
        const id = firstRowId();
        if (!id || id === idAtClick) return;
        rowsAt = performance.now();
      });
      observer.observe(document.body, { childList: true, subtree: true });
      const t0 = performance.now();
      el.click();
      const deadline = t0 + 8000;
      while (rowsAt < 0 && performance.now() < deadline) await new Promise((r) => setTimeout(r, 4));
      observer.disconnect();
      const landed = rowsAt >= 0;
      const paintAt = rowsAt;
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(null))));
      const painted = performance.now();
      await new Promise((r) => setTimeout(r, 1000));
      const sent = perf.reqs.slice(from).filter((r) => r.t >= t0);
      const long = perf.long.filter((l) => l.t + l.d >= t0 && l.t <= painted);
      // The three parts: the click's own work before it asks for anything, the asking (until the last response the rows
      // waited for), and the rest (which is mounting and painting, not separable from outside).
      const firstAt = sent.length > 0 ? Math.min(...sent.map((r) => r.t)) : -1;
      const landedEnds = sent.filter((r) => r.end >= 0 && r.end <= paintAt).map((r) => r.end);
      const lastEnd = landedEnds.length > 0 ? Math.max(...landedEnds) : -1;
      return {
        ms: landed ? paintAt - t0 : -1,
        requests: sent.filter((r) => r.t <= paintAt).length,
        afterPaint: sent.filter((r) => r.t > paintAt).length,
        longMax: long.reduce((max, l) => Math.max(max, l.d), 0),
        ...(firstAt >= 0 ? { s1: firstAt - t0 } : {}),
        ...(firstAt >= 0 && lastEnd >= 0 ? { s2: lastEnd - firstAt } : {}),
        ...(lastEnd >= 0 && landed ? { s3: paintAt - lastEnd } : {}),
        urls: sent.map((r) => r.u),
        ...(landed ? {} : { failed: "no rows within 8s" }),
      };
    },
    { selector, kind },
  );
}

/** The topic list ask: `GET …/organizations/<org>/threads?channelId=…` (never the in-channel `/channels/<id>/threads`). */
const isThreadList = (u: string) => u.includes("/threads?") && u.includes("channelId=") && !u.includes("/channels/");

type PerfSnap = {
  rowsAt: number;
  topicRowAt: number;
  paintedAt: number;
  reqs: { u: string; t: number; end: number }[];
  long: { t: number; d: number }[];
};

/** Direct open, already navigated: t0 is the navigation start (the `performance.now()` origin is 0); ends two frames after the first row. */
async function directSample(page: Page): Promise<Sample> {
  await page
    .waitForFunction(() => (window as unknown as { __perf: PerfSnap }).__perf.paintedAt >= 0, undefined, {
      timeout: 20_000,
    })
    .catch(() => {});
  const data = await page.evaluate(async (): Promise<PerfSnap> => {
    const perf = (window as unknown as { __perf: PerfSnap }).__perf;
    await new Promise((r) => setTimeout(r, 1000));
    return {
      rowsAt: perf.rowsAt,
      topicRowAt: perf.topicRowAt,
      paintedAt: perf.paintedAt,
      reqs: perf.reqs,
      long: perf.long,
    };
  });
  const landed = data.paintedAt >= 0;
  const sent = data.reqs;
  const firstAt = sent.length > 0 ? Math.min(...sent.map((r) => r.t)) : -1;
  const landedEnds = sent.filter((r) => r.end >= 0 && r.end <= data.rowsAt).map((r) => r.end);
  const lastEnd = landedEnds.length > 0 ? Math.max(...landedEnds) : -1;
  const list = sent.find((r) => isThreadList(r.u));
  const msg = sent.find((r) => r.u.includes("/messages?"));
  const long = data.long.filter((l) => l.t + l.d >= 0 && l.t <= data.paintedAt);
  return {
    ms: landed ? data.paintedAt : -1,
    requests: sent.filter((r) => r.t <= data.rowsAt).length,
    afterPaint: sent.filter((r) => r.t > data.paintedAt && r.t <= data.paintedAt + 1000).length,
    longMax: long.reduce((max, l) => Math.max(max, l.d), 0),
    ...(firstAt >= 0 ? { s1: firstAt } : {}),
    ...(firstAt >= 0 && lastEnd >= 0 ? { s2: lastEnd - firstAt } : {}),
    ...(lastEnd >= 0 && landed ? { s3: data.paintedAt - lastEnd } : {}),
    urls: sent.map((r) => r.u),
    timings: sent.map((r) => ({ u: r.u, t: round(r.t), end: round(r.end) })),
    ...(landed ? {} : { failed: "no rows within 20s" }),
    t0: 0,
    ...(landed ? { rowsAt: data.rowsAt, paintedAt: data.paintedAt } : {}),
    ...(msg ? { msgAt: msg.t, ...(msg.end >= 0 ? { msgEnd: msg.end } : {}) } : {}),
    ...(list
      ? {
          listAtAbs: list.t,
          listEndAbs: list.end,
          listAt: list.t,
          ...(list.end >= 0 ? { listEnd: list.end } : {}),
        }
      : {}),
  };
}

/** View switch, rows already painted: clicks the channel view's second radio (topics) in-page and times to the first topic row. */
async function switchSample(page: Page): Promise<Sample> {
  const at = await page.evaluate(() => {
    const perf = (window as unknown as { __perf: PerfSnap }).__perf;
    const radios = [...document.querySelectorAll<HTMLElement>('.channel__view [role="radio"]')];
    const el = radios[1] ?? radios.find((r) => r.getAttribute("aria-checked") !== "true");
    if (!el) return null;
    const from = perf.reqs.length;
    const t0 = performance.now();
    el.click();
    return { from, t0 };
  });
  if (!at) return { ms: -1, requests: 0, afterPaint: 0, longMax: 0, urls: [], failed: "view switch radio not found" };
  await page
    .waitForFunction(() => (window as unknown as { __perf: PerfSnap }).__perf.topicRowAt >= 0, undefined, {
      timeout: 8000,
    })
    .catch(() => {});
  const data = await page.evaluate(async (): Promise<PerfSnap> => {
    const perf = (window as unknown as { __perf: PerfSnap }).__perf;
    await new Promise((r) => setTimeout(r, 1000));
    return {
      rowsAt: perf.rowsAt,
      topicRowAt: perf.topicRowAt,
      paintedAt: perf.paintedAt,
      reqs: perf.reqs,
      long: perf.long,
    };
  });
  const landed = data.topicRowAt >= 0;
  const sent = data.reqs.slice(at.from).filter((r) => r.t >= at.t0);
  const firstAt = sent.length > 0 ? Math.min(...sent.map((r) => r.t)) : -1;
  const landedEnds = sent.filter((r) => r.end >= 0 && r.end <= data.topicRowAt).map((r) => r.end);
  const lastEnd = landedEnds.length > 0 ? Math.max(...landedEnds) : -1;
  const list = sent.find((r) => isThreadList(r.u));
  const long = data.long.filter((l) => l.t + l.d >= at.t0 && l.t <= data.topicRowAt);
  return {
    ms: landed ? data.topicRowAt - at.t0 : -1,
    requests: sent.filter((r) => r.t <= data.topicRowAt).length,
    afterPaint: sent.filter((r) => r.t > data.topicRowAt).length,
    longMax: long.reduce((max, l) => Math.max(max, l.d), 0),
    ...(firstAt >= 0 ? { s1: firstAt - at.t0 } : {}),
    ...(firstAt >= 0 && lastEnd >= 0 ? { s2: lastEnd - firstAt } : {}),
    ...(lastEnd >= 0 && landed ? { s3: data.topicRowAt - lastEnd } : {}),
    urls: sent.map((r) => r.u),
    timings: sent.map((r) => ({ u: r.u, t: round(r.t - at.t0), end: r.end >= 0 ? round(r.end - at.t0) : -1 })),
    ...(landed ? {} : { failed: "no topic rows within 8s" }),
    ...(!landed || list ? {} : { failed: "no threads.list request" }),
    t0: at.t0,
    rowsAt: data.rowsAt,
    ...(list
      ? {
          listAtAbs: list.t,
          listEndAbs: list.end,
          listAt: list.t - at.t0,
          ...(list.end >= 0 ? { listEnd: list.end - at.t0 } : {}),
        }
      : {}),
  };
}

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const percentile = (xs: number[], p: number) => {
  if (xs.length === 0) return -1;
  const sorted = [...xs].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p))] ?? -1;
};
const round = (n: number) => (Number.isFinite(n) ? Math.round(n * 10) / 10 : -1);

async function main() {
  const chromium = await playwright();
  const cookies = await signIn();
  const browser = await chromium.launch({
    headless: !headed,
    executablePath: process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  await context.addCookies(cookies.map((cookie) => ({ ...cookie, url: base })));
  const page = await context.newPage();
  await page.addInitScript(probe);
  page.on("pageerror", (error) => console.error(`[page] ${error.message}`));

  const boot = async () => {
    await page.goto(base, { waitUntil: "domcontentloaded" });
    await page.waitForSelector('a[href*="/c/"], a[href*="/dm/agent/"]', { timeout: 30_000 });
    await page.waitForTimeout(600);
  };
  await boot();

  const channel = await page.evaluate(() => {
    const link = document.querySelector<HTMLAnchorElement>('a[href*="/c/"]');
    return link ? { href: new URL(link.getAttribute("href") ?? "", location.origin).pathname } : null;
  });
  const agent = await page.evaluate(() => {
    const link = document.querySelector<HTMLAnchorElement>('a[href*="/dm/agent/"]');
    return link ? { href: new URL(link.getAttribute("href") ?? "", location.origin).pathname } : null;
  });
  if (!channel || !agent) throw new Error("the sidebar shows no channel or agent DM");
  // The sidebar's own link carries `?m=<unread>` until the conversation is read: match the path, not the whole href.
  const channelSel = `a[href^="${channel.href}"]`;
  const agentSel = `a[href^="${agent.href}"]`;

  const results: Record<string, Sample[]> = {
    "channel-settled": [],
    "channel-cold": [],
    "channel-warm": [],
    "dm-cold": [],
    "dm-warm": [],
    "dm-settled": [],
    "thread-cold": [],
    "thread-settled": [],
    "panel-nav": [],
    toggle: [],
  };

  for (let i = 0; i < runs; i++) {
    await boot();
    results["channel-cold"]?.push(await open(page, channelSel, "conversation"));
    await open(page, agentSel, "conversation");
    results["channel-warm"]?.push(await open(page, channelSel, "conversation"));

    await boot();
    results["dm-cold"]?.push(await open(page, agentSel, "conversation"));
    await open(page, channelSel, "conversation");
    results["dm-warm"]?.push(await open(page, agentSel, "conversation"));
  }

  // What a person does, after the others: the app is up and idle (its recent conversations warmed) before the click.
  for (let i = 0; i < runs; i++) {
    await boot();
    await page.waitForTimeout(2600);
    results["channel-settled"]?.push(await open(page, channelSel, "conversation"));
  }
  for (let i = 0; i < runs; i++) {
    await boot();
    await page.waitForTimeout(2600);
    results["dm-settled"]?.push(await open(page, agentSel, "conversation"));
  }

  // A thread, opened the way a channel lists them: its threads button, then a row. (A marker in the rows does the
  // same through `/threads/<id>`; both end in the same panel.)
  const threadsButton = ".channel__threads";
  const threadRow = ".thread-pop__row";
  await page.goto(base, { waitUntil: "domcontentloaded" });
  await page.waitForSelector(channelSel, { timeout: 30_000 });
  await open(page, channelSel, "conversation");
  const hasThreads = (await page.locator(threadsButton).count()) > 0;

  const openThreadPanel = async () => {
    await page.click(threadsButton);
    await page.waitForSelector(threadRow, { timeout: 3000 });
    return open(page, threadRow, "thread");
  };
  // Timed in the page: Playwright's own click waits for the scrim's fade to settle, which is not the person's wait.
  const closePanel = async () =>
    page.evaluate(async () => {
      const panel = document.querySelector(".thread-panel");
      const scrim = document.querySelector<HTMLElement>(".thread-panel__scrim");
      if (!panel || !scrim) return -1;
      const t0 = performance.now();
      scrim.click();
      while (document.contains(panel) && performance.now() - t0 < 3000) await new Promise((r) => setTimeout(r, 4));
      return performance.now() - t0;
    });

  if (hasThreads) {
    for (let i = 0; i < runs; i++) {
      if (i > 0) {
        await page.goto(base, { waitUntil: "domcontentloaded" });
        await page.waitForSelector(channelSel, { timeout: 30_000 });
        await open(page, channelSel, "conversation");
      }
      results["thread-cold"]?.push(await openThreadPanel());
      await closePanel();
      await page.waitForTimeout(150);
    }

    // Sidebar while the panel is open: the first click must navigate (the scrim must not eat it).
    for (let i = 0; i < Math.min(10, runs); i++) {
      await page.goto(base, { waitUntil: "domcontentloaded" });
      await page.waitForSelector(channelSel, { timeout: 30_000 });
      await open(page, channelSel, "conversation");
      await openThreadPanel();
      const before = page.url();
      const t0 = Date.now();
      await page.click(agentSel);
      await page.waitForFunction((was) => location.href !== was, before, { timeout: 2000 }).catch(() => {});
      results["panel-nav"]?.push({
        ms: page.url() === before ? -1 : Date.now() - t0,
        requests: 0,
        afterPaint: 0,
        longMax: 0,
        urls: [],
        ...(page.url() === before ? { failed: "first click did not navigate" } : {}),
      });
    }

    // Back to the channel: the panel-nav round left the page on another conversation.
    await page.goto(base, { waitUntil: "domcontentloaded" });
    await page.waitForSelector(channelSel, { timeout: 30_000 });
    await open(page, channelSel, "conversation");

    // Open and close the same thread, one after the other. The first is the thread's first open (it is measured by
    // `thread-cold`), so it is dropped: `--toggle` counts re-opens only.
    for (let i = 0; i <= toggles; i++) {
      const sample = await openThreadPanel();
      const closeMs = await closePanel();
      if (i > 0) results.toggle?.push({ ...sample, closeMs });
      await page.waitForTimeout(60);
    }

    // A thread opened by a person who let the app settle: the channel first (its chunk), then its threads.
    for (let i = 0; i < runs; i++) {
      await page.goto(base, { waitUntil: "domcontentloaded" });
      await page.waitForSelector(channelSel, { timeout: 30_000 });
      await page.waitForTimeout(2600);
      await open(page, channelSel, "conversation");
      results["thread-settled"]?.push(await openThreadPanel());
      await closePanel();
      await page.waitForTimeout(120);
    }
  }

  await browser.close();
  await writeReport(results, { base, runs, toggles });
}

async function writeReport(results: Record<string, Sample[]>, extra: Record<string, unknown>) {
  const lines: string[] = [
    "| 场景 | n | p50 | p95 | max | 点击→请求 | 请求→响应 | 响应→行 | 请求(绘制前) | 绘制后 1s | 最长任务 |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ];
  const payload: Record<string, unknown> = { ...extra, at: new Date().toISOString(), scenarios: {} };
  for (const [name, samples] of Object.entries(results)) {
    if (samples.length === 0) continue;
    const ms = samples.map((s) => s.ms).filter((x) => x >= 0);
    const closes = samples.map((s) => s.closeMs ?? 0).filter((x) => x > 0);
    const failed = samples.filter((s) => s.failed).length;
    const seg = (key: "s1" | "s2" | "s3") => {
      const xs = samples.map((s) => s[key]).filter((x): x is number => typeof x === "number" && x >= 0);
      return xs.length > 0 ? round(percentile(xs, 0.5)) : -1;
    };
    const row = {
      n: samples.length,
      p50: round(percentile(ms, 0.5)),
      p95: round(percentile(ms, 0.95)),
      max: ms.length > 0 ? round(Math.max(...ms)) : -1,
      s1: seg("s1"),
      s2: seg("s2"),
      s3: seg("s3"),
      requests: round(sum(samples.map((s) => s.requests)) / samples.length),
      afterPaint: round(sum(samples.map((s) => s.afterPaint)) / samples.length),
      longMax: samples.length > 0 ? round(Math.max(...samples.map((s) => s.longMax))) : -1,
      failed,
      ...(closes.length > 0 ? { closeP95: round(percentile(closes, 0.95)) } : {}),
      samples,
    };
    (payload.scenarios as Record<string, unknown>)[name] = row;
    lines.push(
      `| ${name} | ${row.n} | ${row.p50}ms | ${row.p95}ms | ${row.max}ms | ${row.s1}ms | ${row.s2}ms | ${row.s3}ms | ${row.requests} | ${row.afterPaint} | ${row.longMax}ms${failed ? ` （失败 ${failed}）` : ""}${closes.length > 0 ? ` · 关闭 p95 ${row.closeP95}ms` : ""} |`,
    );
  }

  const directTopics = results["direct-topics"] ?? [];
  if (directTopics.length > 0) {
    const ds = directTopics
      .filter((s) => s.listAtAbs !== undefined && s.rowsAt !== undefined)
      .map((s) => round((s.listAtAbs ?? 0) - (s.rowsAt ?? 0)));
    const missing = directTopics.length - ds.length;
    lines.push(
      `\ndirect-topics ordering: threads.list sent ${ds.length > 0 ? Math.min(...ds) : "-"}..${ds.length > 0 ? Math.max(...ds) : "-"}ms after the first row inserted (must be > 0); ${missing} sample(s) sent no list request.`,
    );
    payload.topicOrdering = {
      minAfterRows: ds.length > 0 ? Math.min(...ds) : -1,
      maxAfterRows: ds.length > 0 ? Math.max(...ds) : -1,
      missing,
    };
  }
  const switchTopics = results["switch-topics"] ?? [];
  if (switchTopics.length > 0) {
    const listAts = switchTopics.map((s) => s.listAt).filter((x): x is number => typeof x === "number" && x >= 0);
    lines.push(
      `\nswitch-topics list: threads.list sent at p50 ${listAts.length > 0 ? round(percentile(listAts, 0.5)) : "-"}ms after the click (send/response absolutes per sample in JSON).`,
    );
  }

  await mkdir(dirname(out), { recursive: true });
  await writeFile(`${out}.json`, `${JSON.stringify(payload, null, 2)}\n`);
  await writeFile(`${out}.md`, `${lines.join("\n")}\n`);
  console.log(lines.join("\n"));
  console.log(`\nwritten: ${out}.json, ${out}.md`);
}

async function topicMain() {
  const chromium = await playwright();
  const cookies = await signIn();
  const browser = await chromium.launch({
    headless: !headed,
    executablePath: process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  });
  const freshPage = async (presetTopicsKey?: string) => {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
    await ctx.addCookies(cookies.map((cookie) => ({ ...cookie, url: base })));
    await ctx.addInitScript(probe);
    if (presetTopicsKey) {
      await ctx.addInitScript((key: string) => localStorage.setItem(key, "topics"), presetTopicsKey);
    }
    const page = await ctx.newPage();
    page.on("pageerror", (error) => console.error(`[page] ${error.message}`));
    return { ctx, page };
  };

  const discovery = await freshPage();
  await discovery.page.goto(base, { waitUntil: "domcontentloaded" });
  await discovery.page.waitForSelector('a[href*="/c/"]', { timeout: 30_000 });
  const channelPath = await discovery.page.evaluate(() => {
    const link = document.querySelector<HTMLAnchorElement>('a[href*="/c/"]');
    return link ? new URL(link.getAttribute("href") ?? "", location.origin).pathname : null;
  });
  await discovery.ctx.close();
  if (!channelPath) throw new Error("the sidebar shows no channel");
  const channelId = channelPath.split("/").pop() ?? "";
  const channelUrl = `${base}${channelPath}`;
  const viewKey = `agentes.conversation.view.${channelId}`;

  const results: Record<string, Sample[]> = {
    "direct-messages": [],
    "direct-topics": [],
    "switch-topics": [],
  };
  for (let i = 0; i < runs; i++) {
    {
      const { ctx, page } = await freshPage();
      await page.goto(channelUrl, { waitUntil: "domcontentloaded" });
      results["direct-messages"]?.push(await directSample(page));
      await ctx.close();
    }
    {
      const { ctx, page } = await freshPage(viewKey);
      await page.goto(channelUrl, { waitUntil: "domcontentloaded" });
      const sample = await directSample(page);
      if (!sample.failed && sample.listAtAbs === undefined) sample.failed = "no threads.list request";
      results["direct-topics"]?.push(sample);
      await ctx.close();
    }
    {
      const { ctx, page } = await freshPage();
      await page.goto(channelUrl, { waitUntil: "domcontentloaded" });
      await page
        .waitForFunction(() => (window as unknown as { __perf: PerfSnap }).__perf.rowsAt >= 0, undefined, {
          timeout: 20_000,
        })
        .catch(() => {});
      await page.waitForSelector('.channel__view [role="radio"]', { timeout: 20_000 }).catch(() => {});
      await page.waitForTimeout(400);
      results["switch-topics"]?.push(await switchSample(page));
      await ctx.close();
    }
  }

  const meta = {
    base,
    runs,
    channelPath,
    browser: browser.version(),
    machine: {
      hostname: hostname(),
      platform: `${platform()}/${arch()}`,
      cpus: cpus().length,
      loadavg: loadavg().map((n) => Math.round(n * 10) / 10),
    },
    commit: (() => {
      try {
        return execSync("git rev-parse --short HEAD", { encoding: "utf8" }).trim();
      } catch {
        return "unknown";
      }
    })(),
  };
  await browser.close();
  await writeReport(results, meta);
}

if (args.has("topic-open")) await topicMain();
else await main();
