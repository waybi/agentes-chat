import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@agenteschat/ui/testing/dom";

setupDom();

import { cleanup, fireEvent, render } from "@testing-library/react";
import { CodeBlock } from "@/components/CodeBlock";

afterEach(() => cleanup());

describe("CodeBlock compact performance guard", () => {
  test("tokenizes only first 80 lines in compact mode, ignores wheel events, and expands on pointerDown", () => {
    const body = Array.from({ length: 160 }, (_, i) => `const line_${i} = ${i};`).join("\n");
    const { container } = render(<CodeBlock lang="ts" text={body} compact />);

    const pre = container.querySelector("pre.code-card__code");
    expect(pre).not.toBeNull();
    expect(container.querySelectorAll(".code-line").length).toBe(80);
    // Tail plain text is still present for Cmd+F / copy while avoiding token spans.
    expect(pre?.textContent).toContain("const line_159 = 159;");

    // Wheeling across the code block during page scroll must NOT expand token spans.
    if (pre) fireEvent.wheel(pre, { deltaY: 120 });
    expect(container.querySelectorAll(".code-line").length).toBe(80);

    // Direct pointer interaction expands full highlighted lines.
    if (pre) fireEvent.pointerDown(pre);
    expect(container.querySelectorAll(".code-line").length).toBe(160);
  });
});
