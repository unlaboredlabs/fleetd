// Settings › Hub › Providers › Anthropic (teams step 8, D200; the setup guide's Claude step holds it too): the hub's API
// configuration (its Claude API key, sealed in main to every machine and never shown back, and its endpoint, Anthropic's
// own prefilled; one on the tailnet says beside it when Tailscale isn't connected, with Connect),
// with Test, and a line under it on what leads and automations run on (the key, else the hub owner's own
// subscription); whether members may run their work on it (on by default). Each person's account, with any usage
// pause on it, is on their People row; their own choice and subscription are theirs, in Settings › Accounts ›
// Claude.
import { useState, type ReactNode } from "react";
import type { ClaudeAccountsGetOutput, ClaudeHubApi, Person, UsageStatus } from "../../../shared/contracts";
import { lacksTool } from "../../src/data/errors";
import { CallError } from "../../src/data/queries";
import { useHub, useToolQuery } from "../../src/data/react";
import { useNow } from "../live";
import { HubText } from "../projects/HubText";
import { Button, Field, Input, SecretInput, Text } from "../../ui";
import { endpointShown, endpointToSave } from "../../../shared/claudeEndpoint";
import { TailnetHint, useTailnet } from "../settings/Tailscale";
import { accountPauses, CONSOLE_KEYS, KEY_PLACEHOLDER, runsOnLine, sealedLine, type Pause } from "../settings/claudeModel";
import { ConfirmRemove, Problem, TestButton, TestResult, useMachines, useSave, useTest, type Tried } from "../settings/claudeParts";
import { errorText, useHubCall, useLive, useRefetch } from "../settings/hub";
import { GroupNote, SettingsRow, SettingsSection, SwitchRow } from "../settings/parts";
import { toHash } from "../shell/routes";
import { PauseNotice } from "./PauseNotice";
import { usePeople } from "./usePeople";
import s from "../settings/settings.module.css";

const noInput = {};

export function ClaudeAdmin({ me }: { me: Person | undefined }) {
  const live = useLive();
  const read = useToolQuery("claude_accounts_get", noInput, { enabled: live });
  const usage = useToolQuery("usage_status", noInput, { enabled: live });
  return (
    <SettingsSection reveal="admin.claude">
      {!live ? (
        <GroupNote>Connect to a workspace to see and change this.</GroupNote>
      ) : read.error instanceof CallError && lacksTool(read.error.error) ? (
        <GroupNote>Every agent here uses the Claude login of the machine it runs on. Update fleetd on the workspace to give it an API key.</GroupNote>
      ) : read.isLoadingError ? (
        <GroupNote tone="danger">{`Couldn't read the workspace's Claude accounts: ${errorText(read.error)}`}</GroupNote>
      ) : read.data === undefined ? (
        <GroupNote>Loading…</GroupNote>
      ) : (
        <Accounts data={read.data} usage={usage.data?.machines ?? []} me={me} />
      )}
    </SettingsSection>
  );
}

function Accounts({ data, usage, me }: { data: ClaudeAccountsGetOutput; usage: ReadonlyArray<UsageStatus>; me: Person | undefined }) {
  const nowMs = useNow(true, 60_000);
  const people = (data.people ?? []).map((p) => p.person);
  const hubPauses = accountPauses({ kind: "hub" }, usage, nowMs);
  return (
    <>
      <HubKey api={data.hubApi} pauses={hubPauses}>
        <Owner data={data} usage={usage} me={me} nowMs={nowMs} runsOn={runsOnLine(data.leadsRunOn, people, me?.personId)} />
      </HubKey>
      <Members on={data.settings.membersUseHubApi} hubApi={data.hubApi !== undefined} />
    </>
  );
}

function HubKey({ api, pauses, children }: { api: ClaudeHubApi | undefined; pauses: ReadonlyArray<Pause>; children: ReactNode }) {
  const team = useHub().cloud === true;
  const machines = useMachines();
  const save = useSave();
  const test = useTest();
  const hubCall = useHubCall();
  const [editing, setEditing] = useState(false);
  const [key, setKey] = useState("");
  const [endpoint, setEndpoint] = useState(endpointShown(api?.endpoint));
  const tailnet = useTailnet();
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [tried, setTried] = useState<Tried>();
  const [removing, setRemoving] = useState(false);
  const nowMs = useNow(true, 60_000);
  // Anthropic's own, as prefilled, is kept as none.
  const typedEndpoint = endpointToSave(endpoint);
  const changed = key.trim() !== "" || typedEndpoint !== api?.endpoint;
  const submit = () => {
    setBusy(true);
    setProblem(null);
    void save({
      account: "hub_api",
      ...(key.trim() === "" ? {} : { key }),
      ...(typedEndpoint === undefined ? {} : { endpoint: typedEndpoint }),
      boxes: machines.boxes,
    }).then((out) => {
      setBusy(false);
      if (!out.ok) {
        setProblem(out.problem);
        return;
      }
      setKey("");
      setEditing(false);
      // A save the hub took forgets the last Test of what it replaced: so does the screen, unless it tried the new one.
      setTried(out.tried ?? undefined);
    });
  };
  const runTest = () => {
    setTesting(true);
    void test("hub_api").then((t) => {
      setTesting(false);
      setTried(t);
    });
  };
  const open = editing || api === undefined;
  return (
    <SettingsRow
      title={"Workspace API key"}
      hint="Get one from the Claude Console. fleetd never shows it again, but running agents can use it, so make a key just for fleetd."
      line={api === undefined ? null : `${sealedLine(api.sealedOn)}${api.endpoint === undefined ? "" : ` Through ${api.endpoint}.`}`}
      control={
        api === undefined ? undefined : (
          <>
            <TestButton testing={testing} onTest={runTest} />
            {editing ? null : (
              <Button size="sm" variant="ghost" onClick={() => (setEndpoint(endpointShown(api.endpoint)), setEditing(true))}>
                Change
              </Button>
            )}
            <Button size="sm" variant="ghost" onClick={() => setRemoving(true)}>
              Remove
            </Button>
          </>
        )
      }
    >
      {api === undefined ? null : (
        <>
          <TestResult tried={tried ?? (api.lastTest === undefined ? undefined : { test: api.lastTest })} nowMs={nowMs} />
          {open || api.endpoint === undefined ? null : <TailnetHint endpoint={api.endpoint} tailnet={tailnet} />}
          {pauses.map((p) => (
            <PauseNotice key={p.machineId} machineId={p.machineId} line={p.line} />
          ))}
        </>
      )}
      {open ? (
        <>
          <div className={s.inline}>
            <Button size="sm" variant="ghost" onClick={() => void window.fleetd.openExternal(CONSOLE_KEYS)}>
              Claude Console › API keys
            </Button>
          </div>
          <Field label="Endpoint">
            <Input mono aria-label="Endpoint" value={endpoint} disabled={busy} autoComplete="off" spellCheck={false} onChange={(e) => setEndpoint(e.target.value)} />
          </Field>
          <TailnetHint endpoint={endpoint} tailnet={tailnet} />
          <Field label="API key" description={api === undefined ? undefined : "Leave it empty to keep the saved key."}>
            <SecretInput mono aria-label="API key" value={key} disabled={busy} placeholder={KEY_PLACEHOLDER} onChange={(e) => setKey(e.target.value)} />
          </Field>
          <div className={s.inline}>
            <Button variant="primary" disabled={busy || (api === undefined ? key.trim() === "" : !changed)} onClick={submit}>
              {busy ? "Saving…" : "Save and test"}
            </Button>
            {editing ? (
              <Button variant="ghost" disabled={busy} onClick={() => (setEditing(false), setKey(""), setProblem(null))}>
                Cancel
              </Button>
            ) : null}
            {busy || (api === undefined ? key.trim() !== "" : changed) ? null : (
              <Text size="sm" tone="quiet">
                {api === undefined ? "Paste a key to save it." : "Type a new key or endpoint to save it."}
              </Text>
            )}
          </div>
        </>
      ) : null}
      {children}
      <Problem text={problem} />
      {removing ? (
        <ConfirmRemove
          title={"Remove the workspace's API key?"}
          description={
            team
              ? "Leads and automations run on the workspace owner's subscription from their next start; members who used the key connect their own subscription."
              : "Every machine deletes it. From their next start, leads and automations use the workspace owner's subscription, or else the Claude login of the machine they run on; members who used the key connect their own subscription."
          }
          action="Remove"
          onRemove={() => hubCall("claude_hub_api_remove", {})}
          onClose={() => setRemoving(false)}
        />
      ) : null}
    </SettingsRow>
  );
}

function Members({ on, hubApi }: { on: boolean; hubApi: boolean }) {
  const hubCall = useHubCall();
  const refetch = useRefetch();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const flip = (next: boolean) => {
    setBusy(true);
    setProblem(null);
    hubCall("claude_settings_set", { membersUseHubApi: next }).then(
      () => {
        setBusy(false);
        // The switch is every provider's: Google's and OpenAI's rows read it too.
        refetch(["claude_accounts_get", "model_accounts_get", "setup_list"]);
      },
      (e: unknown) => {
        setBusy(false);
        setProblem(errorText(e));
      },
    );
  };
  return (
    <>
      <SwitchRow
        reveal="admin.claude.members"
        title={"Members may use the workspace's API key"}
        hint="When this is off, each member connects their own Claude subscription before they start work. Owners and admins can always use the key."
        line={hubApi ? null : "Takes effect once the workspace has a key."}
        checked={on}
        disabled={busy}
        onCheckedChange={flip}
      />
      {problem === null ? null : (
        <GroupNote tone="danger">
          <span role="alert">
            <HubText>{problem}</HubText>
          </span>
        </GroupNote>
      )}
    </>
  );
}

/**
 * Under the key, one quiet line: what leads and automations run on, the key, else the hub owner's own subscription.
 * Without a key, that subscription and its state follow; only the owner connects it, from Settings. A hub that has
 * nothing for them to run on says why instead.
 */
function Owner({ data, usage, me, nowMs, runsOn }: { data: ClaudeAccountsGetOutput; usage: ReadonlyArray<UsageStatus>; me: Person | undefined; nowMs: number; runsOn: string }) {
  const list = usePeople();
  const owner = list.data?.people.find((p) => p.role === "owner" && p.removedAt === undefined);
  const whose = owner === undefined ? "the workspace owner's" : me?.personId === owner.personId ? "your" : `${owner.name}'s`;
  const lead = (
    <Text size="sm" tone="quiet" data-leads-run-on="">
      {`Leads and automations run on ${data.hubApi === undefined ? `the workspace's key, once it has one` : "this key"}, else ${whose} subscription.`}
    </Text>
  );
  const refused =
    data.leadsRunOn.kind === "refused" ? (
      <Text size="sm" tone="warning">
        <HubText>{runsOn}</HubText>
      </Text>
    ) : null;
  if (owner === undefined || data.hubApi !== undefined)
    return (
      <>
        {lead}
        {refused}
      </>
    );
  const theirs = (data.people ?? []).find((p) => p.person.personId === owner.personId);
  const sub = theirs?.subscription;
  const you = me?.personId === owner.personId;
  const line = `The workspace owner's subscription (${you ? "yours" : `${owner.name}'s`}) ${sub === undefined ? "isn't connected." : `is connected. ${sealedLine(sub.sealedOn)}`}`;
  // Their pause is on their row below; said here too only while leads run on it.
  const leadsOnIt = data.leadsRunOn.kind === "account" && data.leadsRunOn.account.kind === "person" && data.leadsRunOn.account.personId === owner.personId;
  const pauses = theirs === undefined || !leadsOnIt ? [] : accountPauses({ kind: "person", personId: owner.personId }, usage, nowMs);
  return (
    <div className={s.stack}>
      {lead}
      {refused}
      <Text size="sm" tone="quiet">
        {line}
      </Text>
      {sub?.lastTest === undefined ? null : <TestResult tried={{ test: sub.lastTest }} nowMs={nowMs} />}
      {pauses.map((p) => (
        <PauseNotice key={p.machineId} machineId={p.machineId} line={p.line} />
      ))}
      {you ? (
        <span>
          <Button size="sm" onClick={() => (window.location.hash = toHash({ id: "settings", tab: "accounts" }))}>
            {sub === undefined ? "Connect yours in Settings" : "Open Accounts › Claude"}
          </Button>
        </span>
      ) : sub === undefined ? (
        <Text size="xs" tone="quiet">{`${owner.name} connects it in their own Settings › Accounts › Claude.`}</Text>
      ) : null}
    </div>
  );
}

