import type { ApiClient } from "@agenteschat/client";
import { renameSheet, SYSTEM, setValues, sheetIds, sheetLocale, writeDocument } from "@agenteschat/live";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, waitFor } from "storybook/test";
import { fakeLiveOf, ORG_ID } from "../../test/fake-api";
import { dialogOpen, press } from "../plays";
import { filesScreen as screen } from "./page";

const meta = {
  title: "Web/Files/Live files",
  parameters: {
    covers: {
      route: "/org/$orgId/drive/$fileId",
      files: [
        "components/live/LiveFilePage.tsx",
        "components/live/LiveHeader.tsx",
        "components/live/VersionsPanel.tsx",
        "components/live/FileConversation.tsx",
        "components/live/document/DocumentEditor.tsx",
        "components/live/spreadsheet/Spreadsheet.tsx",
        "components/live/slides/Slides.tsx",
        "components/live/canvas/Canvas.tsx",
      ],
    },
  },
} satisfies Meta;
export default meta;

const drive = `/org/${ORG_ID}/drive`;

type Kind = "document" | "spreadsheet" | "slides" | "canvas";
const FILES: Record<Kind, string> = {
  document: "Summer campaign brief",
  spreadsheet: "Budget 2027",
  slides: "Board update",
  canvas: "Onboarding flow sketch",
};

/** Adds the four files before the Drive reads its list. */
const addFiles = async (api: ApiClient) => {
  const live = fakeLiveOf.get(api);
  if (!live) throw new Error("no live fake");
  await live.addFile(ORG_ID, {
    kind: "document",
    title: FILES.document,
    init: (doc) =>
      void writeDocument(
        doc,
        [
          { type: "heading", id: "h1aaaaaaaa", level: 1, runs: [{ text: "Summer campaign" }] },
          { type: "paragraph", id: "p1aaaaaaaa", runs: [{ text: "People aged 25 to 40, on mobile." }] },
          { type: "paragraph", id: "p2aaaaaaaa", list: "bullet", runs: [{ text: "Main banner" }] },
        ],
        SYSTEM,
      ),
  });
  await live.addFile(ORG_ID, {
    kind: "spreadsheet",
    title: FILES.spreadsheet,
    init: (doc) => {
      const sheet = sheetIds(doc)[0] as string;
      renameSheet(doc, sheet, "Sheet 1", SYSTEM);
      setValues(
        doc,
        { sheet, row: 0, col: 0 },
        [
          ["Item", "Q1", "Q2", "Q3", "Q4"],
          ["Ads", "12000", "15000", "9000", "18000"],
          ["Events", "4000", "0", "6500", "3000"],
          ["Tools", "2500", "2500", "2600", "2600"],
        ],
        sheetLocale("en-US"),
        SYSTEM,
      );
    },
  });
  await live.addFile(ORG_ID, { kind: "slides", title: FILES.slides });
  await live.addFile(ORG_ID, { kind: "canvas", title: FILES.canvas });
};

/** The Drive holds one live file of each kind; the story opens the one it names, as a person would, from its card. */
const opened = (kind: Kind, after?: StoryObj["play"]) =>
  screen(drive, {
    prepare: addFiles,
    play: async (context) => {
      await press(FILES[kind]);
      // A file opens on its own page: the Drive's cards go, then the file's placeholder.
      await waitFor(() => expect(document.querySelector(".drive-card, [class*='lf-skel']")).toBeNull(), {
        timeout: 10000,
      });
      await after?.(context);
    },
  });

/** A document. */
export const Document: StoryObj = opened("document");

/** A spreadsheet with a small budget. */
export const Spreadsheet: StoryObj = opened("spreadsheet");

/** A new presentation: one empty slide, its rail and its notes. */
export const Slides: StoryObj = opened("slides");

/** A blank canvas, with its tools. */
export const Canvas: StoryObj = opened("canvas");

/** The Drive's cards for the live files: each shows a preview of its content. */
export const DriveCards: StoryObj = screen(drive, { prepare: addFiles });

/** A file's versions, beside it. */
export const Versions: StoryObj = opened("document", async () => {
  await press(/^edited/);
  await waitFor(
    () => {
      const panel = document.querySelector(".lf-versions");
      expect(panel).not.toBeNull();
      expect(panel?.querySelector("[class*='skel']")).toBeNull();
    },
    { timeout: 5000 },
  );
});

/** The keyboard shortcuts of a file. */
export const Shortcuts: StoryObj = opened("spreadsheet", async () => {
  await userEvent.keyboard("?");
  await dialogOpen();
});
