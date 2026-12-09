// Settings › Hub › Providers › OpenAI: the workspace's OpenAI API key, as Google's row holds the Gemini key
// (GoogleSignIn.tsx): agents on OpenAI that run on the workspace's key take it (a lead, unrequested work, or a person
// who chose it), unless their bot has an OPENAI_API_KEY of its own; it is sealed to each machine and goes to no
// endpoint but OpenAI's or the one saved here. A person's own ChatGPT subscription is their own row, as Claude's is.
import { useState } from "react";
import type { OpenaiStatusOutput } from "../../../shared/contracts";
import { useDataLayer, useHub, useToolQuery } from "../../src/data/react";
import { CallError } from "../../src/data/queries";
import { Button, Field, Input, SecretInput } from "../../ui";
import { CLOUD_NOT_READY, ConfirmRemove, Problem, useMachines } from "./claudeParts";
import { sealedLine } from "./claudeModel";
import { errorText, useHubCall, useLive, useRefetch } from "./hub";
import { SettingsRow } from "./parts";
import s from "./settings.module.css";

/** How the workspace's OpenAI key is, in a few words ("API key", "API key in 2 bots"), or nothing: a person's own
 * ChatGPT subscription shows on their own row. */
export function openaiWords(status: OpenaiStatusOutput | undefined): string | undefined {
  if (status === undefined) return undefined;
  if (status.teamKey !== undefined) return "API key";
  const keys = status.keyIn.length;
  return keys === 0 ? undefined : `API key in ${keys === 1 ? "1 bot" : `${keys} bots`}`;
}

const noInput = {};
const OPENAI_KEYS = "https://platform.openai.com/api-keys";

/** openai_status: where the workspace's OpenAI key is held, and the bots with a key of their own. */
export const useOpenai = (): OpenaiStatusOutput | undefined => useToolQuery("openai_status", noInput, { enabled: useLive() }).data;

export function OpenaiKeyRow({ status }: { status: OpenaiStatusOutput | undefined }) {
  const { hub } = useDataLayer();
  const cloud = useHub().cloud === true;
  const machines = useMachines();
  const live = useLive();
  const hubCall = useHubCall();
  const refetch = useRefetch();
  const key = status?.teamKey;
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState("");
  const [endpoint, setEndpoint] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);
  const changed = value.trim() !== "" || (key !== undefined && endpoint.trim() !== (key.endpoint ?? ""));
  const submit = () => {
    if (cloud && machines.boxes.length === 0 && value.trim() !== "") return setProblem(CLOUD_NOT_READY);
    setBusy(true);
    setProblem(null);
    const request = { account: "openai" as const, ...(value.trim() === "" ? {} : { key: value }), ...(endpoint.trim() === "" ? {} : { endpoint: endpoint.trim() }), boxes: machines.boxes };
    void window.fleetd.secret
      .claudeAccount(hub, request)
      .then(
        (out) => (out.ok ? null : "problem" in out ? String(out.problem) : errorText(new CallError(out.error))),
        (e: unknown) => errorText(e),
      )
      .then((failed) => {
        setBusy(false);
        if (failed !== null) return setProblem(failed);
        setValue("");
        setEditing(false);
        refetch(["openai_status", "model_accounts_get"]);
      });
  };
  const tested = key?.lastTest;
  return (
    <SettingsRow
      title="OpenAI API key"
      hint="The workspace's key, from platform.openai.com: agents on OpenAI that run on the workspace's key use it unless their bot has a key of its own. It is sealed to each machine and never shown again; agents on OpenAI get it in their environment, masked in what they report, and it goes to no endpoint but OpenAI's or the one saved here."
      line={
        key === undefined
          ? null
          : `${sealedLine(key.sealedOn)}${key.endpoint === undefined ? "" : ` Through ${key.endpoint}.`}${tested === undefined || tested.ok ? "" : ` OpenAI refused it: ${tested.error ?? "no reason given"}.`}`
      }
      data={{ "data-row": "openai-key" }}
      control={
        editing ? undefined : key === undefined ? (
          <Button size="sm" disabled={!live} onClick={() => (setEndpoint(""), setEditing(true))}>
            Add key…
          </Button>
        ) : (
          <>
            <Button size="sm" variant="ghost" disabled={!live} onClick={() => (setEndpoint(key.endpoint ?? ""), setEditing(true))}>
              Change
            </Button>
            <Button size="sm" variant="ghost" disabled={!live} onClick={() => setRemoving(true)}>
              Remove
            </Button>
          </>
        )
      }
    >
      {editing ? (
        <>
          <div className={s.inline}>
            <Button size="sm" variant="ghost" onClick={() => void window.fleetd.openExternal(OPENAI_KEYS)}>
              OpenAI › API keys
            </Button>
          </div>
          <Field label="API key" description={key === undefined ? undefined : "Leave it empty to keep the saved key."}>
            <SecretInput mono aria-label="OpenAI API key" value={value} disabled={busy} onChange={(e) => setValue(e.target.value)} />
          </Field>
          <Field label="Endpoint">
            <Input mono aria-label="OpenAI endpoint" value={endpoint} disabled={busy} autoComplete="off" spellCheck={false} placeholder="OpenAI's own" onChange={(e) => setEndpoint(e.target.value)} />
          </Field>
          <div className={s.inline}>
            <Button variant="primary" disabled={busy || !live || (key === undefined ? value.trim() === "" : !changed)} onClick={submit}>
              {busy ? "Saving…" : "Save"}
            </Button>
            <Button variant="ghost" disabled={busy} onClick={() => (setEditing(false), setValue(""), setProblem(null))}>
              Cancel
            </Button>
          </div>
        </>
      ) : null}
      <Problem text={problem} />
      {removing ? (
        <ConfirmRemove
          title="Remove the workspace's OpenAI key?"
          description="Each machine forgets it. Agents on OpenAI run on their bot's own key, else their person's ChatGPT subscription, from their next start."
          action="Remove"
          onRemove={() => hubCall("openai_key_remove", {}).then(() => refetch(["openai_status", "model_accounts_get"]))}
          onClose={() => setRemoving(false)}
        />
      ) : null}
    </SettingsRow>
  );
}
