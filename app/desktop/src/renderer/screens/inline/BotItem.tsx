// A proposed bot's card at work: what it shows from its request, its clone and the bots there are, and what its buttons
// do. Few chats have one, so its code comes after the first chat's (InlineChatItem.tsx).
import { useContext, useLayoutEffect, useRef, type KeyboardEvent } from "react";
import type { CloneProgressData, CommandApprovalItem } from "../../../shared/contracts";
import { botStage, clonePercent, type Proposal } from "../../../shared/proposal";
import { machineLabel } from "../../../shared/providers";
import { useData, useDataLayer } from "../../src/data/react";
import { navigate } from "../shell/navigation";
import { BotCard, type BotNote } from "./BotCard";
import { fromControl, useAnswerable, useKey, useLive, useMachines, useSent } from "./InlineChatItem";
import { failureLine } from "./request";
import { WaitsOn } from "./waitsOn";

/** A lead's proposal for a new bot: its card stays as it is answered, and becomes the bot. */
export function BotItem({ item, made, read }: { item: CommandApprovalItem; made: Proposal; read: number | undefined }) {
  const live = useLive();
  const answerable = useAnswerable();
  const computer = machineLabel(useMachines(), made.machineId);
  const other = useContext(WaitsOn);
  const { call } = useDataLayer();
  const section = useRef<HTMLElement>(null);
  const firstAction = useRef<HTMLButtonElement>(null);
  const { local, shown, busy, failed, run, refocus, focused } = useSent(useKey(item.requestId), item, read, computer, section);
  // An answer on its way already shows as given: only its failure brings the buttons back. How the request ended can
  // arrive before the answer's own reply, and always wins: an ended proposal never opens again.
  const ended = item.state !== "open" && item.state !== "approved";
  const state = ended ? item.state : !busy ? shown.state : local.acting === "approve" ? "approved" : local.acting === "deny" ? "denied" : shown.state;
  const { projectId } = made;
  const bot = useData((d) => (projectId === undefined ? undefined : Object.values(d.projects).find((p) => p.projectId === projectId)));
  const stage = botStage({ state, by: busy && !ended ? undefined : shown.by, reserved: projectId !== undefined, exists: bot !== undefined });
  const percent = useData((d) =>
    stage !== "creating" ? undefined : d.events.reduce<number | undefined>((seen, e) => {
      if (e.type !== "project.clone_progress") return seen;
      const at = e.data as CloneProgressData;
      return at.addId === projectId ? clonePercent(at, seen) : seen;
    }, undefined),
  );
  // A card from before bots' ids were reserved says why in the lead's words, paths and all.
  const why = stage === "failed" && projectId !== undefined ? item.note?.trim() : undefined;
  const forbidden = failed?.code === "forbidden";
  const problem = failed === null || forbidden ? undefined : failureLine(failed.action, failed, computer, failed.action === "approve" ? "Not created" : "Not answered");
  const note: BotNote | undefined =
    why !== undefined && why !== ""
      ? { text: why, tone: "quiet" }
      : problem !== undefined
        ? { text: problem.text, tone: "danger" }
        : stage === "waiting" && !live
          ? { text: "You're offline.", tone: "quiet" }
          : stage === "waiting" && item.note !== undefined && item.note.trim() !== ""
            ? { text: item.note, tone: "warning" }
            : stage === "waiting" && !busy && other !== undefined
              ? { text: `Waiting on ${other}`, tone: "quiet" }
              : undefined;
  const canAnswer = answerable && !busy && shown.state === "open" && !forbidden;
  const answer = (decision: "approve" | "deny"): void => {
    // The buttons go as it is answered, so the card keeps the focus they had.
    if (section.current?.contains(document.activeElement) === true) section.current.focus({ preventScroll: true });
    run(decision, async () => {
      const out = await call("approval_answer", { requestId: item.requestId, decision });
      return out.ok ? { ok: true, sent: { state: decision === "approve" ? "approved" : "denied" } } : out;
    });
  };
  const open = bot === undefined ? undefined : (): void => navigate({ id: "project", project: { machineId: bot.machineId, projectId: bot.projectId }, message: null });
  // Focus kept by the card goes to what it offers next: Open once the bot is there, or Create again after a failure.
  const opens = stage === "created" && open !== undefined;
  useLayoutEffect(() => {
    if (!refocus || stage === "creating" || (stage === "created" && !opens)) return;
    if (document.activeElement === section.current) firstAction.current?.focus({ preventScroll: true });
    focused();
  }, [refocus, stage, opens, focused]);
  const onKeyDown = (e: KeyboardEvent<HTMLElement>): void => {
    // Details floats outside the card, though its keys pass through here: Escape there only closes it.
    if (e.nativeEvent.isComposing || !canAnswer || !e.currentTarget.contains(e.target as Node)) return;
    if (e.key !== "Escape" && (e.key !== "Enter" || fromControl(e))) return;
    e.preventDefault();
    e.stopPropagation();
    if (!e.repeat) answer(e.key === "Enter" ? "approve" : "deny");
  };
  return (
    <BotCard
      ref={section}
      firstAction={firstAction}
      requestId={item.requestId}
      made={made}
      stage={stage}
      percent={percent}
      note={note}
      why={why}
      by={item.byPerson?.name}
      computer={computer}
      forbidden={forbidden}
      again={problem?.retry === true && failed?.action === "approve"}
      canAnswer={canAnswer}
      onCreate={() => answer("approve")}
      onDecline={() => answer("deny")}
      onOpen={stage === "created" ? open : undefined}
      onKeyDown={onKeyDown}
    />
  );
}
