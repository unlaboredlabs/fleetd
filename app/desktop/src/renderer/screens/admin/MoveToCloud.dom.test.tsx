// @vitest-environment happy-dom
// Move to the cloud's row, sheet and banner (MoveToCloud.tsx): the row only where a hub can move, the sheet's sign-in,
// team and Move, a move that stops saying why and its one way forward, and a moved hub's banner with Undo.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { HubMove } from "../../../shared/contracts";
import type { HubFrame } from "../../../shared/hub";
import type { MoveTarget } from "../../../shared/cloud";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { createStore } from "zustand/vanilla";
import type { HubSet, HubSetStore } from "../../src/data/hubs";
import { DataProvider, HubScope, HubsProvider } from "../../src/data/react";
import { UiProvider } from "../../ui";
import { resetCloud } from "../onboarding/cloud";
import { MovedBanner, MoveItem, MoveSheet } from "./MoveToCloud";
import { resetServes } from "./role";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => {
  (globalThis as { fleetd?: unknown }).fleetd = { platform: "linux" };
});

const AT = "2026-11-07T10:00:00.000Z";
let host: HTMLDivElement;
let root: Root;
let calls: string[];
let move: HubMove;
let moved: Array<[string, string]>;
let available: boolean;
let states: number;
let targets: MoveTarget[];
let signIns: number;
let made: Array<[string, string]>;

beforeEach(() => {
  resetServes();
  resetCloud();
  calls = [];
  moved = [];
  available = true;
  states = 0;
  targets = [];
  signIns = 0;
  made = [];
  move = { phase: "idle", machines: [{ machineId: "devbox", name: "devbox", state: "waiting" }] };
  vi.stubGlobal("fleetd", {
    platform: "linux",
    fixture: null,
    cloud: {
      state: () => (states++, Promise.resolve({ available, email: null, domain: "fleetd.dev" })),
      signIn: () => {
        signIns++;
        // The move's sign-in connects an empty team of the person's.
        targets = [{ hub: "h2", name: "acme", address: "acme.fleetd.dev", bots: 0, people: 1, takes: "yes" }];
        return Promise.resolve({ ok: true, arrival: { email: "sam@acme.example", invitations: [] } });
      },
      finish: () => Promise.resolve({ ok: true, email: "sam@acme.example", teams: [{ name: "acme", ok: true }] }),
      moveTargets: () => Promise.resolve(targets),
      newWorkspace: (from: string, name: string) => {
        made.push([from, name]);
        return Promise.resolve({ ok: true, hub: "h9" });
      },
      move: (from: string, to: string) => {
        moved.push([from, to]);
        move = { ...move, phase: "failed", failure: { reason: "signed_out", message: "Your sign-in to fleetd cloud ended during the move.", fix: "Sign in again, then press Move." } };
        return Promise.resolve({ ok: true });
      },
      cancel: () => Promise.resolve(),
    },
  });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

const settle = () => act(async () => new Promise((r) => setTimeout(r, 0)));

/** `team`: the app holds the cloud workspace too (a second hub, `acme`), as after a move. */
const render = async (node: React.ReactNode, team = false) => {
  let listener: (frame: HubFrame) => void = () => undefined;
  const hub: HubApi = {
    call: (tool) => {
      calls.push(tool);
      if (tool === "hub_move_resume") move = { phase: "idle", machines: move.machines };
      const output =
        tool === "hub_info"
          ? { version: "1", protocol: 1, busy: [], admin: true, me: { personId: "p_aaaaaaaa", name: "Sam", role: "owner", createdAt: AT } }
          : tool.startsWith("hub_move_")
            ? { move }
            : undefined;
      return Promise.resolve(output === undefined ? { ok: false, error: { code: "not_found", message: `${tool} isn't faked` } } : ({ ok: true, output } as never));
    },
    subscribe: (l) => ((listener = l), () => undefined),
    resync: () => Promise.resolve(),
    focus: () => Promise.resolve(),
    chat: () => Promise.resolve(),
  };
  const layer = createDataLayer(hub);
  const here = { id: layer.hub, label: "devbox", layer };
  const set: HubSetStore = Object.assign(createStore<HubSet>()(() => ({ hubs: [here, { id: "h2", label: "acme", cloud: true, layer }] })), { start: () => () => undefined });
  await act(async () => {
    root.render(
      <UiProvider>
        {team ? (
          <HubsProvider hubs={set}>
            <HubScope hub={here}>{node}</HubScope>
          </HubsProvider>
        ) : (
          <DataProvider layer={layer}>{node}</DataProvider>
        )}
      </UiProvider>,
    );
    await Promise.resolve();
  });
  await act(async () => {
    listener({ t: "state", state: { phase: "live", hub: "devbox:4790", protocol: 1, version: "1" } });
    listener({ t: "snapshot", snapshot: { cursor: 1, attention: [], projects: [], machines: [] } } as unknown as HubFrame);
    await new Promise((r) => setTimeout(r, 0));
  });
  for (let i = 0; i < 4; i++) await settle();
};

const button = (label: string) => [...document.querySelectorAll("button")].find((b) => b.textContent === label);
const click = async (label: string) => {
  const b = button(label);
  if (b === undefined) throw new Error(`no ${label} button in: ${document.body.textContent}`);
  act(() => b.click());
  for (let i = 0; i < 4; i++) await settle();
};

it("the Workspace group's last row shows on a self-hosted hub this build can move, and only there, and opens the sheet", async () => {
  const item = <MoveItem className="item" iconClassName={undefined} labelClassName={undefined} />;
  await render(item);
  const row = host.querySelector<HTMLButtonElement>("button[data-move]");
  expect(row?.textContent).toBe("Move to the cloud");
  act(() => row?.click());
  await settle();
  expect(document.querySelector("[role='dialog']")).not.toBeNull();
  act(() => root.unmount());
  root = createRoot(host);
  resetCloud();
  available = false;
  await render(item);
  expect(host.querySelector("button[data-move]")).toBeNull();
});

it("signed in nowhere, the sheet signs in, names the team and its machines, moves, and a move that stops says why and the one way forward", async () => {
  await render(<MoveSheet onClose={() => undefined} />);
  expect(document.body.textContent).toContain("Sign in to fleetd cloud to choose the workspace this one moves into.");
  await click("Sign in to fleetd cloud");
  expect(signIns).toBe(1);
  expect(document.querySelector("[data-workspace='acme']")?.textContent).toBe("acmeacme.fleetd.devNew, empty · Just you");
  // The app's own sign-in state is read again, so Settings says who is signed in.
  expect(states).toBeGreaterThan(0);
  expect(document.querySelector("[data-machine='devbox']")?.textContent).toBe("devboxComes along");
  await click("Move");
  expect(moved.map(([, to]) => to)).toEqual(["h2"]);
  for (let i = 0; i < 10; i++) await settle();
  await act(async () => new Promise((r) => setTimeout(r, 1100)));
  await settle();
  const alert = document.querySelector("[role='alert']");
  expect(alert?.textContent).toBe("Your sign-in to fleetd cloud ended during the move.");
  expect(document.body.textContent).toContain("Sign in again, then press Move.");
  // Signed out there: Try again reads the workspaces again rather than moving into the same one.
  move = { phase: "idle", machines: move.machines };
  targets = [{ hub: "h2", name: "acme", takes: "signed_out" }];
  await click("Try again");
  expect(document.body.textContent).toContain("This app's sign-in to fleetd cloud has ended.");
});

it("already signed in, the sheet lists the workspaces with the app's own keys and moves in one click: no second sign-in", async () => {
  const now = Date.now();
  targets = [
    { hub: "h2", name: "Weishang Lu's workspace", address: "weishang-2.fleetd.dev", bots: 0, people: 1, joinedMs: now - 3 * 3600_000, made: true, takes: "yes" },
    { hub: "h1", name: "weishang", address: "weishang.fleetd.dev", bots: 4, people: 2, usedMs: now - 5 * 60_000, takes: "has_data" },
  ];
  await render(<MoveSheet onClose={() => undefined} />);
  expect(button("Sign in to fleetd cloud")).toBeUndefined();
  const empty = document.querySelector<HTMLButtonElement>("[data-workspace=\"Weishang Lu's workspace\"]");
  const full = document.querySelector<HTMLButtonElement>("[data-workspace='weishang']");
  expect(empty?.textContent).toBe("Weishang Lu's workspaceweishang-2.fleetd.devNew, empty · Just you · Made 3 hours ago");
  expect(empty?.getAttribute("aria-checked")).toBe("true");
  // One with bots says why it can't take this one, and can't be picked.
  expect(full?.disabled).toBe(true);
  expect(full?.textContent).toContain("Has bots or data");
  expect(full?.textContent).toContain("4 bots · 2 people · Used 5 min ago");
  await click("Move");
  expect(signIns).toBe(0);
  expect(moved.map(([, to]) => to)).toEqual(["h2"]);
});

it("with only workspaces that have data, a new one is made for the move and moved into, still without signing in", async () => {
  targets = [{ hub: "h1", name: "weishang", bots: 4, takes: "has_data" }];
  await render(<MoveSheet onClose={() => undefined} />);
  expect(document.querySelector("[data-workspace='A new workspace']")?.getAttribute("aria-checked")).toBe("true");
  await click("Move");
  expect(made.map(([from]) => from)).toEqual(["h1"]);
  expect(moved.map(([, to]) => to)).toEqual(["h9"]);
  expect(signIns).toBe(0);
});

it("a failure the workspace kept is shown whenever the sheet opens, never the sign-in instead", async () => {
  move = { phase: "failed", machines: [], failure: { reason: "too_large", message: "This workspace's data is 18.3 GB, and acme has room for 537 MB.", fix: "Remove old attachments." } };
  await render(<MoveSheet onClose={() => undefined} />);
  expect(document.querySelector("[role='alert']")?.textContent).toBe("This workspace's data is 18.3 GB, and acme has room for 537 MB.");
  expect(document.body.textContent).toContain("Remove old attachments.");
  expect(button("Sign in to fleetd cloud")).toBeUndefined();
});

it("packing says how far it is: tables, then the files' bytes", async () => {
  move = { phase: "packing", machines: [], team: "acme", progress: { step: "rows", done: 3, total: 120 } };
  await render(<MoveSheet onClose={() => undefined} />);
  expect(document.querySelector("[role='status']")?.textContent).toBe("Packing this workspace… 3 of 120 tables");
  expect(document.querySelector("[role='progressbar']")?.getAttribute("aria-valuenow")).toBe("3");
  move = { ...move, progress: { step: "files", done: 120_000_000, total: 480_000_000 } };
  await act(async () => new Promise((r) => setTimeout(r, 1100)));
  await settle();
  expect(document.querySelector("[role='status']")?.textContent).toBe("Packing files… 120 MB of 480 MB");
});

it("while the cloud loads, each of its steps is named, so its bar starting again reads as the next step", async () => {
  move = { phase: "loading", machines: [], team: "acme", progress: { step: "checking", done: 400, total: 1000 } };
  await render(<MoveSheet onClose={() => undefined} />);
  const line = () => document.querySelector("[role='status']")?.textContent;
  const next = async (progress: NonNullable<HubMove["progress"]>) => {
    move = { ...move, progress };
    await act(async () => new Promise((r) => setTimeout(r, 1100)));
    await settle();
  };
  expect(line()).toBe("acme is checking the upload… 40%");
  await next({ step: "staging", done: 100, total: 1000 });
  expect(line()).toBe("acme is unpacking it… 10%");
  await next({ step: "loading", done: 1_044_185, total: 2_610_463 });
  expect(line()).toBe("acme is loading chats, orders and the rest… 40%");
  expect(document.querySelector("[role='progressbar']")?.getAttribute("aria-valuenow")).toBe("40");
  await next({ step: "finishing", done: 1000, total: 1000 });
  expect(line()).toBe("acme is finishing: people, memory and skills…");
  await next({ step: "settling", done: 1, total: 4 });
  expect(line()).toBe("acme is loading this workspace… 25%");
});

it("a moved hub's banner says its bots are paused here, and Undo runs them here again", async () => {
  move = { phase: "done", machines: [], team: "acme", paused: { team: "acme", url: "https://acme.fleetd.dev", since: AT } };
  await render(<MovedBanner />);
  expect(host.querySelector("[data-banner='moved']")?.textContent).toContain("This workspace moved to fleetd cloud: acme is the live one now. This copy is paused");
  await click("Undo");
  expect(calls).toContain("hub_move_resume");
  for (let i = 0; i < 4; i++) await settle();
  expect(host.querySelector("[data-banner='moved']")).toBeNull();
});

it("a moved hub's banner says the cloud workspace is the live one, and Remove takes this copy out of the app once warned that Undo goes", async () => {
  move = {
    phase: "done",
    team: "acme",
    machines: [],
    skipped: ["Screen recordings (3 files, 1.2 GB) stay on this workspace for now."],
    paused: { team: "acme", url: "https://acme.fleetd.dev", since: AT },
  };
  const forgot: string[] = [];
  (window.fleetd as unknown as { hub: unknown }).hub = { forget: (id: string) => (forgot.push(id), Promise.resolve()) };
  await render(<MovedBanner />, true);
  expect(host.querySelector("[data-banner='moved']")?.textContent).toContain(
    "This workspace moved to fleetd cloud: acme is the live one now. This copy is paused and only keeps Undo and its screen recordings.",
  );
  expect(button("Open acme")).toBeDefined();
  await click("Remove…");
  expect(document.body.textContent).toContain("Remove this copy from the app?");
  expect(document.body.textContent).toContain("Undo goes with it");
  expect(forgot).toEqual([]);
  await click("Remove");
  expect(forgot).toHaveLength(1);
});

it("no Remove while the move isn't done, or with no cloud workspace in the app to go to", async () => {
  move = { phase: "done", team: "acme", machines: [], paused: { team: "acme", url: "https://acme.fleetd.dev", since: AT } };
  await render(<MovedBanner />);
  expect(host.querySelector("[data-banner='moved']")?.textContent).toContain("only keeps Undo.");
  expect(button("Remove…")).toBeUndefined();
});

it("no banner while the hub is where it was", async () => {
  await render(<MovedBanner />);
  expect(host.querySelector("[data-banner='moved']")).toBeNull();
});

it("done with something left out, the sheet lists it and stays open rather than switching hub", async () => {
  move = {
    phase: "done",
    team: "acme",
    machines: [{ machineId: "devbox", name: "devbox", state: "joined" }],
    skipped: ["GitHub: install fleetd's GitHub App on acme, then each person connects their GitHub again."],
    paused: { team: "acme", url: "https://acme.fleetd.dev", since: AT },
  };
  let closed = false;
  await render(<MoveSheet onClose={() => (closed = true)} />);
  const left = document.querySelector("[data-move-skipped]");
  expect(left?.textContent).toContain("install fleetd's GitHub App on acme");
  expect(closed).toBe(false);
});

it("a move that lost track of the cloud keeps the pause and says it may not have finished", async () => {
  move = { phase: "failed", team: "acme", machines: [], paused: { team: "acme", url: "https://acme.fleetd.dev", since: AT }, failure: { reason: "offline", message: "x", fix: "y" } };
  await render(<MovedBanner />);
  expect(host.querySelector("[data-banner='moved']")?.textContent).toContain("may not have finished");
});
