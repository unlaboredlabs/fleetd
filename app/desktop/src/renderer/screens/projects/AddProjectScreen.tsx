// New bot: a dialog over whatever is on screen (ProjectsHost mounts it; the chat, its scroll and the panel behind stay
// as they were). A name, then its repos: none, one or several, each a GitHub repo cloned into the bot or a
// folder already on a machine, added with + (typed, pasted, picked from what the hub found, or Browse…) and taken out
// with × before creating. Create makes the bot and gives way to its chat, its repos coming in out of sight: one that
// fails says so in a toast, whose Show brings the dialog back with why and Retry. New bot, pressed while a clone still
// runs, shows its progress. Esc closes it; a clone carries on. With several
// hubs a line beside the title says which hub it adds to, and picks another: the dialog stays as it is, in place, and
// what it lists is that hub's (NewBot, ProjectsHost.tsx, puts it in that hub's scope).

import { hostOf, repoText } from "../../../shared/gitHost";
import { machineLabel, RUNNER_ID } from "../../../shared/providers";
import { Dialog as D } from "radix-ui";
import { CloudDownload, Folder, Plus, X } from "lucide-react";
import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { Button, Select, StateGlyph, Switch, Text, Truncate, cx, underModal, type GlyphState } from "../../ui";
import { discovery as discoveryOf, orList, projectHome, pickLabel, refusedRepo, repoSearch, target, type Discovery, type Worker } from "./discovery";
import { botAtFolder, botHolding, botName, busy, failedWords, needsUpdate, ownRepo, repoKey, typedRepo, type Bot, type RepoDraft, type RepoJob } from "./create";
import { CallError, callKey } from "../../src/data/queries";
import { HubScope, useCloudTeam, useData, useDataLayer, useHub, useHubs, useNoOwnMachine, useToolQuery } from "../../src/data/react";
import { projectKey } from "../../src/data/store";
import { useEveryone, useHubRole } from "../admin/role";
import { listWords } from "../github/words";
import { useHostRepos } from "../gitHosts/useHostApps";
import { useBotLocked } from "../settings/botAdmin";
import { useRefetch } from "../settings/hub";
import { newBotHost, newBotMerges, NEW_BOT_MERGES_SWITCH, newBotMergesWhat } from "../settings/whoMergesModel";
import { navigate } from "../shell/navigation";
import { onWeb } from "../../src/web";
import { HubText } from "./HubText";
import { NAME_MAX, nameProblem } from "./model";
import { NO_FOLDERS, otherHost, tilde } from "./source";
import {
  addRepo,
  adopt,
  back,
  closeAddProject,
  create,
  dismissRepo,
  localMachine,
  pickHub,
  refuseCreate,
  removeRepo,
  retryRepo,
  setAdding,
  setMerges,
  setName,
  setNote,
  useAddUi,
  type AddUi,
} from "./store";
import s from "./projects.module.css";

/** The dialog. Its content carries data-screen="projects.add"; the state inside, "projects.add.<state>". */
export function AddProjectScreen() {
  const ui = useAddUi();
  const hub = useHub();
  const field = useRef<HTMLInputElement>(null);
  // What each hub found, asked of every hub as it opens: Adds to then shows the other hub's machines at once.
  const [found, setFound] = useState<Readonly<Record<string, Discovery | null>>>({});
  const onFound = useCallback((at: string, d: Discovery | null) => setFound((f) => (f[at] === d ? f : { ...f, [at]: d })), []);
  const phase = ui.add.phase;
  const title =
    phase.kind === "form"
      ? "New bot"
      : phase.kind === "failed"
        ? failedWords(ui.add, phase.title).title
        : phase.kind === "creating"
          ? `Creating ${phase.title}`
          : busy(ui.add)
            ? `Adding ${phase.bot.title}'s repos`
            : phase.bot.title;

  return (
    <D.Root
      open
      onOpenChange={(open) => {
        if (!open) closeAddProject();
      }}
    >
      <D.Portal>
        <D.Overlay ref={underModal} className={s.backdrop} />
        <D.Content
          className={s.modal}
          data-screen="projects.add"
          aria-describedby={undefined}
          onOpenAutoFocus={(e) => {
            // Typing starts at once; a state with no field takes the default (its first button).
            if (field.current === null) return;
            e.preventDefault();
            field.current.focus();
          }}
        >
          <div className={s.head}>
            <D.Title className={s.title} data-text="wrap">
              {title}
            </D.Title>
            {phase.kind === "form" ? <HubPick /> : null}
          </div>
          <Discoveries onFound={onFound} />
          {phase.kind === "form" ? <Form ui={ui} d={found[hub.id] ?? null} field={field} /> : phase.kind === "failed" ? <Failed message={phase.message} fix={phase.fix} goOn={failedWords(ui.add, phase.title).adopt} /> : <Progress ui={ui} />}
        </D.Content>
      </D.Portal>
    </D.Root>
  );
}

const allRepos = {};

/**
 * What the hub found, through the data layer: null while it looks. An older hub without project_discover still gets
 * the snapshot's machines, with its error as the one problem.
 */
const useDiscovery = (): Discovery | null => {
  const query = useToolQuery("project_discover", allRepos);
  const { repos: hosts } = useHostRepos();
  const machines = useData((d) => d.machines);
  return useMemo(() => {
    const name = (id: string) => machineLabel(machines, id);
    const homes = Object.values(machines)
      .filter(projectHome)
      .map((m) => ({ machineId: m.machineId, name: m.name, online: m.status !== "offline" }));
    if (query.data !== undefined) {
      const live = (id: string) => (machines[id] === undefined ? undefined : machines[id].status !== "offline");
      const d = discoveryOf(query.data, name, (id) => projectHome(machines[id]), live, hosts);
      return d.workers.length > 0 ? d : { ...d, workers: homes };
    }
    if (query.error === null) return null;
    const e: { message: string; fix?: string | undefined } = query.error instanceof CallError ? query.error.error : { message: query.error.message };
    return { workers: homes, found: [], problems: [e.fix ? { message: e.message, fix: e.fix } : { message: e.message }] };
  }, [query.data, query.error, machines, hosts]);
};

/** Each hub's finds, each in its own hub's scope (a query keeps the client it was made with), told to `onFound`. */
function Discoveries({ onFound }: { onFound: (hub: string, d: Discovery | null) => void }) {
  const hubs = useHubs();
  return hubs.map((h) => (
    <HubScope key={h.id} hub={h}>
      <Discover onFound={onFound} />
    </HubScope>
  ));
}

function Discover({ onFound }: { onFound: (hub: string, d: Discovery | null) => void }) {
  const data = useDataLayer();
  const refetch = useRefetch();
  const { id } = useHub();
  useEffect(() => {
    // New checkouts on disk raise no event: look again each time it opens.
    void data.queryClient.invalidateQueries({ queryKey: callKey("project_discover", allRepos) });
    refetch(["host_app_repos"]);
  }, [data, refetch]);
  const d = useDiscovery();
  useEffect(() => onFound(id, d), [onFound, id, d]);
  return null;
}

/**
 * With several hubs, which one the bot goes to: the hub on view, or another picked here. The dialog stays as it is
 * and the screen under it too; its machines and found repos become that hub's. With one hub, nothing.
 */
function HubPick() {
  const hubs = useHubs();
  const hub = useHub();
  if (hubs.length < 2) return null;
  const pick = (at: string) => {
    if (at !== hub.id) pickHub(at, hub.label, hubs.find((h) => h.id === at)?.label ?? at);
  };
  return (
    <div className={s.hubPick}>
      <Text size="sm" tone="quiet">
        Adds to
      </Text>
      <Select aria-label="Workspace" className={s.inlineSelect} value={hub.id} options={hubs.map((h) => ({ value: h.id, label: h.label }))} onValueChange={pick} />
    </div>
  );
}

/** Nothing at all runs agents: said with the way to fix it (Machines, for an admin), and Create stays off until then. */
export const NOTHING_RUNS = "Nothing runs agents yet.";

/** The team has no machine of its own, and fleetd's computers don't answer: nothing here to start. */
const OURS_NOT_READY = "fleetd's computers aren't answering. Try again in a few minutes.";

/** Why the bot can't be made as it stands (`typed`: the add field's text, which goes in too), with the fix; null when it can. */
const blocker = (to: Worker | null, d: Discovery | null, repos: ReadonlyArray<RepoDraft>, typed: string | null): string | null => {
  if (d === null) return null;
  if (to === null && d.workers.length === 0) return NOTHING_RUNS;
  if (to === null && d.workers.every((w) => w.machineId === RUNNER_ID)) return OURS_NOT_READY;
  if (to === null) return `No machine is online: start fleetd on ${orList(d.workers.map((w) => w.name))}.`;
  return d.workers.some((w) => w.machineId === to.machineId) ? needsUpdate(to, repos, typed) : null;
};

function Form({ ui, d, field }: { ui: AddUi; d: Discovery | null; field: RefObject<HTMLInputElement | null> }) {
  const projects = useData((x) => x.projects);
  const to = target(d, ui.machine ?? null);
  const problem = nameProblem(ui.name);
  const named = botName(ui.name, ui.repos);
  const block = blocker(to, d, ui.repos, ui.adding);
  const nothing = block === NOTHING_RUNS;
  const cloud = useCloudTeam();
  const ours = useNoOwnMachine();
  const role = useHubRole();
  const everyone = useEveryone();
  const hub = useHub();
  // Who merges is asked once there is a repo to merge in, listed or typed.
  const added = ui.adding === null ? null : typedRepo(ui.adding, ours);
  const merging = ui.repos.length > 0 || (added !== null && "repo" in added);
  /** A folder that is a bot already: adding it would take that bot's place, so it isn't added. */
  const botAt = (path: string, machineId?: string): string | undefined => botAtFolder(projects, machineId ?? to?.machineId, path)?.title;
  // An owner or admin of a cloud team with no GitHub was told to ask an owner or admin (S7): Connect is right here. The
  // web app goes to GitHub and back to this page; the desktop connects in Settings › Account.
  const connectGithub = () => {
    if (!onWeb()) {
      closeAddProject();
      navigate({ id: "settings", tab: "accounts" });
      return;
    }
    void window.fleetd.cloud.connectGithub(hub.id, { back: `${window.location.pathname}${window.location.hash}`, install: true }).then((out) => {
      if (!out.ok) setNote({ text: out.failure.fix === undefined ? out.failure.message : `${out.failure.message} ${out.failure.fix}`, problem: true });
    });
  };
  const go = () => {
    if (problem !== undefined) return;
    // A repo typed but not yet added goes in with the rest, or Create says why it can't.
    const typed = added;
    if (typed !== null && "why" in typed) return refuseCreate(typed.why);
    const bot = typed?.repo.kind === "folder" ? botAt(typed.repo.path) : undefined;
    if (typed?.repo.kind === "folder" && bot !== undefined) return refuseCreate(`${tilde(typed.repo.path)} is already the bot ${bot}: open it from the sidebar.`);
    // The workspace's machines aren't read yet (about 2 s after opening): Create waits for them and goes on by itself,
    // rather than saying nothing runs agents while one is online (performance S5).
    if (d === null) {
      setLooking(true);
      return;
    }
    const mirror = refusedRepo(typed === null ? ui.repos : [...ui.repos, typed.repo], d);
    if (mirror !== undefined) return refuseCreate(mirror);
    // Picked for a repo since taken out: its switch is off screen, so it doesn't count.
    if (!merging) setMerges("people");
    create(to?.machineId, block ?? undefined, typed?.repo, cloud);
  };
  const [looking, setLooking] = useState(false);
  const goNow = useEffectEvent(go);
  useEffect(() => {
    if (!looking || d === null) return;
    setLooking(false);
    goNow();
  }, [looking, d]);
  return (
    <>
      <div className={s.field}>
        <input
          ref={field}
          className={s.input}
          spellCheck={false}
          aria-label="Name"
          placeholder={named === "" ? "Name" : named}
          maxLength={NAME_MAX + 1}
          value={ui.name}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== "Enter") return;
            e.preventDefault();
            go();
          }}
        />
      </div>
      {problem === undefined ? null : (
        <div role="alert" className={s.noteLine}>
          <Text as="p" size="sm" tone="danger">
            {problem}
          </Text>
        </div>
      )}
      <div className={s.body} data-screen={ui.repos.length === 0 ? "projects.add.empty" : "projects.add.pick"}>
        <div className={s.section}>
          <Text as="h3" size="sm" strong className={cx(s.sectionTitle)} id="new-bot-repos">
            Repos
          </Text>
          <Button variant="quiet" iconOnly aria-label="Add a repo" className={s.plus} onClick={() => setAdding(ui.adding ?? "")}>
            <Plus aria-hidden />
          </Button>
        </div>
        <ul className={s.repos} aria-labelledby="new-bot-repos">
          {ui.repos.map((r) => (
            <RepoRow key={repoKey(r)} repo={r} own={ownRepo(ui.repos) === r} onRemove={() => removeRepo(repoKey(r))} />
          ))}
        </ul>
        {ui.adding !== null ? (
          <AddRepo text={ui.adding} d={d} taken={ui.repos.map(repoKey)} botAt={botAt} connectGithub={cloud && role.administers ? connectGithub : undefined} />
        ) : ui.repos.length === 0 ? (
          <Text as="p" size="sm" tone="quiet" className={cx(s.none)}>
            None. It works in a folder of its own.
          </Text>
        ) : null}
        {ui.note ? (
          <Text as="p" size="sm" tone={ui.note.problem ? "warning" : "quiet"} className={cx(s.none)}>
            {ui.note.text}
          </Text>
        ) : null}
      </div>
      <div className={s.foot}>
        {merging ? <WhoMergesLine host={newBotHost(ui.repos)} merges={ui.merges ?? "people"} /> : null}
        {nothing ? (
          <div role="alert" className={s.refused} data-nothing-runs="">
            <Text size="sm" tone="warning">
              {role.administers ? `${NOTHING_RUNS} ` : `${NOTHING_RUNS} Ask an owner or admin to connect a computer.`}
            </Text>
            {role.administers ? (
              <Button
                variant="link"
                size="sm"
                onClick={() => {
                  closeAddProject();
                  navigate({ id: "settings", tab: "hub.machines" });
                }}
              >
                Connect a computer
              </Button>
            ) : null}
          </div>
        ) : looking ? (
          <div role="status" className={s.refused} data-looking="">
            <StateGlyph state="thinking" />
            <Text size="sm" tone="quiet">
              {ours ? "One moment…" : "Looking for machines…"}
            </Text>
          </div>
        ) : ui.refused || block ? (
          <div role="alert">
            <Text as="p" size="sm" tone="warning" className={cx(s.refused)}>
              {ui.refused || block}
            </Text>
          </div>
        ) : null}
        <div className={s.actions}>
          <Text size="sm" tone="quiet" className={cx(s.spacer)}>
            {everyone === undefined ? null : `${everyone} can use this bot.`}
          </Text>
          <Button onClick={closeAddProject}>Cancel</Button>
          <Button variant="primary" disabled={nothing || looking} onClick={go}>
            Create
          </Button>
        </div>
      </div>
    </>
  );
}

/**
 * Who merges the bot's PRs, over Create: the Let fleetd merge switch, off by default (You merge), and the line under
 * it saying what its state means (its Settings › Who merges later). A member sees the line alone: Who merges is an
 * owner's or admin's.
 */
function WhoMergesLine({ merges, host }: { host: string; merges: "people" | "fleetd" }) {
  const locked = useBotLocked();
  return (
    <div className={s.mergesLine} data-merges={merges}>
      {locked ? (
        <Text size="sm" tone="quiet">
          {newBotMerges(host)[merges]}
        </Text>
      ) : (
        <Switch
          label={NEW_BOT_MERGES_SWITCH}
          description={newBotMergesWhat(host)}
          checked={merges === "fleetd"}
          onCheckedChange={(on) => setMerges(on ? "fleetd" : "people")}
        />
      )}
    </div>
  );
}

/** One repo listed: what it is, its name or path, and × to take it out. */
function RepoRow({ repo, own, onRemove }: { repo: RepoDraft; own: boolean; onRemove: () => void }) {
  const Icon = repo.kind === "clone" ? CloudDownload : Folder;
  const label = repo.kind === "clone" ? repoText(repo.repo) : tilde(repo.path);
  return (
    <li className={s.repo} data-own={own || undefined}>
      <Icon className={s.rowIcon} aria-label={repo.kind === "clone" ? `Cloned from ${hostOf(repo.repo).name}` : "A folder on the machine"} />
      <Truncate expand="none" as="samp" className={cx(s.name)}>
        {label}
      </Truncate>
      <span className={s.spacer} />
      <Button variant="quiet" iconOnly size="sm" aria-label={`Remove ${label}`} className={s.remove} onClick={onRemove}>
        <X aria-hidden />
      </Button>
    </li>
  );
}

/** The add field: Enter adds what is picked, Up/Down move, Esc closes it (not the dialog). */
function AddRepo({
  text,
  d,
  taken,
  botAt,
  connectGithub,
}: {
  text: string;
  d: Discovery | null;
  taken: ReadonlyArray<string>;
  botAt: (path: string, machineId?: string) => string | undefined;
  /** An owner or admin of a cloud team: GitHub's problem is a Connect GitHub here, not a teammate to ask. */
  connectGithub: (() => void) | undefined;
}) {
  const cloud = useCloudTeam();
  const ours = useNoOwnMachine();
  const { names: hosts } = useHostRepos();
  const { list, empty, refused } = useMemo(() => repoSearch(text, d, taken), [text, d, taken]);
  const [sel, setSel] = useState<{ list: typeof list; n: number }>({ list, n: 0 });
  const selected = sel.list === list ? sel.n : 0;
  const other = otherHost(text, ours);
  const pick = (r: RepoDraft | undefined) => {
    if (r === undefined) return;
    if (r.kind === "folder") {
      if (ours) return setNote({ text: NO_FOLDERS, problem: true });
      if (!r.path.startsWith("/")) return setNote({ text: "Type the folder's full path, starting with /.", problem: true });
      const bot = botAt(r.path, r.machineId);
      if (bot !== undefined) return setNote({ text: `${tilde(r.path)} is already the bot ${bot}: open it from the sidebar.`, problem: true });
    }
    addRepo(
      r.kind === "clone"
        ? { kind: "clone", repo: r.repo }
        : { ...r, path: r.path.replace(/(.)\/+$/u, "$1") },
    );
  };
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      setAdding(null);
    } else if (e.key === "ArrowDown" && list.length > 0) {
      e.preventDefault();
      setSel({ list, n: (selected + 1) % list.length });
    } else if (e.key === "ArrowUp" && list.length > 0) {
      e.preventDefault();
      setSel({ list, n: (selected - 1 + list.length) % list.length });
    } else if (e.key === "Enter") {
      e.preventDefault();
      pick(list[selected]);
    }
  };
  return (
    <div className={s.adding}>
      <div className={s.addField}>
        <input
          // A + press means typing here next.
          autoFocus
          className={s.addInput}
          spellCheck={false}
          aria-label="Repo to add"
          role="combobox"
          aria-expanded={list.length > 0}
          aria-controls="new-bot-found"
          placeholder={ours ? `owner/repo or a ${hosts.length === 0 ? "GitHub" : "repo's"} URL` : `owner/repo, a ${hosts.length === 0 ? "GitHub" : "repo's"} URL, or a folder's path`}
          value={text}
          onChange={(e) => setAdding(e.target.value)}
          onKeyDown={onKey}
        />
        {localMachine() ? <BrowseButton /> : null}
      </div>
      {other !== null ? (
        <Text as="p" size="sm" tone="warning" className={cx(s.none)}>
          {other}
        </Text>
      ) : list.length > 0 ? (
        <div role="listbox" id="new-bot-found" aria-label="Found" className={s.found}>
          {list.map((r, i) => {
            const Icon = r.kind === "clone" ? CloudDownload : Folder;
            return (
              <div
                key={repoKey(r)}
                role="option"
                aria-selected={i === selected}
                className={s.row}
                onMouseDown={(e) => e.preventDefault()}
                onMouseEnter={() => setSel({ list, n: i })}
                onClick={() => pick(r)}
              >
                <Icon className={s.rowIcon} aria-hidden />
                <Truncate expand="none" as="samp" className={cx(s.name)}>
                  {pickLabel(r)}
                </Truncate>
                {r.detail ? (
                  <Truncate expand="none" size="sm" tone="quiet" className={cx(s.detail)}>
                    {r.detail}
                  </Truncate>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : d === null ? (
        <Text as="p" size="sm" tone="quiet" className={cx(s.none)}>
          {`Looking for repos on ${ours ? "" : "your machines and on "}${listWords(["GitHub", ...hosts])}…`}
        </Text>
      ) : refused !== undefined ? null : empty !== undefined ? (
        <div className={cx(s.none, s.connectLine)} role="status">
          <Text size="sm" tone="quiet">{empty}</Text>
          {connectGithub !== undefined ? (
            <Button variant="link" size="sm" onClick={connectGithub}>Check GitHub access</Button>
          ) : (
            <Text size="sm" tone="quiet">
              {cloud
                ? "Ask a workspace admin to check GitHub access."
                : hosts.length === 0
                  ? "Check GitHub access with gh auth status, or enter a folder path."
                  : `Check GitHub access with gh auth status, or which repos fleetd's app has on ${listWords(hosts)}, or enter a folder path.`}
            </Text>
          )}
        </div>
      ) : (
        d.problems.map((p) =>
          p.github === true && connectGithub !== undefined ? (
            <div className={cx(s.none, s.connectLine)} key={p.message} data-connect-github="">
              <Text size="sm" tone="quiet">
                GitHub&apos;s repos show here once GitHub is connected.
              </Text>
              <Button variant="link" size="sm" onClick={connectGithub}>
                Connect GitHub
              </Button>
            </div>
          ) : (
            <Text as="p" size="sm" tone="quiet" className={cx(s.none)} key={p.message}>
              <HubText>{p.fix ? `${p.message} ${p.fix}` : p.message}</HubText>
            </Text>
          ),
        )
      )}
      {other === null && refused !== undefined ? (
        <Text as="p" size="sm" tone="warning" className={cx(s.none)}>
          {refused}
        </Text>
      ) : null}
    </div>
  );
}

/** A folder on this computer. */
function BrowseButton() {
  return (
    <Button
      variant="ghost"
      size="sm"
      onClick={() => {
        void window.fleetd.projects.pickFolder().then((path) => {
          if (path === null) return;
          const local = localMachine();
          addRepo({ kind: "folder", path, ...(local === undefined ? {} : { machineId: local.machineId }) });
        });
      }}
    >
      Browse…
    </Button>
  );
}

/** `goOn`: the button that goes on with a bot seen since, after a lost answer. */
function Failed({ message, fix, goOn }: { message: string; fix: string | undefined; goOn: string | undefined }) {
  return (
    <>
      <div className={s.body} data-screen="projects.add.error" role="alert">
        <Text as="p" className={cx(s.failLine)}>
          <HubText>{message}</HubText>
        </Text>
        {fix ? (
          <Text as="p" tone="quiet" className={cx(s.failLine)}>
            <HubText>{fix}</HubText>
          </Text>
        ) : null}
      </div>
      <div className={s.foot}>
        <div className={s.actions}>
          <span className={s.spacer} />
          <Button onClick={closeAddProject}>Cancel</Button>
          <Button variant={goOn === undefined ? "primary" : "secondary"} onClick={back}>
            Back
          </Button>
          {goOn === undefined ? null : (
            <Button variant="primary" onClick={adopt}>
              {goOn}
            </Button>
          )}
        </div>
      </div>
    </>
  );
}

/** Being made, or made with a repo still coming in or failed: each repo as it stands. */
function Progress({ ui }: { ui: AddUi }) {
  const running = busy(ui.add);
  return (
    <>
      <div className={s.body} data-screen={running ? "projects.add.cloning" : "projects.add.ready"}>
        {/* Where its folder is, on a machine of the team's: on fleetd's computers a path says nothing. */}
        {ui.add.phase.kind === "made" && ui.add.phase.bot.project.machineId !== RUNNER_ID ? (
          <Truncate size="sm" tone="quiet" className={cx(s.where)}>{`In ${tilde(ui.add.phase.bot.path)}`}</Truncate>
        ) : null}
        <ul className={s.repos} aria-label="Repos">
          {ui.add.jobs.map((j) => (
            <JobRow key={j.key} job={j} bot={ui.add.phase.kind === "made" ? ui.add.phase.bot : undefined} />
          ))}
        </ul>
      </div>
      <div className={s.foot}>
        <div className={s.actions}>
          {running ? (
            <Text size="sm" tone="quiet">
              Closing this doesn&apos;t stop it.
            </Text>
          ) : null}
          <span className={s.spacer} />
          <Button variant="primary" onClick={closeAddProject}>
            {running ? "Hide" : "Done"}
          </Button>
        </div>
      </div>
    </>
  );
}

const GLYPH: Record<RepoJob["state"]["t"], GlyphState> = { waiting: "queued", adding: "working", added: "done", failed: "failed" };
const GLYPH_WORD: Record<RepoJob["state"]["t"], string> = { waiting: "Waiting", adding: "Adding", added: "Added", failed: "Failed" };

function JobRow({ job, bot }: { job: RepoJob; bot: Bot | undefined }) {
  const label = job.draft.kind === "clone" ? repoText(job.draft.repo) : tilde(job.draft.path);
  const st = job.state;
  const projects = useData((d) => d.projects);
  // A copy already in a clone's way: used as it is, or copied next to it. An older hub archives a bot whose folder it
  // is when it is used, so only a copy is offered then.
  const holder =
    st.t === "failed" && st.existing === true && st.unused !== true && job.draft.kind === "clone" && bot !== undefined
      ? botHolding(projects, bot.project.machineId, job.draft.repo, st.at, bot.project.projectId)
      : undefined;
  const archived = st.t === "added" && st.archived !== undefined ? (projects[projectKey(st.archived)]?.title ?? st.archived.projectId) : undefined;
  return (
    <li className={s.job} data-state={st.t}>
      <div className={s.repo}>
        <span className={s.glyph}>
          <StateGlyph size="sm" state={GLYPH[st.t]} label={GLYPH_WORD[st.t]} />
        </span>
        <Truncate expand="none" as="samp" className={cx(s.name)}>
          {label}
        </Truncate>
        {st.t === "adding" || st.t === "waiting" || archived !== undefined ? (
          <Truncate expand="none" size="sm" tone="quiet" className={cx(s.detail)}>
            {st.t === "adding" ? st.detail : st.t === "waiting" ? "Waiting for the bot" : `${archived ?? ""} archived: its chat stays`}
          </Truncate>
        ) : (
          <span className={s.spacer} />
        )}
        {st.t === "failed" ? (
          <span className={s.jobActions}>
            {st.existing ? null : (
              <Button size="sm" onClick={() => retryRepo(job.key)}>
                Retry
              </Button>
            )}
            <Button variant="quiet" iconOnly size="sm" aria-label={`Leave out ${label}`} className={s.remove} onClick={() => dismissRepo(job.key)}>
              <X aria-hidden />
            </Button>
          </span>
        ) : null}
      </div>
      {st.t === "adding" && st.fraction !== undefined ? (
        <div className={s.bar} role="progressbar" aria-label={`Cloning ${label}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(st.fraction * 100)}>
          <div className={s.barFill} style={{ transform: `scaleX(${Math.min(Math.max(st.fraction, 0), 1)})` }} />
        </div>
      ) : null}
      {st.t === "failed" ? (
        <Text as="p" size="sm" tone="quiet" className={cx(s.why)}>
          <HubText>{st.fix ? `${st.message} ${st.fix}` : st.message}</HubText>
          {holder === undefined ? null : ` It is the bot ${holder.title}'s.`}
        </Text>
      ) : null}
      {st.t === "failed" && st.existing ? (
        <div className={s.copyChoice}>
          {holder === undefined ? (
            <Button size="sm" variant="primary" onClick={() => retryRepo(job.key, "same")}>
              Use the same copy
            </Button>
          ) : null}
          <Button size="sm" onClick={() => retryRepo(job.key, "copy")}>
            Make a separate copy
          </Button>
        </div>
      ) : null}
    </li>
  );
}
