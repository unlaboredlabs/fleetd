// A chat with no messages yet: what to ask the lead, just above the box, and a few starters that fill the box (never
// send) so the first message is yours to edit. A bot from a repo has its lead write first (the workspace's intro): while
// it reads the repo the card says so, and while no model is connected it says that, with Connect, and starts by itself
// once one is.
import type { ProjectSummary } from "../../../shared/contracts";
import { Text } from "../../ui";
import { ConnectModel } from "./ConnectModel";
import { ProjectAvatar } from "../projects/ProjectAvatar";
import { projectKey } from "../../src/data/store";
import { runCommand } from "../palette";
import { useDrafts } from "./drafts";
import type { ProjectRef } from "./slots";
import s from "./view.module.css";

export const STARTERS = [
  "Look around and tell me what needs work first.",
  "Find what’s failing in CI and fix it.",
  "Explain how this bot's code is put together.",
] as const;

/** A bot with no repo has no code or CI to ask about. */
export const NO_REPO_STARTERS = [
  "Tell me what you can do for me here.",
  "Research something and write it up for me.",
  "Plan a project with me, step by step.",
] as const;

/** `connect`: no model connected is what blocks the bot; `reading`: its lead is at work before anything is said. */
export function EmptyChat({
  project,
  title,
  pictured,
  connect = false,
  reading = false,
}: {
  project: ProjectRef;
  title: string;
  pictured?: ProjectSummary | undefined;
  connect?: boolean;
  reading?: boolean;
}) {
  const drafts = useDrafts();
  const key = projectKey(project);
  const repo = (pictured?.repos?.length ?? 0) > 0;
  const starters = repo ? STARTERS : NO_REPO_STARTERS;
  const said = connect
    ? repo
      ? "Connect a model and I’ll start"
      : "Connect a model to start"
    : reading && repo
      ? title === ""
        ? "Reading the repo…"
        : `Reading ${title}…`
      : title === ""
        ? "What should the lead do?"
        : `What should the lead do in ${title}?`;
  return (
    <div className={s.empty} data-entry="empty" data-empty={connect ? "connect" : reading && repo ? "reading" : "ask"}>
      <div className={s.emptyBody}>
        {pictured === undefined ? null : <ProjectAvatar project={pictured} size={64} className={s.emptyBot} />}
        <Text as="h2" className={s.emptyTitle}>
          {said}
        </Text>
        {connect ? (
          <div className={s.emptyAct}>
            <ConnectModel variant="primary" size="md" />
          </div>
        ) : reading && repo ? null : (
          <div className={s.starters}>
            {starters.map((text) => (
              <button
                key={text}
                type="button"
                className={s.starter}
                onClick={() => {
                  drafts.set(key, (d) => ({ ...d, text }));
                  runCommand("composer.focus");
                }}
              >
                {text}
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
