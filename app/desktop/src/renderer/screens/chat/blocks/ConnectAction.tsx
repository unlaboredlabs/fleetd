// The row that connects the service a bot asks for: a chunk of its own (Ask.tsx loads it on use), since few chats have
// one open and the first chat's load is on a budget.
import type { ReactNode } from "react";
import { type ConnectAsk, CONNECTS } from "../../../../shared/contracts/connect";
import { ConnectionsSheet } from "../../connections/sheet";
import { connectService } from "../../connections/state";
import { ConnectGithub } from "../../github/ConnectGithub";
import { Button, preloadOnReach } from "../../../ui";

/**
 * GitHub's own trip, or Connections opened at the service, with `children` (Dismiss) after it in the row `className`.
 * The hub tells the bot once it is connected.
 */
export function ConnectAction({ ask, disabled, className, children }: { ask: ConnectAsk; disabled: boolean; className: string | undefined; children: ReactNode }) {
  const service = ask.connect;
  if (service === "github") return <ConnectGithub repo={ask.repo} disabled={disabled} className={className}>{children}</ConnectGithub>;
  return (
    <div className={className}>
      <Button variant="primary" disabled={disabled} onClick={() => connectService(service)} {...preloadOnReach(ConnectionsSheet)}>
        Connect {CONNECTS[service].label}
      </Button>
      {children}
    </div>
  );
}
