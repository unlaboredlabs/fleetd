// The workspace's own apps on GitCafe and Origin (host_app_get), for the cards in Settings and the read-only rows in the
// Connections sheet. Undefined where there is nothing to show: a workspace on fleetd cloud, where one can't be set up yet,
// a workspace from before these calls, and until the first answer.
import { useEffect, useMemo } from "react";
import type { HostApp, HostAppReposOutput } from "../../../shared/contracts";
import { useHub, useToolQuery } from "../../src/data/react";
import { useServes } from "../admin/role";
import { useLive, useRefetch } from "../settings/hub";

const noInput = {};
/** The hub goes on with a disconnect by itself every minute. */
const DISCONNECT_MS = 30_000;
export const HOST_READS = ["host_app_get", "host_app_repos", "host_app_rules"] as const;

export function useHostApps(): readonly HostApp[] | undefined {
  const live = useLive();
  const cloud = useHub().cloud === true;
  const served = useServes("host_app_get") && !cloud;
  const apps = useToolQuery("host_app_get", noInput, { enabled: live && served }).data?.apps;
  const refetch = useRefetch();
  // Neither what the person does on the host's own page (an install, an uninstall) nor another admin's change sends this
  // app an event: it is read each time it shows (queries.ts) and as the window is back in front.
  const leaving = apps?.some((a) => a.state === "disconnecting") === true;
  useEffect(() => {
    if (!live || !served) return;
    const again = () => refetch(["host_app_get"]);
    window.addEventListener("focus", again);
    const timer = leaving ? setInterval(again, DISCONNECT_MS) : undefined;
    return () => {
      window.removeEventListener("focus", again);
      clearInterval(timer);
    };
  }, [live, served, leaving, refetch]);
  return served ? apps : undefined;
}

const cafe = { host: "gitcafe" } as const;
const origin = { host: "origin" } as const;

/** The hosts the workspace is connected to, by name, and the repos its app reaches on each, for New bot and Add a repo. */
export function useHostRepos(): { readonly names: readonly string[]; readonly repos: readonly HostAppReposOutput[] } {
  const apps = useHostApps();
  const on = (host: HostApp["host"]) => apps?.some((a) => a.host === host && a.state === "connected") === true;
  // A query that is off keeps what it read: a host disconnected since lists nothing.
  const [cafeOn, originOn] = [on("gitcafe"), on("origin")];
  const cafeRepos = useToolQuery("host_app_repos", cafe, { enabled: cafeOn }).data;
  const originRepos = useToolQuery("host_app_repos", origin, { enabled: originOn }).data;
  const onCafe = cafeOn ? cafeRepos : undefined;
  const onOrigin = originOn ? originRepos : undefined;
  return useMemo(
    () => ({
      names: (apps ?? []).filter((a) => a.state === "connected").map((a) => a.name),
      repos: [onCafe, onOrigin].filter((r) => r !== undefined),
    }),
    [apps, onCafe, onOrigin],
  );
}
