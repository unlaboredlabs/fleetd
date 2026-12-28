// What a chat with little in it yet offers to ask: each fills the box, never sends, so the first message is yours to edit.
import type { ProjectSummary } from "../../../shared/contracts";
import { cx } from "../../ui";
import { useData } from "../../src/data/react";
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
