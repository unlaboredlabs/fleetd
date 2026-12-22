import type { ChatMessage } from "../../../shared/contracts";
import { KeptBody } from "./KeptWorktrees";
import { RefreshedBody, RememberedUndo } from "./Remembered";
import { SetupChangedLine } from "./SetupChanged";
import { SkillSavedLine } from "./SkillSaved";
import type { ProjectRef } from "./slots";
import { InlineText } from "./text";
import s from "./view.module.css";

/** What a memory line says once opened: its entry, why it was forgotten, Undo. */
function RememberedBody({ project, message }: { project: ProjectRef; message: ChatMessage }) {
  const r = message.remembered;
  if (r === undefined) return null;
  return (
    <div className={s.sysText}>
      <InlineText size="sm" tone="inherit" text={r.text} project={project} />
      {r.reason !== undefined ? <InlineText size="sm" tone="quiet" text={`Why: ${r.reason}`} /> : null}
      <div className={s.sysActions}>
        <RememberedUndo project={project} message={message} />
      </div>
    </div>
  );
}

/** An event row's content, opened: what each kind of line says and lets you do. */
export function EventBody({ project, message }: { project: ProjectRef; message: ChatMessage }) {
  if (message.remembered !== undefined) return <RememberedBody project={project} message={message} />;
  if (message.setupChanged !== undefined)
    return (
      <div className={s.sysText}>
        <SetupChangedLine project={project} message={message} changed={message.setupChanged} />
      </div>
    );
  if (message.skillSaved !== undefined)
    return (
      <div className={s.sysText}>
        <SkillSavedLine project={project} saved={message.skillSaved} />
      </div>
    );
  if (message.memoryRefreshed !== undefined) return <RefreshedBody project={project} message={message} refreshed={message.memoryRefreshed} />;
  if (message.worktreesKept !== undefined) return <KeptBody message={message} kept={message.worktreesKept} />;
  return <InlineText size="sm" tone="quiet" text={message.text} project={project} />;
}
