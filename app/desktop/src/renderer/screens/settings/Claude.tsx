// Settings › Accounts › Claude: which Claude account the orders a person starts, and their own projects' leads, run on (teams step 8, D200).
// Their own subscription, connected here with the long-lived token `claude setup-token` prints (main seals it to
// every machine; the page never gets it back), or the hub's API key when an admin set one up and lets them use it.
// The hub's own key and who may use it are the Hub group's (admin/Claude.tsx), never here.
import { useState } from "react";
import type { ClaudeAccountsGetOutput, PersonClaude } from "../../../shared/contracts";
import { lacksTool } from "../../src/data/errors";
import { CallError } from "../../src/data/queries";
import { useHub, useToolQuery } from "../../src/data/react";
import { useNow } from "../live";
import { HubText } from "../projects/HubText";
import { Button, Field, InlineCode, SecretInput, Text } from "../../ui";
import { CONNECT, offersHubApi, runsOnLine, sealedLine, SETUP_TOKEN, TOKEN_PLACEHOLDER, waitsForKey } from "./claudeModel";
import { ConfirmRemove, Problem, RunsOn, TestResult, useMachines, useNoMachine, useSave, useTest, type Tried } from "./claudeParts";
import { useAdministers } from "../admin/role";
import { errorText, useHubCall, useLive, useRefetch } from "./hub";
import { RowMenu, SettingsRow } from "./parts";
import s from "./settings.module.css";

const noInput = {};

const HINT = "The Claude account the agents of your orders use, from their next start. Nobody else's work uses it.";

/** Claude, as one row of Your accounts: its state as a dot and one line, its actions behind its "…". */
export function ClaudeSettings() {
  const live = useLive();
  const read = useToolQuery("claude_accounts_get", noInput, { enabled: live });
  const note = (line: string, tone: "quiet" | "danger" = "quiet") => <SettingsRow reveal="claude" mark="off" title="Claude" hint={HINT} line={line} lineTone={tone} />;
  if (!live) return note("Not connected. Connect to a workspace to choose your Claude account.");
  if (read.error instanceof CallError && lacksTool(read.error.error)) return note("Every agent here uses the Claude login of the machine it runs on. Update fleetd on the workspace to choose your own account.");
  if (read.isLoadingError) return note(errorText(read.error), "danger");
  if (read.data === undefined) return note("Loading…");
  if (read.data.me === undefined) return note("This device isn't signed in as a person. Pair the app as yourself to choose an account.");
  return <Mine data={read.data} me={read.data.me} />;
}

/**
 * Runs on shows as on every provider's row (claudeModel's offersHubApi): when the person may use the workspace's API key,
 * or will once an admin saves one; one chosen before the admin turned it off stays shown, so they see why it no longer
 * runs.
 */
function Mine({ data, me }: { data: ClaudeAccountsGetOutput; me: PersonClaude }) {
  const machines = useMachines();
  const noMachine = useNoMachine();
  const team = useHub().cloud === true;
  const save = useSave();
  const test = useTest();
  const hubCall = useHubCall();
  const refetch = useRefetch();
  const admin = useAdministers();
  const [token, setToken] = useState("");
  const [connecting, setConnecting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [tried, setTried] = useState<Tried>();
  const [removing, setRemoving] = useState(false);
  const nowMs = useNow(true, 60_000);
  const sub = me.subscription;
  const refused = me.runsOn.kind === "refused" ? me.runsOn : null;
  // Nothing to run on: refused, or a machine's own login on a team with no machine.
  const none = refused !== null || (me.runsOn.kind === "machine_login" && noMachine);
  // Runs on shows only when there is a choice; without one, the hint says why the hub's key isn't offered.
  const keySaved = data.hubApi !== undefined;
  const offer = offersHubApi(me, keySaved, data.settings.membersUseHubApi, admin);
  // The workspace's key picked before one is saved: Runs on's notice says so, the line only that nothing runs.
  const fix = refused === null || waitsForKey(me, keySaved) ? "" : ` ${refused.fix}`;
  const connect = () => {
    setBusy(true);
    setProblem(null);
    void save({ account: "mine", token, boxes: machines.boxes }).then((out) => {
      setBusy(false);
      if (!out.ok) {
        setProblem(out.problem);
        return;
      }
      setToken("");
      setConnecting(false);
      if (out.tried !== null) setTried(out.tried);
    });
  };
  const runTest = () => {
    setTesting(true);
    void test("mine").then((t) => {
      setTesting(false);
      setTried(t);
    });
  };
  // At rest only a failed last test shows; a test just run says how it went either way.
  const lastFailed = sub?.lastTest !== undefined && !sub.lastTest.ok ? { test: sub.lastTest } : undefined;
  const form = (
    <div className={s.connectForm}>
      <ol className={s.steps}>
        <li>
          <Text size="sm">
            On any computer with Claude Code, run <InlineCode>{SETUP_TOKEN}</InlineCode> and sign in with the Claude account you want your work to use.
          </Text>
        </li>
        <li>
          <Text size="sm">Paste the token it prints below.</Text>
        </li>
      </ol>
      <Field label="Token">
        <SecretInput mono aria-label="Token" value={token} disabled={busy} placeholder={TOKEN_PLACEHOLDER} onChange={(e) => setToken(e.target.value)} />
      </Field>
      <div className={s.inline}>
        <Button variant="primary" disabled={busy || token.trim() === ""} onClick={connect}>
          {busy ? "Connecting…" : "Connect and test"}
        </Button>
        <Button variant="ghost" disabled={busy} onClick={() => (setConnecting(false), setToken(""), setProblem(null))}>
          Cancel
        </Button>
      </div>
    </div>
  );
  const hint = [HINT, !offer && data.hubApi !== undefined ? `Leads, and work no person started, still use the workspace's API key.` : null, sub === undefined ? null : sealedLine(sub.sealedOn)]
    .filter((x) => x !== null)
    .join(" ");
  return (
    <SettingsRow
      reveal="claude"
      mark={none ? "needs" : "ready"}
      markLabel={none ? CONNECT : "Claude: in use"}
      title="Claude"
      hint={hint}
      line={refused === null ? <HubText>{runsOnLine(me.runsOn, [me.person], me.person.personId, noMachine)}</HubText> : <HubText>{`${CONNECT}.${fix}`}</HubText>}
      lineTone={none ? "warning" : "quiet"}
      control={
        sub === undefined ? (
          connecting ? undefined : (
            <Button size="sm" onClick={() => setConnecting(true)}>
              Connect subscription
            </Button>
          )
        ) : (
          <RowMenu
            label="Claude"
            disabled={testing}
            items={[
              { label: testing ? "Testing…" : "Test", onSelect: runTest },
              { label: "Replace token", onSelect: () => setConnecting(true) },
              { label: "Disconnect", onSelect: () => setRemoving(true), danger: true },
            ]}
          />
        )
      }
    >
      {offer ? (
        <RunsOn
          title="Claude"
          me={me}
          keySaved={keySaved}
          keyAt="admin.claude"
          pick={(choice) => hubCall("claude_choice_set", { choice }).then(() => refetch(["claude_accounts_get", "setup_list"]))}
        />
      ) : null}
      <TestResult tried={tried ?? lastFailed} nowMs={nowMs} />
      {connecting ? form : null}
      <Problem text={problem} />
      {removing ? (
        <ConfirmRemove
          title="Disconnect your subscription?"
          description={
            team
              ? "Agents started after this use the workspace's API key if you're allowed to; otherwise you connect again before you start work."
              : "Every machine deletes the token. Agents started after this use the workspace's API key if you're allowed to; otherwise you connect again before your next order."
          }
          action="Disconnect"
          onRemove={() => hubCall("claude_subscription_remove", {})}
          onClose={() => setRemoving(false)}
        />
      ) : null}
    </SettingsRow>
  );
}
