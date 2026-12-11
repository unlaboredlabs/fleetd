// Models: what leads and agents think with. Settings › AI holds the workspace's two picks under the companies, and a
// bot's Agents page its own: Leads and Agents, each Auto (fleetd runs leads on the strongest model switched on, and a
// lead picks each agent's model per task) or one model pinned at a reasoning level, both picked in one menu
// (ModelMenu.tsx) that lists the models switched on in Settings › AI. A pin on a model switched off since keeps running
// on it, and its row says so, quietly. A bot's picks start
// at Workspace's, which follows the workspace's, and its Lead has Restart lead. Owners and admins change them; anyone
// else reads them in words.
// Reads `ai_picks_get`, writes `ai_picks_set`.
import { useMemo, useState, type ReactNode } from "react";
import type { AiCompany, AiPick, AiPickPart, AiPicksGetOutput, ProjectRef } from "../../../shared/contracts";
import { useData, useDataLayer, useSectionShown, useToolQuery } from "../../src/data/react";
import { Button, Text } from "../../ui";
import { useAdministers } from "../admin/role";
import { BOT_ADMIN_ONLY, useBotLocked } from "./botAdmin";
import { QUICK_SETTINGS } from "./botSettings";
import { errorText, useHubCall, useLive } from "./hub";
import { ModelMenu } from "./ModelMenu";
import { autoWords, modelOf, offWords, pickWords, speedsOf, ULTRAFAST_AS_FAST } from "./modelsModel";
import { GroupNote, SettingsRow, SettingsSection } from "./parts";
import s from "./settings.module.css";

const noInput = {};

const HINT: Record<AiPickPart, { workspace: string; bot: string }> = {
  leads: {
    workspace: "What every bot's lead thinks with. Auto runs them on the strongest model switched on below. A running lead switches the next time it's idle and keeps its chat.",
    bot: "What this bot's lead thinks with. Workspace's follows Leads in Settings › AI. A running lead switches the next time it's idle and keeps its chat.",
  },
  agents: {
    workspace:
      "What the agents a lead starts think with. Auto lets the lead pick per task from the models switched on below: the strongest for design and subtle work, a faster one for small, clear changes. Running agents keep theirs.",
    bot: "What the agents this bot's lead starts think with. Workspace's follows Agents in Settings › AI. Tell the lead in chat which kind of work wants which; it keeps that in the bot's instructions.",
  },
};

/** A pick changed here shows at once, until the hub's answer comes back; a refusal says why on the row. */
function usePickSet(projectRef: ProjectRef | undefined) {
  const call = useHubCall();
  const layer = useDataLayer();
  const [shown, setShown] = useState<Partial<Record<AiPickPart, AiPick | null>>>({});
  const [problem, setProblem] = useState<Partial<Record<AiPickPart, string>>>({});
  const set = (part: AiPickPart, pick: AiPick | null) => {
    setShown((s) => ({ ...s, [part]: pick }));
    setProblem((p) => ({ ...p, [part]: undefined }));
    call("ai_picks_set", { ...(projectRef ?? {}), part, pick })
      // Held until the reads have the hub's own word on it, so the picker doesn't flick back.
      .then(
        () => layer.queryClient.invalidateQueries({ predicate: (q) => q.queryKey[0] === "call" && q.queryKey[1] === "ai_picks_get" }),
        (e: unknown) => setProblem((p) => ({ ...p, [part]: errorText(e) })),
      )
      .finally(() =>
        setShown((s) => {
          const { [part]: _done, ...rest } = s;
          return rest;
        }),
      );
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
  const view = read.data;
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
    <SettingsSection title="Models" reveal="hub.profiles">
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
 * many agents at once). Restart lead before the Lead's picker switches it now rather than at its next idle moment, and
 * restarts a stuck one on the same model.
 */
export function BotModels({ projectRef, title = "Models", children }: { projectRef: ProjectRef; title?: string; children?: ReactNode }) {
  const live = useLive();
  const locked = useBotLocked();
  const read = useToolQuery("ai_picks_get", projectRef, { enabled: live });
  useSectionShown("settings.bot.ai", read.data !== undefined || read.isError, PICKS_READ);
  const unconnected = useUnconnected();
  const { shown, problem, set } = usePickSet(projectRef);
  const view = read.data;
  const restart = useRestart(projectRef, view);
  const row = (v: AiPicksGetOutput, part: AiPickPart) => {
    const own = part in shown ? (shown[part] ?? undefined) : v.bot?.[part];
    const said = problem[part] ?? (part === "leads" ? restart.problem : undefined);
    const pick = locked ? (
      <Text tone="quiet">{own === undefined ? `Workspace's · ${pickWords(v, part, v[part])}` : pickWords(v, part, own)}</Text>
    ) : (
      <PickMenu view={v} part={part} value={own} workspace={v[part]} unconnected={unconnected} disabled={!live} onChange={(p) => set(part, p)} />
    );
    return {
      title: part === "leads" ? "Lead" : "Agents",
      hint: `${HINT[part].bot}${locked ? ` ${BOT_ADMIN_ONLY}` : ""}`,
      ...rowLine(v, own, said, unconnected),
      data: { "data-pick": part },
      control:
        part === "agents" ? (
          pick
        ) : (
          <span className={s.leadControl}>
            {restart.waiting ? (
              <Text size="sm" tone="quiet">
                Restarts after its turn
              </Text>
            ) : (
              <Button size="sm" variant="ghost" disabled={!live || restart.busy} onClick={restart.go}>
                Restart lead
              </Button>
            )}
            {pick}
          </span>
        ),
    };
  };
  return (
    <SettingsSection title={title} reveal="agents.models">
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

/**
 * Restart lead (project_set leadRestart), and whether the bot's lead still waits on its turn to restart: ai_picks_get
 * says so for the bot (`leadRestarting`), read again as its lead starts (data/effects.ts). An older hub says it in
 * profiles_list's answer instead.
 */
function useRestart(projectRef: ProjectRef, view: AiPicksGetOutput | undefined) {
  const live = useLive();
  const call = useHubCall();
  const layer = useDataLayer();
  // Neither said: an older hub, or a lead with no restart ahead; profiles_list answers right in both. A workspace that
  // serves settings_quick is newer than ai_picks_get saying it, so it isn't asked again there.
  const sayRestarts = useData((d) => d.features.includes(QUICK_SETTINGS));
  const older = view !== undefined && !sayRestarts && view.leadRestarting === undefined && view.leadRestart === undefined;
  const oldWaiting = useToolQuery("profiles_list", { projectRef }, { enabled: live && older }).data?.leadRestarting === true;
  const waiting = view?.leadRestarting === true || (older && oldWaiting);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const go = () => {
    setBusy(true);
    setProblem(undefined);
    call("project_set", { ...projectRef, leadRestart: true })
      .then(
        () => layer.queryClient.invalidateQueries({ predicate: (q) => q.queryKey[0] === "call" && (q.queryKey[1] === "ai_picks_get" || q.queryKey[1] === "profiles_list") }),
        (e: unknown) => setProblem(errorText(e)),
      )
      .finally(() => setBusy(false));
  };
  return { waiting, busy, problem, go };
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
      onChange={props.onChange}
    />
  );
}
