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
 */
import { mkdir, writeFile } from "node:fs/promises";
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
};

const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) {
  const key = process.argv[i]?.replace(/^--/, "");
  if (key) args.set(key, process.argv[i + 1] ?? "");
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
  };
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

  const lines: string[] = [
    "| 场景 | n | p50 | p95 | max | 点击→请求 | 请求→响应 | 响应→行 | 请求(绘制前) | 绘制后 1s | 最长任务 |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ];
  const payload: Record<string, unknown> = { base, runs, toggles, at: new Date().toISOString(), scenarios: {} };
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

  await mkdir(dirname(out), { recursive: true });
  await writeFile(`${out}.json`, `${JSON.stringify(payload, null, 2)}\n`);
  await writeFile(`${out}.md`, `${lines.join("\n")}\n`);
  console.log(lines.join("\n"));
  console.log(`\nwritten: ${out}.json, ${out}.md`);
}

await main();
