import { lazy, Suspense, useState } from "react";
import type { BlockedFix } from "../../../shared/contracts";
import { Button, Dialog } from "../../ui";
import { useSettledAdministers } from "../admin/role";
import { navigate } from "../shell/navigation";

const CompanyList = lazy(() => import("../settings/Ai").then(({ CompanyList }) => ({ default: CompanyList })));

/** The blocked fix that Connect answers. */
export const CONNECT_MODEL_FIX: BlockedFix = "connect_model";

/** `className`: a plain button in that style (the held reply's line); else the app's Button, a link or `primary`. */
export function ConnectModel({ primary, className }: { primary?: boolean; className?: string | undefined }) {
  const admin = useSettledAdministers();
  const [open, setOpen] = useState(false);
  const trigger = className === undefined ? (
    <Button variant={primary === true ? "primary" : "link"} size={primary === true ? "md" : "sm"}>
      Connect
    </Button>
  ) : (
    <button type="button" className={className}>
      Connect
    </button>
  );
  return (
    <Dialog open={open} onOpenChange={setOpen} trigger={trigger} title="Connect a model" description={admin ? undefined : "Sign in with your plan or ask a workspace owner or admin to add an API key."}>
      <Suspense fallback={null}>
        <CompanyList onLeave={() => setOpen(false)} />
      </Suspense>
    </Dialog>
  );
}

/** The one way out of a stopped bot, wherever it says it stopped. */
export const OpenModels = () => (
  <Button variant="secondary" size="sm" onClick={() => navigate({ id: "settings", tab: "ai" })}>
    Open AI &amp; models
  </Button>
);
