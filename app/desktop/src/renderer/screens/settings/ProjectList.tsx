import { ChevronRight, SlidersHorizontal } from "lucide-react";
import { Suspense, useLayoutEffect, useRef, useState } from "react";
import { Avatar, Button, preloadable } from "../../ui";
import { useDataLayer } from "../../src/data/react";
import { BOT_DEFAULTS } from "../../../shared/settingsPages";
import { useSettledAdministers } from "../admin/role";
import { archiveProject } from "../projects/actions";
import { ProjectAvatar } from "../projects/ProjectAvatar";
import { isArchived } from "../projects/model";
import { navigate } from "../shell/navigation";
import type { ProjectSummary } from "./contracts";
import { useLive } from "./hub";
import {
  EmptyState,
  GroupNote,
  PageHead,
  SettingsList,
  SettingsListRow,
  SettingsSection,
  useProjects,
} from "./parts";
import { Part } from "./Frames";
import s from "./settings.module.css";

const HubInstructions = preloadable(() => import("./Instructions").then((m) => m.HubInstructions));
const BuiltInPrompts = preloadable(() => import("./Instructions").then((m) => m.BuiltInPrompts));
const HubSkills = preloadable(() => import("./Skills").then((m) => m.HubSkills));

/** What every bot gets' chunks, so a sidebar hover has them before the page asks. */
export const preloadEveryBot = (): Promise<unknown> => Promise.all([HubInstructions.preload(), BuiltInPrompts.preload(), HubSkills.preload()]);

const keyOf = (project: ProjectSummary) => `${project.machineId}/${project.projectId}`;
const repoNames = (project: ProjectSummary) => project.repos?.map((repo) => repo.name).join(" · ");

export type DirectoryState = { query: string; top: number; opener?: string };

export function ProjectList({ defaults, state, remember }: {
  defaults: boolean;
  state: DirectoryState;
  remember: (state: DirectoryState) => void;
}) {
  const live = useLive();
  const projects = useProjects();
  const admin = useSettledAdministers();
  const { query } = state;
  const setQuery = (text: string) => remember({ query: text, top: 0 });
  const scroll = useRef<HTMLDivElement>(null);
  const ready = live && projects !== undefined && !defaults;
  useLayoutEffect(() => {
    const list = scroll.current;
    if (!ready || !list) return;
    list.scrollTop = state.top;
    if (state.opener) {
      const row = [...list.querySelectorAll<HTMLElement>("[data-bot-key]")].find((item) => item.dataset.botKey === state.opener);
      row?.querySelector("button")?.focus({ preventScroll: true });
    }
  }, [ready, state]);
  if (!live) {
    // The list waits on a live hub: without one it would say Loading… for good.
    return (
      <div className={s.scroll} data-screen="settings.projects.list">
        <div className={s.column}>
          <PageHead title="Bots" />
          <SettingsSection>
            <GroupNote>
              Not connected. Connect to a workspace to change its bots&apos; settings.
            </GroupNote>
          </SettingsSection>
        </div>
      </div>
    );
  }
  if (defaults && admin) {
    return (
      <div className={s.scroll} data-screen="settings.projects.list">
        <div className={s.column}>
          <PageHead title={BOT_DEFAULTS} back={{ to: "Bots", onClick: () => navigate({ id: "settings", tab: "projects" }) }} />
          <Suspense fallback={<GroupNote>Loading…</GroupNote>}>
            <Part reveal="hub.agents" screen="settings.hub.agents">
              <Part reveal="hub.instructions" screen="settings.hub.instructions">
                <SettingsSection title="Instructions" hint="What every agent of every bot is told, the lead too, before a bot's own." bare>
                  <HubInstructions />
                </SettingsSection>
              </Part>
              <Part reveal="hub.tools" screen="settings.hub.tools">
                <HubSkills />
              </Part>
              <BuiltInPrompts project={null} />
            </Part>
          </Suspense>
        </div>
      </div>
    );
  }
  const term = query.trim().toLowerCase();
  const matches = (projects ?? []).filter((project) =>
    project.title.toLowerCase().includes(term) || project.repos?.some((repo) => repo.name.toLowerCase().includes(term)),
  );
  const active = matches.filter((project) => !isArchived(project));
  const archived = matches.filter(isArchived);
  const open = (project?: ProjectSummary) => {
    const top = scroll.current?.scrollTop ?? 0;
    if (project) {
      remember({ query, top, opener: keyOf(project) });
      navigate({ id: "settings", tab: "projects", for: keyOf(project) });
    } else {
      remember({ query, top });
      navigate({ id: "settings", tab: "hub.agents" });
    }
  };
  return (
    <div ref={scroll} className={s.scroll} data-screen="settings.projects.list">
      <div className={`${s.column} ${s.directory}`}>
        <PageHead title="Bots" aside={admin && (
          <Button icon={<SlidersHorizontal aria-hidden />} onClick={() => open()}>{BOT_DEFAULTS}</Button>
        )} />
        {projects === undefined ? <GroupNote>Loading…</GroupNote> : projects.length === 0 ? (
          <EmptyState icon={<Avatar name="Bot" bot="idle" size={48} />} title="No bots yet"
            action={<Button variant="primary" onClick={() => navigate({ id: "projects.add" })}>New bot</Button>} />
        ) : (
          <>
            <SettingsSection title="All bots" bare>
              <div className={s.directoryBar}>
                <input type="search" value={query} aria-label="Search bots" placeholder="Search bots"
                  onChange={(event) => setQuery(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Escape" && query) {
                      event.preventDefault();
                      setQuery("");
                    }
                    const first = active[0] ?? archived[0];
                    if (event.key === "Enter" && first) open(first);
                  }} />
                <span>{matches.length} {matches.length === 1 ? "bot" : "bots"}</span>
              </div>
              {matches.length === 0 ? <GroupNote>No bots found.</GroupNote> : null}
              {active.length > 0 ? (
                <div className={s.botRows} role="list" aria-label="Bots">
                  {active.map((project) => (
                    <div key={keyOf(project)} role="listitem" data-bot-key={keyOf(project)}>
                      <button type="button" className={s.botRow} onClick={() => open(project)} title={[project.title, repoNames(project)].filter(Boolean).join(" · ")}>
                        <ProjectAvatar project={project} size={32} />
                        <span className={s.botName}>{project.title}</span>
                        <ChevronRight size={14} aria-hidden />
                      </button>
                    </div>
                  ))}
                </div>
              ) : term === "" ? (
                <EmptyState icon={<Avatar name="Bot" bot="idle" size={48} />} title="Every bot is archived"
                  action={<Button variant="primary" onClick={() => navigate({ id: "projects.add" })}>New bot</Button>} />
              ) : null}
            </SettingsSection>
            {archived.length > 0 && (
              <SettingsSection title="Archived">
                <SettingsList label="Archived">
                  {archived.map((project) => (
                    <SettingsListRow key={keyOf(project)} name={project.title} label={project.title} hint={repoNames(project)}
                      data={{ "data-bot-key": keyOf(project) }} icon={<ProjectAvatar project={project} size={24} />}
                      controls={<BringBack p={project} />} open={{ onClick: () => open(project) }} />
                  ))}
                </SettingsList>
              </SettingsSection>
            )}
          </>
        )}
      </div>
    </div>
  );
}

/** Back in the sidebar as it was, its lead free to start again. */
function BringBack({ p }: { p: ProjectSummary }) {
  const layer = useDataLayer();
  const [busy, setBusy] = useState(false);
  return (
    <Button
      size="sm"
      disabled={busy}
      onClick={(e) => {
        // The row opens the bot's settings; this button only brings it back.
        e.stopPropagation();
        setBusy(true);
        void archiveProject(
          layer,
          { machineId: p.machineId, projectId: p.projectId, title: p.title },
          false,
        ).then(() => setBusy(false));
      }}
    >
      {busy ? "Bringing it back…" : "Bring back"}
    </Button>
  );
}
