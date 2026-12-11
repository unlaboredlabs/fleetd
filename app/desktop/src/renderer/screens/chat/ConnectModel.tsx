// Connect, beside "Connect a model to start" (Status's `blockedFix` "connect_model"): while Get started still has steps
// for whoever sets the workspace up, it opens there, on its model step, which goes home by itself once a model is in
// (and the held message goes in then); otherwise Settings › AI, where models connect. Get started's count comes as its
// own chunk (startLeft.tsx): until then the button opens Settings › AI, the same button in the same place.
import { Suspense } from "react";
import type { BlockedFix } from "../../../shared/contracts";
import { Button, type ButtonSize, type ButtonVariant } from "../../ui";
import { useHub } from "../../src/data/react";
import { useSettledAdministers } from "../admin/role";
import { navigate } from "../shell/navigation";
import { startScreen, startsHere } from "../start/kept";
import { StartLeft } from "../start/startLeft";

/** The blocked fix that Connect answers. */
export const CONNECT_MODEL_FIX: BlockedFix = "connect_model";

/** Whether Connect opens Get started: for an owner or admin of a workspace that starts there, with steps left. */
export const connectsOnStart = (admin: boolean, starts: boolean, left: number | null): boolean => admin && starts && left !== null && left > 0;

/** `className`: a plain button in that style (the held reply's line), else the app's Button. */
export function ConnectModel({ variant = "link", size, className }: { variant?: ButtonVariant; size?: ButtonSize; className?: string | undefined }) {
  const hub = useHub();
  const admin = useSettledAdministers();
  const button = (left: number | null) => {
    const open = () => navigate(connectsOnStart(admin, startsHere(hub), left) ? startScreen(hub.id) : { id: "settings", tab: "ai" });
    return className === undefined ? (
      <Button variant={variant} {...(size === undefined ? {} : { size })} onClick={open}>
        Connect
      </Button>
    ) : (
      <button type="button" className={className} onClick={open}>
        Connect
      </button>
    );
  };
  return (
    <Suspense fallback={button(null)}>
      <StartLeft>{button}</StartLeft>
    </Suspense>
  );
}
