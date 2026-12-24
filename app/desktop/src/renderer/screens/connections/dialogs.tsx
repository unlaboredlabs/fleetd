// Connections' confirmations and its one small form: another account of a named service, and leaving a connection.
import { useState } from "react";
import type { McpServer, TailnetState } from "../../../shared/contracts";
import { useNoOwnMachine } from "../../src/data/react";
import { Button, Dialog, Field, Input } from "../../ui";
import { errorText, useHubCall, useRefetch } from "../settings/hub";
import { nameFor, namedInput, type Named } from "../settings/namedServers";
import type { Tailnet } from "../settings/Tailscale";
import { serverNameProblem } from "./model";
import { Problem } from "./SignIn";
import { requestOf } from "./signInModel";
import { useSave } from "./work";

const noInput = {};

/** Another account of a named service: its name (the first free one, or the person's), saved, then signed in. */
export function AnotherAccount({ entry, taken, onClose, onSaved }: { entry: Named; taken: ReadonlyArray<string>; onClose: () => void; onSaved: (server: McpServer) => void }) {
  const save = useSave();
  const [name, setName] = useState(() => nameFor(entry, taken));
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const add = () => {
    const wrong = serverNameProblem(name.trim(), taken);
    if (wrong !== null) return setProblem(wrong);
    setBusy(true);
    setProblem(null);
    save(requestOf(namedInput(entry, { kind: "global" }, taken, name.trim()))).then(onSaved, (e: unknown) => {
      setBusy(false);
      setProblem(errorText(e));
    });
  };
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && !busy && onClose()}
      title={`Add another ${entry.label} account`}
      description={`It signs in on its own: on ${entry.label}'s page, pick the other account. Agents tell the two apart by name.`}
      footer={
        <>
          <Button onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" disabled={busy} onClick={add}>
            {busy ? "Connecting…" : "Connect"}
          </Button>
        </>
      }
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          add();
        }}
      >
        <Field label="Name" error={problem ?? undefined}>
          <Input mono aria-label="Name" value={name} autoFocus onChange={(e) => setName(e.target.value)} />
        </Field>
      </form>
    </Dialog>
  );
}

export function Disconnect({ server, label, onClose }: { server: McpServer; label: string; onClose: () => void }) {
  const call = useHubCall();
  const refetch = useRefetch();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const team = server.scope.kind === "global";
  const ours = useNoOwnMachine();
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && !busy && onClose()}
      title={`Disconnect ${label}?`}
      description={team ? `Every bot's agents lose it now, and its sign-in and keys are removed${ours ? "" : " from every machine"}.` : `This bot's agents lose it now, and its keys are removed${ours ? "" : " from the machine"}.`}
      footer={
        <>
          <Button onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button
            variant="danger"
            disabled={busy}
            onClick={() => {
              setBusy(true);
              setProblem(null);
              call("mcp_server_remove", { scope: server.scope, name: server.name }).then(
                () => {
                  refetch(["mcp_servers_get", "setup_list"]);
                  onClose();
                },
                (e: unknown) => {
                  setBusy(false);
                  setProblem(errorText(e));
                },
              );
            }}
          >
            {busy ? "Disconnecting…" : "Disconnect"}
          </Button>
        </>
      }
    >
      <Problem text={problem} />
    </Dialog>
  );
}

export function TailscaleOff({ state, tailnet, onClose }: { state: TailnetState; tailnet: Tailnet; onClose: () => void }) {
  const call = useHubCall();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && !busy && onClose()}
      title={state.status === "connected" ? "Disconnect Tailscale?" : "Stop connecting Tailscale?"}
      description="Agents lose your Tailscale network at once, and so do the custom MCP servers on it."
      footer={
        <>
          <Button onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button
            variant="danger"
            disabled={busy}
            onClick={() => {
              setBusy(true);
              call("tailnet_disconnect", noInput).then(
                () => {
                  void tailnet.reread();
                  onClose();
                },
                (e: unknown) => {
                  setBusy(false);
                  setProblem(errorText(e));
                },
              );
            }}
          >
            {busy ? "Disconnecting…" : "Disconnect"}
          </Button>
        </>
      }
    >
      <Problem text={problem} />
    </Dialog>
  );
}

