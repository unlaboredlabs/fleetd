// What the screens' DOM tests share: a root for each test, a fake hub, and the waits that let React and the hub's
// answers run.
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach } from "vitest";
import type { RawCall } from "../../shared/contracts";
import type { HubFrame } from "../../shared/hub";
import type { HubApi } from "../src/data/queries";

/** One turn of the event loop inside act: React's effects and the hub's answers run. */
export const settle = () => act(async () => new Promise((r) => setTimeout(r, 0)));

/** Clicks `el`, then settles. */
export const click = async (el: HTMLElement) => {
  await act(async () => {
    el.click();
    await Promise.resolve();
  });
  await settle();
};

/** The button whose text is `name`, exactly; throws when there is none. */
export const button = (name: string) => {
  const b = [...document.querySelectorAll("button")].find((x) => x.textContent === name);
  if (!b) throw new Error(`no ${name} button`);
  return b;
};

/** The frame a hub sends once its link is up. */
export const LIVE: HubFrame = { t: "state", state: { phase: "live", hub: "devbox:4710", protocol: 1 } };

export type Call = { tool: string; input: unknown };

/** A hub that `answer` answers, each call kept in `calls`; `push` sends the app a frame as the hub would. */
export function fakeHub(answer: (tool: string, input: unknown) => ReturnType<RawCall>, calls: Call[] = []) {
  let listener: (frame: HubFrame) => void = () => undefined;
  const hub: HubApi = {
    call: (tool, input) => {
      calls.push({ tool, input });
      return answer(tool, input);
    },
    subscribe: (l) => ((listener = l), () => undefined),
    resync: () => Promise.resolve(),
    focus: () => Promise.resolve(),
    chat: () => Promise.resolve(),
  };
  return { hub, calls, push: (frame: HubFrame) => listener(frame) };
}

/**
 * A root for each test, in a host on the page: `before` runs once it is made, `after` once it is unmounted and its
 * host gone, so a test file's own setup goes in them rather than in hooks of its own (which would run in another order).
 */
export function domRoot(hooks: { before?: () => unknown; after?: () => unknown } = {}) {
  let host: HTMLDivElement | undefined;
  let root: Root | undefined;
  beforeEach(() => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    const out = hooks.before?.();
    if (out instanceof Promise) return out.then(() => undefined);
  });
  afterEach(() => {
    act(() => root?.unmount());
    host?.remove();
    const out = hooks.after?.();
    if (out instanceof Promise) return out.then(() => undefined);
  });
  const made = () => {
    if (root === undefined || host === undefined) throw new Error("no root outside a test");
    return { root, host };
  };
  return {
    get root() {
      return made().root;
    },
    get host() {
      return made().host;
    },
    /** Unmounts the root and makes a new one in the same host, as a window opened again does. */
    remount: () => {
      act(() => made().root.unmount());
      root = createRoot(made().host);
    },
    /** Renders `node` into the root, then lets one microtask run. */
    render: async (node: ReactNode) => {
      await act(async () => {
        made().root.render(node);
        await Promise.resolve();
      });
    },
  };
}
