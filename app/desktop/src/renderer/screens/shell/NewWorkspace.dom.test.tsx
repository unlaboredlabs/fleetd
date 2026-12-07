// @vitest-environment happy-dom
// New workspace's dialog: a name of its own (needed), the cloud's refusal shown as written with what to do, and once made the
// app on the new workspace's Get started. And which workspace it is asked on.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { NewWorkspaceOutcome } from "../../../shared/cloud";
import { UiProvider } from "../../ui";
import { askedOn, NewWorkspaceDialog } from "./NewWorkspace";

// The window's workspaces, which main's list adds the new one to after its answer.
const known = vi.hoisted(() => ({ hubs: [{ id: "acme" }, { id: "own" }] as Array<{ id: string }>, listeners: new Set<() => void>() }));
vi.mock("../../src/data/react", () => {
  const set = {
    getState: () => ({ hubs: known.hubs }),
    subscribe: (l: (s: { hubs: Array<{ id: string }> }) => void) => {
      const each = () => l({ hubs: known.hubs });
      known.listeners.add(each);
      return () => void known.listeners.delete(each);
    },
  };
  return { useHubSet: () => set, useHubs: () => known.hubs.map((h) => ({ ...h, label: h.id === "acme" ? "Acme" : h.id })) };
});

const asked: Array<[string, string]> = [];
const answer: NewWorkspaceOutcome = { ok: true, hub: "side" };
vi.stubGlobal("fleetd", {
  platform: "linux",
  cloud: {
    newWorkspace: (from: string, name: string) => {
      asked.push([from, name]);
      return Promise.resolve(answer);
    },
  },
});

let host: HTMLDivElement;
let root: Root;
let closed = 0;

beforeEach(() => {
  asked.length = 0;
  closed = 0;
  known.hubs = [{ id: "acme" }, { id: "own" }];
  window.location.hash = "#/";
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() =>
    root.render(
      <UiProvider>
        <NewWorkspaceDialog from="acme" open onClose={() => closed++} />
      </UiProvider>,
    ),
  );
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

it("is asked on the workspace on show when it is one of the account's, else the first of them; never a self-hosted one", () => {
  const hubs = [{ id: "own" }, { id: "acme", cloud: true as const }, { id: "side", cloud: true as const }, { id: "coded", cloud: true as const, codePaired: true as const }];
  expect(askedOn(hubs, "side")).toBe("side");
  expect(askedOn(hubs, "own")).toBe("acme");
  expect(askedOn(hubs, "coded")).toBe("acme");
  expect(askedOn([{ id: "own" }], "own")).toBeNull();
});
