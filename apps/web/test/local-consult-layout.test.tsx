import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@agenteschat/ui/testing/dom";

setupDom();

import type { Message, RunConsultation } from "@agenteschat/client";
import { act, cleanup, fireEvent } from "@testing-library/react";
import { CONSULT_MAXIMIZED_STORAGE_KEY } from "@/components/local-consult-layout";
import { resetSplitDockForTest } from "@/components/split-pane-dock";
import { ADA_ID, ATLAS_ID, createFakeApi, ENG_ID, ORG_ID, seedState } from "./fake-api";
import { renderApp, settle } from "./render";

afterEach(() => {
  window.localStorage.removeItem(CONSULT_MAXIMIZED_STORAGE_KEY);
  resetSplitDockForTest();
  cleanup();
});

const RUN = "r-local-consult";
const ago = (s: number) => new Date(Date.now() - s * 1000).toISOString();
const QUESTION = "请核对 112 二号店滞销活动品的归因与广告热力图方案。";
const ANSWER = "已核对完毕：在投 8 品近 30 天有效 19 单，建议分层清理并上线时段热力图。";

const said = (id: string, agentId: string, body: string, channelId: string, at: string) =>
  ({
    id,
    channelId,
    threadId: null,
    author: { type: "agent", id: agentId },
    body,
    mentionedAgentIds: [],
    agentRunId: RUN,
    meta: {},
    createdAt: at,
  }) as Message;

async function openConsultationModal() {
  const state = seedState();
  const c: RunConsultation = {
    id: "q-wide-1",
    runId: RUN,
    agentId: ADA_ID,
    consultedAgentId: ATLAS_ID,
    consultedRunId: "atlas-run-1",
    status: "answered",
    waiting: null,
    question: QUESTION,
    answer: ANSWER,
    createdAt: ago(90),
    answeredAt: ago(30),
    expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
  };
  state.messages.push(said("msg-main", ADA_ID, "我已向 Atlas 请教了活动品归因。", ENG_ID, ago(95)));
  state.consultations = { [ENG_ID]: [c] };
  state.consultationConversations = {
    [c.id]: {
      consultation: c,
      messages: [
        said("dm-1", ADA_ID, QUESTION, "dm-ada-atlas", ago(90)),
        said("dm-2", ATLAS_ID, ANSWER, "dm-ada-atlas", ago(30)),
      ],
    },
  };

  await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api: createFakeApi(state) });
  await settle(8);
  await act(async () => fireEvent.click(document.querySelector(".talk-line button") as HTMLElement));
  await settle(8);
}

describe("ConsultationDialog local dual-mode layout (Scheme C)", () => {
  test("opens as wide modal by default, toggles maximize / restore, and persists preference", async () => {
    await openConsultationModal();

    const dialog = document.querySelector(".ac-dialog.consult-dialog") as HTMLElement;
    expect(dialog).not.toBeNull();
    expect(dialog.classList.contains("consult-dialog--maximized")).toBe(false);
    expect(dialog.textContent).toContain(QUESTION);
    expect(dialog.textContent).toContain(ANSWER);

    const maxBtn = dialog.querySelector(".consult-head-acts__max") as HTMLButtonElement;
    expect(maxBtn).not.toBeNull();
    expect(maxBtn.getAttribute("aria-label")).toBe("全屏阅读");

    await act(async () => fireEvent.click(maxBtn));
    await settle(2);
    expect(dialog.classList.contains("consult-dialog--maximized")).toBe(true);
    expect(maxBtn.getAttribute("aria-label")).toBe("还原宽度");
    expect(window.localStorage.getItem(CONSULT_MAXIMIZED_STORAGE_KEY)).toBe("1");

    await act(async () => fireEvent.click(maxBtn));
    await settle(2);
    expect(dialog.classList.contains("consult-dialog--maximized")).toBe(false);
    expect(maxBtn.getAttribute("aria-label")).toBe("全屏阅读");
    expect(window.localStorage.getItem(CONSULT_MAXIMIZED_STORAGE_KEY)).toBeNull();
  });

  test("docks to right split pane without scrim and undocks back to wide modal", async () => {
    await openConsultationModal();

    const dockBtn = document.querySelector(".consult-head-acts__dock") as HTMLButtonElement;
    expect(dockBtn).not.toBeNull();
    expect(dockBtn.getAttribute("aria-label")).toBe("停靠右侧");

    await act(async () => {
      fireEvent.click(dockBtn);
      await settle(4);
    });

    expect(document.querySelector(".ac-dialog.consult-dialog")).toBeNull();
    const pane = document.querySelector("aside.thread-panel--split.consult-pane") as HTMLElement;
    expect(pane).not.toBeNull();
    expect(pane.textContent).toContain(QUESTION);
    expect(pane.textContent).toContain(ANSWER);

    const undockBtn = pane.querySelector(".consult-pane__undock") as HTMLButtonElement;
    expect(undockBtn).not.toBeNull();
    expect(undockBtn.getAttribute("aria-label")).toBe("切回弹窗");

    await act(async () => {
      fireEvent.click(undockBtn);
      await settle(4);
    });

    expect(document.querySelector("aside.thread-panel--split.consult-pane")).toBeNull();
    expect(document.querySelector(".ac-dialog.consult-dialog")).not.toBeNull();
  });
});
