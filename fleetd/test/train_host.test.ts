// The hub's `TrainHost` on a real hub, and what the train fills in on tasks (crates/fleetd/src/hub/train/
// hub_host_tests.rs, tasks/ci_wait.rs `HubReads`): which writers' ready PRs the train takes as their own (#1271), a
// removed project's branch prefix skipped and an unread one warned of hourly (#1300), and agents' `wait_ci` reads, a
// merge wait's among them, through the train's GitHub reader and its upstream reads.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { Hub } from "../src/hub/api/hub.ts";
import { withReviews } from "../src/hub/reviews/service.ts";
import { HubHost } from "../src/hub/train/hub_host.ts";
import type { ProjectRef } from "../src/shared/contracts.ts";
import { Kit } from "./train_kit.ts";

let kits: Kit[] = [];
afterEach(() => {
  for (const k of kits) k.done();
  kits = [];
});
setDefaultTimeout(30_000);

/** A hub whose train runs over the kit's fake GitHub and host. */
function lab() {
  const k = new Kit();
  kits.push(k);
  const hub = new Hub({ home: k.dir, listen: { host: "127.0.0.1", port: 0 } }, k.db, k.clock);
  const reviews = withReviews(k.train, k.host);
  hub.area("merge_train", () => ({ train: k.train, reviews, host: new HubHost(hub) }));
  return { k, hub };
}

const project = (projectId: string): ProjectRef => ({ machineId: "devbox", projectId });

function addProject(hub: Hub, r: ProjectRef): void {
  hub.db.conn
    .query("INSERT INTO projects (machine_id, project_id, search, last_activity_at, data) VALUES (?, ?, '', '', ?)")
    .run(r.machineId, r.projectId, JSON.stringify({ machineId: r.machineId, projectId: r.projectId, title: r.projectId, workspaceRoot: `/lab/${r.projectId}` }));
}



test("a failed bot read never takes a PR off the train", async () => {
  const { k, hub } = lab();
  const live = project("live");
  addProject(hub, live);
  k.pr(7, "fleetd/T7-app", { "a.md": "a\n" }, { labels: ["hold"] });
  const change = await k.enqueue(7);
  k.train.records.put({ ...k.train.records.get(change.changeId)!, projectRef: live });
  const train = k.restarted();
  // The hub's own host, on the kit's train.
  Object.assign(train, { host: new HubHost(hub) });
  const state = () => train.records.get(change.changeId)!.state;
  const before = state();
  expect(before).not.toBe("abandoned");

  hub.db.conn.run("ALTER TABLE projects RENAME TO projects_away");
  expect(new HubHost(hub).projectRemoved(live)).toBe(false);
  train.dropRemoved();
  expect(state()).toBe(before);

  // Read again, the store has no such project: now it leaves.
  hub.db.conn.run("ALTER TABLE projects_away RENAME TO projects");
  hub.db.conn.run("DELETE FROM projects");
  train.dropRemoved();
  expect(state()).toBe("abandoned");
});
