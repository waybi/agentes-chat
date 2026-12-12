import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@agenteschat/ui/testing/dom";

setupDom();

import { ApiError } from "@agenteschat/client";
import { cleanup, waitFor, within } from "@testing-library/react";
import { STORAGE_KEYS, storage } from "@/lib/storage";
import { createFakeApi, ENG_ID, ORG_ID, seedState } from "./fake-api";
import { renderApp, screen, settle } from "./render";

/** The messages request fails: the conversation's topics still open (the list does not wait on them), and the
 * messages side keeps its failure and its retry for when the person comes back to it. */

afterEach(() => {
  cleanup();
  localStorage.clear();
});

test("chat.messages failing still renders the topics, with the failure and its retry beside them", async () => {
  const api = createFakeApi(seedState());
  for (const title of ["Topico um", "Topico dois"])
    await api.threads.create(ORG_ID, { channelId: ENG_ID, title, firstMessageId: "m1", lastMessageId: "m1" });
  api.chat.messages = (async () => {
    throw new ApiError(500, "unavailable", "Down");
  }) as typeof api.chat.messages;
  // This browser last showed this conversation's topics: it opens on them.
  storage.set(`${STORAGE_KEYS.conversationView}.${ENG_ID}`, "topics");
  await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api });
  await settle(8);

  // Both halves, in one case: a gate that waited on the messages would leave this list empty while the
  // failure below still showed. The messages column stays mounted out of sight in this view (`hidden`).
  // The opening read retries a 5xx twice (1s, then 2s) before its error lands, `retry: false` in the test
  // services notwithstanding, so this waits for real time rather than a settle.
  const topics = screen().getByRole("region", { name: "Threads desta conversa" });
  await waitFor(
    () => {
      expect(within(topics).getByRole("button", { name: "Topico um" })).toBeTruthy();
      expect(within(topics).getByRole("button", { name: "Topico dois" })).toBeTruthy();
    },
    { timeout: 10_000 },
  );

  const messages = screen().getByRole("region", { name: "Mensagens", hidden: true });
  await waitFor(
    () => {
      expect(within(messages).getByText("Algo deu errado do nosso lado. Tente de novo daqui a pouco.")).toBeTruthy();
      expect(within(messages).getByRole("button", { name: "Tentar de novo", hidden: true })).toBeTruthy();
    },
    { timeout: 10_000 },
  );
});
