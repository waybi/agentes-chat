import { isLiveFileKind, useArtifact, useLinkPreview } from "@agenteschat/client";
import { errorText } from "@agenteschat/client/lib/errors";
import { formatBytes } from "@agenteschat/client/lib/files";
import { keepWhole, relativeTime } from "@agenteschat/client/lib/format";
import { Alert, Button, CloseButton, cx, KindMark } from "@agenteschat/ui";
import { useNavigate } from "@tanstack/react-router";
import { useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import { LinkPreviewCard } from "@/chat/LinkPreviews";
import { useArtifactDownload } from "@/components/artifacts/ArtifactActions";
import { itemIcon, markColor } from "@/components/artifacts/kind-mark";
import { type DrawerTarget, useMaybeArtifactViewer } from "@/components/artifacts/viewer-context";
import { ArtifactContentView } from "@/components/artifacts/views";
import { LiveFilePage, type LiveFileSearch } from "@/components/live/LiveFilePage";
import { openLivePage } from "@/components/live/open";
import { useOrg } from "@/components/org-context";
import { useEscClose } from "@/hooks/useEscClose";
import "./topic-drawer.css";

type FileTarget = Extract<DrawerTarget, { kind: "artifact" }>;

/**
 * What a docked topic's files and links open in: a pane beside the topic, in place of the viewer over everything.
 * A file is drawn by the viewer's own view of it, at the version its card shows (what the viewer alone has, its
 * versions and comments, stays one click away); a live file by its own editor, edited here in place, its page one
 * click away. A link by its card. Beside the topic where the main area is wide enough for it (narrowed from 1200,
 * wide from 1360), over it where it is not.
 */
export function TopicDrawer({
  target,
  docked,
  narrow = false,
  onClose,
}: {
  target: DrawerTarget;
  docked: boolean;
  /** Beside the topic but narrowed: the 1200 main width tier (see `workbench-layout.ts`). */
  narrow?: boolean;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  // afterFields: an editor inside (a cell being typed) takes its Esc first; an idle Esc closes only the drawer.
  useEscClose(onClose, { afterFields: true });
  return (
    <aside
      className={cx(
        "topic-drawer",
        docked ? "topic-drawer--docked" : "topic-drawer--over",
        narrow && "topic-drawer--narrow",
      )}
      aria-label={t("threads.drawer.label")}
    >
      {target.kind === "link" ? (
        <LinkDrawer href={target.href} messageId={target.messageId} onClose={onClose} />
      ) : (
        <FileDrawer key={`${target.id}:${target.version ?? "live"}`} target={target} onClose={onClose} />
      )}
    </aside>
  );
}

/** A file: its kind, title and facts, what opens it in full, and the viewer's own view of it. */
function FileDrawer({ target, onClose }: { target: FileTarget; onClose: () => void }) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const navigate = useNavigate();
  // The drawer stands outside its own context, so this is the viewer.
  const viewer = useMaybeArtifactViewer();
  const query = useArtifact(org.id, target.id, target.version);
  const downloads = useArtifactDownload();
  const a = query.data;
  const icon = a ? itemIcon(a) : "file";
  // A document, a spreadsheet, a deck or a canvas is edited here, by the page's own editor in the drawer (its
  // comments, versions, share and delete stay on the page, one click away).
  const live = a ? isLiveFileKind(a.kind) : false;
  // The editor's own address (a sheet, a slide, the version), kept in the drawer: opening a version read-only
  // never touches the topic's address.
  const [search, setSearch] = useState<LiveFileSearch>(() => (target.version ? { v: target.version } : {}));
  const onSearch = useCallback((patch: Partial<LiveFileSearch>) => setSearch((s) => ({ ...s, ...patch })), []);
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
  return (
    <>
      <header className="topic-drawer__head">
        <KindMark icon={icon} color={markColor(icon)} />
        <span className="topic-drawer__words">
          <span className="topic-drawer__title">{a?.title ?? t("artifacts.loading")}</span>
          {facts && <span className="topic-drawer__facts small muted">{facts}</span>}
        </span>
        <span className="topic-drawer__acts">
          {a && !live && (
            <Button
              size="sm"
              variant="ghost"
              iconOnly
              icon="expand"
              aria-label={t("threads.drawer.openInViewer")}
              title={t("threads.drawer.openInViewer")}
              onClick={() => viewer?.open(a.id, target.version, target.set)}
            />
          )}
          {a && live && (
            <Button
              size="sm"
              variant="ghost"
              iconOnly
              icon="external"
              aria-label={t("threads.drawer.openPage")}
              title={t("threads.drawer.openPage")}
              onClick={() => openLivePage(navigate, org.id, a.id, { version: target.version })}
            />
          )}
          {a && !live && (
            <Button
              size="sm"
              variant="ghost"
              iconOnly
              icon="download"
              aria-label={t("artifacts.download")}
              title={t("artifacts.download")}
              onClick={() => void downloads.save(a, undefined, a.shownVersion, a.content)}
            />
          )}
          <CloseButton onClick={onClose} />
        </span>
      </header>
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
    </>
  );
}

/** A link: its card as the message shows it, the address itself, and the way out to the page. */
function LinkDrawer({ href, messageId, onClose }: { href: string; messageId: string; onClose: () => void }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const preview = useLinkPreview(org.id, href, messageId);
  return (
    <>
      <header className="topic-drawer__head">
        <span className="topic-drawer__words">
          <span className="topic-drawer__title">{preview?.title ?? href}</span>
        </span>
        <span className="topic-drawer__acts">
          <Button
            size="sm"
            variant="ghost"
            iconOnly
            icon="external"
            aria-label={t("threads.drawer.openLink")}
            title={t("threads.drawer.openLink")}
            onClick={() => window.open(href, "_blank", "noopener,noreferrer")}
          />
          <CloseButton onClick={onClose} />
        </span>
      </header>
      <div className="topic-drawer__body">
        <LinkPreviewCard href={href} messageId={messageId} />
        <p className="topic-drawer__url small muted">{href}</p>
      </div>
    </>
  );
}
