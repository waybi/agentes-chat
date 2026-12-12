import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@agenteschat/ui/testing/dom";

setupDom();

import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { STORAGE_KEYS, storage } from "@/lib/storage";
import { createFakeApi, ENG_ID, ORG_ID, seedState } from "./fake-api";
import { renderApp, screen, settle } from "./render";

/** The workbench list's "Carregar mais": past one page of topics it brings the next, and no row is lost or repeated. */

afterEach(() => {
  cleanup();
  localStorage.clear();
});

const topicsRegion = () => screen().getByRole("region", { name: "Threads desta conversa" });
const rowTitles = () =>
  [...topicsRegion().querySelectorAll<HTMLElement>(".topic-row")].map((r) => r.getAttribute("aria-label"));

const openTopics = async (api: ReturnType<typeof createFakeApi>) => {
  // This browser last showed this conversation's topics: it opens on them.
  storage.set(`${STORAGE_KEYS.conversationView}.${ENG_ID}`, "topics");
  await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api });
  await settle(8);
};

test("past one page: Carregar mais appends the next page, every row once and none lost", async () => {
  const api = createFakeApi(seedState());
  const titles = Array.from({ length: 31 }, (_, i) => `Topico ${i + 1}`);
  for (const title of titles)
    await api.threads.create(ORG_ID, { channelId: ENG_ID, title, firstMessageId: "m1", lastMessageId: "m1" });
  await openTopics(api);

  const firstPage = rowTitles();
  expect(firstPage).toHaveLength(30);
  expect(new Set(firstPage).size).toBe(firstPage.length);
  const more = within(topicsRegion()).getByRole("button", { name: "Carregar mais" });

  await act(async () => {
    fireEvent.click(more);
  });
  await settle(8);

  const all = rowTitles();
  expect(all).toHaveLength(titles.length);
  expect(new Set(all).size).toBe(all.length);
  expect(new Set(all)).toEqual(new Set(titles));
  // The first page is part of the whole, untouched by the append.
  expect(firstPage.every((title) => all.includes(title))).toBe(true);
  expect(within(topicsRegion()).queryByRole("button", { name: "Carregar mais" })).toBeNull();
});

test("within one page there is no Carregar mais", async () => {
  const api = createFakeApi(seedState());
  for (const title of ["Topico um", "Topico dois", "Topico tres"])
    await api.threads.create(ORG_ID, { channelId: ENG_ID, title, firstMessageId: "m1", lastMessageId: "m1" });
  // The fake paginates like the server: a short list answers nextCursor null.
  const page = await api.threads.list(ORG_ID, { channelId: ENG_ID });
  expect(page.nextCursor).toBeNull();

  await openTopics(api);
  expect(rowTitles()).toHaveLength(3);
  expect(within(topicsRegion()).queryByRole("button", { name: "Carregar mais" })).toBeNull();
});
