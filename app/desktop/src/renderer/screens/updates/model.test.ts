import { describe, expect, it } from "vitest";
import type { AppUpdate, Release } from "../../../shared/updates";
import { updateStatus, type StatusInput } from "./model";

const MINE = "0.0.0-edge.202610221030+abc1234";
const NEXT = "0.0.0-edge.202610231030+def5678";
const OLDER = "0.0.0-edge.202610201030+0001111";
const NOW = Date.parse("2026-10-26T10:00:00.000Z");
const HUB = "http://devbox:4790";

const release: Release = { cli: MINE, app: MINE };

/** The status of a hub on MINE with this app on MINE and nothing newer, unless `over` says otherwise. */
const status = (over: Partial<Omit<StatusInput, "app" | "hub">> & { app?: AppUpdate | null; cli?: string; version?: string | undefined; url?: string | null } = {}) => {
  const { app, cli, version, url, ...rest } = over;
  return updateStatus({
    app: app === null ? null : { current: MINE, app: app ?? { kind: "current" }, release: { ...release, cli: cli ?? MINE } },
    hub: { url: url === undefined ? HUB : url, version: "version" in over ? version : MINE },
    now: NOW,
    timeZone: "UTC",
    ...rest,
  });
};

describe("an update to take", () => {
  it("is the build the hub has ready, and this app's own when the hub runs an older one", () => {
    expect(status({ ready: NEXT }).detail).toBe("fleetd Edge · Oct 23, 10:30");
    expect(status({ version: OLDER })).toMatchObject({ title: "Update available", detail: "fleetd Edge · Oct 22, 10:30", action: { label: "Update", act: "update" } });
  });

  it("never offers a build of the other channel", () => {
    expect(status({ version: "0.6.0", cli: NEXT }).kind).toBe("current");
  });
});
