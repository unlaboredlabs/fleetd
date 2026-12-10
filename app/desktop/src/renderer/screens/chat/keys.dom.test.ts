// @vitest-environment happy-dom
// → walks a line's actions one by one: your newest message shows its receipt before Reply, and Reply stays reachable.
import type { KeyboardEvent } from "react";
import { expect, it } from "vitest";
import { onChatKey } from "./keys";

const press = (list: HTMLElement, key: string): void => {
  onChatKey({ currentTarget: list, key, altKey: false, metaKey: false, ctrlKey: false, shiftKey: false, preventDefault: () => {} } as unknown as KeyboardEvent<HTMLElement>);
};

it("steps from the bubble through its receipt to Reply and back", () => {
  document.body.innerHTML = `<div id="list" tabindex="0"><div data-line="">
    <div data-bubble="text" tabindex="-1">Yes, go ahead.</div>
    <span data-receipt-mark="" tabindex="-1"></span>
    <span data-line-actions=""><button aria-label="Reply" tabindex="-1"></button></span>
  </div></div>`;
  const list = document.getElementById("list") as HTMLElement;
  const bubble = list.querySelector<HTMLElement>("[data-bubble]") as HTMLElement;
  bubble.focus();
  press(list, "ArrowRight");
  expect(document.activeElement?.hasAttribute("data-receipt-mark")).toBe(true);
  press(list, "ArrowRight");
  expect(document.activeElement?.getAttribute("aria-label")).toBe("Reply");
  press(list, "ArrowRight");
  expect(document.activeElement?.getAttribute("aria-label")).toBe("Reply");
  press(list, "ArrowLeft");
  press(list, "ArrowLeft");
  expect(document.activeElement).toBe(bubble);
});
