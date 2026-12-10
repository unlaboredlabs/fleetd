// @vitest-environment happy-dom
// ChatPool keeps recently visited bots' chats mounted in hidden slots for instant warm switches, evicts the
// least-recently-used slot past its cap, and resets when switching hubs.
import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Screen } from "./routes";

const mounted = new Map<string, number>();

vi.mock("../chat", () => ({
  ChatScreen: ({ project, active }: { project: { machineId: string; projectId: string }; active?: boolean }) => {
    const id = `${project.machineId}/${project.projectId}`;
    useEffect(() => {
      mounted.set(id, (mounted.get(id) ?? 0) + 1);
    }, [id]);
    return <div data-mock-chat={id} data-active={String(active ?? true)} />;
  },
}));

import { ChatPool } from "./screens";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

const projectScreen = (projectId: string): Extract<Screen, { id: "project" }> => ({
  id: "project",
  project: { machineId: "devbox", projectId },
  message: null,
});

beforeEach(() => {
  mounted.clear();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

it("keeps warm bots mounted without remounting, toggles active/aria-hidden, evicts LRU past 6, and resets on hub switch", async () => {
  const show = async (hub: string, active: Extract<Screen, { id: "project" }> | null) =>
    act(async () => {
      root.render(<ChatPool hub={hub} active={active} />);
      await Promise.resolve();
    });

  await show("h1", projectScreen("b1"));
  await show("h1", projectScreen("b2"));
  await show("h1", projectScreen("b1"));

  // Switching back to b1 never remounted b1; b2 stays mounted and hidden.
  expect(mounted.get("devbox/b1")).toBe(1);
  expect(mounted.get("devbox/b2")).toBe(1);
  expect(host.querySelector('[data-mock-chat="devbox/b1"]')?.getAttribute("data-active")).toBe("true");
  expect(host.querySelector('[data-mock-chat="devbox/b2"]')?.getAttribute("data-active")).toBe("false");
  expect(host.querySelector('[data-mock-chat="devbox/b2"]')?.parentElement?.getAttribute("aria-hidden")).toBe("true");

  // Visiting b3..b7 fills the 6-slot cap and evicts b2 (the oldest LRU entry since b1 was revisited).
  for (const id of ["b3", "b4", "b5", "b6", "b7"]) await show("h1", projectScreen(id));
  const present = [...host.querySelectorAll("[data-mock-chat]")].map((el) => el.getAttribute("data-mock-chat"));
  expect(present).toHaveLength(6);
  expect(present).not.toContain("devbox/b2");
  expect(present).toContain("devbox/b1");
  expect(present).toContain("devbox/b7");

  // Switching hubs drops all pooled chats from the previous hub.
  await show("h2", projectScreen("other"));
  const afterHub = [...host.querySelectorAll("[data-mock-chat]")].map((el) => el.getAttribute("data-mock-chat"));
  expect(afterHub).toEqual(["devbox/other"]);
});
