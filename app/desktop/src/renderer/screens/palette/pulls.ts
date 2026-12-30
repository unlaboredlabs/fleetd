// The palette's pull requests, found by title, number, repo or branch: those of the bot on screen (`pr_list`, the
// panel's own read, asked for when the palette opens), and in every bot those its agents opened. The other bots' lists
// aren't read here: each is a read of GitHub.
import { QueryObserver } from "@tanstack/react-query";
import { changeLabel } from "../../../shared/gitHost";
import { FIRST_HUB } from "../../../shared/hubs";
import type { HubSetStore, HubView } from "../../src/data/hubs";
import { hubKey } from "../../src/data/react";
import { callKey } from "../../src/data/queries";
import { projectKey, type DataState } from "../../src/data/store";
import type { PrListOutput, PrRow } from "../../../shared/contracts";
import { onHub, panelRoute, parseHash, toHash, type ProjectKey } from "../shell/routes";
import { followHubs } from "./projects";
import type { Command, Source } from "./registry";

type Pull = Pick<PrRow, "repo" | "number" | "title" | "state" | "branch"> & { readonly projectRef: ProjectKey };

/** The PRs `state`'s agents opened, by their agents' titles. */
const agentsPulls = (state: DataState): Pull[] =>
  (state.agents ?? []).flatMap((a) =>
    a.pr === undefined || (a.pr.taskId !== undefined && a.pr.taskId !== a.taskId)
      ? []
      : [
          {
            projectRef: a.projectRef,
            repo: a.pr.repo,
            number: a.pr.number,
            title: a.title,
            state: a.pr.state === "merged" ? "merged" : a.pr.state === "abandoned" ? "closed" : "open",
            ...(a.branch === undefined ? {} : { branch: a.branch }),
          },
        ],
  );

/** The bot on screen and its workspace. */
const onScreen = (hubs: readonly HubView[]) => {
  const screen = parseHash(window.location.hash);
  const hub = screen.id === "project" ? (hubs.find((h) => h.id === (screen.at ?? FIRST_HUB)) ?? hubs[0]) : undefined;
  if (screen.id !== "project" || hub?.layer.store.getState().projects[projectKey(screen.project)] === undefined) return undefined;
  const input = { projectRef: { machineId: screen.project.machineId, projectId: screen.project.projectId } };
  return { hub, input, query: () => hub.layer.queryClient.getQueryState<PrListOutput>(callKey("pr_list", input)) };
};

export const pullSource = (hubs: HubSetStore): Source => ({
  id: "pulls",
  items: () => {
    const all = hubs.getState().hubs;
    const open = onScreen(all);
    return all.flatMap((h) => {
      const state = h.layer.store.getState();
      const on = all.length > 1 ? h : undefined;
      // The list's own titles, then the agents': the first of a PR is the one shown.
      const listed = open?.hub === h ? (open.query()?.data?.prs ?? []).map((p): Pull => ({ ...p, projectRef: open.input.projectRef })) : [];
      return [...listed, ...agentsPulls(state)].map((p): Command => {
        const bot = state.projects[projectKey(p.projectRef)]?.title;
        const said = p.state.charAt(0).toUpperCase() + p.state.slice(1);
        const label = changeLabel(p.number);
        return {
          id: `pr:${hubKey(on?.id ?? FIRST_HUB, `${p.repo}#${String(p.number)}`)}`,
          title: p.title,
          detail: [label, said, on?.label, bot].filter((w) => w !== undefined && w !== "").join(" · "),
          group: "prs",
          keywords: [label, p.repo, "pull request", "change", ...(p.branch === undefined ? [] : [p.branch])],
          searchOnly: true,
          run: () => {
            window.location.hash = toHash(onHub(panelRoute(p.projectRef, { tab: "prs", pr: { repo: p.repo, number: p.number } }), on?.id));
          },
        };
      });
    });
  },
  missing: () => {
    const read = onScreen(hubs.getState().hubs)?.query();
    if (read === undefined) return undefined;
    // A list GitHub didn't answer for holds only what fleetd knows of.
    if (read.data === undefined ? read.fetchFailureCount > 0 : read.data.githubError !== undefined) return { note: "Couldn’t read all of this bot’s pull requests." };
    return read.data === undefined ? "asking" : undefined;
  },
  subscribe: (onChange) => {
    const open = onScreen(hubs.getState().hubs);
    // Its rows known already, and whether the list is still asked for.
    queueMicrotask(onChange);
    if (open === undefined) return followHubs(hubs, onChange);
    const { layer } = open.hub;
    const offList = new QueryObserver(layer.queryClient, layer.toolQuery("pr_list", open.input)).subscribe(onChange);
    const offHubs = followHubs(hubs, onChange);
    return () => {
      offList();
      offHubs();
    };
  },
});
