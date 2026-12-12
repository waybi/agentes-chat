import { createContext } from "react";

/** An artifact at a version (the latest when left out). */
export interface ViewerItem {
  id: string;
  version?: number | undefined;
}

/** What the drawer beside a docked topic shows: one of the topic's files, or one of its links. */
export type DrawerTarget =
  | { kind: "artifact"; id: string; version?: number | undefined; set?: ViewerItem[] | undefined }
  | { kind: "link"; href: string; messageId: string };

/**
 * Where the files and links of the topic docked in the topics view open: in the drawer beside it, not in the viewer
 * over everything (the viewer stays one click away, for a file's versions, comments and editing).
 */
export const TopicDrawerContext = createContext<((target: DrawerTarget) => void) | null>(null);
