import { describe, expect, it } from "vitest";
import type { ProjectRepo, ProjectSettings } from "../../../shared/contracts";
import { checkoutPath, isOwn } from "./repoModel";

const project: ProjectSettings = {
  machineId: "devbox",
  projectId: "p1",
  title: "storefront",
  workspaceRoot: "/home/w/src/storefront",
  setup: { commands: ["pnpm install"], inputs: [] },
  env: [],
};

describe("Settings → Bots → Repos", () => {

  it("finds a repo's checkout by the hub's path first, and tells the bot's own directory", () => {
    const api: ProjectRepo = { repoId: "R2", name: "api", checkout: { machineId: "devbox", projectId: "p9" } };
    expect(checkoutPath(api, [])).toBe("p9");
    expect(checkoutPath({ ...api, path: "/home/w/src/api" }, [])).toBe("/home/w/src/api");
    expect(isOwn(api, project)).toBe(false);
    expect(isOwn({ ...api, checkout: { machineId: "devbox", projectId: "p1" } }, project)).toBe(true);
  });
});
