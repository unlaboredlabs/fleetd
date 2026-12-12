// @vitest-environment happy-dom
import { expect, it } from "vitest";
import { domRoot } from "../dom.test-util";
import { HoverCard } from "./charts/parts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const dom = domRoot({});

it("keeps the preview visible when the top of the selected chart has scrolled off screen", async () => {
  const hover = { x: 667, y: -129, card: { title: "Sep 23 to Sep 29", lines: [{ text: "14 timed" }] } };
  await dom.render(<HoverCard hover={hover} />);
  expect(document.querySelector<HTMLElement>('[role="tooltip"]')?.style.top).toBe("8px");
});
