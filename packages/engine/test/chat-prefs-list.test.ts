import { expect, test } from "bun:test";
import {
  CHAT_AGENT_LISTS,
  CHAT_LIST_STYLES,
  chatPrefsChangedEvent,
  chatPrefsForSurface,
  chatPrefsOf,
  chatPrefsPatchForSurface,
  userEventForSurface,
} from "../src";

test("the sidebar's list style is kept when known, dropped when not", () => {
  expect(CHAT_LIST_STYLES).toEqual(["detailed", "compact"]);
  expect(chatPrefsOf({ listStyle: "compact", textSize: "lg" })).toEqual({ listStyle: "compact", textSize: "lg" });
  expect(chatPrefsOf({ listStyle: "huge" })).toEqual({});
});

test("where the sidebar lists agents is kept when known, dropped when not", () => {
  expect(CHAT_AGENT_LISTS).toEqual(["dms", "sections"]);
  expect(chatPrefsOf({ agentList: "sections" })).toEqual({ agentList: "sections" });
  expect(chatPrefsOf({ agentList: "sideways" })).toEqual({});
});

test("the conversation's width is kept when known, dropped when not", () => {
  expect(chatPrefsOf({ width: "narrow" })).toEqual({ width: "narrow" });
  expect(chatPrefsOf({ width: 760 })).toEqual({});
});

test("the phone's text size is kept apart from the web's, while other preferences stay shared", () => {
  const stored = { textSize: "xl", phoneTextSize: "sm", dmStyle: "compact" };
  expect(chatPrefsForSurface(stored, "web")).toEqual({ textSize: "xl", dmStyle: "compact" });
  expect(chatPrefsForSurface(stored, "phone")).toEqual({ textSize: "sm", dmStyle: "compact" });
  // Before the phone has its own value, it reads the shared one (no reset on the first deploy).
  expect(chatPrefsForSurface({ textSize: "xl" }, "phone")).toEqual({ textSize: "xl" });
  expect(chatPrefsOf(stored)).toEqual({ textSize: "xl", dmStyle: "compact" });
});

test("a phone textSize change goes to phoneTextSize; a web one stays in textSize; wallpapers never through the patch", () => {
  expect(chatPrefsPatchForSurface({ textSize: "sm", dmStyle: "left" }, "phone")).toEqual({
    dmStyle: "left",
    phoneTextSize: "sm",
  });
  expect(chatPrefsPatchForSurface({ textSize: "md", dmStyle: "left" }, "web")).toEqual({
    dmStyle: "left",
    textSize: "md",
  });
  expect(chatPrefsPatchForSurface({ textSize: "sm", wallpapers: {} }, "phone")).toEqual({ phoneTextSize: "sm" });
});

test("chat.prefs events project to each surface's own view and drop the other surface's copy", () => {
  const event = chatPrefsChangedEvent({
    web: { textSize: "md", dmStyle: "compact" },
    phone: { textSize: "sm", dmStyle: "compact" },
  });
  expect(userEventForSurface(event, "web")).toEqual({
    type: "chat.prefs",
    chatPrefs: { textSize: "md", dmStyle: "compact" },
  });
  expect(userEventForSurface(event, "phone")).toEqual({
    type: "chat.prefs",
    chatPrefs: { textSize: "sm", dmStyle: "compact" },
  });
  const other = { type: "org.changed", orgId: "x" };
  expect(userEventForSurface(other, "phone")).toBe(other);
});
