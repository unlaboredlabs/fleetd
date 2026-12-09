// Models: what leads and agents think with. Settings › AI holds the workspace's two picks under the companies, and a
// bot's Agents page its own: Leads and Agents, each Auto (fleetd runs leads on the strongest model connected, and a
// lead picks each agent's model per task) or one model pinned, with a reasoning picker beside it. A bot's picks start
// at Workspace's, which follows the workspace's, and its Lead has Restart lead. Owners and admins change them; anyone
// else reads them in words.
// Reads `ai_picks_get`, writes `ai_picks_set`.
import { useState, type ReactNode } from "react";
import type { AiModel, AiPick, AiPickPart, AiPicksGetOutput, ProjectRef } from "../../../shared/contracts";
import { useDataLayer, useToolQuery } from "../../src/data/react";
import { Button, Select, Text, type SelectOption } from "../../ui";
import { useAdministers } from "../admin/role";
import { BOT_ADMIN_ONLY, useBotLocked } from "./botAdmin";
import { errorText, useHubCall, useLive } from "./hub";
import { AUTO, autoWords, EFFORT_WORD, effortsFor, modelOptions, pickKey, pickOf, pickWords, WORKSPACE } from "./modelsModel";
import { GroupNote, SettingsRow, SettingsSection } from "./parts";
import a from "./ai.module.css";
import s from "./settings.module.css";

const noInput = {};

const HINT: Record<AiPickPart, { workspace: string; bot: string }> = {
  leads: {
    workspace: "What every bot's lead thinks with. Auto runs them on the strongest model you have connected. A running lead switches the next time it's idle and keeps its chat.",
    bot: "What this bot's lead thinks with. Workspace's follows Leads in Settings › AI. A running lead switches the next time it's idle and keeps its chat.",
  },
  agents: {
    workspace:
      "What the agents a lead starts think with. Auto lets the lead pick per task from what you have connected: the strongest for design and subtle work, a faster one for small, clear changes. Running agents keep theirs.",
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
  const { shown, problem, set } = usePickSet(undefined);
  const view = read.data;
  const row = (v: AiPicksGetOutput, part: AiPickPart) => {
    const value = shown[part] ?? v[part];
    return {
      title: part === "leads" ? "Leads" : "Agents",
      hint: HINT[part].workspace,
      line: problem[part] === undefined ? undefined : `Not changed: ${problem[part]}`,
      lineTone: "danger" as const,
      data: { "data-pick": part },
      control: admin ? (
        <PickPair view={v} part={part} value={value} disabled={!live} onChange={(p) => set(part, p ?? { auto: true })} />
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

/**
 * A bot's models (its Bot page, AI): Lead and Agents, each Workspace's until the bot pins its own, then `children` (how
 * many agents at once). Restart lead before the Lead's picker switches it now rather than at its next idle moment, and
 * restarts a stuck one on the same model.
 */
export function BotModels({ projectRef, title = "Models", children }: { projectRef: ProjectRef; title?: string; children?: ReactNode }) {
  const live = useLive();
  const locked = useBotLocked();
  const read = useToolQuery("ai_picks_get", projectRef, { enabled: live });
  const { shown, problem, set } = usePickSet(projectRef);
  const view = read.data;
  const restart = useRestart(projectRef, view);
  const row = (v: AiPicksGetOutput, part: AiPickPart) => {
    const own = part in shown ? (shown[part] ?? undefined) : v.bot?.[part];
    const said = problem[part] ?? (part === "leads" ? restart.problem : undefined);
    const pick = locked ? (
      <Text tone="quiet">{own === undefined ? `Workspace's · ${pickWords(v, part, v[part])}` : pickWords(v, part, own)}</Text>
    ) : (
      <PickPair view={v} part={part} value={own} workspace={v[part]} disabled={!live} onChange={(p) => set(part, p)} />
    );
    return {
      title: part === "leads" ? "Lead" : "Agents",
      hint: `${HINT[part].bot}${locked ? ` ${BOT_ADMIN_ONLY}` : ""}`,
      line: said === undefined ? undefined : `Not changed: ${said}`,
      lineTone: "danger" as const,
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
  // Neither said: an older hub, or a lead with no restart ahead; profiles_list answers right in both.
  const older = view !== undefined && view.leadRestarting === undefined && view.leadRestart === undefined;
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

/** "Auto · Opus 5.5": the word, then what it means now, quiet. */
const quiet = (main: string, more: string) => (
  <>
    {main}
    {more === "" ? null : <span className={a.more}>{` · ${more}`}</span>}
  </>
);

/**
 * The model picker, and once a model is pinned, how hard it reasons beside it. With `workspace` (a bot's), its first
 * option is Workspace's, saying what that is; `value` undefined is that one, and picking it gives null.
 */
function PickPair(props: {
  view: AiPicksGetOutput;
  part: AiPickPart;
  value: AiPick | undefined;
  workspace?: AiPick | undefined;
  disabled: boolean;
  onChange: (p: AiPick | null) => void;
}) {
  const { view, part } = props;
  const who = part === "leads" ? "Leads" : "Agents";
  return (
    <ModelPick
      label={`${who} think with`}
      reasoningLabel={`${who}' reasoning`}
      models={view.models}
      auto={autoWords(view, part)}
      value={props.value}
      {...(props.workspace === undefined ? {} : { workspace: pickWords(view, part, props.workspace) })}
      disabled={props.disabled}
      onChange={props.onChange}
    />
  );
}

/**
 * One model picker for every pick of what thinks (Leads, Agents, a bot's, Review's second opinion): Auto, saying
 * what it runs on now, or one of `models` by company, with a reasoning picker beside a pinned one. With `workspace`
 * (what the workspace's pick is, in words), its first option is Workspace's; `value` undefined is that one, and
 * picking it gives null.
 */
export function ModelPick(props: {
  label: string;
  reasoningLabel: string;
  models: readonly AiModel[];
  auto: string;
  value: AiPick | undefined;
  workspace?: string;
  /**
   * Auto shows, unchecked, and can be picked: a person's pick the hub can't use now stands behind it until it is (a
   * picker sends nothing for its own value again).
   */
  autoAgain?: boolean;
  disabled: boolean;
  onChange: (p: AiPick | null) => void;
}) {
  const { models, value, onChange } = props;
  const options: SelectOption<string>[] = [
    // What the workspace's pick is shows in the open list only; closed, the picker says Workspace's.
    ...(props.workspace === undefined ? [] : [{ value: WORKSPACE, label: "Workspace's", textValue: "Workspace's", more: props.workspace }]),
    { value: AUTO, label: quiet("Auto", props.auto), textValue: "Auto" },
    ...modelOptions(models, value),
  ];
  const pinned = value !== undefined && "model" in value ? value : undefined;
  const efforts = pinned === undefined ? [] : effortsFor(models, pinned);
  return (
    <div className={a.pair}>
      <Select
        aria-label={props.label}
        className={a.model}
        value={props.autoAgain === true ? "" : value === undefined ? WORKSPACE : pickKey(value)}
        {...(props.autoAgain === true ? { placeholder: props.auto === "" ? "Auto" : `Auto · ${props.auto}` } : {})}
        options={options}
        disabled={props.disabled}
        onValueChange={(v) => {
          if (v === (value === undefined ? WORKSPACE : pickKey(value)) && props.autoAgain !== true) return;
          onChange(v === WORKSPACE ? null : pickOf(v, models, value));
        }}
      />
      {pinned === undefined || efforts.length === 0 ? (
        <span />
      ) : (
        <Select
          aria-label={props.reasoningLabel}
          className={a.reasoning}
          value={pinned.reasoning}
          options={efforts.map((r) => ({ value: r, label: `${EFFORT_WORD[r]} reasoning`, textValue: `${EFFORT_WORD[r]} reasoning` }))}
          disabled={props.disabled}
          onValueChange={(r) => {
            if (r !== pinned.reasoning) onChange({ ...pinned, reasoning: r });
          }}
        />
      )}
    </div>
  );
}
