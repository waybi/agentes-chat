import { type CodeToken, codeLabel, formatJson, highlightCode, isJsonLang } from "@agenteschat/client/lib/code";
import { BoundedMap, Button, cx, Dialog, DialogBody, matchesNow, PHONE_QUERY } from "@agenteschat/ui";
import {
  type CSSProperties,
  memo,
  type ReactNode,
  type RefObject,
  startTransition,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { useGrowFrom } from "@/lib/grow";

/**
 * Blocks highlighted already, by language and text: a row drawn again (the conversation opened again, scrolled back
 * to) shows its code without reading it all over again. Weighed by characters, not blocks: an editor's preview
 * highlights its whole block again at every key, and each of those versions would stay.
 */
const HIGHLIGHTS = new BoundedMap<string, CodeToken[][]>(300_000, (key) => key.length);
/**
 * The browser lays out a block's lines, and a line's colored pieces, in time that grows with the square of how many
 * they are: a list of 100,000 numbers, or a script kept on one line, would hold the page for a minute. Past these it is
 * drawn as the plain text it is.
 */
const MAX_LINES = 10_000;
const MAX_PIECES = 1_000;
export function highlightedCode(text: string, lang: string) {
  const key = `${lang}\n${text}`;
  let lines = HIGHLIGHTS.get(key);
  if (!lines) {
    lines = highlightCode(text, lang);
    if (lines.length > MAX_LINES || lines.some((line) => line.length > MAX_PIECES)) lines = [[{ kind: "plain", text }]];
    HIGHLIGHTS.set(key, lines);
  }
  return lines;
}

const MIN_ZOOM = 0.25;
const MAX_ZOOM = 4;
const ZOOM_STEP = 1.25;
const clampZoom = (z: number) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, z));

/**
 * Interactive near-fullscreen canvas for Mermaid/diagram previews:
 * - Defaults to Fit-to-View so wide architecture diagrams are completely visible without horizontal scrollbars.
 * - Supports wheel/pinch zoom anchored at cursor, pointer drag-to-pan, double-click Fit <-> 1:1 toggle,
 *   and a compact floating zoom bar.
 */
function DiagramCanvas({ src, alt, naturalWidthHint }: { src: string; alt: string; naturalWidthHint?: number }) {
  const { t } = useTranslation();
  const stageRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const [size, setSize] = useState<{ w: number; h: number } | null>(null);
  const [mode, setMode] = useState<"fit" | "custom">("fit");
  const [view, setView] = useState({ scale: 1, x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const dragRef = useRef<{ id: number; startX: number; startY: number; origX: number; origY: number } | null>(null);
  const viewRef = useRef(view);
  viewRef.current = view;

  const computeFit = useCallback((imgSize: { w: number; h: number } | null) => {
    const stage = stageRef.current;
    if (!stage || !imgSize || imgSize.w <= 0 || imgSize.h <= 0) return null;
    const vw = stage.clientWidth;
    const vh = stage.clientHeight;
    if (vw <= 0 || vh <= 0) return null;
    const padX = 56;
    const padY = 84;
    const fitScale = clampZoom(Math.min((vw - padX) / imgSize.w, (vh - padY) / imgSize.h, 1.5));
    return {
      scale: fitScale,
      x: (vw - imgSize.w * fitScale) / 2,
      y: (vh - imgSize.h * fitScale) / 2,
    };
  }, []);

  const fitToView = useCallback(
    (overrideSize?: { w: number; h: number }) => {
      const next = computeFit(overrideSize ?? size);
      if (next) {
        setView(next);
        setMode("fit");
      }
    },
    [computeFit, size],
  );

  const zoomTo100 = useCallback(
    (anchor?: { clientX: number; clientY: number }) => {
      const stage = stageRef.current;
      if (!stage || !size) return;
      const rect = stage.getBoundingClientRect();
      const targetScale = 1;
      if (anchor) {
        const px = anchor.clientX - rect.left;
        const py = anchor.clientY - rect.top;
        const cur = viewRef.current;
        const ratio = targetScale / cur.scale;
        setView({
          scale: targetScale,
          x: px - (px - cur.x) * ratio,
          y: py - (py - cur.y) * ratio,
        });
      } else {
        setView({
          scale: targetScale,
          x: (stage.clientWidth - size.w) / 2,
          y: (stage.clientHeight - size.h) / 2,
        });
      }
      setMode("custom");
    },
    [size],
  );

  const zoomBy = useCallback((factor: number, anchor?: { clientX: number; clientY: number }) => {
    const stage = stageRef.current;
    if (!stage) return;
    const rect = stage.getBoundingClientRect();
    const px = anchor ? anchor.clientX - rect.left : rect.width / 2;
    const py = anchor ? anchor.clientY - rect.top : rect.height / 2;
    setView((cur) => {
      const nextScale = clampZoom(cur.scale * factor);
      if (nextScale === cur.scale) return cur;
      const ratio = nextScale / cur.scale;
      return {
        scale: nextScale,
        x: px - (px - cur.x) * ratio,
        y: py - (py - cur.y) * ratio,
      };
    });
    setMode("custom");
  }, []);

  // Recenter when container resizes while in fit mode.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      if (mode === "fit" && size) {
        const next = computeFit(size);
        if (next) setView(next);
      }
    });
    ro.observe(stage);
    return () => ro.disconnect();
  }, [mode, size, computeFit]);

  // Non-passive wheel listener for smooth zoom without scrolling the page.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      // Pinch gestures (ctrlKey) or regular wheel both zoom cleanly.
      const intensity = e.ctrlKey ? 0.01 : 0.0022;
      const factor = Math.exp(-e.deltaY * intensity);
      zoomBy(factor, { clientX: e.clientX, clientY: e.clientY });
    };
    stage.addEventListener("wheel", onWheel, { passive: false });
    return () => stage.removeEventListener("wheel", onWheel);
  }, [zoomBy]);

  const handleLoad = () => {
    const img = imgRef.current;
    if (!img) return;
    const w = img.naturalWidth || naturalWidthHint || img.clientWidth || 800;
    const h = img.naturalHeight || img.clientHeight || 500;
    const nextSize = { w, h };
    setSize(nextSize);
    fitToView(nextSize);
  };

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = {
      id: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      origX: viewRef.current.x,
      origY: viewRef.current.y,
    };
    setDragging(true);
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.id !== e.pointerId) return;
    const dx = e.clientX - drag.startX;
    const dy = e.clientY - drag.startY;
    setView((cur) => ({ ...cur, x: drag.origX + dx, y: drag.origY + dy }));
    setMode("custom");
  };

  const endDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.id !== e.pointerId) return;
    dragRef.current = null;
    setDragging(false);
  };

  const onDoubleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (mode === "fit") {
      zoomTo100({ clientX: e.clientX, clientY: e.clientY });
    } else {
      fitToView();
    }
  };

  const pct = Math.round(view.scale * 100);

  return (
    <div className="diagram-canvas">
      <div
        ref={stageRef}
        className={cx("diagram-canvas__stage", dragging && "diagram-canvas__stage--dragging")}
        role="application"
        aria-label={alt}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onDoubleClick={onDoubleClick}
      >
        <img
          ref={imgRef}
          src={src}
          alt={alt}
          draggable={false}
          onLoad={handleLoad}
          className="diagram-canvas__img"
          style={{
            width: size ? `${size.w}px` : undefined,
            height: size ? `${size.h}px` : undefined,
            opacity: size ? 1 : 0,
            transform: `translate3d(${view.x}px, ${view.y}px, 0) scale(${view.scale})`,
          }}
        />
      </div>

      <div className="diagram-canvas__hint" aria-hidden="true">
        {t("files.zoom.hint")}
      </div>

      <div className="diagram-canvas__controls" role="toolbar" aria-label={t("files.zoom.toolbar")}>
        <button
          type="button"
          className="diagram-canvas__ctrl"
          aria-label={t("files.zoom.out")}
          title={t("files.zoom.out")}
          onClick={() => zoomBy(1 / ZOOM_STEP)}
        >
          −
        </button>
        <span className="diagram-canvas__pct">{pct}%</span>
        <button
          type="button"
          className="diagram-canvas__ctrl"
          aria-label={t("files.zoom.in")}
          title={t("files.zoom.in")}
          onClick={() => zoomBy(ZOOM_STEP)}
        >
          +
        </button>
        <span className="diagram-canvas__sep" aria-hidden="true" />
        <button
          type="button"
          className={cx("diagram-canvas__ctrl diagram-canvas__ctrl--label", mode === "fit" && "is-active")}
          onClick={() => fitToView()}
        >
          {t("files.zoom.fit")}
        </button>
        <span className="diagram-canvas__sep" aria-hidden="true" />
        <button
          type="button"
          className={cx(
            "diagram-canvas__ctrl diagram-canvas__ctrl--label",
            mode === "custom" && pct === 100 && "is-active",
          )}
          onClick={() => zoomTo100()}
        >
          1:1
        </button>
      </div>
    </div>
  );
}

/**
 * Fenced code in a message or document: the language on top, copy
 * (the icon turns into "Copiado" for a moment) and full screen. Full screen grows out of the card itself
 * into a dialog with line numbers and an optional wrap; Esc closes. Colors from the shared highlighter
 * (`@agenteschat/client/lib/code`, the phone app uses the same one). `preview`: the block drawn (a diagram), shown
 * in place of the code until "Código" is pressed; full screen opens an interactive pan/zoom canvas when a diagram
 * preview is present. `action`: a button of the block's own on top ("Ver diagrama"). JSON reads formatted
 * (`formatJson`), its long lines wrapped under their own indent, the text as written one press away ("Original");
 * copy takes what shows.
 */
/**
 * Inline chat code cards have `max-height: 420px` (~21 visible lines). Highlighting 2,000 lines × 12 token `<span>`s
 * mounts 24,000 DOM nodes per block even while scrolling past. Cap initial inline token spans to 80 lines (~4× box
 * height) and keep remaining lines as a single plain-text node (preserving exact scroll height), upgrading seamlessly
 * when the reader scrolls or interacts inside `<pre>`.
 */
const INLINE_HIGHLIGHT_LINES = 80;

function splitFirstLines(text: string, maxLines: number): { head: string; tail: string; truncated: boolean } {
  let count = 0;
  let pos = -1;
  while (count < maxLines) {
    const next = text.indexOf("\n", pos + 1);
    if (next === -1) return { head: text, tail: "", truncated: false };
    pos = next;
    count++;
  }
  return {
    head: text.slice(0, pos),
    tail: text.slice(pos + 1),
    truncated: true,
  };
}

export const CodeBlock = memo(function CodeBlock({
  lang,
  text,
  preview,
  previewSrc,
  previewAlt,
  previewWidth,
  action,
  cardRef,
  compact = false,
}: {
  lang: string;
  text: string;
  preview?: ReactNode;
  previewSrc?: string;
  previewAlt?: string;
  previewWidth?: number;
  action?: ReactNode;
  cardRef?: RefObject<HTMLDivElement | null>;
  /** Inline message card (`max-height: 420px`): defer token spans beyond the initial fold until inner scroll/interaction. */
  compact?: boolean;
}) {
  const { t } = useTranslation();
  const formatted = useMemo(() => (isJsonLang(lang) ? formatJson(text) : null), [lang, text]);
  const [raw, setRaw] = useState(false);
  const pretty = formatted !== null && !raw;
  const shown = pretty ? formatted : text;
  const [fullInline, setFullInline] = useState(false);
  const [open, setOpen] = useState(false);
  const inlineSplit = useMemo(
    () => (compact && !fullInline ? splitFirstLines(shown, INLINE_HIGHLIGHT_LINES) : null),
    [compact, fullInline, shown],
  );
  const capInline = Boolean(inlineSplit?.truncated);
  const inlineHead = useMemo(
    () => highlightedCode(capInline && inlineSplit ? inlineSplit.head : shown, lang),
    [capInline, inlineSplit, shown, lang],
  );
  const inlineTail = capInline && inlineSplit ? `\n${inlineSplit.tail}` : "";
  const dialogLines = useMemo(
    () => (open ? (capInline ? highlightedCode(shown, lang) : inlineHead) : []),
    [open, capInline, shown, lang, inlineHead],
  );
  const revealFullInline = () => {
    if (capInline) startTransition(() => setFullInline(true));
  };
  const label = codeLabel(lang) || t("common.code");
  // A phone shows a long line whole: the sheet is too narrow to scroll one sideways and read it.
  const [wrap, setWrap] = useState(() => matchesNow(PHONE_QUERY));
  const [code, setCode] = useState(false);
  const hasPreview = Boolean(preview);
  const drawing = code ? null : preview;
  const isDiagramModal = Boolean(previewSrc && hasPreview);
  const ownCard = useRef<HTMLDivElement>(null);
  const card = cardRef ?? ownCard;
  const remember = useGrowFrom(open, card, ".code-viewer");
  const expand = () => {
    remember();
    setOpen(true);
  };

  const downloadSvg = () => {
    if (!previewSrc) return;
    const a = document.createElement("a");
    a.href = previewSrc;
    a.download = `${(lang || "diagram").toLowerCase()}-diagram.svg`;
    document.body.appendChild(a);
    a.click();
    a.remove();
  };

  return (
    <div className="code-card" ref={card}>
      <div className="code-card__top ac-actline">
        <span className="code-card__lang">{label}</span>
        <span className="ac-acts">
          {action}
          {preview && (
            <Button variant="ghost" size="sm" aria-pressed={code} onClick={() => setCode((c) => !c)}>
              {t("common.code")}
            </Button>
          )}
          {formatted !== null && formatted !== text.trim() && (
            <Button variant="ghost" size="sm" aria-pressed={raw} onClick={() => setRaw((r) => !r)}>
              {t("common.raw")}
            </Button>
          )}
          <CopyCode text={shown} />
          <Button
            variant="ghost"
            size="sm"
            iconOnly
            icon="expand"
            aria-label={t("common.fullScreen")}
            title={t("common.fullScreen")}
            onClick={expand}
          />
        </span>
      </div>
      {drawing ? (
        <Button variant="bare" className="code-card__preview code-card__preview--clickable" onClick={expand}>
          {drawing}
          <span className="code-card__preview-hint" aria-hidden="true">
            {t("common.fullScreen")}
          </span>
        </Button>
      ) : (
        <pre
          className="code-card__code"
          data-wrap={pretty || undefined}
          onScroll={capInline ? revealFullInline : undefined}
          onPointerDown={capInline ? revealFullInline : undefined}
        >
          <code>
            <CodeLines lines={inlineHead} hang={pretty} />
            {inlineTail}
          </code>
        </pre>
      )}
      {open && (
        <Dialog
          open={open}
          onOpenChange={setOpen}
          title={label}
          closeLabel={t("common.close")}
          size={isDiagramModal ? "full" : "lg"}
          className={cx("code-viewer", isDiagramModal && "code-viewer--diagram")}
          actions={
            <>
              {hasPreview && (
                <fieldset className="code-viewer__seg" aria-label={t("artifacts.viewToggle", "视图切换")}>
                  <button
                    type="button"
                    className={cx("code-viewer__seg-btn", !code && "is-active")}
                    aria-pressed={!code}
                    onClick={() => setCode(false)}
                  >
                    {t("artifacts.kind.diagram")}
                  </button>
                  <button
                    type="button"
                    className={cx("code-viewer__seg-btn", code && "is-active")}
                    aria-pressed={code}
                    onClick={() => setCode(true)}
                  >
                    {t("common.code")}
                  </button>
                </fieldset>
              )}
              {!drawing && (
                <Button variant="ghost" size="sm" aria-pressed={wrap} onClick={() => setWrap((w) => !w)}>
                  {t("common.wrapLines")}
                </Button>
              )}
              {drawing && previewSrc && (
                <Button variant="ghost" size="sm" icon="download" onClick={downloadSvg}>
                  {t("artifacts.downloadSvg", "下载 SVG")}
                </Button>
              )}
              <CopyCode text={shown} />
            </>
          }
        >
          <DialogBody
            className={cx("code-viewer__body", Boolean(drawing && previewSrc) && "code-viewer__body--canvas")}
          >
            {drawing ? (
              previewSrc ? (
                <DiagramCanvas src={previewSrc} alt={previewAlt ?? label} naturalWidthHint={previewWidth} />
              ) : (
                <div className="code-viewer__preview">{drawing}</div>
              )
            ) : (
              <pre className="code-viewer__code" data-wrap={wrap}>
                <code>
                  <CodeLines lines={dialogLines} numbered />
                </code>
              </pre>
            )}
          </DialogBody>
        </Dialog>
      )}
    </div>
  );
});

/**
 * The highlighted lines of a block (`highlightCode`), numbered or not. `hang`: a wrapped line goes on under its own
 * indent (`--hang`, its leading spaces), not at the block's edge.
 */
export const CodeLines = memo(function CodeLines({
  lines,
  numbered = false,
  hang = false,
}: {
  lines: CodeToken[][];
  numbered?: boolean;
  hang?: boolean;
}) {
  return lines.map((line, i) => (
    <span
      // biome-ignore lint/suspicious/noArrayIndexKey: the lines of one block, in order
      key={i}
      className={numbered ? "code-line code-line--numbered" : "code-line"}
      style={hang ? ({ "--hang": `${line[0]?.text.match(/^ */)?.[0].length ?? 0}ch` } as CSSProperties) : undefined}
    >
      {line.map((tok, j) =>
        tok.kind === "plain" ? (
          tok.text
        ) : (
          // biome-ignore lint/suspicious/noArrayIndexKey: the tokens of one line, in order
          <span key={j} className={`code-tok code-tok--${tok.kind}`}>
            {tok.text}
          </span>
        ),
      )}
      {i < lines.length - 1 ? "\n" : null}
    </span>
  ));
});

/** Copy, then "Copied" with a check for a moment. A Markdown table's card (`TableCard`) copies its cells with it. */
export function CopyCode({ text, getText }: { text?: string; getText?: () => string }) {
  const { t } = useTranslation();
  const [done, setDone] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = () => {
    const value = getText ? getText() : (text ?? "");
    navigator.clipboard.writeText(value).then(
      () => {
        setDone(true);
        clearTimeout(timer.current);
        timer.current = setTimeout(() => setDone(false), 1400);
      },
      () => {},
    );
  };
  return (
    <Button
      variant="ghost"
      size="sm"
      icon={done ? "check" : "copy"}
      className="code-card__copy"
      data-done={done}
      aria-label={done ? t("common.copied") : t("common.copy")}
      title={t("common.copy")}
      onClick={copy}
    >
      <span className="code-card__copied" aria-hidden="true">
        {t("common.copied")}
      </span>
    </Button>
  );
}
