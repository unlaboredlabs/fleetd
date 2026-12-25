// @vitest-environment happy-dom
// A picture under a finger: a swipe steps to the next one, and two fingers zoom it, as in a phone's own photos.
import { act, useState } from "react";
import { expect, it, vi } from "vitest";
import type { ChatItem } from "../../src/data/chat";
import { AT, project, snapshot } from "../../src/data/fixtures.test-util";
import { createDataLayer } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { domRoot, fakeHub, LIVE, settle } from "../dom.test-util";
import { ImageViewer } from "./ImageViewer";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => vi.stubGlobal("fleetd", { platform: "web", fixture: null }));

const root = domRoot();
const attachments = ["one", "two"].map((name) => ({ attachmentId: name, name: `${name}.png`, mime: "image/png", bytes: 3 }));
const item: ChatItem = { id: "m1", author: "human", kind: "message", text: "", at: AT, attachments, state: "sent" };

const Viewer = () => {
  const [at, setAt] = useState<string | undefined>("one");
  return at === undefined ? null : <ImageViewer project={project} item={item} bubbles={[]} strips={[]} at={at} onAt={setAt} />;
};
const picture = () => {
  const img = document.querySelector<HTMLImageElement>("[data-viewer] img");
  if (img === null) throw new Error("no picture in the viewer");
  return img;
};
const zoom = () => document.querySelector('[aria-label="Fit to the window"]')?.textContent;
const finger = (type: string, pointerId: number, clientX: number, clientY: number) =>
  act(async () => {
    picture().dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerId, pointerType: "touch", isPrimary: pointerId === 1, button: type === "pointermove" ? -1 : 0, clientX, clientY }));
    await Promise.resolve();
  });
const drag = async (from: [number, number], to: [number, number]) => {
  await finger("pointerdown", 1, ...from);
  await finger("pointermove", 1, ...to);
  await finger("pointerup", 1, ...to);
  await settle();
};
const open = async () => {
  const { hub, push } = fakeHub((_tool, input) => Promise.resolve({ ok: true, output: { ...attachments.find((a) => a.attachmentId === (input as { attachmentId: string }).attachmentId), dataB64: "AAAA" } }));
  await root.render(<DataProvider layer={createDataLayer(hub)}><Viewer /></DataProvider>);
  await act(async () => {
    push(LIVE);
    push(snapshot(1));
    await Promise.resolve();
  });
  for (let i = 0; i < 5; i++) await settle();
};

it("steps to the next picture and back with a swipe, and not with a finger moved up or a little", async () => {
  await open();
  expect(picture().alt).toBe("one.png");
  await drag([200, 300], [180, 300]);
  await drag([200, 300], [140, 120]);
  expect(picture().alt).toBe("one.png");
  await drag([200, 300], [90, 310]);
  expect(picture().alt).toBe("two.png");
  await drag([200, 300], [310, 310]);
  expect(picture().alt).toBe("one.png");
});

it("zooms with two fingers, and a finger over the zoomed picture moves it", async () => {
  await open();
  await finger("pointerdown", 1, 150, 300);
  await finger("pointerdown", 2, 250, 300);
  await finger("pointermove", 1, 100, 300);
  await finger("pointermove", 2, 300, 300);
  expect(zoom()).toBe("200%");
  await finger("pointerup", 1, 100, 300);
  await finger("pointerup", 2, 300, 300);
  await drag([200, 300], [90, 310]);
  expect(picture().alt).toBe("one.png");
  expect(zoom()).toBe("200%");
});

it("keeps a pinch's zoom through the click Safari sends after it, and a tap later fits the picture again", async () => {
  await open();
  const click = () =>
    act(async () => {
      picture().dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, clientX: 200, clientY: 300 }));
      await Promise.resolve();
    });
  await finger("pointerdown", 1, 150, 300);
  await finger("pointerdown", 2, 250, 300);
  await finger("pointermove", 1, 100, 300);
  await finger("pointermove", 2, 300, 300);
  await finger("pointerup", 1, 100, 300);
  // The second finger may stay a while: the click comes after it.
  await act(() => new Promise((done) => setTimeout(done, 350)));
  await finger("pointerup", 2, 300, 300);
  await click();
  expect(zoom()).toBe("200%");
  await act(() => new Promise((done) => setTimeout(done, 350)));
  await click();
  expect(zoom()).toBeUndefined();
});
