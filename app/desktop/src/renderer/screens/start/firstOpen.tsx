// The first time this app opens a self-hosted workspace that has a bot but no model connected (`fleetd init` made the
// bot; the app paired just now, no chat of it opened here before), it opens on Get started for whoever sets the
// workspace up, on its model step, not on a chat whose lead can't start yet; Get started goes home to the chat by
// itself once a model is in. Asked once per workspace in this app (kept.ts `opened`), never after Skip for now. The
// chat loads unseen meanwhile, and the role and Status (the query its pill reads too) are asked at once, side by side,
// so a first open with a model shows its chat about when it would have anyway.
import { useEffect } from "react";
import { useHub, useToolQuery } from "../../src/data/react";
import { useHubRole } from "../admin/role";
import { navigate } from "../shell/navigation";
import { startScreen, startsHere, writeKept } from "./kept";

/** Past this with no answer (a hub slow to say), the chat opens as it always does. */
const ASK_MS = 4_000;
const ALL = {} as const;

/** Decides, then `onDone`: Get started opened (`true`), or the chat goes on (`false`). Shows nothing. */
export function FirstOpen({ onDone }: { onDone: (start: boolean) => void }) {
  const role = useHubRole();
  const hub = useHub();
  const here = startsHere(hub);
  const may = !role.pending && role.administers && here;
  const status = useToolQuery("status_get", ALL, { enabled: here });
  // What Status says blocks its bots: no model connected is what Get started's model step fixes.
  const rows = status.data === undefined ? undefined : (status.data.rows ?? []);
  const noModel = rows?.some((r) => r.blockedFix === "connect_model");
  useEffect(() => {
    // Get started's chunk comes in meanwhile, so the page it may open draws without a further wait.
    if (here) void import("./StartScreen").catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    const late = setTimeout(() => onDone(false), ASK_MS);
    return () => clearTimeout(late);
  }, [onDone]);
  useEffect(() => {
    if (role.pending) return;
    if (!may || status.error !== null) return onDone(false);
    if (noModel === undefined) return;
    writeKept(hub.id, { opened: true });
    if (noModel) navigate(startScreen(hub.id), { replace: true });
    onDone(noModel);
  }, [role.pending, may, status.error, noModel, hub.id, onDone]);
  return null;
}
