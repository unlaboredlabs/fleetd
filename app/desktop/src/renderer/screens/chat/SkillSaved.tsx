// A project's chat line when its lead saves or changes one of its skills (skill_save, W238), or installs one from a
// source (skill_install, naming the source and commit): one quiet line, the skill's name a link to it in the panel's Skills,
// where the person reads, edits or reverts it. Nothing to approve.
import type { SkillSaved } from "../../../shared/contracts";
import { Text } from "../../ui";
import { useHref } from "../shell/navigation";
import { panelRoute } from "../shell/routes";
import type { ProjectRef } from "./slots";
import s from "./view.module.css";

export function SkillSavedLine({ project, saved }: { project: ProjectRef; saved: SkillSaved }) {
  const href = useHref()(panelRoute({ machineId: project.machineId, projectId: project.projectId }, { tab: "skills", skill: saved.name }));
  return (
    <Text size="sm" tone="inherit" data-skill-saved={saved.name}>
      {saved.installed !== undefined ? "Installed the skill " : saved.created ? "Saved a new skill, " : "Updated the skill "}
      <a className={s.link} href={href}>
        {saved.name}
      </a>
      {saved.installed !== undefined ? ` from ${saved.installed}` : `: ${saved.why}`}
    </Text>
  );
}
