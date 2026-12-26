// A bot's menu, from its row or pin in the sidebar: Open, Mark as unread, Dismiss questions, pins, sections, Rename, its settings, Copy path, Archive, and
// Delete for an admin. Drawn only once it opens, so it loads after the first chat has shown; what it changes and the
// dialogs it opens are the list's (Sidebar.tsx useBotMenu).
import { Plus } from "lucide-react";
import type { ChatSection, ProjectRef } from "../../../shared/contracts";
import { RUNNER_ID } from "../../../shared/providers";
import { SECTIONS_MAX } from "../../../shared/sectionList";
import { CHAT_UNREAD, QUESTIONS_DISMISS } from "../../../shared/chatUnseen";
import { questionsWait } from "../../../shared/questionsWait";
import { useData, useDataLayer } from "../../src/data/react";
import { ContextMenuCopy, ContextMenuItem, ContextMenuRadioGroup, ContextMenuRadioItem, ContextMenuSeparator, ContextMenuSub, toast } from "../../ui";
import type { ProjectTarget } from "../projects/actions";
import { isArchived } from "../projects/model";
import type { RemoveTarget } from "../projects/RemoveProjectDialog";
import { markUnread } from "./HandMarks";
import { projectId as idOf, routeOf } from "./model";
import type { Naming } from "./SectionLabel";
import { hideChat, isHidden, moveChat, ownSection, roomForSection, sectionOf } from "./sections";
import type { Placed } from "./Shell";

interface BotMenuProps {
  readonly p: Placed;
  readonly sections: readonly ChatSection[];
  /** Only an admin deletes a bot (D760): a member's menu has no Delete. */
  readonly locked: boolean;
  readonly change: (how: (now: readonly ChatSection[]) => readonly ChatSection[]) => void;
  readonly onOpen: () => void;
  readonly onPin: () => void;
  readonly onUnpin: () => void;
  readonly onNaming: (naming: Naming) => void;
  readonly onRename: (bot: ProjectTarget) => void;
  readonly onSettings: () => void;
  readonly onDelete: (bot: RemoveTarget) => void;
}

export function BotMenu({ p, sections, locked, change, onOpen, onPin, onUnpin, onNaming, onRename, onSettings, onDelete }: BotMenuProps) {
  const layer = useDataLayer();
  const { machineId, projectId, title, workspaceRoot } = p.project;
  const chat = useData((s) => s.chatStates[idOf(p.project)]);
  const me = useData((s) => s.me);
  const marks = useData((s) => s.features.includes(CHAT_UNREAD));
  const dismisses = useData((s) => s.features.includes(QUESTIONS_DISMISS));
  const lastSeq = chat?.lastSeq ?? 0;
  const failed = (title: string) => (why: string | undefined) => why === undefined || toast({ title, description: why, tone: "danger" });
  return (
    <>
      <ContextMenuItem onSelect={onOpen}>Open</ContextMenuItem>
      {marks && lastSeq > 0 ? (
        <ContextMenuItem onSelect={() => void markUnread(layer, routeOf(p), lastSeq, !p.unread).then(failed("Couldn’t mark that chat"))}>{p.unread ? "Mark as read" : "Mark as unread"}</ContextMenuItem>
      ) : null}
      {dismisses && p.want?.word === "reply" && questionsWait(chat, me) ? (
        <ContextMenuItem onSelect={() => void layer.call("chat_ask_dismiss", { projectRef: routeOf(p), through: lastSeq }).then((out) => failed("Couldn’t dismiss its questions")(out.ok ? undefined : out.error.message))}>
          Dismiss questions
        </ContextMenuItem>
      ) : null}
      <ContextMenuItem onSelect={p.pinned ? onUnpin : onPin}>{p.pinned ? "Unpin" : "Pin to top"}</ContextMenuItem>
      <MoveToSection sections={sections} chat={routeOf(p)} title={title} onMove={(to) => change((now) => moveChat(now, routeOf(p), to))} onNew={onNaming} />
      {isHidden(sections, routeOf(p)) ? (
        <ContextMenuItem onSelect={() => change((now) => moveChat(now, routeOf(p), null))}>Unhide</ContextMenuItem>
      ) : (
        <ContextMenuItem
          onSelect={() => {
            // Out of sight: a pin would keep it on top.
            if (p.pinned) onUnpin();
            change((now) => hideChat(now, routeOf(p)));
          }}
        >
          Hide
        </ContextMenuItem>
      )}
      <ContextMenuItem onSelect={() => onRename({ machineId, projectId, title })}>Rename…</ContextMenuItem>
      {/* Its connections, sign-ins, approvals and the rest are in its settings. */}
      <ContextMenuItem onSelect={onSettings}>Open settings</ContextMenuItem>
      {/* A folder on fleetd's computers is no path a person can open. */}
      {machineId === RUNNER_ID ? null : <ContextMenuCopy text={workspaceRoot}>Copy path</ContextMenuCopy>}
      <ContextMenuSeparator />
      {/* Archive keeps everything and shows an Undo; Delete, last and set apart, can't be undone. */}
      <ContextMenuItem onSelect={() => void import("../projects/actions").then((m) => m.archiveProject(layer, { machineId, projectId, title }, !isArchived(p.project)))}>
        {isArchived(p.project) ? "Bring back" : "Archive"}
      </ContextMenuItem>
      {locked ? null : (
        <>
          <ContextMenuSeparator />
          <ContextMenuItem danger onSelect={() => onDelete({ machineId, projectId, title, path: workspaceRoot })}>
            Delete…
          </ContextMenuItem>
        </>
      )}
    </>
  );
}

/**
 * A row's Move to section: your sections, the chat's own ticked, then No section, then New section… (which asks for
 * its name, `onNew`). `onMove` takes the chat to a section by its id, or out of them all (null). Hidden isn't one of
 * them (the menu's Hide and Unhide are): a hidden chat has none ticked.
 */
function MoveToSection(props: { sections: readonly ChatSection[]; chat: ProjectRef; title: string; onMove: (to: string | null) => void; onNew: (naming: Naming) => void }) {
  const { sections, chat, title } = props;
  const own = sections.filter(ownSection);
  return (
    <ContextMenuSub label="Move to section">
      {own.length === 0 ? null : (
        <>
          <ContextMenuRadioGroup value={sectionOf(sections, idOf(chat))?.id ?? ""} onValueChange={(id) => props.onMove(id === "" ? null : id)}>
            {own.map((section) => (
              <ContextMenuRadioItem key={section.id} value={section.id}>
                {section.name}
              </ContextMenuRadioItem>
            ))}
            <ContextMenuRadioItem value="">No section</ContextMenuRadioItem>
          </ContextMenuRadioGroup>
          <ContextMenuSeparator />
        </>
      )}
      <ContextMenuItem
        icon={<Plus aria-hidden />}
        onSelect={() => {
          if (roomForSection(sections, chat)) return props.onNew({ t: "new", chat, title });
          toast({ title: `Up to ${String(SECTIONS_MAX)} sections`, description: "Remove one to make another." });
        }}
      >
        New section…
      </ContextMenuItem>
    </ContextMenuSub>
  );
}
