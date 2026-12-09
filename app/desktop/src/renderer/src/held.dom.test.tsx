// @vitest-environment happy-dom
// An editor's unsaved text holds a reload back (the web page's new build, the desktop app's quiet install) while its
// screen is open, and lets go once it is saved, discarded or closed.
import { act } from "react";
import { expect, it } from "vitest";
import { heldOnReload, holdOnReload, useHoldOnReload } from "./held";
import { domRoot } from "../screens/dom.test-util";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const dom = domRoot();

function Editor({ dirty }: { dirty: boolean }) {
  useHoldOnReload(dirty);
  return null;
}

it("holds while an open editor has unsaved text, and not once it's saved or closed", () => {
  expect(heldOnReload()).toBe(false);
  act(() => dom.root.render(<Editor dirty={false} />));
  expect(heldOnReload(), "an untouched editor").toBe(false);
  act(() => dom.root.render(<Editor dirty />));
  expect(heldOnReload(), "typed, not saved").toBe(true);
  act(() => dom.root.render(<Editor dirty={false} />));
  expect(heldOnReload(), "saved or discarded").toBe(false);
  act(() => dom.root.render(<Editor dirty />));
  act(() => dom.root.render(<></>));
  expect(heldOnReload(), "closed").toBe(false);
});

it("asks a draft kept while its page is closed too", () => {
  const kept = new Map<string, string>();
  holdOnReload(() => kept.size > 0);
  expect(heldOnReload()).toBe(false);
  kept.set("hub", "Always answer in French.");
  expect(heldOnReload()).toBe(true);
  expect((globalThis as { fleetdHeldOnReload?: () => boolean }).fleetdHeldOnReload?.(), "what the desktop app's main process asks").toBe(true);
  kept.clear();
});
