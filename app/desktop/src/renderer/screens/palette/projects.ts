// The palette's "Projects" group: every project on every hub, opening its lead chat. Read from the data layers only
// while the palette is open (the Source contract), so a long project list costs nothing the rest of the time. With
// several hubs each row says its hub beside its machine, and opens on that hub.

import { FIRST_HUB, type HubEntry } from "../../../shared/hubs";
import { twinLines } from "../../../shared/twins";
import type { HubSetStore, HubView } from "../../src/data/hubs";
import { hubKey } from "../../src/data/react";
import { selectProjects } from "../../src/data/selectors";
import { projectKey } from "../../src/data/store";
import { focusSliderNext } from "../settings/focusProject";
import { linesOf } from "../shell/latest";
import { panelRoute, parseHash, toHash } from "../shell/routes";
import { chatRoute } from "./defaults";
import type { Command, Source } from "./registry";

const itemId = (p: { readonly machineId: string; readonly projectId: string }, hub: string = FIRST_HUB): string => `project:${hubKey(hub, projectKey(p))}`;

/** A settings page scoped to one project, in the form Settings' own links use (`for=<machine>/<project>`). */
const settingsFor = (tab: "projects" | "agents" | "bot-memory", p: { readonly machineId: string; readonly projectId: string }): string =>
  `#/settings/${tab}?${new URLSearchParams({ for: projectKey(p) }).toString().replaceAll("%2F", "/")}`;

/** `hash` on hub `on`, when there are several. */
const onHub = (hash: string, on: HubEntry | undefined): string => (on === undefined ? hash : `${hash}${hash.includes("?") ? "&" : "?"}at=${on.id}`);

/**
 * One row per bot of `hub`. With `several` hubs its row names this one, and opens on it. Of bots with one name each says
 * what tells it from the others.
 */
export const projectItems = (hub: HubView, go: (hash: string) => void, several: boolean): Command[] => {
  const on = several ? hub : undefined;
  const there = (hash: string) => go(onHub(hash, on));
  const all = selectProjects(hub.layer.store.getState()) ?? [];
  const twins = twinLines(all, Date.now());
  const lines = linesOf(hub.id);
  return all.map((p): Command => {
    const key = projectKey(p);
    return {
      id: itemId(p, on?.id),
      title: p.title,
      detail: [twins.get(key) ?? "Chat with the lead", ...(on === undefined ? [] : [on.label])].join(" · "),
      group: "projects",
      // Its place in the sidebar (shell/latest.ts), so the list here is that one's order across every workspace.
      bot: { project: p, hub, usedAt: lines[key]?.moved ?? p.lastActivityAt },
      keywords: on === undefined ? [p.projectId] : [p.projectId, on.label],
      run: () => there(chatRoute(p.machineId, p.projectId)),
      actions: [
        { title: "Pull requests in this bot", run: () => there(toHash(panelRoute(p, { tab: "prs", pr: null }))) },
        { title: "Settings for this bot", run: () => there(settingsFor("projects", p)) },
        { title: "Memory for this bot", run: () => there(settingsFor("bot-memory", p)) },
        {
          title: "Max agents for this bot",
          run: () => {
            focusSliderNext();
            there(settingsFor("agents", p));
          },
        },
      ],
    };
  });
};

/** The palette row of the project on screen, if a project's chat is open. */
export const currentProjectItem = (hash: string): string | undefined => {
  const screen = parseHash(hash);
  return screen.id === "project" ? itemId(screen.project, screen.at) : undefined;
};

/** Calls `onChange` when any workspace's data changes, or the workspaces do. */
export const followHubs = (hubs: HubSetStore, onChange: () => void): (() => void) => {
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
};

export const projectSource = (hubs: HubSetStore): Source => ({
  id: "projects",
  items: () => {
    const all = hubs.getState().hubs;
    const go = (hash: string) => {
      window.location.hash = hash;
    };
    return all.flatMap((h) => projectItems(h, go, all.length > 1));
  },
  subscribe: (onChange) => followHubs(hubs, onChange),
});
