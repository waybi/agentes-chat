import { afterEach, expect, spyOn, test } from "bun:test";
import { setupDom } from "@agenteschat/ui/testing/dom";

setupDom();

import { leaveAnimated } from "@/lib/leave";

afterEach(() => {
  document.body.innerHTML = "";
});

test("a pane past the ghost limit goes without a copy", () => {
  const pane = document.createElement("section");
  for (let i = 0; i < 1_201; i++) pane.append(document.createElement("i"));
  document.body.append(pane);
  const clone = spyOn(pane, "cloneNode");

  leaveAnimated([pane]);

  expect(clone).not.toHaveBeenCalled();
});

test("a small pane is copied into a lifeless ghost", () => {
  const pane = document.createElement("section");
  pane.append(document.createElement("p"), document.createElement("p"));
  document.body.append(pane);
  const clone = spyOn(pane, "cloneNode");

  leaveAnimated([pane]);

  expect(clone).toHaveBeenCalledTimes(1);
  const copy = clone.mock.results[0]?.value as HTMLElement;
  expect(copy).not.toBe(pane);
  expect(copy.inert).toBe(true);
  expect(copy.getAttribute("aria-hidden")).toBe("true");
  expect(copy.hasAttribute("data-leaving")).toBe(true);
  expect(copy.isConnected).toBe(false); // its exit ended at once (no styles in the test DOM)
});
