import { isLiveFileKind, useArtifact, useLinkPreview } from "@agenteschat/client";
import { errorText } from "@agenteschat/client/lib/errors";
import { formatBytes } from "@agenteschat/client/lib/files";
import { keepWhole, relativeTime } from "@agenteschat/client/lib/format";
import { Alert, Button, CloseButton, cx, KindMark } from "@agenteschat/ui";
import { useNavigate } from "@tanstack/react-router";
import { type ReactNode, useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import { LinkPreviewCard } from "@/chat/LinkPreviews";
import { useArtifactDownload } from "@/components/artifacts/ArtifactActions";
import { itemIcon, markColor } from "@/components/artifacts/kind-mark";
import { useFileShare } from "@/components/artifacts/ShareDialog";
import { type DrawerTarget, useMaybeArtifactViewer } from "@/components/artifacts/viewer-context";
import { ArtifactContentView } from "@/components/artifacts/views";
import { LiveFilePage, type LiveFileSearch } from "@/components/live/LiveFilePage";
import { openLivePage } from "@/components/live/open";
import { useOrg } from "@/components/org-context";
import { useEscClose } from "@/hooks/useEscClose";
import { copyText } from "@/lib/context-menu";
import { useToast } from "@/lib/toast";
import "./topic-drawer.css";

type FileTarget = Extract<DrawerTarget, { kind: "artifact" }>;

/**
 * What a docked topic's files and links open in: a pane beside the topic, in place of the viewer over everything.
 * A file is drawn by the viewer's own view of it, at the version its card shows (what the viewer alone has, its
 * versions and comments, stays one click away); a live file by its own editor, edited here in place, its page one
 * click away. A link by its card. Beside the topic where the main area is wide enough for it (see workbench-layout.ts),
 * over it where it is not, and over the whole workbench while it is full screen.
 */
export function TopicDrawer({
  target,
  docked,
  narrow = false,
  phone = false,
  onClose,
}: {
  target: DrawerTarget;
  docked: boolean;
  /** Beside the topic but narrowed: the 1200–1359 main width tier (see `workbench-layout.ts`). */
  narrow?: boolean;
  /** The phone's single column: the drawer is the step after the topic and takes it whole. */
  phone?: boolean;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  // Full screen belongs to what was opened: another target opens at its own width, closing unmounts it, and Esc leaves
  // full screen first (then a second Esc closes the drawer).
  const key = target.kind === "link" ? `link:${target.href}` : `${target.id}:${target.version ?? "live"}`;
  const [fullFor, setFullFor] = useState<string | null>(null);
  const full = fullFor === key;
  const toggleFull = useCallback(() => setFullFor((was) => (was === key ? null : key)), [key]);
  // afterFields: an editor inside (a cell being typed) takes its Esc first; an idle Esc leaves full screen, then closes.
  useEscClose(full ? () => setFullFor(null) : onClose, { afterFields: true });
  return (
    <aside
      className={cx(
        "topic-drawer",
        phone ? "topic-drawer--phone" : docked ? "topic-drawer--docked" : "topic-drawer--over",
        docked && !phone && narrow && "topic-drawer--narrow",
        full && "topic-drawer--full",
      )}
      aria-label={t("threads.drawer.label")}
    >
      {target.kind === "link" ? (
        <LinkDrawer
          href={target.href}
          messageId={target.messageId}
          phone={phone}
          full={full}
          onToggleFull={toggleFull}
          onClose={onClose}
        />
      ) : (
        <FileDrawer
          key={`${target.id}:${target.version ?? "live"}`}
          target={target}
          phone={phone}
          full={full}
          onToggleFull={toggleFull}
          onClose={onClose}
        />
      )}
    </aside>
  );
}

/**
 * The drawer's header, the prototype's `drtitle` and its toolgroup: the title over its subtitle (what the thing is)
 * and the same five actions in the same order for a file and a link — full screen, save, copy the link, download,
 * close (the file's own way out to the viewer or the page stays first, where it was).
 */
function DrawerHead({
  onBack,
  icon,
  title,
  subtitle,
  full,
  onToggleFull,
  starred,
  onStar,
  onCopy,
  onDownload,
  downloadHint,
  onClose,
  extra,
}: {
  /** The phone's step back (the drawer is a column of its own there, after the topic). */
  onBack?: (() => void) | undefined;
  icon?: ReactNode;
  title: ReactNode;
  subtitle?: ReactNode;
  full: boolean;
  onToggleFull: () => void;
  starred: boolean;
  onStar: () => void;
  onCopy: () => void;
  onDownload?: (() => void) | undefined;
  downloadHint?: string | undefined;
  onClose: () => void;
  /** The ways out the drawer already had (the viewer, the page, the link itself), before the five. */
  extra?: ReactNode;
}) {
  const { t } = useTranslation();
  const fullLabel = full ? t("threads.drawer.exitFullscreen") : t("threads.drawer.fullscreen");
  const starLabel = starred ? t("threads.drawer.unstar") : t("threads.drawer.star");
  const downloadLabel = downloadHint ?? t("artifacts.download");
  return (
    <header className="topic-drawer__head">
      {onBack && (
        <Button
          size="sm"
          variant="ghost"
          iconOnly
          icon="chevronLeft"
          aria-label={t("threads.drawer.back")}
          title={t("threads.drawer.back")}
          onClick={onBack}
        />
      )}
      {icon}
      <span className="topic-drawer__words ac-captop">
        <span className="topic-drawer__title">{title}</span>
        {subtitle && <span className="topic-drawer__facts small muted">{subtitle}</span>}
      </span>
      <span className="topic-drawer__acts">
        {extra}
        <Button
          size="sm"
          variant="ghost"
          iconOnly
          icon={full ? "fullscreenExit" : "fullscreen"}
          aria-pressed={full}
          aria-label={fullLabel}
          title={fullLabel}
          onClick={onToggleFull}
        />
        <Button
          size="sm"
          variant="ghost"
          iconOnly
          icon="star"
          aria-pressed={starred}
          aria-label={starLabel}
          title={starLabel}
          onClick={onStar}
        />
        <Button
          size="sm"
          variant="ghost"
          iconOnly
          icon="link"
          aria-label={t("threads.drawer.copyLink")}
          title={t("threads.drawer.copyLink")}
          onClick={onCopy}
        />
        <Button
          size="sm"
          variant="ghost"
          iconOnly
          icon="download"
          disabled={!onDownload}
          aria-label={t("artifacts.download")}
          title={downloadLabel}
          onClick={onDownload}
        />
        <CloseButton label={t("common.close")} onClick={onClose} />
      </span>
    </header>
  );
}

/** A file: its kind, title and facts, what opens it in full, and the viewer's own view of it. */
function FileDrawer({
  target,
  phone,
  full,
  onToggleFull,
  onClose,
}: {
  target: FileTarget;
  phone: boolean;
  full: boolean;
  onToggleFull: () => void;
  onClose: () => void;
}) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const navigate = useNavigate();
  const toast = useToast();
  // The drawer stands outside its own context, so this is the viewer.
  const viewer = useMaybeArtifactViewer();
  const query = useArtifact(org.id, target.id, target.version);
  const downloads = useArtifactDownload();
  const share = useFileShare();
  const a = query.data;
  const icon = a ? itemIcon(a) : "file";
  // A document, a spreadsheet, a deck or a canvas is edited here, by the page's own editor in the drawer (its
  // comments, versions, share and delete stay on the page, one click away).
  const live = a ? isLiveFileKind(a.kind) : false;
  // The editor's own address (a sheet, a slide, the version), kept in the drawer: opening a version read-only
  // never touches the topic's address.
  const [search, setSearch] = useState<LiveFileSearch>(() => (target.version ? { v: target.version } : {}));
  const onSearch = useCallback((patch: Partial<LiveFileSearch>) => setSearch((s) => ({ ...s, ...patch })), []);
  // Saved here only: the workspace has no favorites for files yet (no star in the artifacts API), so this marks the
  // drawer for as long as it is open and says so. Never written anywhere as if the server held it.
  const [starred, setStarred] = useState(false);
  const facts = a
    ? [
        t(`artifacts.kind.${a.kind}`),
        a.content.kind === "file" ? formatBytes(i18n.language, a.content.size) : null,
        relativeTime(t, i18n.language, a.updatedAt),
        // At a saved version the editor is read-only: the facts line says which version, and why it won't type.
        live && target.version ? t("live.shell.versions.number", { version: target.version }) : null,
      ]
        .filter((fact): fact is string => Boolean(fact))
        .map(keepWhole)
        .join(" · ")
    : "";
  const download = a
    ? () => {
        void Promise.resolve(downloads.save(a, undefined, a.shownVersion, a.content)).then(
          () => toast.show(t("threads.drawer.downloadStarted")),
          (error) => toast.show(errorText(t, error, i18n.language), "error"),
        );
      }
    : undefined;
  return (
    <>
      <DrawerHead
        onBack={phone ? onClose : undefined}
        icon={<KindMark icon={icon} color={markColor(icon)} />}
        title={a?.title ?? t("artifacts.loading")}
        subtitle={facts || undefined}
        full={full}
        onToggleFull={onToggleFull}
        starred={starred}
        onStar={() => {
          setStarred(!starred);
          toast.show(starred ? t("threads.drawer.unstarred") : t("threads.drawer.starred"));
        }}
        onCopy={() => a && share.copyLink(a, target.version)}
        onDownload={download}
        onClose={onClose}
        extra={
          a && !live ? (
            <Button
              size="sm"
              variant="ghost"
              iconOnly
              icon="expand"
              aria-label={t("threads.drawer.openInViewer")}
              title={t("threads.drawer.openInViewer")}
              onClick={() => viewer?.open(a.id, target.version, target.set)}
            />
          ) : a && live ? (
            <Button
              size="sm"
              variant="ghost"
              iconOnly
              icon="external"
              aria-label={t("threads.drawer.openPage")}
              title={t("threads.drawer.openPage")}
              onClick={() => openLivePage(navigate, org.id, a.id, { version: target.version })}
            />
          ) : undefined
        }
      />
      <div className={cx("topic-drawer__body", live && "topic-drawer__body--live")}>
        {query.isError && <Alert>{errorText(t, query.error, i18n.language)}</Alert>}
        {a && !live && (
          <ArtifactContentView
            content={a.content}
            title={a.title}
            source={{ id: a.id, version: a.shownVersion, agentId: a.createdBy.id }}
          />
        )}
        {a && live && <LiveFilePage place="drawer" fileId={a.id} search={search} onSearch={onSearch} />}
      </div>
      {share.dialog}
    </>
  );
}

/** A link: its card as the message shows it, the address itself, and the way out to the page. */
function LinkDrawer({
  href,
  messageId,
  phone,
  full,
  onToggleFull,
  onClose,
}: {
  href: string;
  messageId: string;
  phone: boolean;
  full: boolean;
  onToggleFull: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const toast = useToast();
  const preview = useLinkPreview(org.id, href, messageId);
  const [starred, setStarred] = useState(false);
  // The address without its scheme and `www.`, the subtitle the prototype shows under the title.
  const subtitle = (() => {
    try {
      const url = new URL(href);
      return `${url.hostname.replace(/^www\./, "")}${url.pathname === "/" ? "" : url.pathname}`;
    } catch {
      return href;
    }
  })();
  return (
    <>
      <DrawerHead
        onBack={phone ? onClose : undefined}
        title={preview?.title ?? href}
        subtitle={subtitle}
        full={full}
        onToggleFull={onToggleFull}
        starred={starred}
        onStar={() => {
          setStarred(!starred);
          toast.show(starred ? t("threads.drawer.unstarred") : t("threads.drawer.starred"));
        }}
        onCopy={() => void copyText(href, () => toast.show(t("common.copied")))}
        onDownload={undefined}
        downloadHint={t("threads.drawer.noFile")}
        onClose={onClose}
        extra={
          <Button
            size="sm"
            variant="ghost"
            iconOnly
            icon="external"
            aria-label={t("threads.drawer.openLink")}
            title={t("threads.drawer.openLink")}
            onClick={() => window.open(href, "_blank", "noopener,noreferrer")}
          />
        }
      />
      <div className="topic-drawer__body">
        <LinkPreviewCard href={href} messageId={messageId} />
        <p className="topic-drawer__url small muted">{href}</p>
      </div>
    </>
  );
}
