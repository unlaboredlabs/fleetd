import { describe, expect, it, vi } from "vitest";
import { createStore, type StoreApi } from "zustand/vanilla";
import type { HubFrame, HubState } from "../../../shared/hub";
import type { HubEntry } from "../../../shared/hubs";
import { live, snapshot } from "./fixtures.test-util";
import { createHubSet } from "./hubs";
import type { DataLayer } from "./queries";
import { applyFrame, initialState, type DataState } from "./store";

describe("the hubs the app is paired with", () => {
  const setup = (entries: HubEntry[]) => {
    const stores = new Map<string, StoreApi<DataState>>();
    const left = vi.fn<(stay: ReadonlySet<string>) => void>();
    let list: (entries: readonly HubEntry[]) => void = () => undefined;
    const api = { hub: {}, hubs: { subscribe: (fn: typeof list) => ((list = fn), () => undefined), list: () => Promise.resolve(entries) } } as unknown as Pick<Window["fleetd"], "hub" | "hubs">;
    const set = createHubSet(
      api,
      entries,
      (id) => {
        const store = createStore<DataState>()(() => initialState());
        stores.set(id, store);
        return { hub: id, store, start: () => () => undefined } as unknown as DataLayer;
      },
      left,
    );
    set.start();
    const send = (id: string, frame: HubFrame) => stores.get(id)?.setState((s) => applyFrame(s, frame, 0)[0], true);
    const state = (state: HubState): HubFrame => ({ t: "state", state });
    /** A hub paired and read: its one project is `<machine>/storefront`. */
    const paired = (id: string, hub: string, machineId: string) => {
      send(id, state({ phase: "live", hub, protocol: 1 }));
      const snap = snapshot(1);
      if (snap.t !== "snapshot") return;
      send(id, { ...snap, snapshot: { ...snap.snapshot, projects: snap.snapshot.projects.map((p) => ({ ...p, machineId })) } });
    };
    return { left, send, state, paired, list: (next: HubEntry[]) => list(next) };
  };
  const stays = (left: ReturnType<typeof setup>["left"]) => left.mock.calls.map(([stay]) => [...stay]);

  it("says a hub left, with the projects of those still here, when it is signed out of or another is paired in its place", () => {
    const { left, send, state, paired, list } = setup([
      { id: "a", label: "Acme" },
      { id: "b", label: "Home" },
    ]);
    paired("a", "acme.example", "devbox");
    paired("b", "home.example", "laptop");
    // Its link dropped, its key refused: the hub is still the app's, and nothing left.
    send("a", state({ phase: "retrying", hub: "acme.example", reason: "offline", retryAt: 1 }));
    send("a", state({ phase: "refused", hub: "acme.example", message: "this device was signed out" }));
    expect(left).not.toHaveBeenCalled();
    send("a", state({ phase: "unpaired" }));
    list([{ id: "b", label: "Home" }]);
    expect(stays(left)).toEqual([["laptop/storefront"]]);
    // The last one: paired with another hub in its place, then signed out of.
    send("b", state({ phase: "live", hub: "other.example", protocol: 1 }));
    send("b", state({ phase: "unpaired" }));
    expect(stays(left)).toEqual([["laptop/storefront"], [], []]);
  });

  it("says nothing for a hub that was never paired: a fresh app, a hub being added", () => {
    const { left, send, state, paired, list } = setup([{ id: "a", label: "Acme" }]);
    paired("a", "acme.example", "devbox");
    list([
      { id: "a", label: "Acme" },
      { id: "new", label: "" },
    ]);
    send("new", state({ phase: "unpaired" }));
    send("new", state({ phase: "unpaired", note: "That code has run out." }));
    send("new", live());
    expect(left).not.toHaveBeenCalled();
  });
});
