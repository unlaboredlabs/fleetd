// The controls a setup step holds, by the step's id: what agents think with (the companies' rows) and the hub's GitHub
// App, the very ones on their own pages in Settings (AI, Workspace › GitHub), so a step is done right there and there is
// no second form of it.
import type { ReactNode } from "react";
import { CompanyList } from "../settings/Ai";
import { SettingsSection } from "../settings/parts";
import { AdminGithub } from "../github/AdminGithub";

export function stepControls(id: string): ReactNode {
  if (id === "claude")
    return (
      <SettingsSection reveal="ai">
        <CompanyList />
      </SettingsSection>
    );
  if (id === "github") return <AdminGithub />;
  return undefined;
}
