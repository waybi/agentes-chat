import { isLiveFileKind, useArtifact, useLinkPreview } from "@agenteschat/client";
import { errorText } from "@agenteschat/client/lib/errors";
import { formatBytes } from "@agenteschat/client/lib/files";
import { keepWhole, relativeTime } from "@agenteschat/client/lib/format";
import { Alert, Button, CloseButton, cx, KindMark } from "@agenteschat/ui";
import { useNavigate } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { LinkPreviewCard } from "@/chat/LinkPreviews";
import { useArtifactDownload } from "@/components/artifacts/ArtifactActions";
import { itemIcon, markColor } from "@/components/artifacts/kind-mark";
import { type DrawerTarget, useMaybeArtifactViewer } from "@/components/artifacts/viewer-context";
import { ArtifactContentView } from "@/components/artifacts/views";
import { openLivePage } from "@/components/live/open";
import { useOrg } from "@/components/org-context";
import { useEscClose } from "@/hooks/useEscClose";
import "./topic-drawer.css";

type FileTarget = Extract<DrawerTarget, { kind: "artifact" }>;

/**
 * What a docked topic's files and links open in: a pane beside the topic, in place of the viewer over everything.
 * A file is drawn by the viewer's own view of it, at the version its card shows (what the viewer alone has, its
 * versions, comments and editing, stays one click away); a link by its card. Beside the topic where the main area is
 * wide enough for five columns, over it where it is not.
 */
export function TopicDrawer({
  target,
  docked,
  onClose,
}: {
  target: DrawerTarget;
  docked: boolean;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  useEscClose(onClose);
  return (
    <aside
      className={cx("topic-drawer", docked ? "topic-drawer--docked" : "topic-drawer--over")}
      aria-label={t("threads.drawer.label")}
    >
      {target.kind === "link" ? (
        <LinkDrawer href={target.href} messageId={target.messageId} onClose={onClose} />
      ) : (
        <FileDrawer target={target} onClose={onClose} />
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
  // A document, a spreadsheet, a deck or a canvas is edited on its own page (ADR 0200): here it only says so.
  const live = a ? isLiveFileKind(a.kind) : false;
  const facts = a
    ? [
        t(`artifacts.kind.${a.kind}`),
        a.content.kind === "file" ? formatBytes(i18n.language, a.content.size) : null,
        relativeTime(t, i18n.language, a.updatedAt),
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
      <div className="topic-drawer__body">
        {query.isError && <Alert>{errorText(t, query.error, i18n.language)}</Alert>}
        {a && !live && (
          <ArtifactContentView
            content={a.content}
            title={a.title}
            source={{ id: a.id, version: a.shownVersion, agentId: a.createdBy.id }}
          />
        )}
        {a && live && <p className="small muted">{t("threads.drawer.liveNote")}</p>}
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
