// Models: what leads and agents think with. Settings › AI holds the workspace's two picks under the companies, and a
// bot's Agents page its own: Leads and Agents, each Auto (fleetd runs leads on the strongest model switched on, and a
// lead picks each agent's model per task) or one model pinned at a reasoning level, both picked in one menu
// (ModelMenu.tsx) that lists the models switched on in Settings › AI. A pin on a model switched off since keeps running
// on it, and its row says so, quietly. A bot's picks start at Workspace's, which follows the workspace's. Choosing a
// bot's Lead is all it takes: its running lead hands its chat to the new model at once, and the row says it is
// switching, what still runs, or why it couldn't. Owners and admins change them; anyone else reads them in words.
// Reads `ai_picks_get`, writes `ai_picks_set`.
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { AiCompany, AiModelRef, AiPick, AiPickPart, AiPicksGetOutput, ProjectRef } from "../../../shared/contracts";
import { useDataLayer, useSectionShown, useToolQuery } from "../../src/data/react";
import { Text } from "../../ui";
import { useAdministers } from "../admin/role";
import { BOT_ADMIN_ONLY, useBotLocked } from "./botAdmin";
import { errorText, useHubCall, useLive } from "./hub";
import { ModelMenu } from "./ModelMenu";
import { autoWords, modelOf, offWords, pickWords, pinWords, speedOf, speedsOf, ULTRAFAST_AS_FAST } from "./modelsModel";
import { GroupNote, SettingsRow, SettingsSection } from "./parts";
import { pickable, setPick, useProto } from "./endpoints/store";

const noInput = {};

const LEAD_NOTE = "The lead works best on Opus 5.6 right now. Big models like Fable or Astra are great as agents, but as lead they can miss requests and run slower.";

const HINT: Record<AiPickPart, { workspace: string; bot: string }> = {
  leads: {
    workspace: "What every bot's lead thinks with. Auto runs them on the strongest model switched on below. A running lead switches at once and keeps its chat.",
    bot: "What this bot's lead thinks with. Workspace's follows Leads in Settings › AI & models. A running lead switches at once and keeps its chat.",
  },
  agents: {
    workspace:
      "What the agents a lead starts think with. Auto lets the lead pick per task from the models switched on below: the strongest for design and subtle work, a faster one for small, clear changes. Running agents keep theirs.",
    bot: "What the agents this bot's lead starts think with. Workspace's follows Agents in Settings › AI & models. Tell the lead in chat which kind of work wants which; it keeps that in memory.",
  },
};

/** The endpoints prototype: the picks' view with the endpoints' models in it, and the picks made in this window. */
function useWithEndpoints(view: AiPicksGetOutput | undefined, projectRef?: ProjectRef): AiPicksGetOutput | undefined {
  const { look, endpoints, picks } = useProto();
  return useMemo(() => {
    if (view === undefined || look === "today") return view;
    const at = (key: string, was: AiPick) => picks[key] ?? was;
    // A bot's own pick, unless it is back on the workspace's (null).
    const own = (part: AiPickPart) => {
      const made = projectRef === undefined ? undefined : picks[`${projectRef.projectId}:${part}`];
      const pick = made === undefined ? view.bot?.[part] : made;
      return pick === undefined || pick === null ? {} : { [part]: pick };
    };
    const bot = { ...own("leads"), ...own("agents") };
    return { ...view, models: [...view.models, ...pickable(endpoints)], leads: at(":leads", view.leads), agents: at(":agents", view.agents), ...(view.bot === undefined ? {} : { bot }) };
  }, [view, look, endpoints, picks, projectRef]);
}

/**
 * A pick changed here shows at once, until the hub's answer comes back; a refusal says why on the row. Picks made in
 * quick succession go to the hub in order, and only the newest one's answer settles the row, so an earlier one's
 * doesn't flick the picker back.
 */
function usePickSet(projectRef: ProjectRef | undefined) {
  const call = useHubCall();
  const layer = useDataLayer();
  const [shown, setShown] = useState<Partial<Record<AiPickPart, AiPick | null>>>({});
  const [problem, setProblem] = useState<Partial<Record<AiPickPart, string>>>({});
  const newest = useRef<Partial<Record<AiPickPart, number>>>({});
  const { look } = useProto();
  const set = (part: AiPickPart, pick: AiPick | null) => {
    if (look !== "today") return setPick(`${projectRef?.projectId ?? ""}:${part}`, pick);
    const n = (newest.current[part] ?? 0) + 1;
    newest.current[part] = n;
    const latest = () => newest.current[part] === n;
    setShown((s) => ({ ...s, [part]: pick }));
    setProblem((p) => ({ ...p, [part]: undefined }));
    call("ai_picks_set", { ...(projectRef ?? {}), part, pick })
      // Held until the reads have the hub's own word on it, so the picker doesn't flick back.
      .then(
        () => (latest() ? layer.queryClient.invalidateQueries({ predicate: (q) => q.queryKey[0] === "call" && q.queryKey[1] === "ai_picks_get" }) : undefined),
        (e: unknown) => {
          if (latest()) setProblem((p) => ({ ...p, [part]: errorText(e) }));
        },
      )
      .finally(() => {
        if (!latest()) return;
        setShown((s) => {
          const { [part]: _done, ...rest } = s;
          return rest;
        });
      });
  };
  return { shown, problem, set };
}

/** Settings › AI's Models: the workspace's Leads and Agents. */
export function WorkspaceModels() {
  const live = useLive();
  const admin = useAdministers();
  const read = useToolQuery("ai_picks_get", noInput, { enabled: live });
  const unconnected = useUnconnected();
  const { shown, problem, set } = usePickSet(undefined);
  const view = useWithEndpoints(read.data);
  const row = (v: AiPicksGetOutput, part: AiPickPart) => {
    const value = shown[part] ?? v[part];
    return {
      title: part === "leads" ? "Leads" : "Agents",
      hint: HINT[part].workspace,
      ...rowLine(v, value, problem[part], unconnected),
      data: { "data-pick": part },
      control: admin ? (
        <PickMenu view={v} part={part} value={value} unconnected={unconnected} disabled={!live} onChange={(p) => set(part, p ?? { auto: true })} />
      ) : (
        <Text tone="quiet">{pickWords(v, part, value)}</Text>
      ),
    };
  };
  return (
    // Marked by the old Profiles page's name: its links (#/settings/hub/profiles) land here.
    <SettingsSection title="Default models" reveal="hub.profiles" hint={LEAD_NOTE}>
      {read.error ? <GroupNote tone="danger">{`Couldn't read the models: ${errorText(read.error)}`}</GroupNote> : null}
      {view === undefined ? null : (
        <>
          <SettingsRow reveal="ai.leads" {...row(view, "leads")} />
          <SettingsRow reveal="ai.agents" {...row(view, "agents")} />
        </>
      )}
    </SettingsSection>
  );
}

const PICKS_READ = ["ai_picks_get"] as const;

/**
 * A bot's models (its Bot page, AI): Lead and Agents, each Workspace's until the bot pins its own, then `children` (how
 * many agents at once). Choosing the Lead switches its running lead at once; the row's line says how that goes
 * (`leadLine`), read again while it switches.
 */
export function BotModels({ projectRef, title = "Models", children }: { projectRef: ProjectRef; title?: string; children?: ReactNode }) {
  const live = useLive();
  const locked = useBotLocked();
  const read = useToolQuery("ai_picks_get", projectRef, { enabled: live });
  useSectionShown("settings.bot.ai", read.data !== undefined || read.isError, PICKS_READ);
  const unconnected = useUnconnected();
  const { shown, problem, set } = usePickSet(projectRef);
  const view = useWithEndpoints(read.data, projectRef);
  const choosing = "leads" in shown;
  useWhileSwitching(projectRef, live && view?.leadRestarting === true && view.leadSwitchError === undefined);
  const row = (v: AiPicksGetOutput, part: AiPickPart) => {
    const own = part in shown ? (shown[part] ?? undefined) : v.bot?.[part];
    const said = problem[part];
    const pick = locked ? (
      <Text tone="quiet">{own === undefined ? `Workspace's · ${pickWords(v, part, v[part])}` : pickWords(v, part, own)}</Text>
    ) : (
      <PickMenu
        view={v}
        part={part}
        value={own}
        workspace={v[part]}
        unconnected={unconnected}
        disabled={!live}
        again={part === "leads" && v.leadSwitchError !== undefined && !choosing}
        onChange={(p) => set(part, p)}
      />
    );
    return {
      title: part === "leads" ? "Lead" : "Agents",
      hint: `${HINT[part].bot}${locked ? ` ${BOT_ADMIN_ONLY}` : ""}`,
      ...(part === "leads" ? leadLine(v, own, said, choosing, unconnected) : rowLine(v, own, said, unconnected)),
      data: { "data-pick": part },
      control: pick,
    };
  };
  return (
    <SettingsSection title={title} reveal="agents.models" hint={LEAD_NOTE}>
      {read.error ? <GroupNote tone="danger">{`Couldn't read the models: ${errorText(read.error)}`}</GroupNote> : null}
      {view === undefined ? null : (
        <>
          <SettingsRow {...row(view, "leads")} />
          <SettingsRow {...row(view, "agents")} />
        </>
      )}
      {children}
    </SettingsSection>
  );
}

/** While the bot's lead switches, its picks are read again every few seconds, besides on the hub's events. */
function useWhileSwitching(projectRef: ProjectRef, switching: boolean) {
  const layer = useDataLayer();
  const { machineId, projectId } = projectRef;
  useEffect(() => {
    if (!switching) return;
    const again = setInterval(() => {
      void layer.queryClient.invalidateQueries({
        predicate: (q) => q.queryKey[0] === "call" && q.queryKey[1] === "ai_picks_get" && (q.queryKey[2] as Partial<ProjectRef> | undefined)?.projectId === projectId && (q.queryKey[2] as Partial<ProjectRef> | undefined)?.machineId === machineId,
      });
    }, SWITCH_READ_MS);
    return () => clearInterval(again);
  }, [layer, machineId, projectId, switching]);
}

const SWITCH_READ_MS = 3000;

/** The model a bot's Lead pick resolves to: its own, else the workspace's; Auto as what Auto runs leads on now. */
function leadTarget(view: AiPicksGetOutput, own: AiPick | undefined): AiModelRef | undefined {
  const pick = own ?? view.leads;
  return "model" in pick ? pick : view.autoLead;
}

const sameModel = (a: AiModelRef, b: AiModelRef): boolean => a.model === b.model && speedOf(a) === speedOf(b);

/**
 * A bot's Lead row's line, the first that holds: the pick the hub refused, in the danger's tone; why its lead couldn't
 * switch (`leadSwitchError`), in the danger's tone, the pick kept as chosen; that it is switching, from the model still
 * answering to the chosen one (also while the pick is on its way to the hub); then the confirmed running model,
 * even when it matches the saved pick. Keep any availability or speed note alongside it.
 */
function leadLine(
  view: AiPicksGetOutput,
  own: AiPick | undefined,
  problem: string | undefined,
  choosing: boolean,
  unconnected: ReadonlySet<AiCompany>,
): { line?: string; lineTone?: "danger" } {
  if (problem !== undefined) return { line: `Not changed: ${problem}`, lineTone: "danger" };
  const target = leadTarget(view, own);
  const running = view.leadRunning;
  const to = target === undefined ? "" : ` to ${pinWords(view.models, target)}`;
  if (!choosing && view.leadSwitchError !== undefined) return { line: `Couldn't switch${to}: ${view.leadSwitchError}`, lineTone: "danger" };
  if (choosing || view.leadRestarting === true) {
    const from = running === undefined || (target !== undefined && sameModel(running, target)) ? "" : ` · ${pinWords(view.models, running)} answers until then`;
    return { line: `Switching${to}…${from}` };
  }
  const note = rowLine(view, own, undefined, unconnected);
  if (running === undefined) return note;
  const status = `Runs on ${pinWords(view.models, running)}`;
  return { line: note.line ? `${status} · ${note.line}` : status };
}

/**
 * A pick's row's line: why the last change didn't take, in the danger's tone; else, quietly, why its model isn't offered
 * now (off in Settings › AI, or its company not connected), or that its Ultrafast runs in Fast here (no OpenAI API key).
 */
function rowLine(
  view: AiPicksGetOutput,
  pick: AiPick | undefined,
  problem: string | undefined,
  unconnected: ReadonlySet<AiCompany>,
): { line?: string; lineTone?: "danger" } {
  if (problem !== undefined) return { line: `Not changed: ${problem}`, lineTone: "danger" };
  const model = pick !== undefined && "model" in pick ? modelOf(view.models, pick) : undefined;
  if (model?.off === true) return { line: offWords(model, unconnected) };
  if (pick !== undefined && "model" in pick && pick.ultrafast === true && model !== undefined && !speedsOf(model).includes("ultrafast")) return { line: ULTRAFAST_AS_FAST };
  return {};
}

const NONE: ReadonlySet<AiCompany> = new Set();

/** The companies Settings › AI says aren't connected (`ai_models_get`); none while it is read. */
function useUnconnected(): ReadonlySet<AiCompany> {
  const live = useLive();
  const companies = useToolQuery("ai_models_get", noInput, { enabled: live }).data?.companies;
  return useMemo(() => (companies === undefined ? NONE : new Set(companies.filter((c) => !c.connected).map((c) => c.company))), [companies]);
}

/** The menu for one of a view's picks. With `workspace` (a bot's), its first entry is Workspace's; `value` undefined is that one, and picking it gives null. */
function PickMenu(props: {
  view: AiPicksGetOutput;
  part: AiPickPart;
  value: AiPick | undefined;
  workspace?: AiPick | undefined;
  unconnected: ReadonlySet<AiCompany>;
  disabled: boolean;
  again?: boolean;
  onChange: (p: AiPick | null) => void;
}) {
  const { view, part } = props;
  return (
    <ModelMenu
      label={`${part === "leads" ? "Leads" : "Agents"} think with`}
      models={view.models}
      unconnected={props.unconnected}
      auto={autoWords(view, part)}
      value={props.value}
      {...(props.workspace === undefined ? {} : { workspace: pickWords(view, part, props.workspace) })}
      disabled={props.disabled}
      again={props.again}
      onChange={props.onChange}
    />
  );
}
