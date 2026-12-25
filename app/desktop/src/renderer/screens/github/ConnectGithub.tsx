// Connect GitHub where a bot asks for it: on its card in the chat and in Needs you. It is the same trip as Settings'
// (AdminGithub.tsx), from here and back to here; what was asked waits on the workspace, which wakes the bot once GitHub
// reaches the repo. Someone who may not connect it sees who can, and no button.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { CallError } from "../../src/data/queries";
import { useDataLayer, useHub, useToolQuery } from "../../src/data/react";
import { onWeb } from "../../src/web";
import { Button, Text } from "../../ui";
import { useHubRole } from "../admin/role";
import { adminNames, adminWho } from "../sessions/pickScreen";
import { errorText, useHubCall, useRefetch } from "../settings/hub";
import { useHubState } from "../shell/hubFeed";
import { appName, goToGithub, installUrl } from "./words";

const noInput = {};

/** How a try ended short: approval is somebody else's to give, so it isn't said as a failure. */
interface Ending {
  readonly text: string;
  readonly quiet?: true;
}

/** `className`: the row the button stands in, `children` after it (Dismiss). */
export function ConnectGithub({ repo, disabled, className, children }: { repo: string | undefined; disabled: boolean; className: string | undefined; children: ReactNode }) {
  const { hub } = useDataLayer();
  const { label, cloud } = useHub();
  const state = useHubState();
  const hubCall = useHubCall();
  const refetch = useRefetch();
  const role = useHubRole();
  const member = !role.administers && !role.pending && !role.offline;
  const read = useToolQuery("github_app_get", noInput, { enabled: role.administers });
  const people = useToolQuery("people_list", noInput, { enabled: member });
  const [busy, setBusy] = useState(false);
  const [ending, setEnding] = useState<Ending | null>(null);
  // GitHub's install page is open in the browser: back from it, the workspace reads what it reaches now.
  const away = useRef(false);
  useEffect(() => {
    const back = () => {
      if (!away.current) return;
      void hubCall("github_app_test", {}, { timeoutMs: 60_000 })
        .catch(() => undefined)
        .then(() => refetch(["github_app_get"]));
    };
    // GitHub left with the browser's Back: this page is as it was, its button too.
    const shown = () => setBusy(false);
    window.addEventListener("focus", back);
    window.addEventListener("pageshow", shown);
    return () => {
      window.removeEventListener("focus", back);
      window.removeEventListener("pageshow", shown);
    };
  }, [hubCall, refetch]);

  const app = read.data?.app;
  const signedIn = read.data?.me !== undefined && read.data.me.lapsed !== true;
  const connected = (app?.installations ?? []).length > 0 && (cloud === true || signedIn);

  /** The trip, as this workspace makes it: how it ended short, null when nothing is to be said, or this tab is on its way to GitHub. */
  const trip = async (): Promise<Ending | "leaving" | null> => {
    if (cloud !== true) {
      if (connected && app !== undefined) {
        const out = await window.fleetd.openExternal(installUrl(app));
        away.current = out.ok;
        return out.ok ? null : { text: out.message };
      }
      const out = await window.fleetd.github.createApp(hub, { name: appName(label, state.phase === "unpaired" ? "" : state.hub) });
      if (out.ok || out.error.code === "cancelled") return null;
      return { text: out.error.message, ...(out.error.code === "approval" ? { quiet: true } : {}) };
    }
    if (onWeb()) {
      const out = await goToGithub(hub);
      if (out.ok) return "leaving";
      return out.connected === true ? null : { text: errorText(new CallError(out.failure)) };
    }
    if (!signedIn) {
      const out = await window.fleetd.github.connect(hub);
      if (!out.ok) return out.error.code === "cancelled" ? null : { text: errorText(new CallError(out.error)) };
    }
    const out = await window.fleetd.cloud.installGithub(hub);
    away.current = out.ok;
    return out.ok ? null : { text: errorText(new CallError(out.failure)) };
  };
  const connect = () => {
    setBusy(true);
    setEnding(null);
    void trip()
      .catch((e: unknown): Ending => ({ text: errorText(e) }))
      .then((end) => {
        if (end === "leaving") return;
        setEnding(end);
        setBusy(false);
        refetch(["github_app_get"]);
      });
  };

  const said = member
    ? `Ask ${adminWho(adminNames(people.data?.people ?? []))} to connect GitHub${repo === undefined ? "" : ` for ${repo}`}.`
    : connected && repo !== undefined
      ? `GitHub is connected, but not for ${repo}.`
      : null;
  // Until it is known who this is, and what GitHub reaches, no control shows that could change under a press.
  const known = role.administers && (read.data !== undefined || read.isError);
  return (
    <>
      {said === null || (member && people.isPending) ? null : <Text size="sm" tone="quiet">{said}</Text>}
      <div className={className}>
        {known ? (
          <Button variant="primary" disabled={disabled || busy} onClick={connect}>
            {busy ? (onWeb() ? "Opening GitHub…" : "Waiting for GitHub…") : connected ? "Choose repositories" : "Connect GitHub"}
          </Button>
        ) : null}
        {busy && !onWeb() ? (
          <Button variant="quiet" onClick={() => void window.fleetd.github.cancel()}>
            Cancel
          </Button>
        ) : (
          children
        )}
      </div>
      {ending === null ? null : (
        <div role={ending.quiet === true ? "status" : "alert"}>
          <Text size="sm" tone={ending.quiet === true ? "quiet" : "danger"}>{ending.text}</Text>
        </div>
      )}
    </>
  );
}
