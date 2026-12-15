// Settings › Bots shows a bot's settings from the workspace's quick answer (`machine: false`), which never waits on its
// machine; the full read beside it asks the machine for its working copies.
import { expect, test } from "bun:test";
import { node, settle } from "./project-kit.ts";
import { AT, key, kit } from "./work-kit.ts";

const person = key("operate", { human: true, person: { personId: "p-ada", name: "Ada" } });
const web = { machineId: "devbox", projectId: "web" };

test("the quick read answers without asking the bot's machine; the full one asks it for the working copies", async () => {
  const k = kit();
  const n = await node(k, ["project_settings"], (call) =>
    call.op === "project_worktrees" ? { ok: { kind: "project_worktrees", dir: "/home/me/.fleetd/node/worktrees/web", worktrees: [] } } : undefined,
  );
  n.event({ type: "project_upserted", projectId: "web", title: "Web", workspaceRoot: "/home/me/src/web", updatedAt: AT });
  await settle();
  const asked = () => n.calls.filter((c) => c.op === "project_worktrees").length;

  const quick = (await k.ok(person, "project_settings_get", { ...web, machine: false })).settings;
  expect(asked()).toBe(0);
  expect(quick).toMatchObject({ title: "Web", workspaceRoot: "/home/me/src/web" });
  expect(quick.worktrees).toBeUndefined();
  expect(quick.worktreesUnknown).toBeUndefined();
  expect(quick.ownMachinesOnly).toBeUndefined();
  expect(await k.refused(person, "project_settings_set", { ...web, ownMachinesOnly: true })).toBe("invalid");

  const full = (await k.ok(person, "project_settings_get", web)).settings;
  expect(asked()).toBe(1);
  expect(full.worktrees).toEqual({ dir: "/home/me/.fleetd/node/worktrees/web", worktrees: [] });
});
