// Settings › Accounts › Google Antigravity and › OpenAI: which account the orders a person starts run on there, as
// Claude's row (Claude.tsx) says it for Claude, by the same rules (D200, D842): their own subscription, signed in here
// with Google or ChatGPT (the sign-in stays on the workspace's machines; only the code the page shows, or the address
// ChatGPT's page ends on, passes through the hub, once), or the workspace's API key (the team's Gemini or OpenAI key)
// when an admin saved one and lets them use it. The workspace's key and
// who may use it are Settings › Hub › Providers', never here.
import { useState } from "react";
import type { ClaudeChoice, ClaudeRunsOn, KnownModelProvider, ModelAccountsGetOutput, PersonModel, ToolName } from "../../../shared/contracts";
import { lacksTool } from "../../src/data/errors";
import { CallError } from "../../src/data/queries";
import { useData, useHub, useToolQuery } from "../../src/data/react";
import { HubText } from "../projects/HubText";
import { Button, Segmented, Text } from "../../ui";
import { MACHINE_WAIT_MS } from "../admin/machines";
import { runsOnLine, sealedLine, shownChoice } from "./claudeModel";
import { ConfirmRemove, Problem, useNoMachine } from "./claudeParts";
import { RUNNER_ID } from "../../../shared/providers";
import { SIGN_IN_WAIT_MS, SignInForm, signInFailed } from "./GoogleSignIn";
import { errorText, useHubCall, useLive, useRefetch } from "./hub";
import { Notice, RowMenu, SettingsRow } from "./parts";
import type { SignInPlace } from "../../../shared/signInWait";
import { SignInWaitBar, useSignInWait } from "./SignInWait";
import s from "./settings.module.css";

/** Each provider's row as a person reads it; Claude's own row is Claude.tsx. */
/** `perMachine`: a sign-in stays on the machine it was made on (ChatGPT's renewal token works once, so copies would sign
 * each other out): the person signs in on each machine their work runs on. */
/** `company`: whose sign-in page it is, in the row's words while one starts. */
const PROVIDERS: Record<KnownModelProvider, { title: string; company: string; signIn: string; machineLogin: string; code?: { label: string; placeholder: string }; perMachine?: true }> = {
  google: { title: "Google Antigravity", company: "Google", signIn: "the Google account you want your work to use", machineLogin: "Each machine's own Google sign-in." },
  // ChatGPT's page sends the browser on to an address on the machine that started the sign-in, which doesn't load
  // here: that address, pasted, finishes it.
  openai: {
    title: "OpenAI",
    company: "OpenAI",
    signIn: "the ChatGPT account you want your work to use",
    machineLogin: "Each machine's own ChatGPT sign-in.",
    code: { label: "The address your browser ends on (it won't load)", placeholder: "http://localhost:1455/auth/callback?code=…" },
    perMachine: true,
  },
};

const HINT = "What the agents of the orders you start run on from their next start. Nobody else's work uses it.";
const READS: readonly ToolName[] = ["model_accounts_get", "antigravity_status", "openai_status", "setup_list"];

/** One provider beside Claude, as one row of Your accounts: its state as a dot and one line, its actions behind its "…". */
/** `reveal`: where Settings search lands on the row. */
export function ModelAccountSettings({ provider, reveal }: { provider: KnownModelProvider; reveal: string }) {
  const p = PROVIDERS[provider];
  const live = useLive();
  const read = useToolQuery("model_accounts_get", { provider }, { enabled: live });
  const note = (line: string, tone: "quiet" | "danger" = "quiet") => <SettingsRow reveal={reveal} mark="off" title={p.title} hint={HINT} line={line} lineTone={tone} />;
  if (!live) return note(`Not connected. Connect to a workspace to choose your ${p.title} account.`);
  if (read.error instanceof CallError && lacksTool(read.error.error)) {
    return note(`This workspace runs ${p.title} on each machine's own sign-in or the workspace's key. Update fleetd on the workspace to choose your own account.`);
  }
  if (read.isLoadingError) return note(errorText(read.error), "danger");
  if (read.data === undefined) return note("Loading…");
  if (read.data.me === undefined) return note("This device's key belongs to no person. Pair the app as yourself to choose one.");
  return <Mine provider={provider} reveal={reveal} data={read.data} me={read.data.me} />;
}

/** A sign-in's steps; `failed` holds why, in one line, and the machine it was asked of, for Try again. */
type SignIn =
  | { readonly step: "idle" }
  | { readonly step: "starting" }
  | { readonly step: "url" | "finishing"; readonly url: string }
  | { readonly step: "failed"; readonly reason: string; readonly machineId?: string | undefined };

function Mine({ provider, reveal, data, me }: { provider: KnownModelProvider; reveal: string; data: ModelAccountsGetOutput; me: PersonModel }) {
  const p = PROVIDERS[provider];
  const noMachine = useNoMachine();
  const team = useHub().cloud === true;
  const machines = useData((d) => d.machines);
  const hubCall = useHubCall();
  const refetch = useRefetch();
  const [sign, setSign] = useState<SignIn>({ step: "idle" });
  const [code, setCode] = useState("");
  const [removing, setRemoving] = useState(false);
  const sub = me.subscription;
  const refused = me.runsOn.kind === "refused" ? me.runsOn : null;
  const none = refused !== null || (me.runsOn.kind === "machine_login" && noMachine);
  const offer = me.mayUseHubApi || me.choice === "hub_api";
  const connect = `Connect your ${p.title} to start orders`;
  // Each start remembers its machine, so Try again asks the same one.
  const [asked, setAsked] = useState<string | undefined>(undefined);
  // A computer starts for the sign-in on fleetd's computers: asked of them, or, asked of no machine, on a cloud workspace,
  // whose hub may send it there even beside the team's own machines. There OpenAI's link comes from the cloud's own
  // server instead, with no computer.
  const place: SignInPlace =
    asked !== undefined ? (asked === RUNNER_ID || machines[asked]?.runner === true ? "computer" : "machine") : !team ? "machine" : provider === "openai" ? "server" : "computer";
  const computer = place === "computer";
  const wait = useSignInWait(sign.step === "starting", p.company, place);
  const start = (machineId?: string) => {
    setCode("");
    setAsked(machineId);
    setSign({ step: "starting" });
    hubCall("model_signin", { provider, ...(machineId === undefined ? {} : { machineId }) }, { timeoutMs: SIGN_IN_WAIT_MS }).then(
      (out) => {
        setSign(out.loginUrl !== undefined && out.signedIn === undefined ? { step: "url", url: out.loginUrl } : { step: "idle" });
        if (out.signedIn !== undefined) refetch(READS);
      },
      (e: unknown) => setSign({ step: "failed", reason: signInFailed(p.company, e), machineId }),
    );
  };
  const finish = (url: string) => {
    if (code.trim() === "") return;
    setSign({ step: "finishing", url });
    hubCall("model_signin", { provider, code: code.trim() }, { timeoutMs: MACHINE_WAIT_MS }).then(
      () => {
        setCode("");
        setSign({ step: "idle" });
        refetch(READS);
      },
      // A used or wrong code is spent: the sign-in has ended, so Try again starts another.
      (e: unknown) => setSign({ step: "failed", reason: errorText(e), machineId: asked }),
    );
  };
  const where = sub === undefined || (team && sub.sealedOn.length === 0) ? null : sealedLine(sub.sealedOn);
  const plan = sub?.plan === undefined ? null : `Signed in on ${sub.plan}.`;
  const hint = [HINT, !offer && data.hubApi !== undefined ? `The workspace's API key is kept for leads and unrequested work.` : null, plan, where].filter((x) => x !== null).join(" ");
  const line = (runsOn: ClaudeRunsOn): string => (runsOn.kind === "machine_login" && !noMachine ? p.machineLogin : runsOnLine(runsOn, [me.person], me.person.personId, noMachine));
  // A signed-in row's actions: at rest, and beside Try again after a sign-in failed.
  const menu =
    sub === undefined ? null : (
      <RowMenu
        label={p.title}
        items={[
          { label: "Sign in again", onSelect: () => start() },
          // Each machine agents run on: one without this sign-in gets it, and one whose sign-in was refused makes it again
          // (Sign in again alone makes it on one machine). A cloud team's own computers too; fleetd's are Sign in again's.
          ...(p.perMachine === true
            ? Object.values(machines)
                .filter((m) => m.agentsMac !== true && m.runner !== true)
                .map((m) => ({ label: `Sign in on ${m.machineId}`, onSelect: () => start(m.machineId) }))
            : []),
          { label: "Disconnect", onSelect: () => setRemoving(true), danger: true },
        ]}
      />
    );
  return (
    <SettingsRow
      reveal={reveal}
      mark={none ? "needs" : "ready"}
      markLabel={none ? connect : `${p.title}: in use`}
      title={p.title}
      hint={hint}
      line={
        wait !== undefined ? (
          <span role="status">{wait.label}</span>
        ) : sign.step === "failed" ? (
          <span role="alert">{sign.reason}</span>
        ) : refused === null ? (
          <HubText>{line(me.runsOn)}</HubText>
        ) : (
          <HubText>{`${connect}. ${refused.fix}`}</HubText>
        )
      }
      lineTone={sign.step === "failed" ? "danger" : none && sign.step !== "starting" ? "warning" : "quiet"}
      control={
        sign.step === "failed" ? (
          // Signed in already: the row's own menu stays beside Try again (Disconnect is never out of reach).
          <>
            <Button size="sm" onClick={() => start(sign.machineId)}>
              Try again
            </Button>
            {menu}
          </>
        ) : sign.step !== "idle" ? undefined : sub === undefined ? (
          <Button size="sm" onClick={() => start()}>
            Connect subscription
          </Button>
        ) : (
          menu
        )
      }
      data={{ "data-row": `model-${provider}` }}
    >
      {wait !== undefined ? <SignInWaitBar wait={wait} why={computer} /> : null}
      {offer ? <Choice provider={provider} me={me} /> : null}
      {sign.step === "url" || sign.step === "finishing" ? (
        <SignInForm
          url={sign.url}
          account={p.signIn}
          {...(p.code ? { codeLabel: p.code.label, placeholder: p.code.placeholder } : {})}
          code={code}
          onCode={setCode}
          finishing={sign.step === "finishing"}
          live
          verb={["Connect", "Connecting…"]}
          onSubmit={() => finish(sign.url)}
        />
      ) : null}
      {removing ? (
        <ConfirmRemove
          title="Disconnect your subscription?"
          description={
            team
              ? "Agents started from then on run on the workspace's API key if you may use it; otherwise you connect again before you start work."
              : "Each machine forgets your sign-in. Agents started from then on run on the workspace's API key if you may use it; otherwise you connect again before your next order."
          }
          action="Disconnect"
          onRemove={() => hubCall("model_signin_remove", { provider })}
          onClose={() => setRemoving(false)}
        />
      ) : null}
    </SettingsRow>
  );
}

/** Runs on, as Claude's row has it: the two accounts as one switch. */
function Choice({ provider, me }: { provider: KnownModelProvider; me: PersonModel }) {
  const hubCall = useHubCall();
  const refetch = useRefetch();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const shown = shownChoice(me);
  const pick = (choice: ClaudeChoice) => {
    setBusy(true);
    setProblem(null);
    hubCall("model_choice_set", { provider, choice }).then(
      () => {
        setBusy(false);
        refetch(READS);
      },
      (e: unknown) => {
        setBusy(false);
        setProblem(errorText(e));
      },
    );
  };
  return (
    <>
      <div className={s.subRow} title={`Your subscription: your plan's limits, and only your work runs on it. The workspace's API key: billed to the workspace. Agents started after a switch use the new one.`}>
        <Text size="sm" tone="quiet">
          Runs on
        </Text>
        <Segmented<ClaudeChoice>
          label="Runs on"
          value={shown ?? "subscription"}
          disabled={busy}
          onChange={pick}
          options={[
            { value: "subscription", label: "My subscription" },
            ...(me.mayUseHubApi || shown === "hub_api" ? [{ value: "hub_api" as const, label: "Workspace's API key" }] : []),
          ]}
        />
      </div>
      {!me.mayUseHubApi && shown === "hub_api" ? (
        <Notice
          tone="warning"
          action={
            <Button size="sm" variant="secondary" disabled={busy} onClick={() => pick("subscription")}>
              Use my subscription
            </Button>
          }
        >
          The workspace&apos;s admins turned their API key off for members.
        </Notice>
      ) : null}
      <Problem text={problem} />
    </>
  );
}
