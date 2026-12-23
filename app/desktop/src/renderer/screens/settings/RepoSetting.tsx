// Settings › Projects › Project › Code: the git repos a project holds (ProjectSummary.repos), each with its remote, base
// branch and checkout; then each repo's Computer in a section of its own (Computer.tsx). Add a repo (the plus) takes a
// checkout on the project's machine or a GitHub repo to clone there (project_repo_add); a clone whose folder already
// holds the repo, no bot using it, offers to use that copy or make a separate one. Remove takes one out
// (project_repo_remove), ending its agents and leaving its files; on fleetd's computers the bot's own repo too, which
// leaves it running with no repo. A plain folder holds none until one is added.
import { HOSTS, hostOf, pathOf, repoOfKey, projectHosts } from "../../../shared/gitHost";
import { GitBranch } from "lucide-react";
import { useState, type ReactNode } from "react";
import { Button, Dialog, Input, Text, Truncate } from "../../ui";
import type { ProjectRepo, ProjectSettings as Settings, ProjectSummary } from "../../../shared/contracts";
import { repoName } from "../factory/model";
import { errorText, useHubCall, useLive } from "./hub";
import { AddButton, SettingsList, SettingsListRow, SettingsRow, SettingsSection, useProjects } from "./parts";
import { Computer, RepoComputer } from "./Computer";
import { CallError } from "../../src/data/queries";
import { useSectionShown } from "../../src/data/react";
import { tilde } from "../projects/source";
import { addInput, checkoutPath, copyThere, isOwn, mayRemove, sourceProblem } from "./repoModel";
import s from "./settings.module.css";
import { ListDetail } from "./ListDetail";

type Echo = { ok: boolean; text: string };
const NO_CALLS = [] as const;
/** The project as the page knows it before project_settings_get answers. */
type Project = Pick<Settings, "machineId" | "projectId" | "title"> & { workspaceRoot?: string | undefined };

/**
 * A project's Code section: its repos, a plus to add one, then what `children` adds (its environment variables); and
 * each repo's Computer, in a section of its own under it: the project's own directory's first, while it is one of them (a
 * project's own repo is listed from its first agent on). Until `settings` comes, each Computer holds its place unread.
 */
export function RepoSection({ project, settings, children }: { project: Project; settings: Settings | undefined; children?: ReactNode }) {
  const known = useProjects();
  // Its repos come with the workspace's snapshot, not a call.
  useSectionShown("settings.bot.repos", known !== undefined, NO_CALLS);
  const projects = known ?? [];
  const repos = projects.find((p) => p.machineId === project.machineId && p.projectId === project.projectId)?.repos ?? [];
  const [echo, setEcho] = useState<Echo | null>(null);
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<ProjectRepo | null>(null);
  const own = repos.find((r) => isOwn(r, project));
  const others = repos.filter((r) => !isOwn(r, project));
  return (
    <>
      <SettingsSection
        title="Code"
        reveal="projects.repos"
        hint={project.workspaceRoot === undefined ? undefined : `In ${tilde(project.workspaceRoot)}`}
        aside={adding ? undefined : <AddButton label="Add a repo" onClick={() => setAdding(true)} />}
      >
        {repos.length === 0 ? (
          <SettingsRow
            title="Repos"
            line={project.workspaceRoot === undefined ? "No repo, a plain folder." : <Truncate size="sm" tone="quiet">{`No repo, a plain folder: ${tilde(project.workspaceRoot)}`}</Truncate>}
          />
        ) : (
          <SettingsList label="Repos">
            {repos.map((repo) => (
              <RepoRow key={repo.repoId} repo={repo} projects={projects} onRemove={mayRemove(repo, project) ? () => setRemoving(repo) : null} />
            ))}
          </SettingsList>
        )}
        {adding ? <AddRepo hosts={projectHosts(repos).map((h) => h.name)} project={project} onCancel={() => setAdding(false)} onDone={setEcho} /> : null}
        {echo ? (
          <div role={echo.ok ? "status" : "alert"}>
            <Text size="sm" tone={echo.ok ? "quiet" : "danger"}>
              {echo.text}
            </Text>
          </div>
        ) : null}
        {children}
      </SettingsSection>
      {own !== undefined || others.length === 0 ? (
        <Computer project={project} settings={settings} title={others.length === 0 ? "Computer" : `Computer: ${own?.name ?? project.title}`} reveal="projects.computer" />
      ) : null}
      {others.map((repo) => (
        <RepoComputer key={repo.repoId} project={project} repo={repo.name} />
      ))}
      <RemoveRepoDialog
        repo={removing}
        project={project}
        projects={projects}
        onClose={() => setRemoving(null)}
        onDone={(text) => {
          setRemoving(null);
          setEcho({ ok: true, text });
        }}
      />
    </>
  );
}

/** A repo folder or a GitHub repo, and an optional name; a clone shows here once it lands. */
function AddRepo({ hosts, project, onCancel, onDone }: { hosts: string[]; project: Project; onCancel: () => void; onDone: (echo: Echo) => void }) {
  const hubCall = useHubCall();
  const live = useLive();
  const [source, setSource] = useState("");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  /** The folder already holding the repo, while Add repo asks whether to use it: "" when the hub didn't say where. */
  const [there, setThere] = useState<string | null>(null);
  const input = addInput(project, source, name);
  const problem = sourceProblem(source);
  const add = (use?: "same" | "copy") => {
    const sent = addInput(project, source, name, use);
    if (sent === null) return;
    setBusy(true);
    setThere(null);
    hubCall("project_repo_add", sent).then(
      (out) => {
        setBusy(false);
        setSource("");
        setName("");
        const into = out.separateFrom === undefined ? "Cloning into" : "Cloning a separate copy into";
        onDone({ ok: true, text: out.addId ? `${into} ${out.path}; it shows here once the clone ends.` : (out.next ?? "Added.") });
      },
      (e: unknown) => {
        setBusy(false);
        const at = e instanceof CallError ? copyThere(e.error) : null;
        if (at !== null) setThere(at);
        else onDone({ ok: false, text: errorText(e) });
      },
    );
  };
  const host = hosts[0] ?? HOSTS.github.name;
  const url = hosts.length > 1 ? "a repo URL" : `${host === HOSTS.origin.name ? "an" : "a"} ${host} URL`;
  // Add repo says why it can't be used yet, under its fields.
  const why = !live ? "Connect to the workspace to add a repo." : (problem ?? (input === null ? `Type the path of a repo folder, or ${url}.` : null));
  return (
    <div className={s.addRepo} role="group" aria-label="Add a repo">
      <div className={s.inline}>
        <Input
          aria-label="Repo to add"
          className={s.grow}
          autoFocus
          placeholder={`A repo folder, or ${url}`}
          value={source}
          onChange={(e) => {
            setSource(e.target.value);
            setThere(null);
          }}
        />
        <Input aria-label="Repo name" placeholder="Name (optional)" value={name} maxLength={32} onChange={(e) => setName(e.target.value)} />
        {there === null ? (
          <>
            <Button variant="ghost" onClick={onCancel}>
              Cancel
            </Button>
            <Button variant="primary" disabled={!live || busy || input === null} onClick={() => add()}>
              {busy ? "Adding…" : "Add repo"}
            </Button>
          </>
        ) : null}
      </div>
      {there === null ? null : (
        <div className={s.addRepo} role="group" aria-label="A copy is already there">
          <Text size="sm">{there === "" ? "There's already a copy." : `There's already a copy at ${tilde(there)}.`}</Text>
          <div className={s.choices}>
            <Button variant="ghost" onClick={onCancel}>
              Cancel
            </Button>
            <Button disabled={!live || busy} onClick={() => add("copy")}>
              Make a separate copy
            </Button>
            <Button variant="primary" autoFocus disabled={!live || busy} onClick={() => add("same")}>
              Use the same copy
            </Button>
          </div>
        </div>
      )}
      {why === null || there !== null ? null : (
        <Text size="sm" tone="quiet">
          {why}
        </Text>
      )}
    </div>
  );
}

function RemoveRepoDialog(props: {
  repo: ProjectRepo | null;
  project: Project;
  projects: ReadonlyArray<ProjectSummary>;
  onClose: () => void;
  onDone: (text: string) => void;
}) {
  const hubCall = useHubCall();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const repo = props.repo;
  const remove = () => {
    if (repo === null) return;
    setBusy(true);
    setProblem(null);
    hubCall("project_repo_remove", { machineId: props.project.machineId, projectId: props.project.projectId, name: repo.name }).then(
      (out) => {
        setBusy(false);
        props.onDone(`${repo.name} removed. ${out.next ?? ""}`.trim());
      },
      (e: unknown) => {
        setBusy(false);
        setProblem(errorText(e));
      },
    );
  };
  return (
    <Dialog
      open={repo !== null}
      onOpenChange={(open) => !open && props.onClose()}
      title={repo ? `Remove ${repo.name} from ${props.project.title}?` : ""}
      description={repo ? removeText(repo, props.project, props.projects) : ""}
      footer={
        <>
          <Button onClick={props.onClose}>Keep it</Button>
          <Button variant="danger" disabled={busy} onClick={remove}>
            {busy ? "Removing…" : "Remove repo"}
          </Button>
        </>
      }
    >
      {problem ? (
        <div role="alert">
          <Text size="sm" tone="danger">
            {problem}
          </Text>
        </div>
      ) : null}
    </Dialog>
  );
}

/** What Remove does to the repo: a checkout stays on its machine; a bot's own repo on fleetd's computers leaves it with none. */
function removeText(repo: ProjectRepo, project: Project, projects: ReadonlyArray<ProjectSummary>): string {
  if (!isOwn(repo, project)) return `Its agents stop. Its folder stays at ${checkoutPath(repo, projects)}, files and all.`;
  const remote = repo.repoKey && repoOfKey(repo.repoKey);
  const pushed = remote ? ` What was pushed to ${pathOf(remote)} stays on ${hostOf(remote).name}.` : "";
  return `Its agents stop, and the bot runs with no repo: its folder on fleetd's computers starts empty.${pushed} You can add another repo after.`;
}

function RepoRow({ repo, projects, onRemove }: { repo: ProjectRepo; projects: ReadonlyArray<ProjectSummary>; onRemove: (() => void) | null }) {
  const [open, setOpen] = useState(false);
  const facts = (
    <dl className={s.repoFacts}>
      <Fact label="Pushes to">{repo.repoKey ? <Text size="sm" mono>{repoName(repo.repoKey)}</Text> : <Quiet>None</Quiet>}</Fact>
      <Fact label="Base branch">{repo.base ? <Text size="sm" mono>{repo.base}</Text> : <Quiet>Not known yet</Quiet>}</Fact>
      <Fact label="Folder">
        <Text size="sm">
          <code>{checkoutPath(repo, projects)}</code>
        </Text>
      </Fact>
    </dl>
  );
  return (
    <>
      <SettingsListRow
        label={repo.name}
        icon={<GitBranch />}
        name={repo.repoKey ? repoName(repo.repoKey) : repo.name}
        meta={repo.base}
        open={{ onClick: () => setOpen(true) }}
        controls={onRemove ? <Button variant="ghost" onClick={onRemove}>Remove…</Button> : undefined}
      />
      <ListDetail back="General" onBack={() => setOpen(false)} detail={open ? { title: repo.name, children: facts } : null} />
    </>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt>
        <Text size="sm" tone="quiet">
          {label}
        </Text>
      </dt>
      <dd>{children}</dd>
    </>
  );
}

function Quiet({ children }: { children: ReactNode }) {
  return (
    <Text size="sm" tone="quiet">
      {children}
    </Text>
  );
}
