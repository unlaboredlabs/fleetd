// Settings › AI (#/settings/ai; Workspace › Providers' links land here too): what agents think with, for everyone in
// the workspace. First fleetd's own setups for them (Setups.tsx), then the providers as equals, Claude, Google Antigravity, OpenAI and Grok Build, each one row: its name,
// how it is connected beside it (signed in, the API key), who runs on what in its hover, and its controls: Sign in with
// your own plan, Use an API key beside it as a quiet link (the workspace's key, an admin's), and once connected a menu
// for the rest. Whether members' work may run on the key is a check in that menu. A form opens in place under its row.
// Get started and the setup guide show the same rows (CompanyList). Under them Models: what leads and agents think with
// (Models.tsx), and the models each company offers, switched on or off (AiModels.tsx).
import { Check, MoreHorizontal } from "lucide-react";
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import type { ClaudeAccountRow, ClaudeAccountsGetOutput, ClaudeRunsOn, ClaudeSealedOn, ClaudeTest, KnownModelProvider, OpenaiStatusOutput, PersonModel, PersonRef, ProjectRef, UsageStatus } from "../../../shared/contracts";
import { endpointShown, endpointToSave } from "../../../shared/claudeEndpoint";
import { COMPANY, type Company } from "../../../shared/companies";
import { useData, useDataLayer, useHub, useToolQuery } from "../../src/data/react";
import { Presets } from "./Presets";
import { CallError } from "../../src/data/queries";
import { Button, Field, Input, Menu, MenuCheckboxItem, MenuContent, MenuItem, MenuSeparator, MenuTrigger, SecretInput, Text, Tooltip } from "../../ui";
import { useNow } from "../live";
import { HubText } from "../projects/HubText";
import { PauseNotice } from "../admin/PauseNotice";
import { useAdministers, usePeopleCount } from "../admin/role";
import { brokenWay, keyRemoved } from "../../../shared/team";
import { accountPauses, accountWords, roomWords, sealedLine, testLine } from "./claudeModel";
import { CLOUD_NOT_READY, ConfirmRemove, Problem, TestResult, useMachines, useNoMachine, useSave, useTest, type Tried } from "./claudeParts";
import { useGoogle, useMachineName } from "./GoogleSignIn";
import { errorText, useHubCall, useLive, useRefetch, useShown } from "./hub";
import { ClaudeTokenForm, PLAN_READS, PlanSignIn } from "./aiSignIn";
import { GroupNote, Notice, PageHead, SettingsList, SettingsListRow, SettingsSection, useProjects } from "./parts";
import { WorkspaceModels } from "./Models";
import { ADD_ENDPOINT, revealNext } from "./reveal";
import { navigate } from "../shell/navigation";
import { AiModels } from "./AiModels";
import { useEndpoints, useServesEndpoints } from "./endpoints/data";
import { ProviderPlace } from "./endpoints/place";
import { Providers } from "./endpoints/Providers";
import { ToolOptions } from "./tool-options/ToolOptions";
import { Setups } from "./Setups";
import { savedHere, worksHere } from "./ownConnect";
import { useRowsStay, useSetupsWait } from "./setupsRead";
import { useYourWork } from "./yourWork";
import { TailnetHint, useTailnet } from "./Tailscale";
import a from "./ai.module.css";
import s from "./settings.module.css";

export type { Company } from "../../../shared/companies";

const noInput = {};

/** openai_status: where the workspace's OpenAI key is held, and the bots with a key of their own. */
const useOpenai = (): OpenaiStatusOutput | undefined => useToolQuery("openai_status", noInput, { enabled: useLive() }).data;

/** The workspace's key for a company, wherever it is kept. */
type Key = { sealedOn: ClaudeSealedOn[]; endpoint?: string | undefined; lastTest?: ClaudeTest | undefined };

/** One line of a menu: an action, or the members' check. */
type Item = { label: string; onSelect: () => void; danger?: true } | { label: string; checked: boolean; onChecked: (on: boolean) => void };

/** What opens under a row: a form. */
type Panel = { kind: "plan" | "add" | "key" | "token" };

/** What a person's work or the leads run on, in words: "your subscription", "each machine's own sign-in"; null for nothing to say. */
function runsOnWhat(runsOn: ClaudeRunsOn | undefined, people: ReadonlyArray<PersonRef>, me: string | undefined, noMachine: boolean): string | null {
  if (runsOn === undefined || runsOn.kind === "refused") return null;
  if (runsOn.kind === "machine_login") return noMachine ? null : "each machine's own sign-in";
  return accountWords(runsOn.account, people, me);
}

/**
 * Who runs on what, as the row's hint says it: "Your work runs on your subscription.", then "Automations run
 * on the workspace's API key."; one line when both run on the same ("Your work and automations run on …").
 */
function runsOnSaid(
  mine: ClaudeRunsOn | undefined,
  leads: ClaudeRunsOn | undefined,
  people: ReadonlyArray<PersonRef>,
  me: string | undefined,
  noMachine: boolean,
): [mine: string | null, leads: string | null] {
  const a = runsOnWhat(mine, people, me, noMachine);
  const b = runsOnWhat(leads, people, me, noMachine);
  if (a !== null && a === b) return [`Your work and automations run on ${a}.`, null];
  return [a === null ? null : `Your work runs on ${a}.`, b === null ? null : `Automations run on ${b}.`];
}

/**
 * Why this person's work on a company can't run now, when they have a way in there: their own sign-in at its limit, a
 * key no machine holds. With none, nothing of theirs waits on it, unless the bots run on it: the page's top line says.
 */
const refusedWay = (me: PersonalAccount | undefined): { message: string; fix: string } | null =>
  me?.runsOn.kind === "refused" && brokenWay({ runsOn: me.runsOn, mayUseKey: me.mayUseHubApi, signedIn: me.subscription !== undefined }) ? me.runsOn : null;

/** Where a key is held and how its last passing test went, in the row's hover (a failure shows in its own notice). */
const keyLines = (key: Key, nowMs: number): string[] => [
  `${sealedLine(key.sealedOn)}${key.endpoint === undefined ? "" : ` Through ${key.endpoint}.`}`,
  ...(key.lastTest?.ok === true ? [testLine(key.lastTest, nowMs).text] : []),
];

/** The words for a plan and machines signed in and keys, as each row puts them. */
const joinWords = (parts: ReadonlyArray<string | null>): string | undefined => parts.filter((p) => p !== null).join(" · ") || undefined;

/**
 * A row's last Test when it passed, in words (its ✓'s hover): the one just run, else the account's last. A test that
 * passed is a quiet ✓ beside the row's words, not a line under it; one that failed stays a notice (`failedOnly`).
 */
const passed = (tried: Tried | undefined, last: ClaudeTest | undefined, nowMs: number): string | undefined => {
  const test = tried === undefined ? last : "test" in tried ? tried.test : undefined;
  return test?.ok === true ? testLine(test, nowMs).text : undefined;
};

const failedOnly = (tried: Tried | undefined): Tried | undefined => (tried !== undefined && "test" in tried && tried.test.ok ? undefined : tried);

/** What ended one of a person's own sign-ins on a provider, as its last run was told. */
const ownFailed = (me: PersonModel | undefined): Tried | undefined => {
  const test = [me?.subscription, ...(me?.accounts ?? [])].find((account) => account?.lastTest?.ok === false)?.lastTest;
  return test && { test };
};

const signOutWords = (team: boolean) =>
  team
    ? "Agents you start after this use the workspace's API key if you may use it. Otherwise, sign in again before you start work."
    : "Each machine forgets your sign-in. Agents you start after this use the workspace's API key if you may use it. Otherwise, sign in again before your next order.";

const CustomEndpoints = createContext(false);

const ROW = { claude: ClaudeRow, google: GoogleRow, openai: OpenaiRow, xai: GrokRow } as const;
const builtInRow = (company: Company): ReactNode => {
  const Row = ROW[company];
  return <Row planLater={undefined} />;
};

export function AiPage() {
  const live = useLive();
  const shown = useShown();
  const endpoints = useServesEndpoints();
  const models = useToolQuery("ai_models_get", noInput, { enabled: live }).data;
  const chips = useData((state) => state.features.includes("ai_chips"));
  const setups = useData((state) => state.features.includes("ai_setups"));
  const waiting = useSetupsWait();
  const page = useRef<HTMLDivElement>(null);
  useRowsStay(page);
  const work = useYourWork();
  if (waiting)
    return (
      <div className={s.scroll} data-screen="settings.ai">
        <div className={s.column}>
          <PageHead title="AI & models" />
          <SettingsSection>
            <GroupNote>Loading…</GroupNote>
          </SettingsSection>
        </div>
      </div>
    );
  return (
    <div className={s.scroll} data-screen="settings.ai" ref={page}>
      <div className={s.column}>
        <PageHead title="AI & models">
          {work === undefined || !shown ? null : <span data-your-work="">{work.waits ? <Notice tone="warning">{work.text}</Notice> : work.text}</span>}
        </PageHead>
        {shown && setups ? <Setups /> : null}
        {endpoints ? (
          <CustomEndpoints value>
            <Providers row={builtInRow} models={models} />
          </CustomEndpoints>
        ) : (
          <SettingsSection title="Providers" reveal="ai">
            <CustomEndpoints value>
              <CompanyList />
            </CustomEndpoints>
          </SettingsSection>
        )}
        {shown && chips ? <Presets /> : null}
        {shown ? <WorkspaceModels /> : null}
        {shown && !endpoints ? <AiModels /> : null}
        {shown ? <ToolOptions /> : null}
      </div>
    </div>
  );
}

/**
 * The providers, as equals: Settings › AI's rows, and Get started's and the setup guide's. `planLater`: a cloud
 * workspace whose computers aren't bought yet, where a plan's sign-in has nowhere to run: each row's Sign in, its hover
 * saying it comes after you subscribe, calls this instead (Get started goes on to Start's checkout).
 * Who may add an endpoint of their own has the way to its form under the rows, on Settings' page: that page then
 * switches its models on. `onLeave`: that link was taken, for a dialog over the page to close.
 */
export function CompanyList({ planLater, onLeave }: { planLater?: ((company: Company) => void) | undefined; onLeave?: (() => void) | undefined } = {}) {
  const shown = useShown();
  const hub = useHub();
  const { canEdit } = useEndpoints(useServesEndpoints());
  if (!shown) return <GroupNote>Connect to a workspace to see and change this.</GroupNote>;
  return (
    <>
      <SettingsList label="Companies">
        <ClaudeRow planLater={planLater} />
        <GoogleRow planLater={planLater} />
        <OpenaiRow planLater={planLater} />
        <GrokRow planLater={planLater} />
      </SettingsList>
      {canEdit && planLater === undefined ? (
        <Button
          size="sm"
          variant="link"
          className={a.ownEndpoint}
          onClick={() => {
            revealNext(ADD_ENDPOINT);
            navigate({ id: "settings", tab: "ai", at: hub.id });
            onLeave?.();
          }}
        >
          Use your own endpoint
        </Button>
      ) : null}
    </>
  );
}

/**
 * A row's Sign in: its form under the row, or on a cloud workspace not subscribed yet, on to the subscription first
 * (CompanyList's `planLater`): the sign-in follows it.
 */
const signInPress = (company: Company, planLater: ((company: Company) => void) | undefined, open: () => void): (() => void) =>
  planLater === undefined ? open : () => planLater(company);

/** What every row shares: the workspace's members switch and the bots with a key of their own. */
function useShared() {
  const live = useLive();
  const claudeRead = useToolQuery("claude_accounts_get", noInput, { enabled: live });
  const claude = claudeRead.data;
  const projects = useProjects();
  const hubCall = useHubCall();
  const refetch = useRefetch();
  const [problem, setProblem] = useState<string | null>(null);
  const members = claude?.settings.membersUseHubApi;
  const setMembers = (on: boolean) => {
    setProblem(null);
    hubCall("claude_settings_set", { membersUseHubApi: on }).then(
      () => refetch(["claude_accounts_get", "model_accounts_get", "setup_list"]),
      (e: unknown) => setProblem(errorText(e)),
    );
  };
  const botNames = (refs: ReadonlyArray<ProjectRef>): string =>
    refs.map((r) => projects?.find((p) => p.machineId === r.machineId && p.projectId === r.projectId)?.title ?? r.projectId).join(", ");
  return { claude, claudeError: claudeRead.error, members, setMembers, problem, botNames };
}

/** The members' check, in the menu of each company with a key: one setting for every company's key. */
const membersItem = (members: boolean | undefined, setMembers: (on: boolean) => void): Item[] =>
  members === undefined ? [] : [{ label: "Members can use workspace keys", checked: members, onChecked: setMembers }];

/** The members' line in a key's hover. */
const membersLine = (members: boolean | undefined): string | null =>
  members === undefined ? null : members ? "Members' work may run on the workspace keys." : "Only owners' and admins' work runs on the workspace keys.";

/**
 * One company's row: its name, how it is connected, and its controls. Not signed in, Sign in is the one button, with
 * Use an API key a quiet link beside it while the workspace has none (an admin's). Connected, a menu (⋯) holds the
 * rest: sign in with another account, test, the key, sign out. While a form is open under it, the form has the row's
 * say, and Cancel puts a sign-in away.
 */
function CompanyRow(props: {
  company: Company;
  /** Its reads answered: until then, no control. */
  ready: boolean;
  words: string | undefined;
  /** Its last Test passed: a quiet ✓ after its words, these words on its hover. */
  works?: string | undefined;
  hint: string;
  connected: boolean;
  /** Sign in with your own plan: there while you aren't signed in. */
  signIn?: (() => void) | undefined;
  /** The sign-in comes after the subscription (CompanyList's `planLater`): Sign in's hover says so. */
  later?: boolean | undefined;
  /** Add the workspace's API key: there for an admin while it has none. */
  addKey?: (() => void) | undefined;
  more: Item[];
  removes: Item[];
  /** While a sign-in runs under the row, Cancel puts it away. */
  onCancel?: (() => void) | undefined;
  panelOpen: boolean;
  notices?: ReactNode;
  /** Your plan's room, for its one line in Providers' list. */
  room?: string | undefined;
  children?: ReactNode;
}) {
  const co = COMPANY[props.company];
  const place = useContext(ProviderPlace);
  const item = (i: Item) =>
    "checked" in i ? (
      <MenuCheckboxItem key={i.label} checked={i.checked} onCheckedChange={(on) => i.onChecked(on)}>
        {i.label}
      </MenuCheckboxItem>
    ) : (
      <MenuItem key={i.label} danger={i.danger === true} onSelect={i.onSelect}>
        {i.label}
      </MenuItem>
    );
  // Connected, an API key yet to add is the menu's, not a link beside it.
  const more: Item[] = [...props.more, ...(props.connected && props.addKey !== undefined ? [{ label: "Add an API key…", onSelect: props.addKey }] : [])];
  const menu =
    !props.connected || more.length + props.removes.length === 0 ? null : (
      <Menu>
        <Tooltip content="More">
          <MenuTrigger asChild>
            <Button size="sm" variant="ghost" iconOnly aria-label={`${co.name}'s menu`}>
              <MoreHorizontal size={16} aria-hidden />
            </Button>
          </MenuTrigger>
        </Tooltip>
        <MenuContent align="end">
          {more.map(item)}
          {props.removes.length === 0 || more.length === 0 ? null : <MenuSeparator />}
          {props.removes.map(item)}
        </MenuContent>
      </Menu>
    );
  const control = !props.ready ? undefined : props.panelOpen ? (
    props.onCancel === undefined ? undefined : (
      <Button size="sm" variant="ghost" onClick={props.onCancel}>
        Cancel
      </Button>
    )
  ) : props.signIn === undefined && (props.connected || props.addKey === undefined) ? (
    (menu ?? undefined)
  ) : (
    <>
      {props.connected || props.addKey === undefined ? null : props.signIn === undefined ? (
        <Button size="sm" onClick={props.addKey}>
          Add an API key
        </Button>
      ) : (
        <Button size="sm" variant="link" className={a.useKey} onClick={props.addKey}>
          Use an API key
        </Button>
      )}
      {props.signIn === undefined ? null : (
        <Tooltip content={props.later === true ? "You sign in after you subscribe" : null}>
          <Button size="sm" onClick={props.signIn}>
            Sign in
          </Button>
        </Tooltip>
      )}
      {menu}
    </>
  );
  // In Providers' list, a connected one is one line that opens its page; what it needs still says so under it.
  if (place?.kind === "list" && props.ready && props.connected && !props.panelOpen)
    return <SettingsListRow name={co.listed ?? co.name} label={co.name} controls={place.ends(props.room)} open={{ onClick: place.open }} notices={props.notices} data={{ "data-company": props.company, "data-models": "", "data-line": "" }} />;
  const paged = place?.kind === "page";
  // Not connected as yours, but the workspace has it (a machine's own sign-in, someone else's plan): its sign-in stays
  // here, and the row opens its page for its models.
  const opens = place?.kind === "list" && place.models && props.ready && !props.panelOpen;
  // How it is connected, with a tick once a call on it worked.
  const words =
    props.works === undefined || props.words === undefined ? (
      props.words
    ) : (
      <span className={a.works}>
        {props.words}
        <Tooltip content={props.works}>
          <span className={a.tick} role="img" aria-label="Works" tabIndex={0}>
            <Check size={13} strokeWidth={2.5} aria-hidden />
          </span>
        </Tooltip>
      </span>
    );
  return (
    // While a form is open under it, no hover hint: it would cover the rows below while the person types.
    <SettingsListRow
      name={paged ? (words ?? "Not connected") : (co.listed ?? co.name)}
      label={co.name}
      meta={paged ? undefined : words}
      hint={props.panelOpen ? undefined : props.hint}
      data={{ "data-company": paged ? undefined : props.company, "data-paged": paged ? "" : undefined, "data-models": opens ? "" : undefined, "data-line": opens ? "" : undefined, "data-form-open": props.panelOpen ? "" : undefined }}
      controls={control}
      open={opens ? { onClick: place.open } : undefined}
      notices={props.notices}
    >
      {props.children}
    </SettingsListRow>
  );
}

/**
 * The workspace's key for a company, in place under its row: the key, and another endpoint only when asked for (open
 * already when one is saved). Replacing a key, an empty field keeps the saved one.
 */
function KeyForm(props: {
  company: Company;
  members: boolean | undefined;
  saved: Key | undefined;
  /** Claude's endpoint field starts on Anthropic's own and says when a tailnet address needs Tailscale. */
  claude?: boolean;
  onSave: (key: string, endpoint: string | undefined) => Promise<string | null>;
  onCancel: () => void;
}) {
  const co = COMPANY[props.company];
  const cloud = useHub().cloud === true;
  const customEndpoints = useContext(CustomEndpoints);
  const access = props.members === undefined
    ? "Owners and admins can use this key, and members can if sharing is on."
    : props.members ? "Owners, admins and members can use this key." : "Only owners and admins can use this key.";
  const tailnet = useTailnet();
  const [value, setValue] = useState("");
  const [endpoint, setEndpoint] = useState<string | undefined>(props.saved?.endpoint);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const typed = endpoint?.trim() ?? "";
  const changed = value.trim() !== "" || (props.saved !== undefined && typed !== (props.saved.endpoint ?? ""));
  const save = () => {
    setBusy(true);
    setProblem(null);
    void props.onSave(value.trim(), endpoint === undefined ? undefined : typed).then((failed) => {
      setBusy(false);
      setProblem(failed);
    });
  };
  return (
    <form
      className={a.form}
      aria-label={`${co.name}'s workspace key`}
      onSubmit={(e) => {
        e.preventDefault();
        if (changed) save();
      }}
    >
      <Field label="API key">
        <SecretInput
          mono
          aria-label={`${co.name} API key`}
          placeholder={props.saved === undefined ? co.keyHint : "Leave empty to keep the saved key"}
          value={value}
          disabled={busy}
          onChange={(e) => setValue(e.target.value)}
        />
      </Field>
      {endpoint === undefined ? null : (
        <>
          <Field label="Endpoint">
            <Input mono aria-label={`${co.name} endpoint`} value={endpoint} disabled={busy} autoComplete="off" spellCheck={false} placeholder={`${co.name}'s own`} onChange={(e) => setEndpoint(e.target.value)} />
          </Field>
          {props.claude === true ? <TailnetHint endpoint={endpoint} tailnet={tailnet} /> : null}
        </>
      )}
      <Text as="p" size="sm" tone="quiet">
        {`${access} Your provider bills the account that owns it.${cloud ? " The free $1 covers computers only." : ""}`}
      </Text>
      <div className={s.inline}>
        <Button type="submit" variant="primary" disabled={busy || !changed}>
          {busy ? "Saving…" : "Save"}
        </Button>
        <Button variant="ghost" disabled={busy} onClick={props.onCancel}>
          Cancel
        </Button>
        <span className={a.spacer} />
        {customEndpoints && endpoint === undefined ? (
          <Button variant="quiet" size="sm" onClick={() => setEndpoint(props.claude === true ? endpointShown(undefined) : "")}>
            Another endpoint
          </Button>
        ) : null}
        <Button variant="quiet" size="sm" title={`Make a key in ${co.keysAt}, just for fleetd.`} onClick={() => void window.fleetd.openExternal(co.keysUrl)}>
          Get a key
        </Button>
      </div>
      <Problem text={problem} />
    </form>
  );
}

/** Gemini's and OpenAI's keys go to main to be sealed to each machine, as Claude's do (useSave). */
function useSealKey(account: "gemini" | "openai" | "xai", read: "antigravity_status" | "openai_status" | "xai_status") {
  const { hub } = useDataLayer();
  const cloud = useHub().cloud === true;
  const machines = useMachines();
  const refetch = useRefetch();
  return async (key: string, endpoint: string | undefined): Promise<string | null> => {
    if (cloud && machines.boxes.length === 0 && key !== "") return CLOUD_NOT_READY;
    const request = { account, ...(key === "" ? {} : { key }), ...(endpoint === undefined || endpoint === "" ? {} : { endpoint }), boxes: machines.boxes };
    const failed = await window.fleetd.secret.claudeAccount(hub, request).then(
      (out) => (out.ok ? null : "problem" in out ? String(out.problem) : errorText(new CallError(out.error))),
      (e: unknown) => errorText(e),
    );
    if (failed === null) {
      savedHere();
      refetch([read, "model_accounts_get", "setup_list", "ai_models_get", "ai_picks_get", "ai_chip_catalog", "ai_setups_get"]);
    }
    return failed;
  };
}

/** A key's Test, run by its menu and right after the key is saved: the verdict, kept as the key's last test. */
function useKeyTest(tool: "gemini_key_test" | "openai_key_test" | "xai_key_test", read: "antigravity_status" | "openai_status" | "xai_status") {
  const hubCall = useHubCall();
  const refetch = useRefetch();
  return (): Promise<Tried> =>
    hubCall(tool, {}).then(
      // The step it completes (setup) and who runs on it read the verdict too.
      (out): Tried => {
        refetch([read, "setup_list", "model_accounts_get"]);
        if (out.test.ok) worksHere();
        return { test: out.test };
      },
      (e: unknown): Tried => ({ error: errorText(e) }),
    );
}

/** A confirm before something is removed, as the row's last word. */
type Removing = { title: string; description: string; action: string; onRemove: () => Promise<unknown>; accountId?: string };

function useRowState() {
  const [panel, setPanel] = useState<Panel | undefined>(undefined);
  const [tried, setTried] = useState<Tried | undefined>(undefined);
  const [testing, setTesting] = useState(false);
  const [removing, setRemoving] = useState<Removing | undefined>(undefined);
  const test = (run: () => Promise<Tried>) => {
    setTesting(true);
    setTried(undefined);
    void run().then((t) => {
      setTesting(false);
      setTried(t);
    });
  };
  return { panel, setPanel, tried, setTried, testing, test, removing, setRemoving };
}

function ClaudeRow({ planLater }: { planLater: ((company: Company) => void) | undefined }) {
  const { claude, claudeError, members, setMembers, problem } = useShared();
  const admin = useAdministers();
  const live = useLive();
  const usage = useToolQuery("usage_status", noInput, { enabled: live && admin }).data?.machines;
  const noMachine = useNoMachine();
  const nowMs = useNow(true, 60_000);
  const machines = useMachines();
  const save = useSave();
  const runTest = useTest();
  const hubCall = useHubCall();
  const row = useRowState();
  const [triedTarget, setTriedTarget] = useState<"mine" | "hub_api" | undefined>(undefined);
  const solo = usePeopleCount() === 1;
  const setClaudeTried = (target: "mine" | "hub_api" | undefined, t: Tried | undefined) => {
    setTriedTarget(t === undefined ? undefined : target);
    row.setTried(t);
  };
  const testClaude = (target: "mine" | "hub_api") => {
    setTriedTarget(target);
    row.test(() => runTest(target));
  };
  // Unread yet, no control; unreadable, the row says why instead of waiting on nothing.
  if (claude === undefined)
    return (
      <CompanyRow
        company="claude"
        ready={false}
        words={undefined}
        hint=""
        connected={false}
        more={[]}
        removes={[]}
        panelOpen={false}
        notices={claudeError ? <Problem text={`Couldn't read Claude's accounts: ${errorText(claudeError)}`} /> : undefined}
      />
    );
  const me = claude.me;
  const sub = me?.subscription;
  const key = claude.hubApi;
  // Drop a test result once the account it tried is gone, and skip its lastTest in view so a failed test never renders twice.
  const activeTried =
    row.tried === undefined
      ? undefined
      : (triedTarget === "mine" && sub === undefined) || (triedTarget === "hub_api" && key === undefined)
        ? undefined
        : row.tried;
  const activeTarget = activeTried === undefined ? undefined : triedTarget;
  const view = claudeView(claude, { admin, members, nowMs, noMachine, usage: usage ?? [], skipTest: activeTarget });
  const signIn = me !== undefined && sub === undefined ? signInPress("claude", planLater, () => row.setPanel({ kind: "plan" })) : undefined;
  const addKey = admin && key === undefined ? () => row.setPanel({ kind: "key" }) : undefined;
  const more: Item[] = [
    ...(sub === undefined ? [] : [{ label: row.testing ? "Testing…" : "Test your sign-in", onSelect: () => testClaude("mine") }]),
    ...(admin && key !== undefined
      ? [{ label: row.testing ? "Testing…" : "Test the API key", onSelect: () => testClaude("hub_api") }, { label: "Replace the API key…", onSelect: () => row.setPanel({ kind: "key" }) }, ...membersItem(members, setMembers)]
      : []),
  ];
  const removes: Item[] = [
    ...(admin && key !== undefined
      ? [
          {
            label: "Remove the API key",
            danger: true as const,
            onSelect: () =>
              row.setRemoving({
                title: "Remove the workspace's Claude API key?",
                description: keyRemoved("claude", { noMachine, solo }),
                action: "Remove",
                onRemove: () =>
                  hubCall("claude_hub_api_remove", {}).then(() => {
                    if (triedTarget === "hub_api") setClaudeTried(undefined, undefined);
                  }),
              }),
          },
        ]
      : []),
  ];
  const saveKey = async (k: string, endpoint: string | undefined): Promise<string | null> => {
    const typed = endpoint === undefined ? undefined : endpointToSave(endpoint);
    const out = await save({ account: "hub_api", ...(k === "" ? {} : { key: k }), ...(typed === undefined ? {} : { endpoint: typed }), boxes: machines.boxes });
    if (!out.ok) return out.problem;
    row.setPanel(undefined);
    setClaudeTried("hub_api", out.tried ?? undefined);
    return null;
  };
  return (
    <CompanyRow
      room={mostRoom(me, nowMs)}
      company="claude"
      ready
      words={view.words}
      works={passed(activeTried, key?.lastTest ?? sub?.lastTest, nowMs)}
      hint={view.hint}
      connected={sub !== undefined || key !== undefined}
      signIn={signIn}
      later={planLater !== undefined}
      addKey={addKey}
      more={more}
      removes={removes}
      panelOpen={row.panel !== undefined}
      onCancel={row.panel?.kind === "plan" || row.panel?.kind === "add" || row.panel?.kind === "token" ? () => row.setPanel(undefined) : undefined}
      notices={
        <>
          {view.notices}
          <TestResult tried={failedOnly(activeTried)} nowMs={nowMs} />
          <Problem text={problem} />
        </>
      }
    >
      <AccountList company="claude" me={me} row={row} nowMs={nowMs} onRemoved={() => { if (triedTarget === "mine") setClaudeTried(undefined, undefined); }} />
      {row.panel?.kind === "plan" ? (
        <PlanSignIn
          provider="claude"
          // Signed in: the plan is tested at once, as a pasted token is, so the row says it works or why not.
          onDone={() => (row.setPanel(undefined), testClaude("mine"))}
          onToken={() => row.setPanel({ kind: "token" })}
        />
      ) : null}
      {row.panel?.kind === "token" ? <ClaudeTokenForm onDone={(t) => (row.setPanel(undefined), t === undefined ? undefined : setClaudeTried("mine", t ?? undefined))} /> : null}
      {row.panel?.kind === "key" ? <KeyForm company="claude" claude members={members} saved={key} onSave={saveKey} onCancel={() => row.setPanel(undefined)} /> : null}
      {row.removing === undefined ? null : <ConfirmRemove {...row.removing} onClose={() => row.setRemoving(undefined)} />}
    </CompanyRow>
  );
}

export function PersonalPlans() {
  const live = useLive();
  const shown = useShown();
  const claude = useToolQuery("claude_accounts_get", noInput, { enabled: live });
  const google = usePlan("google");
  const openai = usePlan("openai");
  const grok = usePlan("xai");
  if (!shown || !(claude.data?.me ?? google.me ?? openai.me ?? grok.me)) return null;
  return (
    <SettingsSection title="Your AI accounts" reveal="accounts.plans">
      <SettingsList label="Your AI accounts">
        <PersonalPlan company="claude" me={claude.data?.me} />
        <PersonalPlan company="google" me={google.me} />
        <PersonalPlan company="openai" me={openai.me} />
        <PersonalPlan company="xai" me={grok.me} />
      </SettingsList>
    </SettingsSection>
  );
}

type PersonalAccount = PersonModel | ClaudeAccountsGetOutput["me"];

function PersonalPlan({ company, me }: { company: Company; me: PersonalAccount }) {
  const row = useRowState();
  const nowMs = useNow(true, 60_000);
  if (!me) return null;
  const close = () => row.setPanel(undefined);
  return (
    <CompanyRow
      room={mostRoom(me, nowMs)}
      company={company}
      ready
      words={undefined}
      hint=""
      connected={me.subscription !== undefined}
      signIn={me.subscription ? undefined : () => row.setPanel({ kind: "plan" })}
      more={[]}
      removes={[]}
      onCancel={close}
      panelOpen={row.panel !== undefined}
    >
      <AccountList company={company} me={me} row={row} nowMs={nowMs} />
      {row.panel?.kind === "plan" ? (
        <PlanSignIn provider={company} onDone={close} onToken={company === "claude" ? () => row.setPanel({ kind: "token" }) : undefined} />
      ) : null}
      {row.panel?.kind === "token" ? <ClaudeTokenForm onDone={close} /> : null}
      {row.removing ? <ConfirmRemove {...row.removing} onClose={() => row.setRemoving(undefined)} /> : null}
    </CompanyRow>
  );
}

/** The room your plan has, in its own words: the account with the most, or the one at its limit when all are. */
const mostRoom = (me: PersonalAccount | undefined, nowMs: number): string | undefined => {
  const best = me?.accounts?.toSorted((x, y) => (y.room ?? -1) - (x.room ?? -1))[0];
  return best === undefined || (best.room === undefined && best.limited !== true) ? undefined : roomWords(best, nowMs);
};

const slot = ({ account }: ClaudeAccountRow) => account.kind === "person" ? account.accountId ?? account.personId : "hub";

function AccountList({ company, me, row, nowMs, onRemoved }: {
  company: Company;
  me: PersonalAccount;
  row: ReturnType<typeof useRowState>;
  nowMs: number;
  onRemoved?: () => void;
}) {
  const hubCall = useHubCall();
  const refetch = useRefetch();
  const team = useHub().cloud === true;
  const { removing, setRemoving } = row;
  useEffect(() => {
    if (removing?.accountId && !me?.accounts?.some((entry) => slot(entry) === removing.accountId)) setRemoving(undefined);
  }, [me?.accounts, removing, setRemoving]);
  if (!me?.subscription) return null;
  const accounts: ClaudeAccountRow[] = me.accounts ?? [{ account: { kind: "person", personId: me.person.personId }, ...me.subscription }];
  const remove = (entry: ClaudeAccountRow, position: number) => {
    const target = me.accounts === undefined ? {} : { accountId: slot(entry) };
    row.setRemoving({
      ...target,
      title: `Remove ${COMPANY[company].name} account ${String(position)}?`,
      description: accounts.length > 1 ? "Your work will use your remaining accounts." : signOutWords(team),
      action: "Remove",
      onRemove: async () => {
        if (company === "claude") await hubCall("claude_subscription_remove", target);
        else await hubCall("model_signin_remove", { provider: company, ...target });
        refetch(PLAN_READS);
        onRemoved?.();
      },
    });
  };
  return (
    <div className={a.accounts}>
      <ul aria-label={`Your ${COMPANY[company].name} accounts`}>
        {accounts.map((entry, index) => {
          const label = `Account ${String(index + 1)}`;
          return (
            <li key={slot(entry)} className={a.account} aria-label={label}>
              <span>{entry.plan ? `${label} · ${entry.plan}` : label}</span>
              <span className={(entry.limitedUntil ? Date.parse(entry.limitedUntil) > nowMs : entry.limited) ? a.limited : a.room}>{roomWords(entry, nowMs)}</span>
              <span className={a.spacer} />
              <Button size="sm" variant="ghost" onClick={() => remove(entry, index + 1)}>
                Remove
              </Button>
            </li>
          );
        })}
      </ul>
      {row.panel?.kind === "add" ? <PlanSignIn provider={company} add onDone={() => row.setPanel(undefined)} /> : null}
      {me.accounts !== undefined && row.panel === undefined ? (
        <Button size="sm" variant="link" onClick={() => row.setPanel({ kind: "add" })}>
          Add another account
        </Button>
      ) : null}
    </div>
  );
}

/** Claude's row at rest, from claude_accounts_get: its words, its hover, and what needs someone (a refusal, a pause, a failed test). */
export function claudeView(
  data: ClaudeAccountsGetOutput,
  opts: { admin: boolean; members: boolean | undefined; nowMs: number; noMachine: boolean; usage: ReadonlyArray<UsageStatus>; skipTest?: "mine" | "hub_api" | undefined },
): { words: string | undefined; hint: string; notices: ReactNode } {
  const me = data.me;
  const sub = me?.subscription;
  const key = data.hubApi;
  const people = (data.people ?? []).map((p) => p.person);
  const myId = me?.person.personId;
  const words = joinWords([sub === undefined ? null : "Signed in", key === undefined ? null : "API key"]);
  const [mine, leads] = runsOnSaid(me?.runsOn, data.leadsRunOn, people, myId, opts.noMachine);
  const hint = [
    mine,
    sub === undefined ? null : sealedLine(sub.sealedOn),
    leads,
    ...(key === undefined || !opts.admin ? [] : [...keyLines(key, opts.nowMs), membersLine(opts.members)]),
  ]
    .filter((l) => l !== null)
    .join(" ");
  const refused = refusedWay(me);
  const leadsRefused = opts.admin && data.leadsRunOn.kind === "refused" ? data.leadsRunOn : null;
  const failed = (t: ClaudeTest | undefined) => (t === undefined || t.ok ? null : testLine(t, opts.nowMs).text);
  const pauses = opts.admin ? accountPauses({ kind: "hub" }, opts.usage, opts.nowMs) : [];
  const notices = (
    <>
      {refused === null ? null : (
        <Notice tone="warning">
          <HubText>{`${refused.message} ${refused.fix}`}</HubText>
        </Notice>
      )}
      {leadsRefused === null || leadsRefused.message === refused?.message ? null : (
        <Notice tone="warning">
          <HubText>{`${leadsRefused.message} ${leadsRefused.fix}`}</HubText>
        </Notice>
      )}
      {[opts.skipTest === "mine" ? null : failed(sub?.lastTest), opts.admin && opts.skipTest !== "hub_api" ? failed(key?.lastTest) : null].map((line, i) =>
        line === null ? null : (
          <Notice key={i} tone="danger">
            <HubText>{line}</HubText>
          </Notice>
        ),
      )}
      {pauses.map((p) => (
        <PauseNotice key={p.machineId} machineId={p.machineId} line={p.line} />
      ))}
    </>
  );
  return { words, hint, notices };
}

/** A person's own plan on Google or OpenAI (model_accounts_get), and its sign-out. */
function usePlan(provider: KnownModelProvider) {
  const live = useLive();
  const read = useToolQuery("model_accounts_get", { provider }, { enabled: live });
  const me: PersonModel | undefined = read.data?.me;
  return {
    answered: read.data !== undefined || read.error !== null,
    me,
    leadsRunOn: read.data?.leadsRunOn,
  };
}

function GoogleRow({ planLater }: { planLater: ((company: Company) => void) | undefined }) {
  const { members, setMembers, problem, botNames } = useShared();
  const solo = usePeopleCount() === 1;
  const admin = useAdministers();
  const google = useGoogle();
  const plan = usePlan("google");
  const name = useMachineName();
  const noMachine = useNoMachine();
  const nowMs = useNow(true, 60_000);
  const hubCall = useHubCall();
  const refetch = useRefetch();
  const row = useRowState();
  const seal = useSealKey("gemini", "antigravity_status");
  const keyTest = useKeyTest("gemini_key_test", "antigravity_status");
  const status = google.status;
  const sub = plan.me?.subscription;
  const key = status?.teamKey;
  const signed = google.machines.filter((m) => m.signedIn !== undefined);
  const keyIn = status?.keyIn ?? [];
  const connected = sub !== undefined || key !== undefined || signed.length > 0 || keyIn.length > 0;
  const words = joinWords([
    sub === undefined ? (signed.length === 0 ? null : signed.length === 1 ? `Signed in on ${name(signed[0]?.machineId ?? "")}` : `Signed in on ${signed.length} machines`) : sub.plan === undefined ? "Signed in" : `Signed in · ${sub.plan}`,
    key !== undefined ? "API key" : keyIn.length === 0 ? null : `Key in ${keyIn.length === 1 ? "1 bot" : `${keyIn.length} bots`}`,
  ]);
  const refused = refusedWay(plan.me);
  const [mine, leads] = runsOnSaid(plan.me?.runsOn, plan.leadsRunOn, [], plan.me?.person.personId, noMachine);
  const hint = [
    mine,
    signed.length === 0 ? null : `Signed in on ${signed.map((m) => `${name(m.machineId)} (${m.signedIn ?? ""})`).join(", ")}.`,
    leads,
    ...(key === undefined || !admin ? [] : [...keyLines(key, nowMs), membersLine(members)]),
    keyIn.length === 0 ? null : `Bots with their own key: ${botNames(keyIn)}.`,
  ]
    .filter((l) => l !== null)
    .join(" ");
  const signIn = plan.me !== undefined && sub === undefined ? signInPress("google", planLater, () => row.setPanel({ kind: "plan" })) : undefined;
  const addKey = admin && key === undefined ? () => row.setPanel({ kind: "key" }) : undefined;
  const more: Item[] = [
    ...(admin && key !== undefined
      ? [{ label: row.testing ? "Testing…" : "Test the API key", onSelect: () => row.test(keyTest) }, { label: "Replace the API key…", onSelect: () => row.setPanel({ kind: "key" }) }, ...membersItem(members, setMembers)]
      : []),
  ];
  const removes: Item[] = [
    ...(admin && key !== undefined
      ? [
          {
            label: "Remove the API key",
            danger: true as const,
            onSelect: () =>
              row.setRemoving({
                title: "Remove the workspace's Gemini API key?",
                description: keyRemoved("google", { noMachine, solo }),
                action: "Remove",
                onRemove: () => hubCall("gemini_key_remove", {}).then(() => (row.setTried(undefined), refetch(["antigravity_status", "model_accounts_get", "setup_list", "ai_models_get", "ai_picks_get", "ai_chip_catalog", "ai_setups_get"]))),
              }),
          },
        ]
      : []),
  ];
  const close = () => row.setPanel(undefined);
  return (
    <CompanyRow
      room={mostRoom(plan.me, nowMs)}
      company="google"
      ready={status !== undefined || plan.answered}
      words={row.testing ? joinWords([words ?? null, "Checking the key…"]) : words}
      works={row.testing ? undefined : passed(row.tried, key?.lastTest, nowMs)}
      hint={hint}
      connected={connected}
      signIn={signIn}
      later={planLater !== undefined}
      addKey={addKey}
      more={more}
      removes={removes}
      panelOpen={row.panel !== undefined}
      onCancel={row.panel?.kind === "key" ? undefined : close}
      notices={
        <>
          {refused !== null ? (
            <Notice tone="warning">
              <HubText>{`${refused.message} ${refused.fix}`}</HubText>
            </Notice>
          ) : null}
          <TestResult tried={ownFailed(plan.me)} nowMs={nowMs} />
          <TestResult tried={failedOnly(row.tried) ?? (row.tried === undefined && admin && key?.lastTest !== undefined && !key.lastTest.ok ? { test: key.lastTest } : undefined)} nowMs={nowMs} />
          <Problem text={problem} />
        </>
      }
    >
      <AccountList company="google" me={plan.me} row={row} nowMs={nowMs} />
      {row.panel?.kind === "plan" ? <PlanSignIn provider="google" onDone={close} /> : null}
      {row.panel?.kind === "key" ? (
        <KeyForm company="google" members={members} saved={key} onSave={(k, e) => seal(k, e).then((failed) => (failed === null ? (close(), row.test(keyTest), null) : failed))} onCancel={close} />
      ) : null}
      {row.removing === undefined ? null : <ConfirmRemove {...row.removing} onClose={() => row.setRemoving(undefined)} />}
    </CompanyRow>
  );
}

function OpenaiRow({ planLater }: { planLater: ((company: Company) => void) | undefined }) {
  return <ProviderRow provider="openai" status={useOpenai()} plan={usePlan("openai")} planLater={planLater} />;
}

function GrokRow({ planLater }: { planLater: ((company: Company) => void) | undefined }) {
  const live = useLive();
  const status = useToolQuery("xai_status", noInput, { enabled: live }).data;
  return <ProviderRow provider="xai" status={status} plan={usePlan("xai")} planLater={planLater} />;
}

function ProviderRow({ provider, status, plan, planLater }: {
  provider: "openai" | "xai";
  status: OpenaiStatusOutput | undefined;
  plan: ReturnType<typeof usePlan>;
  planLater?: ((company: Company) => void) | undefined;
}) {
  const { members, setMembers, problem, botNames } = useShared();
  const solo = usePeopleCount() === 1;
  const admin = useAdministers();
  const noMachine = useNoMachine();
  const nowMs = useNow(true, 60_000);
  const hubCall = useHubCall();
  const refetch = useRefetch();
  const row = useRowState();
  const seal = useSealKey(provider, `${provider}_status`);
  const keyTest = useKeyTest(`${provider}_key_test`, `${provider}_status`);
  const sub = plan.me?.subscription;
  const key = status?.teamKey;
  const keyIn = status?.keyIn ?? [];
  const connected = sub !== undefined || key !== undefined || keyIn.length > 0;
  const words = joinWords([
    sub === undefined ? null : sub.plan === undefined ? "Signed in" : `Signed in · ${sub.plan}`,
    key !== undefined ? "API key" : keyIn.length === 0 ? null : `Key in ${keyIn.length === 1 ? "1 bot" : `${keyIn.length} bots`}`,
  ]);
  const refused = refusedWay(plan.me);
  const [mine, leads] = runsOnSaid(plan.me?.runsOn, plan.leadsRunOn, [], plan.me?.person.personId, noMachine);
  const hint = [
    mine,
    sub === undefined || sub.sealedOn.length === 0 ? null : sealedLine(sub.sealedOn),
    leads,
    ...(key === undefined || !admin ? [] : [...keyLines(key, nowMs), membersLine(members)]),
    keyIn.length === 0 ? null : `Bots with their own key: ${botNames(keyIn)}.`,
  ]
    .filter((l) => l !== null)
    .join(" ");
  const signIn = plan.me !== undefined && sub === undefined ? signInPress(provider, planLater, () => row.setPanel({ kind: "plan" })) : undefined;
  const addKey = admin && key === undefined ? () => row.setPanel({ kind: "key" }) : undefined;
  const more: Item[] = [
    ...(admin && key !== undefined
      ? [{ label: row.testing ? "Testing…" : "Test the API key", onSelect: () => row.test(keyTest) }, { label: "Replace the API key…", onSelect: () => row.setPanel({ kind: "key" }) }, ...membersItem(members, setMembers)]
      : []),
  ];
  const removes: Item[] = [
    ...(admin && key !== undefined
      ? [
          {
            label: "Remove the API key",
            danger: true as const,
            onSelect: () =>
              row.setRemoving({
                title: `Remove the workspace's ${provider === "xai" ? "xAI" : "OpenAI"} API key?`,
                description: keyRemoved(provider, { noMachine, solo }),
                action: "Remove",
                onRemove: () => hubCall(`${provider}_key_remove`, {}).then(() => (row.setTried(undefined), refetch([`${provider}_status`, "model_accounts_get", "setup_list", "ai_models_get", "ai_picks_get", "ai_chip_catalog", "ai_setups_get"]))),
              }),
          },
        ]
      : []),
  ];
  const close = () => row.setPanel(undefined);
  return (
    <CompanyRow
      room={mostRoom(plan.me, nowMs)}
      company={provider}
      ready={status !== undefined || plan.answered}
      words={row.testing ? joinWords([words ?? null, "Checking the key…"]) : words}
      works={row.testing ? undefined : passed(row.tried, key?.lastTest, nowMs)}
      hint={hint || (provider === "xai" ? "An owner or admin can add an API key from the xAI Console." : "")}
      connected={connected}
      signIn={signIn}
      later={planLater !== undefined}
      addKey={addKey}
      more={more}
      removes={removes}
      panelOpen={row.panel !== undefined}
      onCancel={row.panel?.kind === "key" ? undefined : close}
      notices={
        <>
          {refused !== null ? (
            <Notice tone="warning">
              <HubText>{`${refused.message} ${refused.fix}`}</HubText>
            </Notice>
          ) : null}
          <TestResult tried={ownFailed(plan.me)} nowMs={nowMs} />
          <TestResult tried={failedOnly(row.tried) ?? (row.tried === undefined && admin && key?.lastTest !== undefined && !key.lastTest.ok ? { test: key.lastTest } : undefined)} nowMs={nowMs} />
          <Problem text={problem} />
        </>
      }
    >
      <AccountList company={provider} me={plan.me} row={row} nowMs={nowMs} />
      {row.panel?.kind === "plan" ? <PlanSignIn provider={provider} onDone={close} /> : null}
      {row.panel?.kind === "key" ? (
        <KeyForm company={provider} members={members} saved={key} onSave={(k, e) => seal(k, e).then((failed) => (failed === null ? (close(), row.test(keyTest), null) : failed))} onCancel={close} />
      ) : null}
      {row.removing === undefined ? null : <ConfirmRemove {...row.removing} onClose={() => row.setRemoving(undefined)} />}
    </CompanyRow>
  );
}
