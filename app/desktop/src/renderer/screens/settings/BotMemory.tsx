import { useEffect } from "react";
import { editCount } from "./catalog";
import type { ProjectRef } from "./contracts";
import { parseScope, projectRefOf, scopeKey, type Scope } from "./editor";
import { useToolQuery } from "../../src/data/react";
import { useLive, useShown } from "./hub";
import { HeldMemory, Memory } from "./Memory";
import { MemoryRefreshSetting } from "./Projects";
import { ProjectSkills } from "./Skills";
import { PageHead, SettingsList, SettingsListRow, SettingsSection } from "./parts";
import { replaceRoute, type SettingsRoute } from "./route";
import { useHref } from "../shell/navigation";
import s from "./settings.module.css";

export function BotMemory({ route }: { route: SettingsRoute }) {
  const scope = route.for ? parseScope(route.for) : null;
  const project = scope?.kind === "project" ? scope : null;
  const shown = useShown();

  useEffect(() => {
    replaceRoute({ tab: "bot-memory", for: route.for });
  }, [route.for]);

  return (
    <div className={s.scroll} data-screen="settings.bot-memory">
      <div className={s.column}>
        <PageHead title="Memory" />
        <HeldMemory project={project} />
        <Memory project={project} />
        {project && shown ? <ProjectSkills scope={project} /> : null}
        {project === null ? null : <Refresh projectRef={project.ref} />}
        {project === null ? null : <BuiltInPrompts project={project} />}
      </div>
    </div>
  );
}

export function BuiltInPrompts({ project }: { project: Scope | null }) {
  const link = useHref();
  const live = useLive();
  const shown = useShown();
  const ref = project ? projectRefOf(project) : undefined;
  const list = useToolQuery("prompt_get", ref ? { projectRef: ref } : {}, { enabled: live });
  if (!shown) return null;
  const edits = list.data === undefined ? 0 : editCount(list.data.prompts ?? [], list.data.orphans ?? [], project ? "project" : "global");
  const href = link(project ? { id: "settings", tab: "prompts", for: scopeKey(project) } : { id: "settings", tab: "hub.prompts" });
  return (
    <SettingsSection part="builtin-prompts">
      <SettingsList label="Built-in prompts">
        <SettingsListRow
          name="Built-in prompts"
          label="Built-in prompts"
          meta={edits > 0 ? `${edits} edited` : undefined}
          open={{ href }}
          hint={`What fleetd itself tells ${project ? "this bot's" : "every bot's"} agents.`}
        />
      </SettingsList>
    </SettingsSection>
  );
}

/** The nightly refresh, read with the project's settings and, for its hour and runs, its automations. */
function Refresh({ projectRef }: { projectRef: ProjectRef }) {
  // Nothing here is the bot's computer's to say, so it isn't waited for (botSettings.ts).
  const read = useToolQuery("project_settings_get", { machineId: projectRef.machineId, projectId: projectRef.projectId, machine: false });
  const jobs = useToolQuery("automation_list", { projectRef });
  const settings = read.data?.settings;
  return settings === undefined ? null : (
    <SettingsSection title="Memory refresh">
      <MemoryRefreshSetting settings={settings} job={jobs.data?.memoryRefresh} />
    </SettingsSection>
  );
}
