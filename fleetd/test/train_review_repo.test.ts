// The train's reviewer opens in the PR's own repo (W791): `HubHost.spawnReview` passes no repo, and the tasks area
// finds it from the PR's URL, so a bot with several repos, or one whose only repo is an added checkout, starts its
// reviewer in that repo's checkout with that repo's id (which its GH_TOKEN is handed for). The cloud's train once
// started such reviewers in the bot's empty folder (fleetd-cloud a17ec5ae).
import { expect, test } from "bun:test";
import * as repos from "../src/hub/repos/store.ts";
import { HubHost } from "../src/hub/train/hub_host.ts";
import { bind } from "../src/hub/work/store.ts";
import type { ProjectRef } from "../src/shared/contracts.ts";
import { P, tasksKit } from "./tasks-kit.ts";
import { project } from "./work-kit.ts";

const API: ProjectRef = { machineId: "lab-a", projectId: "api" };
const WEB: ProjectRef = { machineId: "lab-a", projectId: "web" };

/** The kit's bot, with `api` and `web` added as repos in checkouts of their own; its own folder bound when `own`. */
function bot(own: boolean) {
  const k = tasksKit();
  if (own) bind(k.hub.db.conn, P, { repoKey: "github.com/acme/shop", base: "main" }, k.clock.ms);
  for (const [r, name] of [
    [API, "api"],
    [WEB, "web"],
  ] as const) {
    project(k.hub, r, { workspaceRoot: `/home/me/${name}` });
    bind(k.hub.db.conn, r, { repoKey: `github.com/acme/${name}`, base: "main" }, k.clock.ms);
    repos.attach(k.hub.db.conn, P, name, r);
  }
  k.hub.area("tasks", () => k.t);
  const host = new HubHost(k.hub);
  const review = (pr: string) =>
    host.spawnReview({ projectRef: P, by: "reviews", workstreamId: k.w.workstreamId, title: "Review", prompt: "Review it", pr });
  return { ...k, review };
}

test("on a bot with several repos, the train's reviewer starts in the checkout of the repo its PR is in", async () => {
  const k = bot(true);
  for (const [pr, checkout, name] of [
    ["https://github.com/acme/web/pull/7", WEB, "web"],
    ["https://github.com/Acme/API/pull/3", API, "api"],
    ["https://github.com/acme/shop/pull/9", P, "shop"],
  ] as const) {
    const view = await k.review(pr);
    expect(view.state).toBe("running");
    const id = repos.byName(k.hub.db.conn, P, name)?.repoId;
    const launch = k.ports.launches.at(-1)!;
    expect(launch.request.kind).toBe("review");
    expect(launch.request.projectId).toBe(checkout.projectId);
    expect(id).toBeDefined();
    expect(launch.request.repoId).toBe(id!);
    expect(launch.request.worktree).toEqual({ baseRef: "main", pr });
    expect(k.t.get(view.taskId)?.repoId).toBe(id!);
  }
});
