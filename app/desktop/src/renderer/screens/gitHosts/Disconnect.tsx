// Asks before the workspace gives up its app on GitCafe or Origin: first what stops (the bots with repos there and their
// open pull requests), then the hub's disconnect, which cuts access at once.
import { useState } from "react";
import type { HostApp, HostAppDisconnectOutput, HostAppHost } from "../../../shared/contracts";
import { useNoOwnMachine, useToolQueries } from "../../src/data/react";
import { Button, Dialog, Text } from "../../ui";
import { Problem } from "../settings/claudeParts";
import { errorText, useHubCall, useRefetch } from "../settings/hub";
import { useProjects } from "../settings/parts";
import { HOST_CALL_MS } from "./HostGuide";
import { affectedBots, hostName, stopsLine, waitingPrs, withNext } from "./model";
import { HOST_READS } from "./useHostApps";
import g from "../github/github.module.css";

/** How a disconnect ended: the hub's words, and where to look when it couldn't read whether the app is gone. */
export interface Ended {
  readonly said: string;
  readonly uninstallUrl: string | undefined;
}
/** What the hub answered of a disconnect that isn't done: its line of what is left (`line`), and with it why, if a call failed. */
export interface Left {
  readonly said: string;
  readonly line: string | undefined;
}
export const leftOf = (out: HostAppDisconnectOutput): Left => ({ said: out.said, line: out.app?.disconnect?.said });

export function Disconnect(props: { host: HostAppHost; app: HostApp; onClose: () => void; onEnded: (ended: Ended) => void; onLeft: (left: Left) => void }) {
  const { host } = props;
  const name = hostName(host);
  const hubCall = useHubCall();
  const refetch = useRefetch();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const ours = useNoOwnMachine();
  const bots = affectedBots(host, useProjects() ?? []);
  const prs = useToolQueries(
    "pr_list",
    bots.map(({ machineId, projectId }) => ({ projectRef: { machineId, projectId } })),
  );
  const setup = props.app.state === "setup";
  const go = () => {
    setBusy(true);
    setProblem(null);
    hubCall("host_app_disconnect", { host }, { timeoutMs: HOST_CALL_MS }).then(
      (out) => {
        if (out.done) props.onEnded({ said: out.said, uninstallUrl: out.uninstallUrl });
        else props.onLeft(leftOf(out));
        refetch(HOST_READS);
        props.onClose();
      },
      (e: unknown) => {
        setBusy(false);
        setProblem(withNext(host, errorText(e), ours));
      },
    );
  };
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && !busy && props.onClose()}
      title={setup ? `Forget the ${name} app?` : `Disconnect ${name}?`}
      description={
        setup
          ? `The workspace forgets the app's ids and its key. The app itself stays on ${name} until you delete it there.`
          : bots.length === 0
            ? `No bot works on a repo there. The workspace gives up its access to ${name}.`
            : `These bots stop working on their repos there at once. Open pull requests stay on ${name}, and fleetd no longer reviews or merges them.`
      }
      footer={
        <>
          <Button onClick={props.onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="danger" disabled={busy} onClick={go}>
            {setup ? (busy ? "Forgetting…" : "Forget") : busy ? "Disconnecting…" : "Disconnect"}
          </Button>
        </>
      }
    >
      {bots.length === 0 ? null : (
        <ul className={g.list} aria-label="What stops">
          {bots.map((bot, i) => {
            const read = prs[i]?.data;
            return (
              <li key={`${bot.machineId}/${bot.projectId}`}>
                <Text as="p" size="sm" strong>
                  {bot.title}
                </Text>
                <Text as="p" size="sm" tone="quiet">
                  {stopsLine(bot, read === undefined ? undefined : waitingPrs(host, read.prs))}
                </Text>
              </li>
            );
          })}
        </ul>
      )}
      <Problem text={problem} />
    </Dialog>
  );
}
