// @vitest-environment happy-dom
// Settings › Projects › Icon over a fake hub: the project's bot shows, whatever icon the hub names, and its picture once
// it has one; there is nothing to pick; a picked or dropped image opens Move and Scale, whose Save uploads it and names
// the square under the circle; Remove image sends no picture; a file that isn't an image is refused before anything
// is sent.
import { act } from "react";
import { describe, expect, it, vi } from "vitest";
import { click, settle } from "../dom.test-util";
import { projectPage, projectSnapshot } from "./projectPage.test-util";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => {
  (globalThis as { fleetd?: unknown }).fleetd = { platform: "linux" };
});

const AVATAR = "a1b2c3d4e5f60718";
const ICON = { face: "wink", color: "fleet" } as const;

const snapshot = (avatar: string | undefined, icon: { face: string; color: string } | null = ICON) =>
  projectSnapshot({ ...(avatar === undefined ? {} : { avatar }), ...(icon === null ? {} : { icon }) }, 1, "2026-10-30T10:00:00.000Z");

/** An image as happy-dom can't decode one: 400 × 300 once its source is set. */
class FakeImage {
  naturalWidth = 400;
  naturalHeight = 300;
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  set src(_: string) {
    setTimeout(() => this.onload?.(), 0);
  }
}

const page = projectPage({
  answer: (tool) => {
    if (tool === "project_avatar_get") return Promise.resolve({ ok: true, output: { avatar: AVATAR, mime: "image/jpeg", dataB64: "/9j/AA==" } });
    if (tool === "attachment_put") return Promise.resolve({ ok: true, output: { attachmentId: "F7", bytes: 4, sha256: "x".repeat(64) } });
    if (tool === "project_avatar_set") return Promise.resolve({ ok: true, output: { project: {} } });
    return undefined;
  },
  before: () => {
    vi.stubGlobal("Image", FakeImage);
  },
});
const calls = () => page.calls;

/** Settles until `done` holds: happy-dom reads a file in its own time. */
const until = async (done: () => boolean) => {
  for (let i = 0; i < 100 && !done(); i++) await settle();
};

const shown = () => document.querySelector('[role="dialog"]') !== null || section().querySelector('[role="alert"]') !== null;

/** Renders the page; returns how to send a later snapshot, as another device's change brings. */
const render = (avatar: string | undefined, icon: { face: string; color: string } | null = ICON) => page.render(snapshot(avatar, icon));

const section = () => {
  const el = document.querySelector<HTMLElement>('section[aria-label="Icon"]');
  if (el === null) throw new Error("no Icon setting");
  return el;
};

const button = (text: string, within: ParentNode = document) => {
  const b = [...within.querySelectorAll("button")].find((x) => x.textContent.trim() === text);
  if (b === undefined) throw new Error(`no button ${text}`);
  return b;
};


const pick = async (file: File) => {
  const input = section().querySelector<HTMLInputElement>('[data-testid="picture-file"]');
  if (input === null) throw new Error("no file input");
  await act(async () => {
    Object.defineProperty(input, "files", { value: [file], configurable: true });
    input.dispatchEvent(new Event("change", { bubbles: true }));
    await Promise.resolve();
  });
  await until(shown);
};

const png = () => new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "logo.png", { type: "image/png" });

/** The large icon's bot, in its state: `idle`. */
const previewBot = () => section().querySelector('button[aria-label^="Upload an image"] [data-avatar="bot"] [data-bot]')?.getAttribute("data-bot");


describe("Settings → Bots → Icon", () => {
  it("shows its bot, whatever icon the hub names or none, and its picture once it has one", async () => {
    await render(undefined);
    expect(previewBot()).toBe("idle");
    expect(section().querySelectorAll('[role="radio"]')).toHaveLength(0);
    expect(calls().filter((c) => c.tool === "project_avatar_get")).toEqual([]);
    expect(button("Upload image…", section())).toBeDefined();
    expect([...section().querySelectorAll("button")].map((b) => b.textContent.trim())).not.toContain("Remove image");

    page.remount();
    await render(undefined, null);
    expect(previewBot()).toBe("idle");

    page.remount();
    page.calls.length = 0;
    await render(AVATAR);
    expect(calls().filter((c) => c.tool === "project_avatar_get").map((c) => c.input)).toEqual([{ machineId: "devbox", projectId: "p1" }]);
    expect(section().querySelector<HTMLImageElement>('[data-avatar="picture"] img')?.src).toBe("data:image/jpeg;base64,/9j/AA==");
  });

  it("moves and scales a picked image, then sends it with the square under the circle", async () => {
    await render(undefined);
    await pick(png());
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog?.textContent).toContain("Move and scale");
    await click(button("Save", dialog ?? document));
    await until(() => document.querySelector('[role="dialog"]') === null);
    const put = calls().find((c) => c.tool === "attachment_put");
    expect(put?.input).toMatchObject({ name: "logo.png", mime: "image/png", dataB64: "iVBORw==" });
    // 400 × 300 at zoom 1, centred: the 300 px square from x 50.
    expect(calls().find((c) => c.tool === "project_avatar_set")?.input).toEqual({ machineId: "devbox", projectId: "p1", attachmentId: "F7", crop: { x: 50, y: 0, size: 300 } });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(section().textContent).toContain("shows this image now");
  });

  it("takes an image dropped on the avatar", async () => {
    await render(undefined);
    const target = section().querySelector<HTMLButtonElement>("button[aria-label^='Upload an image']");
    if (target === null) throw new Error("no drop target");
    await act(async () => {
      const drop = new Event("drop", { bubbles: true, cancelable: true });
      Object.defineProperty(drop, "dataTransfer", { value: { files: [png()], types: ["Files"] } });
      target.dispatchEvent(drop);
      await Promise.resolve();
    });
    await until(shown);
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Move and scale");
  });

  it("removes it, and refuses a file that isn't an image before sending anything", async () => {
    await render(AVATAR);
    await click(button("Remove image", section()));
    expect(calls().filter((c) => c.tool === "project_avatar_set").map((c) => c.input)).toEqual([{ machineId: "devbox", projectId: "p1" }]);

    await pick(new File(["hello"], "notes.txt", { type: "text/plain" }));
    expect(section().querySelector('[role="alert"]')?.textContent).toContain("notes.txt isn't a png, jpeg or webp image.");
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(calls().filter((c) => c.tool === "attachment_put")).toEqual([]);
  });
});
