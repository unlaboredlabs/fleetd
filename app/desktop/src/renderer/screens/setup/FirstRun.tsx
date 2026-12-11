// `#/` on a hub with no projects yet. On a team of fleetd cloud, in the web app and in the desktop app alike, it is Get
// started's page (screens/start) for everyone, until its Skip for now; while the team can't run anything yet (no
// computer of its own, no plan or credits: start/runs.ts), whatever was skipped before, but for a Skip pressed since the
// page loaded. A team paired with a code in the desktop app, which no sign-in marked (no cloud calls of its own), opens
// on Where agents run (ConnectComputer) for its owner alone while it has nothing to run agents on; a machine still joins
// from Settings › Workspace › Machines, Add machine. Otherwise, for owners and admins while a required setup step is
// left, it is setup's welcome; once none is, and for everyone else, Get started (add a project). Its own chunk, with
// setup's.
import { useEffect, useState } from "react";
import { useHub, useToolQuery } from "../../src/data/react";
import { useHubRole, useServes } from "../admin/role";
import { GetStarted } from "../onboarding";
import { navigate, useRoute } from "../shell/navigation";
import { parseHash } from "../shell/routes";
import { hasStart, skipped, startScreen, startsHere, useKept } from "../start/kept";
import { useRunsNothing } from "../start/runs";
import { ConnectComputer, whereOpen } from "./ConnectComputer";
import { useFreshSetup, Welcome } from "./SetupScreen";

// Shell opens it from this chunk: one file with what opens a fresh workspace.
export { FirstOpen } from "../start/firstOpen";

const noInput = {};

export function FirstRun({ onAddProject }: { onAddProject: () => void }) {
  const role = useHubRole();
  // fleetd cloud has no setup steps: its admins go on to Where agents run or Get started.
  const served = useServes("setup_list");
  const steps = role.administers && served;
  useFreshSetup(steps);
  const setup = useToolQuery("setup_list", noInput, { enabled: steps });
  const hub = useHub();
  // The account's cloud teams have Get started instead, Skip for now included: a team paired with a code, its owner.
  // A self-hosted workspace's owners and admins too: the same three steps on its own machine, not setup's checklist,
  // whose steps wait in Settings › Workspace › Setup guide until they're needed.
  const started = hasStart(hub) || (startsHere(hub) && role.administers);
  const cloud = hub.cloud === true && !started && hub.invited !== true && role.me?.role === "owner";
  const idle = useRunsNothing();
  // Once shown, Where agents run stays until the person moves on, so what joins (a computer, or the hub's runner for
  // hosted sandboxes) is greeted there.
  const [shown, setConnecting] = useState(false);
  // ...a resync that mounts the home again included.
  const connecting = shown || (cloud && whereOpen(hub.id));
  // A Skip for now kept from before holds once the team can run something; one pressed since the page loaded, at once.
  const kept = useKept(hub.id).later === true;
  const later = kept && (idle === false || skipped(hub.id));
  // Settings opened by its address (Stripe's way back to Billing, a link) stays open: Get started is behind it.
  const route = useRoute();
  const settings = route.id === "settings";
  const starts = started && !settings;
  // Nothing until the team has said which, where it decides what opens.
  const asking = idle === undefined && ((starts && kept && !later) || (cloud && role.administers && !connecting));
  const start = starts && !later && !asking;
  useEffect(() => {
    if (!start) return;
    // Only from this workspace's own home: an answer that comes late never pulls the person back from another
    // workspace (or screen) they opened since. Checked again at each move (`route`), so a screen that only reaches
    // this home after the answer (a stale route sent home) still goes on to Get started.
    const now = parseHash(window.location.hash);
    if (now.id !== "home" || (now.at !== undefined && now.at !== hub.id)) return;
    navigate(startScreen(hub.id), { replace: true });
  }, [start, hub.id, route]);
  if (start || asking) return null;
  if (!connecting && cloud && role.administers && idle === true) setConnecting(true);
  if (connecting) return <ConnectComputer onAddProject={onAddProject} />;
  // Nothing until it's known which, so the welcome never replaces Get started under the admin's eyes.
  if (role.pending || (steps && setup.data === undefined && setup.error === null)) return null;
  if (steps && setup.data !== undefined && setup.data.requiredLeft > 0) return <Welcome steps={setup.data.steps} />;
  return <GetStarted onAddProject={onAddProject} />;
}
