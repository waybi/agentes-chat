import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@agenteschat/ui/testing/dom";

setupDom();

import { act, cleanup, fireEvent } from "@testing-library/react";
import { createFakeApi, ENG_ID, ORG_ID, seedState } from "./fake-api";
import { renderApp, settle } from "./render";

afterEach(() => cleanup());

test("a quote above the mounted window is brought into it and lit", async () => {
  const state = seedState();
  const template = state.messages[0];
  if (!template) throw new Error("the seed state has no message to copy");
  const at = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
  state.messages.unshift({ ...template, id: "m-early", body: "the original question", createdAt: at(180) });
  for (let i = 0; i < 40; i++) {
    state.messages.push({ ...template, id: `m-fill-${i}`, body: `filler ${i}`, createdAt: at(59 - i) });
  }
  const newest = state.messages.at(-1);
  if (!newest) throw new Error("the seed state lost its newest message");
  newest.meta = {
    replyTo: {
      messageId: "m-early",
      threadId: null,
      author: { type: "person", id: "u-joao" },
      authorName: "João",
      excerpt: "the original question",
    },
  };

  const app = await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api: createFakeApi(state) });
  await settle(6);
  await act(async () => app.sockets.last().open());
  await settle(4);

  // A list with no layout to read (a test's page) draws every row: the quoted message is already mounted, above.
  expect(document.querySelector('[data-message-id="m-early"]')).not.toBeNull();
  const quote = document.querySelector<HTMLButtonElement>(".fwd--reply");
  expect(quote).toBeTruthy();

  await act(async () => fireEvent.click(quote as HTMLButtonElement));
  await settle(6);

  const early = document.querySelector<HTMLElement>('[data-message-id="m-early"]');
  expect(early).toBeTruthy();
  expect(early?.hasAttribute("data-message-focus")).toBe(true);
});
