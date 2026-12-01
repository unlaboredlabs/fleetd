// Settings › Projects › Project (#/settings/projects?for=<machine>/<project>, the project picked in the sidebar): its
// picture (Picture.tsx), its bot's shape and color (BotLook.tsx), its name, its repos with their computer (RepoSetting.tsx, SetupSetting.tsx),
// its agents' environment variables (on a hub with a vault, a line linking to its Vault tab), who merges its PRs (WhoMerges.tsx), how (MergeMode.tsx) and how deeply they're reviewed (Review.tsx), approvals (Approvals.tsx), what it uses of
// Connections (connections/BotConnections.tsx), on fleetd's computers its spend limit (an admin's, admin/Limits.tsx), its browser's sign-ins and a way to its skills
// (Signins.tsx), its card and purchases (Payments.tsx), archiving it and deleting it, and the tagged chat's trial switch. Its memory refresh is on its
// Instructions & memory. Reads project_settings_get; writes project_settings_set, project_env_set (through main, which
// seals each secret to the project machine's key), project_archive and project_remove. A secret's value is write-only: typed here once,
// sealed in main, and only its fingerprint ever comes back.
import { useEffect, useState } from "react";
import { Button, copyText, Dialog, Field, Input, Radio, RadioGroup, Switch, Text, Textarea, Truncate } from "../../ui";
import type { MemoryRefreshJob, ProjectEnvVar, ProjectSettings as Settings, ToolInput } from "../../../shared/contracts";
import { refreshRuns, refreshSchedule } from "../automations/model";
import type { ProjectEnvRequest } from "../../../shared/ipc";
import { CallError } from "../../src/data/queries";
import { useData, useDataLayer, useToolQuery } from "../../src/data/react";
import { projectKey } from "../../src/data/store";
import { RemoveProjectDialog, type RemoveTarget } from "../projects/RemoveProjectDialog";
import { archiveProject } from "../projects/actions";
import { when } from "../live/when";
import { navigate } from "../shell/navigation";
import { parseScope, projectRefOf, scopeKey, type Scope } from "./editor";
import { errorText, useHubCall, useLive, useRefetch } from "./hub";
import { BotConnections } from "../connections/BotConnections";
import { ApprovalsSetting } from "./Approvals";
import { BOT_ADMIN_ONLY, useBotLocked } from "./botAdmin";
import { BotLimitSetting } from "../admin/Limits";
import { PaymentsSetting } from "./Payments";
import { SigninsSetting, SkillsSetting } from "./Signins";
import { AddMenu, DangerButton, GroupNote, NoProject, PageHead, SettingsList, SettingsListRow, SettingsRow, SettingsSection, SwitchRow } from "./parts";
import { PictureSetting } from "./Picture";
import { BotLookSetting } from "./BotLook";
import { MergeModeSetting } from "./MergeMode";
import { ReviewSetting } from "./Review";
import { WhoMergesSetting } from "./WhoMerges";
import { mergeModeOf } from "./mergeModeModel";
import { reviewOf } from "./reviewModel";
import { mergesOf } from "./whoMergesModel";
import {
  countAfter,
  ENV_MAX,
  nameProblem,
  parseDotEnv,
  shownValue,
  totalProblem,
  unsavedWorktrees,
  valueProblem,
  withKind,
  type EnvKind,
  type PastedVar,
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
  const scope: Scope | null = route.for ? parseScope(route.for) : null;
  const ref = scope ? projectRefOf(scope) : undefined;
  const key = scope ? scopeKey(scope) : null;

  useEffect(() => {
    replaceRoute({ tab: "projects", for: key });
  }, [key]);

  const read = useToolQuery("project_settings_get", { machineId: ref?.machineId ?? "", projectId: ref?.projectId ?? "" }, { enabled: live && ref !== undefined });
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
    if (holderKey !== null) replaceRoute({ tab: "projects", for: holderKey });
  }, [holderKey]);

  if (!live) {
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
        <PageHead title="Bot" />
        {ref === undefined ? <NoProject /> : null}
        {/* One plain line: the workspace's own words (a call and its arguments) stay behind Copy details. */}
        {read.isLoadingError ? (
          <SettingsSection data={{ "data-settings-failed": "" }}>
            <GroupNote
              tone="danger"
              action={
                <span className={s.inline}>
                  <Button onClick={() => void copyText(errorText(read.error))}>Copy details</Button>
                  <Button onClick={() => void read.refetch()}>Try again</Button>
                </span>
              }
            >
              {`Couldn't load ${summary ? `${summary.title}'s` : "this bot's"} settings.`}
            </GroupNote>
          </SettingsSection>
        ) : null}
        {project && ref && !read.isLoadingError ? (
          <ProjectPage
            key={key}
            project={project}
            settings={settings}
            refresh={async () => (await read.refetch()).data?.settings}
            onDeleted={() => navigate({ id: "settings", tab: "projects" })}
          />
        ) : ref && !read.isLoadingError ? (
          <Text tone="quiet">Loading…</Text>
        ) : null}
      </div>
    </div>
  );
}

/**
 * Delete opens only on a fresh list of the project's worktrees, so the confirm names every one with uncommitted
 * changes: while its machine is offline, too old, or can't list them, Delete is off and says why. A project whose
 * machine was removed has no worktrees anywhere: its Delete only forgets it in fleetd (RemoveProjectDialog's `gone`).
 * Until project_settings_get answers (`settings` undefined) the page shows from `project`, the app's summary, and each
 * row that needs the answer keeps its place: its count, its computer's setup and Delete fill in when it comes.
 */
function ProjectPage(props: { project: Shell; settings: Settings | undefined; refresh: () => Promise<Settings | undefined>; onDeleted: () => void }) {
  const { project, settings, refresh, onDeleted } = props;
  const ref = { machineId: project.machineId, projectId: project.projectId };
  const summary = useData((d) => d.projects[projectKey(ref)]);
  const vault = useData((d) => vaultServed(d.features));
  // A member sees its safety settings and Delete, off, with one line saying so.
  const locked = useBotLocked();
  // A folder rather than a git repo: the hub knows no repo of its own.
  const plain = !(summary?.repos ?? []).some((r) => isOwn(r, ref));
  const [deleting, setDeleting] = useState<RemoveTarget | null>(null);
  const [checking, setChecking] = useState(false);
  const [blocked, setBlocked] = useState<string | null>(null);
  const gone = useData((d) => d.fresh && d.machines[project.machineId] === undefined);
  const reading = settings === undefined && !gone;
  const unknown = gone || settings === undefined || settings.worktrees !== undefined ? null : (settings.worktreesUnknown ?? "its machine hasn't listed its worktrees.");
  const open = async () => {
    if (gone) {
      setDeleting({ ...ref, title: project.title, path: project.workspaceRoot, deleting: { unsaved: [], plain } });
      return;
    }
    setChecking(true);
    setBlocked(null);
    const fresh = await refresh().catch(() => undefined);
    setChecking(false);
    if (fresh?.worktrees === undefined) {
      setBlocked(`Its worktrees can't be listed now: ${fresh?.worktreesUnknown ?? "the workspace didn't answer."} Delete once they can, so no uncommitted work goes unseen.`);
      return;
    }
    setDeleting({
      ...ref,
      title: fresh.title,
      path: fresh.workspaceRoot,
      deleting: { unsaved: unsavedWorktrees(fresh).map((w) => ({ path: w.path, branch: w.branch })), plain },
    });
  };
  return (
    <>
      {/* The page's first section: the tab above names it. */}
      <SettingsSection>
        <PictureSetting project={summary ?? { ...ref, title: project.title }} />
        <BotLookSetting project={summary ?? { ...ref, title: project.title }} />
        <NameSetting project={project} />
      </SettingsSection>
      <RepoSection project={project} settings={settings}>
        {vault ? (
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
        {summary?.issueOrders !== undefined ? <IssueOrdersSetting projectRef={ref} on={summary.issueOrders} /> : null}
      </RepoSection>
      <SettingsSection title="Safety" intro={locked ? BOT_ADMIN_ONLY : undefined}>
        <WhoMergesSetting projectRef={ref} merges={mergesOf(summary)} rules={settings?.mergeRules} locked={locked} />
        <MergeModeSetting projectRef={ref} mode={mergeModeOf(summary)} upToDate={settings ? (settings.upToDate ?? []) : undefined} shared={settings?.mergeShared} locked={locked} />
        <ReviewSetting projectRef={ref} level={reviewOf(summary)} settings={settings} locked={locked} />
        <ApprovalsSetting projectRef={ref} locked={locked} />
        <BotLimitSetting projectId={ref.projectId} administers={!locked} />
      </SettingsSection>
      <SettingsSection title="What its lead can use">
        <BotConnections projectRef={ref} />
        <SigninsSetting projectRef={ref} kept={settings?.signinsKept} />
        <SkillsSetting projectRef={ref} />
        <PaymentsSetting projectRef={ref} locked={locked} />
      </SettingsSection>
      <SettingsSection title="Trial">
        <ChatTagsSetting projectRef={ref} on={summary?.chatTags === true} />
      </SettingsSection>
      <SettingsSection title="Archive or delete">
        <ArchiveSetting projectRef={ref} title={project.title} archivedAt={summary?.archivedAt} />
        <SettingsRow
          reveal="projects.delete"
          title="Delete bot"
          hint={
            gone
              ? `${project.machineId} was removed from this workspace, so no machine holds its files: deleting only forgets it in fleetd.`
              : `Stops it and erases everything fleetd keeps for it, its worktrees too. ${plain ? "Its folder stays unless you tick it when you delete." : "Its checkout stays unless you tick it when you delete; its branches and pull requests stay either way."}`
          }
          line={locked ? BOT_ADMIN_ONLY : unknown !== null ? `Deleting needs its machine to list its worktrees first: ${unknown}` : null}
          control={
            locked ? undefined : (
              <DangerButton disabled={reading || unknown !== null || checking} onClick={() => void open()}>
                {checking ? "Checking its worktrees…" : "Delete bot…"}
              </DangerButton>
            )
          }
        >
          <Problem text={blocked} />
        </SettingsRow>
      </SettingsSection>
      <RemoveProjectDialog project={deleting} onClose={() => setDeleting(null)} onRemoved={onDeleted} />
    </>
  );
}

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

function NameSetting({ project }: { project: Shell }) {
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
    />
  );
}

/**
 * Issues are orders (`issueOrders`, on by default; shown once the bot has a repo on GitHub): a GitHub issue in its repos
 * that someone with write access labels `fleetd` opens an order.
 */
function IssueOrdersSetting({ projectRef, on }: { projectRef: Ref; on: boolean }) {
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
      title="Issues are orders"
      hint="A GitHub issue in its repos that someone with write access labels fleetd opens an order. fleetd comments on the issue when it starts and when its PR lands."
      checked={shown}
      line={problem !== null ? <span role="alert">{problem}</span> : null}
      lineTone="danger"
      onCheckedChange={flip}
    />
  );
}

/** The tagged chat's trial (`chatTags`, off by default): the hub tags each chat message with the order it is about. */
function ChatTagsSetting({ projectRef, on }: { projectRef: Ref; on: boolean }) {
  const hubCall = useHubCall();
  const [picked, setPicked] = useState<{ on: boolean; over: boolean } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const shown = picked !== null && picked.over === on ? picked.on : on;
  const flip = (next: boolean) => {
    const mine = { on: next, over: on };
    setPicked(mine);
    setProblem(null);
    hubCall("project_settings_set", { ...projectRef, chatTags: next }).catch((e: unknown) => {
      setPicked((p) => (p === mine ? null : p));
      setProblem(errorText(e));
    });
  };
  return (
    <SwitchRow
      title="Tagged chat"
      checked={shown}
      line={problem !== null ? <span role="alert">{problem}</span> : null}
      lineTone="danger"
      onCheckedChange={flip}
    />
  );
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
    <SettingsRow
      reveal="projects.archive"
      title="Archive"
      hint="Takes it out of the sidebar and stops its lead. Its chat, memory, folder and settings stay, and it comes back as it was."
      line={archived ? `Archived ${when(archivedAt, now)}.` : null}
      control={
        <Button variant={archived ? "primary" : "secondary"} disabled={busy} onClick={() => void act()}>
          {busy ? (archived ? "Bringing it back…" : "Archiving…") : archived ? "Bring back" : "Archive"}
        </Button>
      }
    />
  );
}

/**
 * The nightly memory refresh, always on: on the project's Instructions & memory, beside the memory it tidies, with its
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
      hint={`${job ? refreshSchedule(job) : "Every night"} with chat or orders, the lead adds what it missed to memory, merges overlaps and removes what no longer holds, and lists the changes in the chat, each with Undo.`}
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
      description={kind === "secret" ? "Kept encrypted on the workspace's machines. Never shown again." : "Shown here and kept by the workspace."}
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
  const [kinds, setKinds] = useState<Readonly<Record<string, EnvKind>>>({});
  const { busy, error, attempt } = useAttempt();
  const vars: PastedVar[] = parseDotEnv(text).map((v) => {
    const kind = kinds[v.name];
    return kind === undefined ? v : withKind(v, kind);
  });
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
      description="Names that look like credentials start as secrets. A variable already set is replaced."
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
        <Textarea mono aria-label=".env contents" value={text} minRows={6} maxRows={16} placeholder={"DATABASE_URL=postgres://localhost/app\nSTRIPE_KEY=sk_test_…"} onChange={(e) => setText(e.target.value)} />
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
                  onCheckedChange={(on) => setKinds({ ...kinds, [v.name]: on ? "secret" : "plain" })}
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
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && !busy && props.onClose()}
      title={`Remove ${props.v.name}?`}
      description={props.v.kind === "secret" ? "Its value is gone from the machine; set it again to bring it back." : "New agents of the bot start without it."}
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
