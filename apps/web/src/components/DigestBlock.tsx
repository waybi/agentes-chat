import { Button, CloseButton, Disclosure } from "@agenteschat/ui";
import {
  type CSSProperties,
  type PointerEvent,
  type ReactNode,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { CodeBlock } from "@/components/CodeBlock";

export type DigestTone = "ok" | "warn" | "danger" | "neutral";

export type DigestMetric = {
  label: string;
  value: string;
  tone: DigestTone;
  delta?: string;
};

export type DigestAction = {
  title: string;
  detail?: string;
  level: "danger" | "warning" | "info";
  tag?: string;
};

export type DigestItem = {
  text: string;
  label?: string;
  detail?: string;
  meta: string[];
};

export type DigestSection = {
  title: string;
  tone: DigestTone;
  items: DigestItem[];
  collapsed: boolean;
};

export type DigestDetails = {
  summary: string;
  items: string[];
  text?: string;
};

export type DigestFollowup = {
  label: string;
  prompt: string;
};

export type DigestSpec = {
  title?: string;
  subtitle?: string;
  summary?: string;
  metrics: DigestMetric[];
  actions: DigestAction[];
  sections: DigestSection[];
  details?: DigestDetails;
  followups: DigestFollowup[];
};

const TONES = new Set<DigestTone>(["ok", "warn", "danger", "neutral"]);
const ACTION_LEVELS = new Set(["danger", "warning", "info"] as const);
const PANE_OPEN_EVENT = "agentes:digest-pane-open";
const DEFAULT_PANE_PCT = 54;
const WIDE_PANE_PCT = 68;
const MIN_PANE_PCT = 36;
const MAX_PANE_PCT = 72;

const clampPct = (v: number) => Math.min(MAX_PANE_PCT, Math.max(MIN_PANE_PCT, Math.round(v * 10) / 10));

const asText = (v: unknown): string | undefined => {
  if (typeof v === "string") {
    const t = v.trim();
    return t || undefined;
  }
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  return undefined;
};

const asTone = (v: unknown): DigestTone => {
  const s = typeof v === "string" ? v.trim().toLowerCase() : "";
  if (s === "success" || s === "green") return "ok";
  if (s === "warning" || s === "amber" || s === "yellow") return "warn";
  if (s === "error" || s === "red" || s === "urgent") return "danger";
  return TONES.has(s as DigestTone) ? (s as DigestTone) : "neutral";
};

const asActionLevel = (v: unknown): "danger" | "warning" | "info" => {
  const s = typeof v === "string" ? v.trim().toLowerCase() : "";
  if (s === "error" || s === "red" || s === "urgent" || s === "high") return "danger";
  if (s === "warn" || s === "amber" || s === "yellow" || s === "medium") return "warning";
  return ACTION_LEVELS.has(s as "danger" | "warning" | "info") ? (s as "danger" | "warning" | "info") : "warning";
};

const shortLabelOf = (text: string): string => {
  const clean = text.replace(/\*\*/g, "").replace(/`/g, "").trim();
  const split = clean.split(/[：:]/)[0]?.trim() ?? clean;
  return split.length > 18 ? `${split.slice(0, 17)}…` : split;
};

const parseItem = (raw: unknown): DigestItem | null => {
  if (typeof raw === "string") {
    const text = raw.trim();
    return text ? { text, meta: [] } : null;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const text = asText(o.text) ?? asText(o.title);
  if (!text) return null;
  const meta = Array.isArray(o.meta) ? o.meta.map(asText).filter((x): x is string => Boolean(x)) : [];
  return {
    text,
    label: asText(o.label),
    detail: asText(o.detail),
    meta,
  };
};

/** Parses a fenced ```digest / ```brief JSON payload into a validated Executive Digest specification. */
export function parseDigest(raw: string): DigestSpec | null {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const obj = data as Record<string, unknown>;

  const title = asText(obj.title);
  const subtitle = asText(obj.subtitle);
  const summary = asText(obj.summary);

  const metrics: DigestMetric[] = [];
  if (Array.isArray(obj.metrics)) {
    for (const item of obj.metrics) {
      if (!item || typeof item !== "object") continue;
      const m = item as Record<string, unknown>;
      const label = asText(m.label);
      const value = asText(m.value);
      if (!label || !value) continue;
      metrics.push({ label, value, tone: asTone(m.tone), delta: asText(m.delta) });
    }
  }

  const actions: DigestAction[] = [];
  if (Array.isArray(obj.actions)) {
    for (const item of obj.actions) {
      if (typeof item === "string") {
        const t = item.trim();
        if (t) actions.push({ title: t, level: "warning" });
        continue;
      }
      if (!item || typeof item !== "object") continue;
      const a = item as Record<string, unknown>;
      const aTitle = asText(a.title);
      if (!aTitle) continue;
      actions.push({
        title: aTitle,
        detail: asText(a.detail),
        level: asActionLevel(a.level),
        tag: asText(a.tag),
      });
    }
  }

  const sections: DigestSection[] = [];
  if (Array.isArray(obj.sections)) {
    for (const item of obj.sections) {
      if (!item || typeof item !== "object") continue;
      const s = item as Record<string, unknown>;
      const sTitle = asText(s.title);
      const rawItems = Array.isArray(s.items) ? s.items.map(parseItem).filter((x): x is DigestItem => Boolean(x)) : [];
      if (!sTitle || rawItems.length === 0) continue;
      sections.push({
        title: sTitle,
        tone: asTone(s.tone),
        items: rawItems,
        collapsed: Boolean(s.collapsed),
      });
    }
  }

  let details: DigestDetails | undefined;
  if (obj.details && typeof obj.details === "object" && !Array.isArray(obj.details)) {
    const d = obj.details as Record<string, unknown>;
    const dItems = Array.isArray(d.items) ? d.items.map(asText).filter((x): x is string => Boolean(x)) : [];
    const dText = asText(d.text);
    if (dItems.length > 0 || dText) {
      details = {
        summary: asText(d.summary) ?? "展开详细核验明细",
        items: dItems,
        text: dText,
      };
    }
  }

  const followups: DigestFollowup[] = [];
  if (Array.isArray(obj.followups)) {
    for (const item of obj.followups) {
      if (typeof item === "string") {
        const t = item.trim();
        if (t) followups.push({ label: t, prompt: t });
        continue;
      }
      if (!item || typeof item !== "object") continue;
      const f = item as Record<string, unknown>;
      const label = asText(f.label);
      const prompt = asText(f.prompt) ?? label;
      if (label && prompt) followups.push({ label, prompt });
    }
  }

  if (!summary && metrics.length === 0 && actions.length === 0 && sections.length === 0) return null;
  return { title, subtitle, summary, metrics, actions, sections, details, followups };
}

/** Prefills the nearest conversation composer textarea with a follow-up drill-down prompt and focuses it. */
function prefillNearestComposer(origin: HTMLElement | null, prompt: string): boolean {
  const scope = origin?.closest(".channel__col, .topic-workbench__detail, .thread-panel");
  const ta =
    (scope?.querySelector(".channel__composer textarea") as HTMLTextAreaElement | null) ??
    (document.querySelector(".channel__composer textarea") as HTMLTextAreaElement | null);
  if (!ta) return false;
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  if (setter) setter.call(ta, prompt);
  else ta.value = prompt;
  ta.dispatchEvent(new Event("input", { bubbles: true }));
  ta.focus();
  ta.setSelectionRange(prompt.length, prompt.length);
  return true;
}

function buildCopyText(spec: DigestSpec, activeEntry: PaneEntry | null): string {
  if (activeEntry) {
    const meta = activeEntry.meta.length > 0 ? `[${activeEntry.meta.join(" · ")}]\n\n` : "";
    return `# ${activeEntry.title}\n\n${meta}${activeEntry.detail}`;
  }
  const lines: string[] = [];
  if (spec.title) lines.push(`# ${spec.title}${spec.subtitle ? ` (${spec.subtitle})` : ""}`);
  if (spec.summary) lines.push("", spec.summary);
  for (const sec of spec.sections) {
    lines.push("", `## ${sec.title}`);
    for (const item of sec.items) {
      lines.push(`- ${item.text}`);
      if (item.detail) lines.push(item.detail);
    }
  }
  if (spec.details) {
    lines.push("", `## ${spec.details.summary}`);
    if (spec.details.text) lines.push(spec.details.text);
    for (const item of spec.details.items) lines.push(`- ${item}`);
  }
  return lines.join("\n").trim();
}

type InlineFn = (text: string, key: string) => ReactNode;
type BlockMdFn = (source: string) => ReactNode;

/** A ```digest / ```brief block: renders the structured Executive Digest card when valid JSON, else code. */
export function DigestOrCode({
  text,
  renderInline,
  renderMarkdown,
}: {
  text: string;
  renderInline: InlineFn;
  renderMarkdown?: BlockMdFn;
}) {
  const spec = useMemo(() => parseDigest(text), [text]);
  if (spec) return <DigestBlock spec={spec} renderInline={renderInline} renderMarkdown={renderMarkdown} />;
  return <CodeBlock lang="json" text={text} />;
}

type PaneEntry = {
  id: string;
  label: string;
  title: string;
  meta: string[];
  detail: string;
};

function DigestBlock({
  spec,
  renderInline,
  renderMarkdown,
}: {
  spec: DigestSpec;
  renderInline: InlineFn;
  renderMarkdown?: BlockMdFn;
}) {
  const paneId = useId();
  const cardRef = useRef<HTMLElement>(null);
  const paneRef = useRef<HTMLElement>(null);
  const [paneTab, setPaneTab] = useState<string | null>(null);
  const [panePct, setPanePct] = useState<number>(DEFAULT_PANE_PCT);
  const [dragging, setDragging] = useState(false);
  const [copied, setCopied] = useState(false);
  const [filledIdx, setFilledIdx] = useState<number | null>(null);

  const drillItems = useMemo<PaneEntry[]>(() => {
    const entries: PaneEntry[] = [];
    spec.sections.forEach((sec, si) => {
      sec.items.forEach((item, ii) => {
        if (!item.detail) return;
        const label = item.label ?? shortLabelOf(item.text);
        entries.push({
          id: `s${si}-i${ii}`,
          label,
          title: `${label} · 详情`,
          meta: item.meta,
          detail: item.detail,
        });
      });
    });
    return entries;
  }, [spec.sections]);

  const hasPane = drillItems.length > 0 || Boolean(spec.details) || spec.sections.length > 0;

  const openPane = (tab: string) => {
    window.dispatchEvent(new CustomEvent(PANE_OPEN_EVENT, { detail: paneId }));
    setPaneTab(tab);
  };

  useEffect(() => {
    const onOtherOpen = (e: Event) => {
      const id = (e as CustomEvent<string>).detail;
      if (id !== paneId) setPaneTab(null);
    };
    window.addEventListener(PANE_OPEN_EVENT, onOtherOpen);
    return () => window.removeEventListener(PANE_OPEN_EVENT, onOtherOpen);
  }, [paneId]);

  useEffect(() => {
    if (!paneTab) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setPaneTab(null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [paneTab]);

  const pagesEl =
    paneTab && typeof document !== "undefined"
      ? (cardRef.current?.closest(".shell__pages") as HTMLElement | null)
      : null;
  const portalTarget = pagesEl ?? (typeof document !== "undefined" ? document.body : null);
  const isDocked = Boolean(pagesEl);

  // Align the right content pane's top header height and bottom divider pixel-for-pixel with .channel__header.
  useLayoutEffect(() => {
    if (!paneTab || !pagesEl || !paneRef.current) return;
    const paneEl = paneRef.current;
    const header =
      pagesEl.querySelector<HTMLElement>(":scope > .shell__main > .channel__header") ??
      pagesEl.querySelector<HTMLElement>(":scope > .shell__main .channel__header");
    if (!header) return;
    const sync = () => {
      const h = header.offsetHeight;
      if (h > 0) paneEl.style.setProperty("--digest-head-h", `${h}px`);
    };
    sync();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(sync);
    ro.observe(header);
    return () => ro.disconnect();
  }, [paneTab, pagesEl]);

  const activeEntry = paneTab && paneTab !== "full" ? (drillItems.find((d) => d.id === paneTab) ?? null) : null;
  const isWide = panePct >= WIDE_PANE_PCT - 2;

  const onFollowupClick = (idx: number, prompt: string) => {
    prefillNearestComposer(cardRef.current, prompt);
    setFilledIdx(idx);
    window.setTimeout(() => {
      setFilledIdx((cur) => (cur === idx ? null : cur));
    }, 1500);
  };

  const onCopyPane = async () => {
    const text = buildCopyText(spec, activeEntry);
    try {
      await navigator.clipboard?.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard may be unavailable in restricted contexts.
    }
  };

  const onGripDown = (e: PointerEvent<HTMLDivElement>) => {
    if (!pagesEl) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    setDragging(true);
  };

  const onGripMove = (e: PointerEvent<HTMLDivElement>) => {
    if (!dragging || !pagesEl) return;
    const rect = pagesEl.getBoundingClientRect();
    if (rect.width <= 0) return;
    setPanePct(clampPct(((rect.right - e.clientX) / rect.width) * 100));
  };

  const onGripEnd = (e: PointerEvent<HTMLDivElement>) => {
    if (!dragging) return;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    setDragging(false);
  };

  return (
    <section ref={cardRef} className="digest-card" aria-label={spec.title ?? "结构化简报"}>
      {spec.title || spec.subtitle || hasPane ? (
        <header className="digest-card__head">
          <div className="digest-card__title-wrap">
            {spec.title ? <h4 className="digest-card__title">{renderInline(spec.title, "dt")}</h4> : null}
            {spec.subtitle ? <span className="digest-card__sub">{renderInline(spec.subtitle, "ds")}</span> : null}
          </div>
          {hasPane ? (
            <Button variant="ghost" size="sm" className="digest-card__open-btn" onClick={() => openPane("full")}>
              右侧看完整台账 →
            </Button>
          ) : null}
        </header>
      ) : null}

      {spec.summary ? <p className="digest-card__summary">{renderInline(spec.summary, "dsum")}</p> : null}

      {spec.metrics.length > 0 ? (
        <div className="digest-card__metrics">
          {spec.metrics.map((m, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: static parsed digest
            <div key={i} className="digest-card__metric" data-tone={m.tone}>
              <span className="digest-card__metric-label">{m.label}</span>
              <strong className="digest-card__metric-value">{m.value}</strong>
              {m.delta ? <span className="digest-card__metric-delta">{m.delta}</span> : null}
            </div>
          ))}
        </div>
      ) : null}

      {spec.actions.length > 0 ? (
        <div className="digest-card__actions">
          {spec.actions.map((a, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: static parsed digest
            <div key={i} className="digest-card__action" data-level={a.level}>
              <div className="digest-card__action-head">
                <span className="digest-card__action-badge" aria-hidden="true">
                  {a.level === "info" ? "i" : "!"}
                </span>
                <strong className="digest-card__action-title">{renderInline(a.title, `at${i}`)}</strong>
                {a.tag ? <span className="digest-card__action-tag">{a.tag}</span> : null}
              </div>
              {a.detail ? <p className="digest-card__action-detail">{renderInline(a.detail, `ad${i}`)}</p> : null}
            </div>
          ))}
        </div>
      ) : null}

      {spec.sections.length > 0 ? (
        <div className="digest-card__sections">
          {spec.sections.map((sec, i) =>
            sec.collapsed ? (
              <Disclosure
                // biome-ignore lint/suspicious/noArrayIndexKey: static parsed digest
                key={i}
                className="md__details digest-card__sec-details"
                summary={
                  <>
                    <span>{sec.title}</span>
                    <span className="digest-card__sec-count">{sec.items.length}</span>
                  </>
                }
              >
                <ul className="digest-card__list">
                  {sec.items.map((item, j) => {
                    const entryId = `s${i}-i${j}`;
                    return (
                      // biome-ignore lint/suspicious/noArrayIndexKey: static parsed digest
                      <li key={j} className="digest-card__li" data-selected={paneTab === entryId || undefined}>
                        <span className="digest-card__li-text">{renderInline(item.text, `sc${i}-${j}`)}</span>
                        {item.detail ? (
                          <Button
                            variant="ghost"
                            size="sm"
                            className="digest-card__detail-btn"
                            onClick={() => openPane(entryId)}
                          >
                            详情 →
                          </Button>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              </Disclosure>
            ) : (
              // biome-ignore lint/suspicious/noArrayIndexKey: static parsed digest
              <div key={i} className="digest-card__section">
                <div className="digest-card__sec-title">
                  <span className="digest-card__sec-dot" data-tone={sec.tone} aria-hidden="true" />
                  <span>{sec.title}</span>
                </div>
                <ul className="digest-card__list">
                  {sec.items.map((item, j) => {
                    const entryId = `s${i}-i${j}`;
                    return (
                      // biome-ignore lint/suspicious/noArrayIndexKey: static parsed digest
                      <li key={j} className="digest-card__li" data-selected={paneTab === entryId || undefined}>
                        <span className="digest-card__li-text">{renderInline(item.text, `s${i}-${j}`)}</span>
                        {item.detail ? (
                          <Button
                            variant="ghost"
                            size="sm"
                            className="digest-card__detail-btn"
                            onClick={() => openPane(entryId)}
                          >
                            详情 →
                          </Button>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              </div>
            ),
          )}
        </div>
      ) : null}

      {spec.details ? (
        <Disclosure className="md__details digest-card__details" summary={spec.details.summary}>
          {spec.details.text ? (
            <p className="digest-card__details-text">{renderInline(spec.details.text, "ddt")}</p>
          ) : null}
          {spec.details.items.length > 0 ? (
            <ul className="digest-card__list">
              {spec.details.items.map((item, j) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: static parsed digest
                <li key={j}>{renderInline(item, `dd${j}`)}</li>
              ))}
            </ul>
          ) : null}
        </Disclosure>
      ) : null}

      {spec.followups.length > 0 ? (
        <div className="digest-card__followups">
          <span className="digest-card__followups-label">一键下钻：</span>
          {spec.followups.map((f, i) => (
            <Button
              // biome-ignore lint/suspicious/noArrayIndexKey: static parsed digest
              key={i}
              variant="ghost"
              size="sm"
              className="digest-card__chip"
              onClick={() => onFollowupClick(i, f.prompt)}
            >
              {filledIdx === i ? `${f.label} · 已填入 ↵` : f.label}
            </Button>
          ))}
        </div>
      ) : null}

      {paneTab && portalTarget
        ? createPortal(
            <aside
              ref={paneRef}
              className="digest-pane"
              data-floating={!isDocked || undefined}
              data-dragging={dragging || undefined}
              style={isDocked ? ({ "--digest-pane-w": `${panePct}%` } as CSSProperties) : undefined}
              aria-label={spec.title ?? "右侧内容栏"}
            >
              {isDocked ? (
                // biome-ignore lint/a11y/useSemanticElements: interactive vertical resize splitter matches PanelGrip
                <div
                  role="separator"
                  aria-orientation="vertical"
                  aria-label="调整右侧内容栏宽度"
                  aria-valuenow={Math.round(panePct)}
                  aria-valuemin={MIN_PANE_PCT}
                  aria-valuemax={MAX_PANE_PCT}
                  tabIndex={0}
                  className="digest-pane__grip"
                  onPointerDown={onGripDown}
                  onPointerMove={onGripMove}
                  onPointerUp={onGripEnd}
                  onPointerCancel={onGripEnd}
                  onKeyDown={(e) => {
                    if (e.key === "ArrowLeft") {
                      e.preventDefault();
                      setPanePct((p) => clampPct(p + 4));
                    } else if (e.key === "ArrowRight") {
                      e.preventDefault();
                      setPanePct((p) => clampPct(p - 4));
                    }
                  }}
                />
              ) : null}

              <header className="digest-pane__head">
                <div className="digest-pane__title-group">
                  <strong className="digest-pane__title">
                    {activeEntry ? activeEntry.title : `完整台账 · ${spec.title ?? "简报详情"}`}
                  </strong>
                  {spec.subtitle ? <span className="digest-pane__sub">{spec.subtitle}</span> : null}
                </div>
                <div className="digest-pane__tools">
                  {isDocked ? (
                    <Button
                      variant="ghost"
                      size="sm"
                      className="digest-pane__tool"
                      aria-label={isWide ? "恢复默认宽度" : "加宽右侧内容栏"}
                      onClick={() => setPanePct(isWide ? DEFAULT_PANE_PCT : WIDE_PANE_PCT)}
                    >
                      {isWide ? "收窄" : "加宽"}
                    </Button>
                  ) : null}
                  <Button
                    variant="ghost"
                    size="sm"
                    className="digest-pane__tool"
                    aria-label="复制当前内容"
                    onClick={onCopyPane}
                  >
                    {copied ? "已复制" : "复制"}
                  </Button>
                  <CloseButton label="关闭右侧内容栏" onClick={() => setPaneTab(null)} />
                </div>
              </header>

              {drillItems.length > 0 ? (
                <nav className="digest-pane__tabs" aria-label="详情切换">
                  <Button
                    variant="ghost"
                    size="sm"
                    className="digest-pane__tab"
                    data-active={paneTab === "full" || undefined}
                    onClick={() => setPaneTab("full")}
                  >
                    完整台账
                  </Button>
                  {drillItems.map((entry) => (
                    <Button
                      key={entry.id}
                      variant="ghost"
                      size="sm"
                      className="digest-pane__tab"
                      data-active={paneTab === entry.id || undefined}
                      onClick={() => setPaneTab(entry.id)}
                    >
                      {entry.label}
                    </Button>
                  ))}
                </nav>
              ) : null}

              <div className="digest-pane__body">
                <div className="digest-pane__article">
                  {activeEntry ? (
                    <>
                      {activeEntry.meta.length > 0 ? (
                        <div className="digest-pane__meta">
                          {activeEntry.meta.map((tag, i) => (
                            // biome-ignore lint/suspicious/noArrayIndexKey: static badges
                            <span key={i} className="digest-pane__badge">
                              {tag}
                            </span>
                          ))}
                        </div>
                      ) : null}
                      <div className="digest-pane__prose">
                        {renderMarkdown ? renderMarkdown(activeEntry.detail) : renderInline(activeEntry.detail, "dr")}
                      </div>
                    </>
                  ) : (
                    <div className="digest-pane__full">
                      {spec.summary ? (
                        <p className="digest-card__summary">{renderInline(spec.summary, "dfsum")}</p>
                      ) : null}
                      {spec.sections.map((sec, si) => (
                        // biome-ignore lint/suspicious/noArrayIndexKey: static parsed digest
                        <div key={si} className="digest-pane__sec">
                          <div className="digest-card__sec-title">
                            <span className="digest-card__sec-dot" data-tone={sec.tone} aria-hidden="true" />
                            <span>{sec.title}</span>
                          </div>
                          <ul className="digest-card__list">
                            {sec.items.map((item, ii) => (
                              // biome-ignore lint/suspicious/noArrayIndexKey: static parsed digest
                              <li key={ii} className="digest-pane__full-item">
                                <div>{renderInline(item.text, `df${si}-${ii}`)}</div>
                                {item.detail ? (
                                  <div className="digest-pane__inline-evidence">
                                    {renderMarkdown
                                      ? renderMarkdown(item.detail)
                                      : renderInline(item.detail, `dfe${si}-${ii}`)}
                                  </div>
                                ) : null}
                              </li>
                            ))}
                          </ul>
                        </div>
                      ))}
                      {spec.details ? (
                        <div className="digest-pane__sec">
                          <div className="digest-card__sec-title">
                            <span>{spec.details.summary}</span>
                          </div>
                          {spec.details.text ? (
                            <div className="digest-pane__prose">
                              {renderMarkdown
                                ? renderMarkdown(spec.details.text)
                                : renderInline(spec.details.text, "dft")}
                            </div>
                          ) : null}
                          {spec.details.items.length > 0 ? (
                            <ul className="digest-card__list">
                              {spec.details.items.map((item, j) => (
                                // biome-ignore lint/suspicious/noArrayIndexKey: static parsed digest
                                <li key={j}>{renderInline(item, `dfd${j}`)}</li>
                              ))}
                            </ul>
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                  )}
                </div>
              </div>
            </aside>,
            portalTarget,
          )
        : null}
    </section>
  );
}
