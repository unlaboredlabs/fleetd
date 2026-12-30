// Settings › Bots › a bot's Bot tab (#/settings/projects?for=<machine>/<project>), in the order a person sets one up:
// its name, with its avatar opening its picture (Picture.tsx) and look (BotLook.tsx); its code, repos with their
// computer (RepoSetting.tsx, Computer.tsx), and its agents' environment variables (on a workspace with a vault, a
// line to them in its vault); its AI, the models it runs (Models.tsx) and how many agents at once (Agents.tsx, its
// Agents tab once); its rules, who merges its PRs (WhoMerges.tsx) and, while fleetd does, how (MergeMode.tsx), Ask me
// before it acts (Approvals.tsx), its card and purchases (Payments.tsx) and on fleetd's computers its spend limit (an
// admin's, admin/Limits.tsx); what it can use of Connections (connections/BotConnections.tsx) and its browser's sign-ins
// (Signins.tsx); and at its foot, Archive and Delete. Its skills and memory refresh are on its Memory tab.
// Reads project_settings_get; writes project_settings_set, project_env_set (through main, which
// seals each secret to the project machine's key), project_archive and project_remove. A secret's value is write-only: typed here once,
// sealed in main, and only its fingerprint ever comes back.
import { hostNames, projectHosts } from "../../../shared/gitHost";
import { useEffect, useState, type ReactNode } from "react";
import { Button, copyText, Dialog, Field, Input, Radio, RadioGroup, Switch, Text, Textarea, Truncate } from "../../ui";
import type { MemoryRefreshJob, ProjectEnvVar, ProjectSettings as Settings, ToolInput } from "../../../shared/contracts";
import { refreshRuns, refreshSchedule } from "../automations/model";
import type { ProjectEnvRequest } from "../../../shared/ipc";
import { SIMPLE_DESCRIPTION, withoutCode } from "../../../shared/simpleBot";
import { machineLabel, ownMachineHint, RUNNER_ID } from "../../../shared/providers";
import { CallError } from "../../src/data/queries";
import { useData, useDataLayer, useNoOwnMachine, useSectionShown } from "../../src/data/react";
import { useBotSettings } from "./botSettings";
import { projectKey } from "../../src/data/store";
import { RemoveProjectDialog, type RemoveTarget } from "../projects/RemoveProjectDialog";
import { archiveProject } from "../projects/actions";
import { when } from "../live/when";
import { navigate } from "../shell/navigation";
import { parseScope, projectRefOf, scopeKey, type Scope } from "./editor";
import { errorText, useHubCall, useLive, useRefetch, useShown } from "./hub";
import { BotConnections } from "../connections/BotConnections";
import { ApprovalsSetting } from "./Approvals";
import { BOT_ADMIN_ONLY, useBotLocked } from "./botAdmin";
import { BotLimitSetting } from "../admin/Limits";
import { PaymentsSetting } from "./Payments";
import { SigninsSetting } from "./Signins";
import { AddMenu, GroupNote, NoProject, PageHead, SettingsList, SettingsListRow, SettingsRow, SettingsSection, SwitchRow } from "./parts";
import { PictureSetting } from "./Picture";
import { BotLookSetting } from "./BotLook";
import { MergeModeSetting } from "./MergeMode";
import { HowChangesLandSection } from "./HowChangesLand";
import { BotModels } from "./Models";
import { AgentsAtOnce } from "./Agents";
import { Part } from "./Frames";
import { useReveal } from "./reveal";
import { ProjectAvatar } from "../projects/ProjectAvatar";
import { WhoMergesSetting } from "./WhoMerges";
import { mergeModeOf } from "./mergeModeModel";
import { mergesOf } from "./whoMergesModel";
import {
  chooseKind,
  countAfter,
  ENV_MAX,
  keptChoices,
  nameProblem,
  pastedVars,
  shownValue,
  totalProblem,
  unsavedWorktrees,
  valueProblem,
  type EnvKind,
  type KindChoices,
} from "./projectModel";
import { RepoSection } from "./RepoSetting";
import { isOwn } from "./repoModel";
import { replaceRoute, type SettingsRoute } from "./route";
import s from "./settings.module.css";
import { boxOf } from "./claudeModel";
import { vaultServed } from "./vaultModel";

type Echo = { ok: boolean; text: string };
type Ref = { machineId: string; projectId: string };
/** What the page shows before project_settings_get answers: the app's own summary of the project has it. */
type Shell = Pick<Settings, "machineId" | "projectId" | "title" | "workspaceRoot">;

/** Hands the changes to main, which seals each secret and calls project_env_set; throws the hub's error. */
function useEnvSubmit(ref: Ref) {
  const box = useData((d) => boxOf(d.machines[ref.machineId]));
  const { hub } = useDataLayer();
  const refetch = useRefetch();
  return async (set: ProjectEnvRequest["set"], remove: ProjectEnvRequest["remove"]) => {
    const out = await window.fleetd.secret.projectEnv(hub, { ...ref, ...(box === undefined ? {} : { boxPubKey: box }), set, remove });
    if (!out.ok) throw new CallError(out.error);
    refetch(["project_settings_get"]);
  };
}

export function ProjectSettings({ route }: { route: SettingsRoute }) {
  const live = useLive();
  const shown = useShown();
  const scope: Scope | null = route.for ? parseScope(route.for) : null;
  const ref = scope ? projectRefOf(scope) : undefined;
  const key = scope ? scopeKey(scope) : null;
  const tab = route.tab === "rules" ? "rules" : "projects";

  useEffect(() => {
    replaceRoute({ tab, for: key });
  }, [key, tab]);

  // Every section shows from the workspace's quick answer; its machine's (Delete's working copies) fills in after.
  const read = useBotSettings(ref, { enabled: live });
  const summary = useData((d) => (ref ? d.projects[projectKey(ref)] : undefined));
  // A repo's checkout that a bot holds, reached by its id, is no bot: its bot's settings open instead, never a page
  // offering Who merges for it (W791, fleetd cloud: Who merges set on a checkout changed nothing).
  const holder = useData((d) =>
    ref
      ? Object.values(d.projects).find(
          (p) => !(p.machineId === ref.machineId && p.projectId === ref.projectId) && (p.repos ?? []).some((r) => r.checkout.machineId === ref.machineId && r.checkout.projectId === ref.projectId),
        )
      : undefined,
  );
  const holderKey = holder ? `${holder.machineId}/${holder.projectId}` : null;
  useEffect(() => {
    if (holderKey !== null) replaceRoute({ tab, for: holderKey });
  }, [holderKey, tab]);

  if (!shown) {
    return (
      <div className={s.scroll} data-screen="settings.projects">
        <div className={s.column}>
          <PageHead title="Bots" />
          <Text tone="quiet">Not connected. Connect to a workspace to change its bots' settings.</Text>
        </div>
      </div>
    );
  }
  const got = read.data?.settings;
  const settings = got && ref && got.projectId === ref.projectId && got.machineId === ref.machineId ? got : undefined;
  // The page shows at once from the app's summary; what only the hub's answer has fills in its own row.
  const project: Shell | undefined = settings ?? summary;
  return (
    <div className={s.scroll} data-screen="settings.projects">
      <div className={s.column}>
        <PageHead title={tab === "rules" ? "Rules & access" : "General"} />
        {ref === undefined ? <NoProject /> : null}
        {/* One plain line: the workspace's own words (a call and its arguments) stay behind Copy details. */}
        {read.failed ? (
          <SettingsSection data={{ "data-settings-failed": "" }}>
            <GroupNote
              tone="danger"
              action={
                <span className={s.inline}>
                  <Button onClick={() => void copyText(errorText(read.error))}>Copy details</Button>
                  <Button onClick={() => void read.retry()}>Try again</Button>
                </span>
              }
            >
              {`Couldn't load ${summary ? `${summary.title}'s` : "this bot's"} settings.`}
            </GroupNote>
          </SettingsSection>
        ) : null}
        {project && ref && !read.failed ? tab === "rules" ? (
          <BotRules projectRef={ref} settings={settings} />
        ) : (
          <ProjectPage
            key={key}
            project={project}
            settings={settings}
            readOnly={read.data?.readOnly === true}
            machineAnswered={read.machineAnswered}
            refresh={async () => (await read.refetch()).data?.settings}
            onDeleted={() => navigate({ id: "settings", tab: "projects" })}
          />
        ) : ref && !read.failed ? (
          <Text tone="quiet">Loading…</Text>
        ) : null}
      </div>
    </div>
  );
}

function BotRules({ projectRef: ref, settings }: { projectRef: Ref; settings: Settings | undefined }) {
  const summary = useData((state) => state.projects[projectKey(ref)]);
  const locked = useBotLocked();
  const hosts = projectHosts(summary?.repos);
  return (
    <>
      <SettingsSection title="Rules" intro={locked ? BOT_ADMIN_ONLY : undefined}>
        {withoutCode(summary) ? null : (
          <WhoMergesSetting host={hostNames(hosts)} projectRef={ref} merges={mergesOf(summary)} rules={settings?.mergeRules} locked={locked} />
        )}
        {/* How it merges is fleetd's choice to make only while fleetd merges. */}
        {mergesOf(summary) === "fleetd" && !withoutCode(summary) ? (
          <MergeModeSetting hosts={hosts} projectRef={ref} mode={mergeModeOf(summary)} upToDate={settings ? (settings.upToDate ?? []) : undefined} shared={settings?.mergeShared} locked={locked} />
        ) : null}
        {summary?.proofByUse !== undefined && !withoutCode(summary) ? <ProofSetting projectRef={ref} on={summary.proofByUse} /> : null}
        <ApprovalsSetting projectRef={ref} locked={locked} />
        <PaymentsSetting projectRef={ref} locked={locked} />
        <BotLimitSetting projectId={ref.projectId} administers={!locked} />
      </SettingsSection>
      {withoutCode(summary) ? null : <HowChangesLandSection projectRef={ref} entries={settings?.landing} locked={locked} />}
      <SettingsSection title="It can use">
        <BotConnections projectRef={ref} />
        <SigninsSetting projectRef={ref} kept={settings?.signinsKept} />
      </SettingsSection>
    </>
  );
}

/**
 * Delete opens only on a fresh list of the project's worktrees, so the confirm names every one with uncommitted
 * changes: while its machine is offline, too old, or can't list them, Delete is off and says why. A project whose
 * machine was removed has no worktrees anywhere: its Delete only forgets it in fleetd (RemoveProjectDialog's `gone`).
 * Until project_settings_get answers (`settings` undefined) the page shows from `project`, the app's summary, and each
 * row that needs the answer keeps its place: its count, its computer and Delete fill in when it comes. The
 * workspace's quick answer fills all but Delete, which waits for its machine's (`machineAnswered`).
 */
function ProjectPage(props: {
  project: Shell;
  settings: Settings | undefined;
  readOnly: boolean;
  /** Its machine has answered (its working copies), not only the workspace. */
  machineAnswered: boolean;
  refresh: () => Promise<Settings | undefined>;
  onDeleted: () => void;
}) {
  const { project, settings, machineAnswered, refresh, onDeleted } = props;
  const ref = { machineId: project.machineId, projectId: project.projectId };
  const summary = useData((d) => d.projects[projectKey(ref)]);
  const vault = useData((d) => vaultServed(d.features));
  // A member sees its safety settings and Delete, off, with one line saying so.
  const locked = useBotLocked();
  // A folder rather than a git repo: the hub knows no repo of its own.
  const hosts = projectHosts(summary?.repos);
  const noCode = withoutCode(summary);
  const limitedIssues = hosts.some((host) => !host.can.issues);
  const plain = !(summary?.repos ?? []).some((r) => isOwn(r, ref));
  const [deleting, setDeleting] = useState<RemoveTarget | null>(null);
  const [looking, setLooking] = useState(false);
  const [checking, setChecking] = useState(false);
  const [blocked, setBlocked] = useState<string | null>(null);
  const reading = settings === undefined;
  // Its variables (their count, in a vault) and its rules come with the bot's settings.
  useSectionShown("settings.bot.env", !reading, SETTINGS_READ);
  // Until its machine answers, Delete stays off with no line: most answer in a moment.
  const listing = !reading && !machineAnswered;
  const unknown = settings === undefined || listing || settings.worktrees !== undefined ? null : (settings.worktreesUnknown ?? "its machine hasn't listed its working copies yet.");
  const open = async () => {
    setChecking(true);
    setBlocked(null);
    const fresh = await refresh().catch(() => undefined);
    setChecking(false);
    if (fresh?.worktrees === undefined) {
      setBlocked(`Its working copies can't be listed right now: ${fresh?.worktreesUnknown ?? "the workspace didn't answer."} Delete it once they can, so no unsaved work is lost without you seeing it.`);
      return;
    }
    setDeleting({
      ...ref,
      title: fresh.title,
      path: fresh.workspaceRoot,
      deleting: { unsaved: unsavedWorktrees(fresh).map((w) => ({ path: w.path, branch: w.branch })), plain },
    });
  };
  const shell = summary ?? { ...ref, title: project.title };
  return (
    <>
      <SettingsSection title="Bot profile">
        <NameSetting
          project={project}
          look={
            <button type="button" className={s.lookButton} aria-label="Change its picture and look" title="Change its picture and look" aria-expanded={looking} onClick={() => setLooking(!looking)}>
              <ProjectAvatar project={shell} size={28} />
            </button>
          }
        >
          {looking ? (
            <div className={s.lookPanel}>
              <PictureSetting project={shell} />
              <BotLookSetting project={shell} />
            </div>
          ) : null}
        </NameSetting>
        {summary?.simpleMode !== undefined ? <SimpleSetting key={projectKey(ref)} projectRef={ref} on={summary.simpleMode} /> : null}
      </SettingsSection>
      <RepoSection project={project} settings={settings}>
        {noCode && !settings?.env.length ? null : vault ? (
          <EnvInVault count={settings?.env.length} projectRef={ref} />
        ) : settings ? (
          <EnvSetting env={settings.env} projectRef={ref} />
        ) : (
          <SettingsRow
            reveal="projects.env"
            title="Environment variables"
            hint="Given to every agent the bot starts. Secrets are never shown again."
            control={<AddMenu label="Add variable" disabled items={[]} />}
          />
        )}
        {noCode ? null : limitedIssues && !hosts.some((host) => host.can.issues) ? (
          <SettingsRow title="Start orders from issues" line="GitHub only for now." />
        ) : summary?.issueOrders !== undefined ? (
          <IssueOrdersSetting projectRef={ref} on={summary.issueOrders} limited={limitedIssues} />
        ) : null}
      </RepoSection>
      {/* Its Agents tab once: a link to it lands here (route.ts). */}
      <Part reveal="agents" screen="settings.agents">
        <BotModels projectRef={ref} title={noCode ? "Models" : "Models & limits"}>
          {noCode ? null : <AgentsAtOnce projectRef={ref} />}
          {/* A bot on fleetd's computers has no machine to keep to, but one left on by a removed machine needs its way off. */}
          {settings?.ownMachinesOnly === true || (!noCode && settings?.ownMachinesOnly === false && ref.machineId !== RUNNER_ID) ? (
            <OwnMachineSetting projectRef={ref} on={settings.ownMachinesOnly} locked={locked || props.readOnly} />
          ) : null}
        </BotModels>
      </Part>
      {/* The foot: Archive, and Delete for an admin, which says why while it can't open yet. */}
      <SettingsSection part="foot" bare>
        <div className={s.foot}>
          <ArchiveSetting projectRef={ref} title={project.title} archivedAt={summary?.archivedAt} />
          {locked ? null : (
            <Revealed reveal="projects.delete">
              <button type="button" className={s.footDanger} disabled={reading || listing || unknown !== null || checking} onClick={() => void open()}>
                {checking ? "Checking its working copies…" : "Delete bot…"}
              </button>
            </Revealed>
          )}
          {!locked && unknown !== null ? <span>{`Delete opens once its working copies are checked: ${unknown}`}</span> : null}
        </div>
        <Problem text={blocked} />
      </SettingsSection>
      <RemoveProjectDialog project={deleting} onClose={() => setDeleting(null)} onRemoved={onDeleted} />
    </>
  );
}

/** The calls a section of the bot's page waits for: its settings. */
const SETTINGS_READ = ["project_settings_get"] as const;

function useSave() {
  const hubCall = useHubCall();
  const refetch = useRefetch();
  const [busy, setBusy] = useState(false);
  const [echo, setEcho] = useState<Echo | null>(null);
  const save = (input: ToolInput<"project_settings_set">, done: string) => {
    setBusy(true);
    setEcho(null);
    hubCall("project_settings_set", input).then(
      () => {
        setBusy(false);
        setEcho({ ok: true, text: done });
        refetch(["project_settings_get"]);
      },
      (e: unknown) => {
        setBusy(false);
        setEcho({ ok: false, text: errorText(e) });
      },
    );
  };
  return { busy, echo, save };
}

/** What a save did, as its row's line (its `lineTone` the echo's): read out as it appears. */
function EchoText({ echo }: { echo: Echo }) {
  return (
<span role={echo.ok ? "status" : "alert"}>{echo.text}</span>
  );
}

function Problem({ text }: { text: string | null }) {
  if (text === null) return null;
  return (
    <div role="alert">
      <Text tone="danger">{text}</Text>
    </div>
  );
}

function NameSetting({ project, look, children }: { project: Shell; look: ReactNode; children: ReactNode }) {
  const [draft, setDraft] = useState(project.title);
  const { busy, echo, save } = useSave();
  const title = draft.trim();
  // Rename shows once the name differs; an empty one says why it can't be saved.
  const dirty = draft !== project.title;
  return (
    <SettingsRow
      reveal="projects.name"
      title="Name"
      hint="How fleetd shows the bot. Its folder keeps its own name."
      lineTone={echo !== null && !echo.ok ? "danger" : "quiet"}
      line={
        <>
          {echo !== null ? (
            <span className={s.lineBlock}>
              <EchoText echo={echo} />
            </span>
          ) : dirty && title === "" ? (
            <span className={s.lineBlock}>A bot needs a name.</span>
          ) : null}
        </>
      }
      control={
        <>
          {look}
          <Input aria-label="Bot name" className={s.nameField} value={draft} maxLength={200} onChange={(e) => setDraft(e.target.value)} />
          {dirty ? (
            <Button
              variant="primary"
              disabled={busy || title === "" || title === project.title}
              onClick={() => save({ machineId: project.machineId, projectId: project.projectId, title }, `Renamed to ${title}.`)}
            >
              {busy ? "Saving…" : "Rename"}
            </Button>
          ) : null}
        </>
      }
    >
      {children}
    </SettingsRow>
  );
}

/**
 * Issues are orders (`issueOrders`, on by default; shown once the bot has a repo on GitHub): a GitHub issue in its repos
 * that someone with write access labels `fleetd` opens an order.
 */
function IssueOrdersSetting({ projectRef, on, limited }: { limited: boolean; projectRef: Ref; on: boolean }) {
  const hubCall = useHubCall();
  const [picked, setPicked] = useState<{ on: boolean; over: boolean } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const shown = picked !== null && picked.over === on ? picked.on : on;
  const flip = (next: boolean) => {
    const mine = { on: next, over: on };
    setPicked(mine);
    setProblem(null);
    hubCall("project_settings_set", { ...projectRef, issueOrders: next }).catch((e: unknown) => {
      setPicked((p) => (p === mine ? null : p));
      setProblem(errorText(e));
    });
  };
  return (
    <SwitchRow
      title="Start orders from GitHub issues"
      hint="When someone with write access adds the fleetd label to an issue in its repos, the bot starts an order for it. fleetd comments on the issue when it starts and when its PR lands."
      checked={shown}
      line={problem !== null ? <span role="alert">{problem}</span> : limited ? "GitHub only for now." : null}
      lineTone={problem === null ? "quiet" : "danger"}
      onCheckedChange={flip}
    />
  );
}

function OwnMachineSetting({ projectRef, on, locked }: { projectRef: Ref; on: boolean; locked: boolean }) {
  const hubCall = useHubCall();
  const refetch = useRefetch();
  const machine = useData((data) => machineLabel(data.machines, projectRef.machineId));
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const flip = async (next: boolean) => {
    setBusy(true);
    setProblem(null);
    try {
      await hubCall("project_settings_set", { ...projectRef, ownMachinesOnly: next });
      refetch(["project_settings_get"]);
    } catch (error) {
      setProblem(errorText(error));
    } finally {
      setBusy(false);
    }
  };
  return (
    <SwitchRow
      title="Use only this bot's machine"
      hint={ownMachineHint(projectRef.machineId, machine)}
      checked={on}
      disabled={locked || busy}
      line={problem ? <span role="alert">{problem}</span> : locked ? BOT_ADMIN_ONLY : null}
      lineTone={problem ? "danger" : "quiet"}
      onCheckedChange={(next) => void flip(next)}
    />
  );
}

/**
 * Checks on screens (`proofByUse`, off by default): its lead writes user steps into the briefs of orders that change
 * what users see, and a user agent tries them on each PR's build before it merges.
 */
function ProofSetting({ projectRef, on }: { projectRef: Ref; on: boolean }) {
  const hubCall = useHubCall();
  const [picked, setPicked] = useState<{ on: boolean; over: boolean } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const shown = picked !== null && picked.over === on ? picked.on : on;
  const flip = (next: boolean) => {
    const mine = { on: next, over: on };
    setPicked(mine);
    setProblem(null);
    hubCall("project_settings_set", { ...projectRef, proofByUse: next }).catch((e: unknown) => {
      setPicked((p) => (p === mine ? null : p));
      setProblem(errorText(e));
    });
  };
  return (
    <SwitchRow
      reveal="projects.proof"
      title="Check changes on screens before merge"
      checked={shown}
      line={problem !== null ? <span role="alert">{problem}</span> : null}
      lineTone="danger"
      onCheckedChange={flip}
    />
  );
}

function SimpleSetting({ projectRef, on }: { projectRef: Ref; on: boolean }) {
  const hubCall = useHubCall();
  const live = useLive();
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string>();
  return (
    <SwitchRow
      reveal="projects.simple"
      title="Simple"
      checked={on}
      disabled={!live || saving}
      line={problem ? <span role="alert">{problem}</span> : SIMPLE_DESCRIPTION}
      lineTone={problem ? "danger" : "quiet"}
      onCheckedChange={(simpleMode) => {
        setProblem(undefined);
        setSaving(true);
        void hubCall("project_settings_set", { ...projectRef, simpleMode })
          .catch((error: unknown) => setProblem(errorText(error)))
          .finally(() => setSaving(false));
      }}
    />
  );
}

/** A foot item a search or a link lands on. */
function Revealed({ reveal, children }: { reveal: string; children: ReactNode }) {
  const ref = useReveal<HTMLSpanElement>(reveal);
  return <span ref={ref}>{children}</span>;
}

/** Archive: out of the sidebar with its lead stopped and everything kept; Bring back puts it back as it was. */
function ArchiveSetting({ projectRef, title, archivedAt }: { projectRef: Ref; title: string; archivedAt: string | undefined }) {
  const layer = useDataLayer();
  const [busy, setBusy] = useState(false);
  // Day-grained, so nothing ticks.
  const [now] = useState(() => Date.now());
  const archived = archivedAt !== undefined;
  const act = async () => {
    setBusy(true);
    await archiveProject(layer, { ...projectRef, title }, !archived);
    setBusy(false);
  };
  return (
    <Revealed reveal="projects.archive">
      {archived ? <span>{`Archived ${when(archivedAt, now)}. `}</span> : null}
      <button
        type="button"
        disabled={busy}
        title={archived ? undefined : "Takes it out of the sidebar and stops its lead. Its chat, memory, folder and settings stay, and it comes back as it was."}
        onClick={() => void act()}
      >
        {busy ? (archived ? "Bringing it back…" : "Archiving…") : archived ? "Bring back" : "Archive bot"}
      </button>
    </Revealed>
  );
}

/**
 * The nightly memory refresh, always on: on the project's Memory, beside the memory it tidies, with its
 * hour and runs (automation_list's job, when the hub lists it) and Run now.
 */
export function MemoryRefreshSetting({ settings, job }: { settings: Settings; job: MemoryRefreshJob | undefined }) {
  const hubCall = useHubCall();
  const refetch = useRefetch();
  const [ran, setRan] = useState<Echo | null>(null);
  const running = job?.lastRun?.state === "running";
  const run = () => {
    setRan(null);
    hubCall("memory_refresh_run", { projectRef: { machineId: settings.machineId, projectId: settings.projectId } }).then(
      (out) => {
        setRan({ ok: true, text: out.why ? `Not run: ${out.why}` : "Refreshing: a line in the chat lists what it changed." });
        refetch(["automation_list"]);
      },
      (e: unknown) => setRan({ ok: false, text: errorText(e) }),
    );
  };
  return (
    <SettingsRow
      title="Refresh now"
      hint={`${job ? refreshSchedule(job) : "Every night"} when there was chat or work, the lead adds what it missed to memory, merges repeats, removes what's no longer true, and lists the changes in the chat, each with Undo.`}
      lineTone={ran !== null && !ran.ok ? "danger" : "quiet"}
      line={ran !== null ? <EchoText echo={ran} /> : job ? `${refreshRuns(job)}.` : null}
      control={
        <Button variant="secondary" disabled={running} onClick={run}>
          {running ? "Refreshing…" : "Run now"}
        </Button>
      }
    />
  );
}

/**
 * On a hub with a vault, the project's variables live in its Vault tab: one line here says so and links there. Its
 * count is an ellipsis until the hub answers.
 */
function EnvInVault({ count, projectRef }: { count: number | undefined; projectRef: Ref }) {
  return (
    <SettingsRow
      reveal="projects.env"
      title="Environment variables"
      hint="Given to every agent the bot starts. They are kept in the bot's vault."
      line={count === undefined ? "…" : count === 0 ? "None yet." : `${String(count)} ${count === 1 ? "variable" : "variables"}.`}
      control={
        <Button variant="secondary" onClick={() => navigate({ id: "settings", tab: "project-vault", for: `${projectRef.machineId}/${projectRef.projectId}` })}>
          Open Vault
        </Button>
      }
    />
  );
}

type Editing = { kind: "new" } | { kind: "edit"; v: ProjectEnvVar } | { kind: "paste" } | { kind: "remove"; v: ProjectEnvVar };

function EnvSetting({ env, projectRef }: { env: ReadonlyArray<ProjectEnvVar>; projectRef: Ref }) {
  const [editing, setEditing] = useState<Editing | null>(null);
  const [echo, setEcho] = useState<Echo | null>(null);
  const submit = useEnvSubmit(projectRef);
  const done = (text: string) => {
    setEditing(null);
    setEcho({ ok: true, text });
  };
  const full = env.length >= ENV_MAX;
  return (
    <SettingsRow
      reveal="projects.env"
      title="Environment variables"
      hint="Given to every agent the bot starts. Secrets are never shown again."
      line={echo !== null ? <EchoText echo={echo} /> : full ? `It holds the most it can, ${String(ENV_MAX)}: remove one to add another.` : null}
      lineTone={echo !== null && !echo.ok ? "danger" : "quiet"}
      control={
        <AddMenu
          label="Add variable"
          items={[
            { label: "New variable…", disabled: full, onSelect: () => setEditing({ kind: "new" }) },
            { label: "Paste .env…", onSelect: () => setEditing({ kind: "paste" }) },
          ]}
        />
      }
    >
      {env.length === 0 ? null : (
        <SettingsList label="Environment variables">
          {env.map((v) => (
            <SettingsListRow
              key={v.name}
              label={v.name}
              name={
                <Text mono size="sm">
                  {v.name}
                </Text>
              }
              controls={
                <>
                  <Button variant="ghost" onClick={() => setEditing({ kind: "edit", v })}>
                    Edit
                  </Button>
                  <Button variant="ghost" onClick={() => setEditing({ kind: "remove", v })}>
                    Remove
                  </Button>
                </>
              }
            >
              <Truncate size="sm" tone="quiet" mono>
                {shownValue(v)}
              </Truncate>
            </SettingsListRow>
          ))}
        </SettingsList>
      )}
      {editing?.kind === "new" || editing?.kind === "edit" ? (
        <EnvEditor
          env={env}
          editing={editing.kind === "edit" ? editing.v : null}
          taken={env.map((v) => v.name)}
          onClose={() => setEditing(null)}
          onSave={async (v) => {
            await submit([v], []);
            done(`Saved ${v.name}. New agents get it.`);
          }}
        />
      ) : null}
      {editing?.kind === "paste" ? (
        <PasteEnv
          env={env}
          onClose={() => setEditing(null)}
          onSave={async (vars) => {
            await submit(vars, []);
            done(`Saved ${vars.length} ${vars.length === 1 ? "variable" : "variables"}. New agents get them.`);
          }}
        />
      ) : null}
      {editing?.kind === "remove" ? (
        <ConfirmRemove
          v={editing.v}
          onClose={() => setEditing(null)}
          onRemove={async () => {
            await submit([], [editing.v.name]);
            done(`Removed ${editing.v.name}. Agents already running keep it until they next start.`);
          }}
        />
      ) : null}
    </SettingsRow>
  );
}

/** Runs `save`, keeping the dialog open with the hub's error when it fails. */
function useAttempt() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const attempt = (save: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    save().then(
      () => setBusy(false),
      (e: unknown) => {
        setBusy(false);
        setError(errorText(e));
      },
    );
  };
  return { busy, error, attempt };
}

function EnvEditor(props: {
  env: ReadonlyArray<ProjectEnvVar>;
  editing: ProjectEnvVar | null;
  taken: readonly string[];
  onClose: () => void;
  onSave: (v: ProjectEnvRequest["set"][number]) => Promise<void>;
}) {
  const was = props.editing;
  const ours = useNoOwnMachine();
  const [name, setName] = useState(was?.name ?? "");
  const [kind, setKind] = useState<EnvKind>(was?.kind === "secret" ? "secret" : "plain");
  // A secret's value never comes back: editing one means typing a new one.
  const [value, setValue] = useState(was?.kind === "plain" ? (was.value ?? "") : "");
  const { busy, error, attempt } = useAttempt();
  const n = name.trim();
  const nameIssue = was ? null : n !== "" && props.taken.includes(n) ? `${n} is already set: edit it instead.` : n === "" ? null : nameProblem(n);
  const valueIssue = valueProblem(value, kind) ?? (n === "" ? null : totalProblem(props.env, [{ name: n, value }]));
  const ready = n !== "" && nameIssue === null && valueIssue === null && !busy;
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && !busy && props.onClose()}
      title={was ? `Edit ${was.name}` : "Add a variable"}
      description={kind === "secret" ? `Stored encrypted${ours ? "" : " on the workspace's machines"}. Never shown again.` : "Shown here and kept by the workspace."}
      footer={
        <>
          <Button onClick={props.onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" disabled={!ready} onClick={() => attempt(() => props.onSave({ kind, name: n, value }))}>
            {busy ? "Saving…" : "Save"}
          </Button>
        </>
      }
    >
      <div className={s.stack}>
        <Field label="Name" error={nameIssue}>
          <Input mono value={name} disabled={was !== null || busy} autoComplete="off" spellCheck={false} placeholder="DATABASE_URL" onChange={(e) => setName(e.target.value)} />
        </Field>
        <RadioGroup className={s.radios} value={kind} onValueChange={(v) => setKind(v === "secret" ? "secret" : "plain")} aria-label="Kind">
          <Radio value="plain" label="Plain" />
          <Radio value="secret" label="Secret" />
        </RadioGroup>
        <Field
          label="Value"
          error={value === "" ? null : valueIssue}
          description={was?.kind === "secret" ? `Saved, fingerprint ${was.fingerprint ?? "unknown"}. Type a new value to replace it.` : undefined}
        >
          {/* Any number of lines, so a certificate chain or a key file pastes as it is; a secret's characters show as dots. */}
          <Textarea
            mono
            className={kind === "secret" ? s.secretValue : undefined}
            data-secret={kind === "secret" ? "" : undefined}
            value={value}
            minRows={1}
            maxRows={12}
            autoComplete="off"
            spellCheck={false}
            disabled={busy}
            onChange={(e) => setValue(e.target.value)}
          />
        </Field>
        <Problem text={error} />
      </div>
    </Dialog>
  );
}

function PasteEnv(props: { env: ReadonlyArray<ProjectEnvVar>; onClose: () => void; onSave: (vars: ProjectEnvRequest["set"]) => Promise<void> }) {
  const [text, setText] = useState("");
  const [kinds, setKinds] = useState<KindChoices>(() => new Map());
  const { busy, error, attempt } = useAttempt();
  const vars = pastedVars(text, kinds);
  const good = vars.filter((v) => v.problem === null);
  const over = countAfter(props.env, good.map((v) => v.name)) > ENV_MAX;
  const total = totalProblem(props.env, good);
  const replaced = good.filter((v) => props.env.some((e) => e.name === v.name)).length;
  return (
    <Dialog
      open
      wide
      onOpenChange={(open) => !open && !busy && props.onClose()}
      title="Paste a .env"
      description="Each variable starts as a secret. A variable already set is replaced."
      footer={
        <>
          <Button onClick={props.onClose} disabled={busy}>
            Cancel
          </Button>
          <Button
            variant="primary"
            disabled={busy || good.length === 0 || over || total !== null}
            onClick={() => attempt(() => props.onSave(good.map((v) => ({ kind: v.kind, name: v.name, value: v.value }))))}
          >
            {busy ? "Saving…" : `Add ${good.length} ${good.length === 1 ? "variable" : "variables"}`}
          </Button>
        </>
      }
    >
      <div className={s.stack}>
        <Textarea
          mono
          aria-label=".env contents"
          value={text}
          minRows={6}
          maxRows={16}
          placeholder={"DATABASE_URL=postgres://localhost/app\nSTRIPE_KEY=sk_test_…"}
          onChange={(e) => {
            const next = e.target.value;
            setText(next);
            setKinds((was) => keptChoices(was, next));
          }}
        />
        {vars.length > 0 ? (
          <div role="list" aria-label="Variables to add" className={s.stack}>
            {vars.map((v) => (
              <div key={v.name} role="listitem" className={s.inline}>
                <Text mono size="sm" strong>
                  {v.name}
                </Text>
                <Switch
                  label="Secret"
                  checked={v.kind === "secret"}
                  disabled={busy}
                  onCheckedChange={(on) => setKinds((was) => chooseKind(was, v, on ? "secret" : "plain"))}
                />
                {v.problem ? (
                  <Text size="xs" tone="danger">
                    {v.problem}
                  </Text>
                ) : null}
              </div>
            ))}
          </div>
        ) : null}
        {replaced > 0 ? (
          <Text size="sm" tone="quiet">
            {replaced} already set: {replaced === 1 ? "it is" : "they are"} replaced.
          </Text>
        ) : null}
        {over ? (
          <Text size="sm" tone="danger">
            A bot takes at most {ENV_MAX} variables.
          </Text>
        ) : null}
        {total !== null ? (
          <Text size="sm" tone="danger">
            {total}
          </Text>
        ) : null}
        <Problem text={error} />
      </div>
    </Dialog>
  );
}

function ConfirmRemove(props: { v: ProjectEnvVar; onClose: () => void; onRemove: () => Promise<void> }) {
  const { busy, error, attempt } = useAttempt();
  const ours = useNoOwnMachine();
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && !busy && props.onClose()}
      title={`Remove ${props.v.name}?`}
      description={props.v.kind === "secret" ? `Its value is deleted${ours ? "" : " from the machine"}; set it again to bring it back.` : "New agents of the bot start without it."}
      footer={
        <>
          <Button onClick={props.onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="danger" disabled={busy} onClick={() => attempt(props.onRemove)}>
            {busy ? "Removing…" : "Remove"}
          </Button>
        </>
      }
    >
      <Problem text={error} />
    </Dialog>
  );
}
