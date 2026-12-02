// The controls a setup step holds, by the step's id: the hub's own accounts (its Claude API key and endpoint, its
// GitHub App), the very ones on their own pages in Settings (Workspace › Providers › Anthropic, Workspace › GitHub), so a
// step is done right there and there is no second form of it.
import type { ReactNode } from "react";
import type { Person } from "../../../shared/contracts";
import { ClaudeAdmin } from "../admin/Claude";
import { AdminGithub } from "../github/AdminGithub";

export function stepControls(id: string, me: Person | undefined): ReactNode {
  if (id === "claude") return <ClaudeAdmin me={me} />;
  if (id === "github") return <AdminGithub />;
  return undefined;
}
