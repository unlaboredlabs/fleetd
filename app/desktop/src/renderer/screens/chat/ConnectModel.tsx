// Connect, beside "Connect a model to start" (Status's `blockedFix` "connect_model"). For whoever sets up a workspace
// that starts on Get started, it opens there, on its model step (a "Later" on that step undone), which goes home by
// itself once a model is in, and the held message goes in then. For anyone else it opens Settings › AI, where models connect.
import type { BlockedFix } from "../../../shared/contracts";
import { useHub } from "../../src/data/react";
import { Button } from "../../ui";
import { useSettledAdministers } from "../admin/role";
import { navigate } from "../shell/navigation";
import { startScreen, startsHere, writeKept } from "../start/kept";

/** The blocked fix that Connect answers. */
export const CONNECT_MODEL_FIX: BlockedFix = "connect_model";

/** `className`: a plain button in that style (the held reply's line); else the app's Button, a link or `primary`. */
export function ConnectModel({ primary, className }: { primary?: boolean; className?: string | undefined }) {
  const hub = useHub();
  const admin = useSettledAdministers();
  const open = () => {
    if (!admin || !startsHere(hub)) return navigate({ id: "settings", tab: "ai" });
    writeKept(hub.id, { modelLater: null });
    navigate(startScreen(hub.id));
  };
  return className === undefined ? (
    <Button variant={primary === true ? "primary" : "link"} size={primary === true ? "md" : "sm"} onClick={open}>
      Connect
    </Button>
  ) : (
    <button type="button" className={className} onClick={open}>
      Connect
    </button>
  );
}
