// Settings › Bots › All bots (#/settings/projects): the hub's bots you can see, each a row that opens its pages
// (#/settings/projects?for=<machine>/<project>). The archived ones are in their own group under
// them, each with Bring back: an archived bot is out of the app's sidebar, and this is where it is found again. Below
// the list, for the workspace's owners and admins only, what every bot gets: the instructions, skills and built-in
// prompts every bot's agents get before a bot's own (Workspace › Every bot, a page of its own once, whose addresses
// land here). A member never sees it, and the page reads none of it for one.
import { Suspense, useState } from "react";
import { Avatar, Button, preloadable, Text } from "../../ui";
import { useDataLayer } from "../../src/data/react";
import { EVERY_BOT_HEADING } from "../../../shared/settingsPages";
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
import { formatRoute } from "./route";
import s from "./settings.module.css";

const HubInstructions = preloadable(() => import("./Instructions").then((m) => m.HubInstructions));
const BuiltInPrompts = preloadable(() => import("./Instructions").then((m) => m.BuiltInPrompts));
const HubSkills = preloadable(() => import("./Skills").then((m) => m.HubSkills));

/** What every bot gets' chunks, so a sidebar hover has them before the page asks. */
export const preloadEveryBot = (): Promise<unknown> => Promise.all([HubInstructions.preload(), BuiltInPrompts.preload(), HubSkills.preload()]);

/** A bot's repos, separated by middots (no home machine). */
const whereLine = (p: ProjectSummary): string =>
  (p.repos ?? []).map((r) => r.name).join(" · ");

const keyOf = (p: ProjectSummary) => `${p.machineId}/${p.projectId}`;

export function ProjectList() {
  const live = useLive();
  const projects = useProjects();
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
  const active = (projects ?? []).filter((p) => !isArchived(p));
  const archived = (projects ?? []).filter(isArchived);
  return (
    <div className={s.scroll} data-screen="settings.projects.list">
      <div className={s.column}>
        <PageHead title="Bots" />
        {projects !== undefined && active.length === 0 ? (
          <EmptyState
            icon={<Avatar name="Bot" bot="idle" size={48} />}
            title={
              archived.length === 0 ? "No bots yet" : "Every bot is archived"
            }
            action={
              <Button
                variant="primary"
                onClick={() => navigate({ id: "projects.add" })}
              >
                New bot
              </Button>
            }
          />
        ) : null}
        {projects !== undefined && active.length === 0 ? null : (
          <SettingsSection>
            {projects === undefined ? (
              <GroupNote>Loading…</GroupNote>
            ) : (
              <SettingsList label="Bots">
                {active.map((p) => (
                  <BotRow key={keyOf(p)} p={p} />
                ))}
              </SettingsList>
            )}
          </SettingsSection>
        )}
        {archived.length === 0 ? null : (
          <SettingsSection title="Archived">
            <SettingsList label="Archived">
              {archived.map((p) => (
                <BotRow key={keyOf(p)} p={p} archived />
              ))}
            </SettingsList>
          </SettingsSection>
        )}
        <EveryBot />
      </div>
    </div>
  );
}

/**
 * What every bot gets, under the list, for an owner or admin: the instructions every agent of every bot is told, then
 * the workspace-wide skills, then the way to the workspace-wide built-in prompts. A link to Every bot or one of its
 * parts (route.ts) lands here.
 */
function EveryBot() {
  if (!useSettledAdministers()) return null;
  // Its chunks load on their own: the list above stays as it is meanwhile.
  return (
    <Suspense fallback={null}>
      <Part reveal="hub.agents" screen="settings.hub.agents">
        <h2 className={s.partTitle}>{EVERY_BOT_HEADING}</h2>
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
  );
}

function BotRow({
  p,
  archived = false,
}: {
  p: ProjectSummary;
  archived?: boolean;
}) {
  const key = keyOf(p);
  const where = whereLine(p);
  return (
    <SettingsListRow
      name={p.title}
      label={p.title}
      icon={<ProjectAvatar project={p} size={20} />}
      controls={archived ? <BringBack p={p} /> : undefined}
      open={{
        onClick: () =>
          (window.location.hash = formatRoute({ tab: "projects", for: key })),
      }}
    >
      {where === "" ? null : (
        <Text size="sm" tone="quiet">
          {where}
        </Text>
      )}
    </SettingsListRow>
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
