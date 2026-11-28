// The palette's agents: every agent of every bot on every hub (agents_list, as the data layer last read it), found by
// its title, opening its work beside its bot's chat. Read only while the palette is open (the Source contract). Not
// the leads: their bots are the Bots group's rows.

import { FIRST_HUB, type HubEntry } from "../../../shared/hubs";
import type { HubSetStore } from "../../src/data/hubs";
import { hubKey } from "../../src/data/react";
import type { DataState } from "../../src/data/store";
import { projectKey } from "../../src/data/store";
import { onHub, panelRoute, toHash } from "../shell/routes";
import type { Command, Source } from "./registry";

/** One row per agent; `on`, given only when there are several hubs, names the hub too, and the row opens on it. */
export const agentItems = (state: DataState, go: (hash: string) => void, on?: HubEntry): Command[] =>
  (state.agents ?? [])
    .filter((a) => a.role !== "lead")
    .map((a): Command => {
      const agent = a.taskId ?? a.laneId;
      const where = [on?.label, a.projectTitle].filter((w) => w !== undefined && w !== "").join(" · ");
      return {
        id: `agent:${hubKey(on?.id ?? FIRST_HUB, `${projectKey(a.projectRef)}/${agent}`)}`,
        title: a.title,
        detail: `Agent · ${where}`,
        group: "go-to",
        keywords: ["agent", a.projectTitle, ...(a.branch === undefined ? [] : [a.branch])],
        searchOnly: true,
        run: () => go(toHash(onHub(panelRoute(a.projectRef, { tab: "agents", agent }), on?.id))),
      };
    });

export const agentSource = (hubs: HubSetStore): Source => ({
  id: "agents",
  items: () => {
    const all = hubs.getState().hubs;
    const go = (hash: string) => {
      window.location.hash = hash;
    };
    return all.flatMap((h) => agentItems(h.layer.store.getState(), go, all.length > 1 ? h : undefined));
  },
  subscribe: (onChange) => {
    let stops = hubs.getState().hubs.map((h) => h.layer.store.subscribe(onChange));
    const offSet = hubs.subscribe((s) => {
      for (const stop of stops) stop();
      stops = s.hubs.map((h) => h.layer.store.subscribe(onChange));
      onChange();
    });
    return () => {
      offSet();
      for (const stop of stops) stop();
    };
  },
});
