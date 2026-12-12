import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@agenteschat/ui/testing/dom";

setupDom();

import { cleanup, fireEvent } from "@testing-library/react";
import { ArtifactViewerProvider, TopicDrawerContext, useArtifactViewer } from "@/components/artifacts/viewer-context";
import { FilePanelContext, useOpenLive } from "@/components/live/open";
import { createFakeApi } from "./fake-api";
import { renderPage, screen } from "./render";

afterEach(cleanup);

const FILE = "0198f000-0000-7000-8000-000000000010";

/** Two ways a card opens a file: the viewer's, and a live file's own. */
function Openers() {
  const viewer = useArtifactViewer();
  const openLive = useOpenLive();
  return (
    <>
      <button type="button" onClick={() => viewer.open(FILE, 2)}>
        file
      </button>
      <button type="button" onClick={() => openLive(FILE, 3)}>
        live
      </button>
    </>
  );
}

test("a docked topic's files open in its drawer, whatever kind they are", async () => {
  const targets: unknown[] = [];
  await renderPage(
    <ArtifactViewerProvider>
      <TopicDrawerContext.Provider value={(target) => targets.push(target)}>
        <Openers />
      </TopicDrawerContext.Provider>
    </ArtifactViewerProvider>,
    { api: createFakeApi(), org: true },
  );
  fireEvent.click(screen().getByRole("button", { name: "file" }));
  fireEvent.click(screen().getByRole("button", { name: "live" }));
  expect(targets).toEqual([
    { kind: "artifact", id: FILE, version: 2, set: undefined },
    { kind: "artifact", id: FILE, version: 3 },
  ]);
});

test("with no drawer a live file still opens beside the conversation", async () => {
  const beside: unknown[][] = [];
  await renderPage(
    <ArtifactViewerProvider>
      <FilePanelContext.Provider value={(fileId, version) => beside.push([fileId, version])}>
        <Openers />
      </FilePanelContext.Provider>
    </ArtifactViewerProvider>,
    { api: createFakeApi(), org: true },
  );
  fireEvent.click(screen().getByRole("button", { name: "live" }));
  expect(beside).toEqual([[FILE, 3]]);
});
