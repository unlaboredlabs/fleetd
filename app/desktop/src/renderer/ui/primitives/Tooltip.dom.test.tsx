// @vitest-environment happy-dom
import { act } from "react";
import { expect, it } from "vitest";
import { domRoot } from "../../screens/dom.test-util";
import { Tooltip } from "./Tooltip";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const dom = domRoot();
const press = (key: string) => act(() => void document.body.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })));
const gear = () => dom.host.querySelector("button");
const hint = () => document.querySelector("[role='tooltip']");

it("shows for the focus Tab brings, not for the focus Escape gives back to the button", async () => {
  await dom.render(
    <Tooltip content="Settings">
      <button type="button">gear</button>
    </Tooltip>,
  );
  press("Escape");
  act(() => gear()?.focus());
  expect(hint()).toBeNull();
  act(() => gear()?.blur());
  press("Tab");
  act(() => gear()?.focus());
  expect(hint()?.textContent).toBe("Settings");
});
