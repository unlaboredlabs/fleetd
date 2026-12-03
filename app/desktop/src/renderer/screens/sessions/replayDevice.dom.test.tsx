// @vitest-environment happy-dom
// A phone's recording in its device (W859): the replay's video is made once and kept, whether the device shows in 3D
// or flat and when one gives way to the other (a stage that finds no WebGL, a person's switch), and the view's own
// re-renders as it plays never set its picture's watch up again.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { AT, live, project, snapshot } from "../../src/data/fixtures.test-util";
import { TooltipProvider } from "../../ui/primitives/Tooltip";
import { SessionView } from "./SessionView";
import { AT_ONCE, PIECE_BYTES } from "./stream";

// A window that says it has a graphics card: the device starts in 3D. This DOM can't make the stage, so it then shows
// flat: the switch the replay must come through with its video.
vi.mock("./webgl", () => ({ webgl: () => "gpu" }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SESSION = {
  sessionId: "bs-duo-ended",
  projectRef: project,
  threadId: "s-T3",
  taskId: "T3",
  purpose: "iPhone Duo · Ada",
  kind: "ios",
  model: "iPhone Duo",
  state: "recorded",
  control: "agent",
  startedAt: AT,
  endedAt: "2026-10-19T10:00:09.000Z",
  files: [
    { file: "actions", bytes: 1 },
    { file: "video_mp4", bytes: 4 },
  ],
};
const ACTIONS = new TextEncoder().encode(`${JSON.stringify({ seq: 0, offsetMs: 0, tool: "session_start", args: { purpose: "x" }, ok: true })}\n`);

let host: HTMLDivElement;
let root: Root | undefined;

if (!("fromBase64" in Uint8Array)) {
  Object.defineProperty(Uint8Array, "fromBase64", { value: (b64: string) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)), configurable: true });
}

beforeEach(() => {
  vi.stubGlobal("fleetd", { platform: "darwin", fixture: null, hub: { watch: () => Promise.resolve(), input: () => Promise.resolve() } });
  host = document.createElement("div");
  document.body.appendChild(host);
});
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  host.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const settle = async () => {
  for (let i = 0; i < 12; i++) await act(() => new Promise((done) => setTimeout(done, 0)));
};

/** Waits until `ready` holds (the 3D stage's own chunk loads and gives way in its own time), up to 10 s. */
const until = async (ready: () => boolean) => {
  for (let i = 0; i < 500 && !ready(); i++) await act(() => new Promise((done) => setTimeout(done, 20)));
  expect(ready()).toBe(true);
};

const mount = async (session: Record<string, unknown> = SESSION, actions: Uint8Array = ACTIONS) => {
  let send: Parameters<HubApi["subscribe"]>[0] = () => undefined;
  const hub: HubApi = {
    call: (tool, input) => {
      if (tool === "browser_sessions") return Promise.resolve({ ok: true, output: { sessions: [session], retention: { retentionDays: 30, maxGbPerProject: 20 } } });
      if (tool === "browser_recording_get") {
        const bytes = (input as { file?: string }).file === "video_mp4" ? new Uint8Array([0, 0, 0, 0]) : actions;
        return Promise.resolve({ ok: true, output: { dataB64: btoa(String.fromCharCode(...bytes)), done: true } });
      }
      return Promise.resolve({ ok: true, output: tool === "agents_list" ? { at: AT, agents: [] } : {} });
    },
    subscribe: (l) => ((send = l), () => undefined),
    resync: () => Promise.resolve(),
    focus: () => Promise.resolve(),
    chat: () => Promise.resolve(),
  };
  root = createRoot(host);
  act(() => {
    root?.render(
      <DataProvider layer={createDataLayer(hub)}>
        <TooltipProvider>
          <SessionView project={project} id={String(session["sessionId"])} />
        </TooltipProvider>
      </DataProvider>,
    );
  });
  act(() => {
    send(live(["browser_sessions"]));
    send(snapshot(1));
  });
  await settle();
};

it("keeps a replay's video through 3D giving way to flat, with its source, in a Duo", async () => {
  // Every video put in the page, from the first render on.
  const made: Node[] = [];
  const watch = new MutationObserver((records) => {
    for (const r of records) for (const n of r.addedNodes) if (n instanceof HTMLElement) made.push(...(n.tagName === "VIDEO" ? [n] : n.querySelectorAll("video")));
  });
  watch.observe(host, { childList: true, subtree: true });
  await mount();
  // The stage couldn't start here: once it has tried, the device shows flat, a Duo.
  await until(() => host.querySelector("[data-mode='flat'] [data-kind='duo']") !== null);
  await settle();
  watch.disconnect();
  const videos = host.querySelectorAll("video");
  expect(videos).toHaveLength(1);
  // One video, the one put in first, playing from its recording.
  expect(made).toHaveLength(1);
  expect(videos[0]).toBe(made[0]);
  expect(videos[0]?.getAttribute("src")).toMatch(/^blob:/u);
});

it("sets up a replay's picture once, however often the view renders as it plays", async () => {
  const added = vi.spyOn(HTMLVideoElement.prototype, "addEventListener");
  await mount();
  const video = host.querySelector("video");
  if (video === null) throw new Error("no video");
  // The surface's watch and the player's own onPlay.
  const plays = () => added.mock.calls.filter(([type]) => type === "play").length;
  const before = plays();
  expect(before).toBeGreaterThan(0);
  // Each time update renders the player again (its clock): nothing is set up anew.
  for (let i = 0; i < 5; i++) {
    act(() => {
      Object.defineProperty(video, "currentTime", { value: i, configurable: true });
      video.dispatchEvent(new Event("timeupdate"));
    });
  }
  await settle();
  expect(plays()).toBe(before);
});

it("draws an iPad's replay in an iPad, its model read from its recording where the row names none (F2172)", async () => {
  // A recorded row as the workspace kept it before it held the model: none, its picture nearly a Duo cover's shape.
  const { model: _, ...row } = { ...SESSION, sessionId: "bs-ipad-ended", purpose: "iPad Pro 11-inch (M5) (16GB) · Duo bot list buttons stop covering rows" };
  const lines = [
    { seq: 1, offsetMs: 1, tool: "sim_start", args: { device: "iPad Pro 11-inch (M5) (16GB) on iOS 27.2", udid: "U" }, ok: true },
    { seq: 2, offsetMs: 300, tool: "device", args: { model: "iPad Pro 11-inch (M5) (16GB)", panel: "primary", orientation: "portrait", width: 1668, height: 2420 }, ok: true },
  ];
  await mount(row, new TextEncoder().encode(lines.map((l) => JSON.stringify(l)).join("\n")));
  await until(() => host.querySelector("[data-mode='flat'] [data-form='ipad']") !== null);
  expect(host.querySelector("[data-kind='duo']")).toBeNull();
});

it("asks for a replay's steps and its video's first piece at once, and shows its frame before the rest of the video comes", async () => {
  // A 6-minute phone screen's size: ten pieces.
  const bytes = 10 * PIECE_BYTES;
  const asked: { file: string; offset: number; answer: () => void }[] = [];
  let send: Parameters<HubApi["subscribe"]>[0] = () => undefined;
  const session = { ...SESSION, sessionId: "bs-long", files: [{ file: "actions", bytes: ACTIONS.length }, { file: "dom", bytes: 2 }, { file: "video_mp4", bytes }] };
  const hub: HubApi = {
    call: (tool, input) => {
      if (tool === "browser_sessions") return Promise.resolve({ ok: true, output: { sessions: [session], retention: { retentionDays: 30, maxGbPerProject: 20 } } });
      if (tool === "browser_recording_get") {
        const { file, offset = 0 } = input as { file: string; offset?: number };
        return new Promise((resolve) => {
          asked.push({
            file,
            offset,
            answer: () => {
              const data = file === "video_mp4" ? new Uint8Array(Math.min(PIECE_BYTES, bytes - offset)) : file === "dom" ? new TextEncoder().encode("{}") : ACTIONS;
              resolve({ ok: true, output: { dataB64: Buffer.from(data).toString("base64"), bytes: file === "video_mp4" ? bytes : data.length, done: file !== "video_mp4" || offset + data.length >= bytes } });
            },
          });
        });
      }
      return Promise.resolve({ ok: true, output: tool === "agents_list" ? { at: AT, agents: [] } : {} });
    },
    subscribe: (l) => ((send = l), () => undefined),
    resync: () => Promise.resolve(),
    focus: () => Promise.resolve(),
    chat: () => Promise.resolve(),
  };
  root = createRoot(host);
  act(() => {
    root?.render(
      <DataProvider layer={createDataLayer(hub)}>
        <TooltipProvider>
          <SessionView project={project} id="bs-long" />
        </TooltipProvider>
      </DataProvider>,
    );
  });
  act(() => {
    send(live(["browser_sessions"]));
    send(snapshot(1));
  });
  await settle();
  // One wave, nothing waiting on another: the steps, the pages and the video's first piece. None of the rest yet.
  expect(asked.map((a) => `${a.file}@${String(a.offset)}`).sort()).toEqual(["actions@0", "dom@0", "video_mp4@0"]);
  // Its frame shows while the video is still coming, its steps with it.
  for (const a of asked.splice(0)) a.answer();
  await settle();
  expect(host.querySelector("button[aria-label='Play']")).not.toBeNull();
  expect(host.querySelector("[aria-label='Reading its recording']")).toBeNull();
  // The rest of the video, a few pieces at a time, in order.
  expect(asked.map((a) => a.offset)).toEqual(Array.from({ length: AT_ONCE }, (_, i) => (i + 1) * PIECE_BYTES));
  expect(asked.length).toBeLessThanOrEqual(AT_ONCE);
});
