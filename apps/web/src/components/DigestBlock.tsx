import { type ReactNode, useMemo } from "react";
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

export type DigestSection = {
  title: string;
  tone: DigestTone;
  items: string[];
  collapsed: boolean;
};

export type DigestDetails = {
  summary: string;
  items: string[];
  text?: string;
};

export type DigestSpec = {
  title?: string;
  subtitle?: string;
  summary?: string;
  metrics: DigestMetric[];
  actions: DigestAction[];
  sections: DigestSection[];
  details?: DigestDetails;
};

const TONES = new Set<DigestTone>(["ok", "warn", "danger", "neutral"]);
const ACTION_LEVELS = new Set(["danger", "warning", "info"] as const);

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
      const rawItems = Array.isArray(s.items) ? s.items.map(asText).filter((x): x is string => Boolean(x)) : [];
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

  if (!summary && metrics.length === 0 && actions.length === 0 && sections.length === 0) return null;
  return { title, subtitle, summary, metrics, actions, sections, details };
}

type InlineFn = (text: string, key: string) => ReactNode;

/** A ```digest / ```brief block: renders the structured Executive Digest card when valid JSON, else code. */
export function DigestOrCode({ text, renderInline }: { text: string; renderInline: InlineFn }) {
  const spec = useMemo(() => parseDigest(text), [text]);
  if (spec) return <DigestBlock spec={spec} renderInline={renderInline} />;
  return <CodeBlock lang="json" text={text} />;
}

function DigestBlock({ spec, renderInline }: { spec: DigestSpec; renderInline: InlineFn }) {
  return (
    <section className="digest-card" aria-label={spec.title ?? "结构化简报"}>
      {spec.title || spec.subtitle ? (
        <header className="digest-card__head">
          {spec.title ? <h4 className="digest-card__title">{renderInline(spec.title, "dt")}</h4> : null}
          {spec.subtitle ? <span className="digest-card__sub">{renderInline(spec.subtitle, "ds")}</span> : null}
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
              // biome-ignore lint/suspicious/noArrayIndexKey: static parsed digest
              <details key={i} className="md__details digest-card__sec-details">
                <summary>
                  <span className="digest-card__sec-dot" data-tone={sec.tone} aria-hidden="true" />
                  <span>{sec.title}</span>
                  <span className="digest-card__sec-count">{sec.items.length}</span>
                </summary>
                <ul className="digest-card__list">
                  {sec.items.map((item, j) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: static parsed digest
                    <li key={j}>{renderInline(item, `sc${i}-${j}`)}</li>
                  ))}
                </ul>
              </details>
            ) : (
              // biome-ignore lint/suspicious/noArrayIndexKey: static parsed digest
              <div key={i} className="digest-card__section">
                <div className="digest-card__sec-title">
                  <span className="digest-card__sec-dot" data-tone={sec.tone} aria-hidden="true" />
                  <span>{sec.title}</span>
                </div>
                <ul className="digest-card__list">
                  {sec.items.map((item, j) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: static parsed digest
                    <li key={j}>{renderInline(item, `s${i}-${j}`)}</li>
                  ))}
                </ul>
              </div>
            ),
          )}
        </div>
      ) : null}

      {spec.details ? (
        <details className="md__details digest-card__details">
          <summary>{spec.details.summary}</summary>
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
        </details>
      ) : null}
    </section>
  );
}
