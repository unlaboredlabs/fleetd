// A chat with no messages yet: what to ask the lead, just above the box, and a few starters that fill the box (never
// send) so the first message is yours to edit. A bot from a repo has its lead write first (the workspace's intro): while
// it reads the repo the card says so, and while no model is connected it says that, with Connect, and starts by itself
// once one is. A lead that couldn't start reads nothing: the card says why and when it tries again, and the starters show.
import { Suspense } from "react";
import type { ProjectSummary } from "../../../shared/contracts";
import { cx, Text } from "../../ui";
import { ConnectModel, OpenModels } from "./ConnectModel";
import { useEndsStop } from "../admin/role";
import { ProjectAvatar } from "../projects/ProjectAvatar";
import { useData } from "../../src/data/react";
import { projectKey } from "../../src/data/store";
import { runCommand } from "../palette";
import { useDrafts } from "./drafts";
import type { ProjectRef } from "./slots";
import { useTransientStatus, useWake } from "./wake";
import { StartFailedLine } from "./WakeRow";
import s from "./view.module.css";

export const STARTERS = [
  "Look around and tell me what needs work first.",
  "Find what’s failing in CI and fix it.",
  "Explain how this bot's code is put together.",
] as const;

/** A bot with no repo has no code or CI to ask about. */
export const NO_REPO_STARTERS = [
  "Build me a small tool I can open in the browser.",
  "Research something and write it up for me.",
  "Draft a launch checklist.",
] as const;

/**
 * A bot's starters: about its code and CI once a repo of it has a remote; else the no-repo ones (a folder with no remote,
 * as a cloud bot made with no repo has, has no CI to ask about), as in Simple view.
 */
export const startersOf = (bot: Pick<ProjectSummary, "repos" | "simpleMode"> | undefined): readonly string[] =>
  bot?.simpleMode !== true && bot?.repos?.some((r) => r.repoKey !== undefined) === true ? STARTERS : NO_REPO_STARTERS;

/** The starters: in the empty chat, and under the bot's hello until you write (ChatList). */
export function Starters({ project, className }: { project: ProjectRef; className?: string | undefined }) {
  const drafts = useDrafts();
  const key = projectKey(project);
  const starters = useData((d) => startersOf(d.projects[key]));
  return (
    <div className={cx(s.starters, className)}>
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
  );
}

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
  // Any repo: the lead reads it before anything is said (the hub's startIntro).
  const repo = !pictured?.simpleMode && (pictured?.repos?.length ?? 0) > 0;
  const key = projectKey(project);
  const wake = useWake(key);
  const status = useTransientStatus(key);
  const stopped = status?.stop !== undefined ? status : undefined;
  const canEnd = useEndsStop(stopped?.stop);
  const failed = wake?.phase === "failed" ? wake : undefined;
  const reads = reading && repo && failed === undefined && stopped === undefined && wake?.phase !== "held";
  const said = connect
    ? repo
      ? "Connect a model and I’ll start"
      : "Connect a model to start"
    : stopped !== undefined
      ? "Stopped"
      : reads
        ? `Reading ${title === "" ? "the repo" : title}…`
        : "What would you like to do?";
  return (
    <div className={s.empty} data-entry="empty">
      <div className={s.emptyBody}>
        {pictured === undefined ? null : (
          <ProjectAvatar
            project={pictured}
            size={64}
            own={!connect && stopped !== undefined ? { needs: false, blocked: stopped.tone === "danger" } : undefined}
            className={s.emptyBot}
          />
        )}
        <Text as="h2" className={s.emptyTitle}>
          {pictured?.simpleMode && !connect && stopped === undefined ? `How can ${title} help?` : said}
        </Text>
        {connect ? (
          <div className={s.emptyAct}>
            <ConnectModel primary />
          </div>
        ) : stopped !== undefined ? (
          <>
            <p
              className={cx(s.emptyStop, stopped.tone === "danger" ? s.emptyDanger : stopped.tone === "warning" ? s.emptyWarning : undefined)}
              role="status"
              title={stopped.detail}
            >
              {stopped.label}
            </p>
            {canEnd ? (
              <div className={s.emptyAct}>
                <OpenModels />
              </div>
            ) : null}
          </>
        ) : reads ? null : (
          <>
            {failed === undefined ? null : (
              <div className={s.emptyWhy}>
                <Suspense>
                  <StartFailedLine project={project} wake={failed} />
                </Suspense>
              </div>
            )}
            <Starters project={project} />
          </>
        )}
      </div>
    </div>
  );
}
