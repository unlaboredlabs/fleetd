// The lead chat's composer (A3): one glass pill, floating over the conversation (ChatScreen). Typing while the lead
// works is a steer, otherwise a new message; the hub decides (chat_send) and the box only says which to expect. Enter
// sends, Shift+Enter is a new line, and while the lead works ⌘Enter stops its current step and delivers at once
// (chat_send's `now`; Send's hint says so); either way it is a chat message like any other. ↑ in an empty box brings
// back your last message. Files attach by the box's clip, drop or paste (images included); a long paste becomes a
// file. Send never waits on an upload: a message whose files are still going up shows as sending and goes once they
// are; one that fails puts the message back in the box, saying which. While the lead works on your message, Stop beside Send ends its turn now and the box says it reads what you
// type at its next step; its own turns change neither (they stop from the chat's title). The words, the files and an unsent message's error stay per project across navigation, and the words across
// quitting (drafts.ts). Sent with no hub, a message is queued and goes when the link is back. Replying to a bubble puts its quote over the words; what you send then answers it
// (Esc lets go).

interface ProjectRef {
  readonly machineId: string;
  readonly projectId: string;
}

import { ArrowUp, Check, Paperclip, Reply, RotateCw, Square, X } from "lucide-react";
import { memo, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type KeyboardEvent, type ReactNode } from "react";
import type { AttachmentRef, ChatChip, ChatMention, ModelChip } from "../../../shared/contracts";
import type { DraftMention, MentionEdit } from "../../../shared/mentions";
import type { MentionBridge } from "./MentionPicker";
import { useModelPicker } from "./ModelPicker";
import { editChips, inlineChips, shiftChips, type DraftChip, type ReplacedSelection } from "./modelChips";
import marks from "./mentionPicker.module.css";
import type { ChatItem } from "../../src/data/chat";
import { useCloudTeam, useData, useDataLayer } from "../../src/data/react";
import { projectKey as keyOf } from "../../src/data/store";
import type { ComposerAim } from "../inbox/on";
import { selectCanStop, selectLeadAtWork, selectLeadHeld, selectLeadParked, selectLeadWorking } from "../../src/data/selectors";
import { Button, cx, IdChip, onTouch, preloadable, preloadWhenIdle, Text, Tooltip, Truncate } from "../../ui";
import { useCommands } from "../palette";
import { fmtBytes, PASTE_AS_FILE, pastedName } from "./attachments";
import { messagePlaceholder } from "../../../shared/wake";
import { ACT_LABEL, checkMessage, composerSendOn, nowKeys, receiptFor, receiptMark, recallsOn, stopFailed, type Act } from "./composerModel";
import { useComposerDraft, useDrafts } from "./drafts";
import { useSkillPicker } from "./SkillPicker";
import { useOwnTurnIn } from "./wake";
import type { ReplyTarget } from "./actions";
import { replyText } from "./bubbles";
import { hubName } from "../shell/model";
import c from "./composer.module.css";

const IN_CHAT = '[data-screen="chat"], [data-screen^="chat."]';

// A picture's square and the `@` mention picker come after the first chat, once the app is idle.
const PictureChipView = preloadable(() => import("./PictureChip").then((m) => m.PictureChip));
const MentionPickerView = preloadable(() => import("./MentionPicker").then((m) => m.MentionPicker));
preloadWhenIdle(PictureChipView);
preloadWhenIdle(MentionPickerView);

const MENTIONS_FEATURE = "chat_mentions";

function markedText(text: string, mentions: readonly DraftMention[], chips: readonly DraftChip[] = []) {
  const runs: ReactNode[] = [];
  let cursor = 0;
  for (const span of [...mentions, ...chips].sort((left, right) => left.start - right.start)) {
    if (span.start < cursor || span.end > text.length) continue;
    runs.push(text.slice(cursor, span.start));
    runs.push(
      <mark key={span.start} className={marks.mentionMark} data-composer-mention={"target" in span ? span.target.kind : undefined} data-composer-chip={"model" in span ? span.model : undefined}>
        {text.slice(span.start, span.end)}
      </mark>,
    );
    cursor = span.end;
  }
  runs.push(text.slice(cursor), text.endsWith("\n") ? "\u200b" : null);
  return runs;
}

/** A folder among the dropped items: that's a project to add, not a file for the lead. */
const hasFolder = (data: DataTransfer): boolean =>
  [...data.items].some((i) => i.kind === "file" && i.webkitGetAsEntry()?.isDirectory === true);

export interface ChatComposerProps {
  project: ProjectRef;
  /** After a message leaves the box: the list scrolls to it, or keeps its place for a reply (`reply`). */
  onSent?: (reply: boolean) => void;
  autoFocus?: boolean;
  /** Your newest message's words, which ↑ brings back into an empty box. */
  recall?: string | undefined;
  recallChips?: readonly ChatChip[] | undefined;
  /** The bubble your next message answers. */
  replyTo?: ReplyTarget | undefined;
  onCancelReply?: () => void;
  /** Something of the inbox is open: the box writes to that (inbox/on.ts). */
  aim?: ComposerAim | undefined;
  /** Docked to the box's top, inside its outline (and its focus ring), over the words. */
  top?: ReactNode;
  /** Whether this chat is the active visible pane (default true). */
  active?: boolean;
}

/** Registers composer palette commands only while the chat is active so cached hidden chats never collide. */
function ComposerCommands({
  name,
  onFocus,
  onAttach,
  canStop,
  onStop,
}: {
  name: string;
  onFocus: () => void;
  onAttach: () => void;
  canStop: boolean;
  onStop: () => void;
}) {
  useCommands(
    [
      { id: "composer.focus", title: "Focus the composer", group: "actions", run: onFocus },
      { id: "composer.attach", title: "Attach a file", group: "actions", run: onAttach },
      { id: "lead.stop", title: `Stop ${name} and its agents`, group: "actions", detail: "Ends the bot’s turn and stops its agents", enabled: () => canStop, run: onStop },
    ],
    [name],
  );
  return null;
}

const NO_MENTIONS: readonly DraftMention[] = [];

const fallbackChatMentions = (mentions: readonly DraftMention[]): ChatMention[] =>
  mentions.map((m): ChatMention =>
    m.target.kind === "bot"
      ? { kind: "bot", machineId: m.target.machineId, projectId: m.target.projectId, title: m.target.name }
      : { kind: "person", personId: m.target.personId, name: m.target.name },
  );

export const ChatComposer = memo(function ChatComposer({ project, onSent, autoFocus, recall, recallChips, replyTo, onCancelReply, aim, top, active = true }: ChatComposerProps) {
  const projectKey = keyOf(project);
  // Whose words the box holds: the chat's, or a question's while one of the inbox is open.
  const draftKey = aim?.draftKey ?? projectKey;
  const [draft, setDraft, drafts] = useComposerDraft(draftKey);
  const draftMentions = draft.mentions ?? NO_MENTIONS;
  const working = useData(selectLeadWorking(projectKey));
  const bot = useData((store) => store.projects[projectKey]);
  const name = bot?.title || "the bot";
  // Its start held or its turn parked at a usage limit: a message waits for that, not for its next step.
  const held = useData(selectLeadHeld(projectKey));
  // The hub restarting: what is sent waits for it, and the box says so.
  const away = useData((d) => ((d.hub.phase === "connecting" || d.hub.phase === "retrying") && d.hub.restarting !== undefined ? hubName(d.hub.hub) : undefined));
  const layer = useDataLayer();
  const { chat } = layer;
  const box = useRef<HTMLTextAreaElement>(null);
  const mirror = useRef<HTMLDivElement>(null);
  const pendingCaret = useRef<{ readonly text: string; readonly caret: number } | null>(null);
  const mentionBridge = useRef<MentionBridge | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const pastes = useRef(0);
  const mentionsServed = useData((st) => st.features.includes(MENTIONS_FEATURE));
  const mentionsLive = useData((st) => st.fresh && st.hub.phase === "live");
  // Who `@` can name is read as the box gets the focus, so the first `@` lists them at once; again when the box already
  // has it as the bot changes or the connection comes up. What was read is kept until an event says it changed.
  const { machineId, projectId } = project;
  const readMentions = () => {
    if (mentionsServed && mentionsLive) layer.queryClient.query(layer.toolQuery("chat_mentions", { projectRef: { machineId, projectId } })).catch(() => undefined);
  };
  useEffect(() => {
    if (document.activeElement === box.current) readMentions();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [layer, machineId, projectId, mentionsServed, mentionsLive]);
  const [mentionCaret, setMentionCaret] = useState(0);
  const mountMentionPicker = (mentionsServed && draft.hasAt) || draftMentions.length > 0 || (draft.pendingMentions?.length ?? 0) > 0;
  const hydrateMentions = (restored: readonly DraftMention[]) =>
    setDraft((d) => ({ ...d, pendingMentions: undefined, ...(restored.length > 0 ? { mentions: restored } : { mentions: undefined }) }));
  const applyMention = (edit: MentionEdit) => {
    pendingCaret.current = { text: edit.text, caret: edit.caret };
    setMentionCaret(edit.caret);
    setDraft((d) => {
      const { error: _e, ...rest } = d;
      return { ...rest, text: edit.text, ...(edit.mentions.length > 0 ? { mentions: edit.mentions } : { mentions: undefined }) };
    });
  };
  const replaceChip = (start: number, end: number, chip?: ModelChip, label = "") => {
    const current = drafts.get(draftKey);
    if (chip && (current.chips?.length ?? 0) >= 32) {
      setDraft((draft) => ({ ...draft, error: "A message can have up to 32 model picks." }));
      return;
    }
    const text = current.text.slice(0, start) + label + current.text.slice(end);
    const caret = start + label.length;
    const chips = editChips(current.text, text, current.chips ?? [], caret);
    if (chip) chips.push({ ...chip, start, end: caret });
    chips.sort((left, right) => left.start - right.start);
    pendingCaret.current = { text, caret };
    setMentionCaret(caret);
    const mentions = current.mentions && mentionBridge.current?.reconcile(current.text, text, current.mentions);
    setDraft(({ error: _error, ...rest }) => ({ ...rest, text, chips, mentions }));
  };
  const models = useModelPicker(replaceChip);
  const skills = useSkillPicker(
    project,
    draft.liveText,
    (text) =>
      setDraft((d) => {
        const prev = d.mentions ?? NO_MENTIONS;
        const nextMentions = prev.length === 0 ? prev : (mentionBridge.current?.reconcile(d.text, text, prev) ?? prev);
        return { ...d, text, ...(nextMentions.length > 0 ? { mentions: nextMentions } : { mentions: undefined }) };
      }),
    box,
  );
  // Sync the uncontrolled textarea only when text changed externally (send, recall, restore, mention/skill pick,
  // cross-tab sync, or project switch), never on regular typing keystrokes.
  useLayoutEffect(() => {
    const el = box.current;
    if (el !== null) {
      const wanted = drafts.get(draftKey).text;
      if (el.value !== wanted) el.value = wanted;
    }
    if (mirror.current !== null && box.current !== null) mirror.current.scrollTop = box.current.scrollTop;
    const pending = pendingCaret.current;
    if (pending !== null) {
      pendingCaret.current = null;
      if (box.current !== null && box.current.value === pending.text) box.current.setSelectionRange(pending.caret, pending.caret);
    }
  }, [drafts, draftKey, draft.rev, draft.liveText, draftMentions]);
  // Focus after commit without synchronous scroll-into-view layout during bot switches, and keep aria-label synced
  // inside layout effect so hidden cached chats never match label queries.
  useLayoutEffect(() => {
    const el = box.current;
    if (el === null || !active) return;
    el.setAttribute("aria-label", messagePlaceholder(name));
    return () => {
      el.removeAttribute("aria-label");
    };
  }, [active, name]);
  useEffect(() => {
    if (active && autoFocus === true && !onTouch()) box.current?.focus({ preventScroll: true });
  }, [active, autoFocus, draftKey]);
  // Attach native input/change listeners directly on the textarea so plain typing bypasses React's ChangeEventPlugin,
  // restoreControlledState (defaultValue mutation), and SelectEventPlugin completely.
  const onNativeInputRef = useRef<(el: HTMLTextAreaElement, event: Event, replaced?: ReplacedSelection) => void>(() => {});
  const onNativeSelectRef = useRef<(el: HTMLTextAreaElement) => void>(() => {});
  useLayoutEffect(() => {
    onNativeInputRef.current = (el, event, replaced) => {
      models.input(el, event);
      const text = el.value;
      const curMentions = drafts.get(draftKey).mentions ?? NO_MENTIONS;
      const hasDollar = text.includes("$");
      const hasAt = mentionsServed && text.includes("@");
      if (curMentions.length === 0 && !hasAt && !hasDollar && (draft.pendingMentions?.length ?? 0) === 0) {
        if (draft.hasDollar) skills.track(el);
        drafts.type(draftKey, text, undefined, draft.chips?.length ? el.selectionStart : undefined, replaced);
        return;
      }
      const prevText = drafts.get(draftKey).text;
      const nextMentions = curMentions.length === 0 ? curMentions : (mentionBridge.current?.reconcile(prevText, text, curMentions) ?? curMentions);
      if (hasDollar || draft.hasDollar) skills.track(el);
      if (hasAt || nextMentions.length > 0 || (draft.pendingMentions?.length ?? 0) > 0) {
        setMentionCaret(el.selectionStart);
        mentionBridge.current?.track(el, nextMentions);
      }
      drafts.type(draftKey, text, nextMentions, el.selectionStart, replaced);
    };
    onNativeSelectRef.current = (el: HTMLTextAreaElement) => {
      if (draft.hasDollar || el.value.includes("$")) skills.track(el);
      if (mountMentionPicker || (mentionsServed && el.value.includes("@"))) {
        setMentionCaret(el.selectionStart);
        mentionBridge.current?.track(el, draftMentions);
      }
    };
  });
  const hasChips = !!draft.chips?.length;
  useEffect(() => {
    const el = box.current;
    if (el === null) return;
    let replaced: ReplacedSelection | undefined;
    const beforeInput = ({ inputType }: InputEvent) => {
      const { selectionStart: start, selectionEnd: end } = el;
      replaced = start < end && inputType !== "historyUndo" && inputType !== "historyRedo" ? { start, end } : undefined;
    };
    const onInput = (event: Event) => {
      onNativeInputRef.current(el, event, event.type === "input" ? replaced : undefined);
      replaced = undefined;
    };
    if (hasChips) el.addEventListener("beforeinput", beforeInput);
    el.addEventListener("input", onInput);
    el.addEventListener("change", onInput);
    return () => {
      el.removeEventListener("beforeinput", beforeInput);
      el.removeEventListener("input", onInput);
      el.removeEventListener("change", onInput);
    };
  }, [draftKey, hasChips]);
  const trackSelection = mountMentionPicker || draft.hasDollar;
  useEffect(() => {
    const el = box.current;
    if (el === null || !trackSelection) return;
    const onSel = () => onNativeSelectRef.current(el);
    el.addEventListener("select", onSel);
    el.addEventListener("keyup", onSel);
    el.addEventListener("mouseup", onSel);
    return () => {
      el.removeEventListener("select", onSel);
      el.removeEventListener("keyup", onSel);
      el.removeEventListener("mouseup", onSel);
    };
  }, [trackSelection, draftKey]);
  const canStop = useData(selectCanStop);
  // Asked for until the lead's turn ends (or the call says it can't): Stop stays pressed meanwhile.
  const [stopping, setStopping] = useState(false);
  const [stopError, setStopError] = useState<string>();
  // Stop on a usage pause or your turn (one your message waited on, until it ends): the lead's own turns (an agent's news, an
  // automation), most of which end quietly, change nothing here. They stop from the chat's title or the palette.
  // Offline, a lead last known to be working on yours keeps its Stop, disabled, with why under the box.
  const atWork = useData(selectLeadAtWork(projectKey));
  const parked = useData(selectLeadParked(projectKey));
  const own = useOwnTurnIn(projectKey);
  // On fleetd cloud the banner alone says it: the work carries on, and nothing here is about to stop.
  const cloud = useCloudTeam();
  const stopOffline = own && atWork === "held";
  const showStop = ((own || parked) && atWork === "live" && canStop) || stopOffline;

  // The turn ended: a new one starts with Stop unpressed.
  const [wasWorking, setWasWorking] = useState(atWork);
  if (atWork !== wasWorking) {
    setWasWorking(atWork);
    if (atWork !== "live") {
      setStopping(false);
      setStopError(undefined);
    }
  }
  useEffect(() => {
    if (atWork === "live") chat.probeStop();
  }, [atWork, chat]);

  const stop = () => {
    if (stopping) return;
    setStopping(true);
    setStopError(undefined);
    void chat.stop(projectKey).then((o) => {
      if (o.t === "stopped") return;
      setStopping(false);
      if (o.t === "failed") setStopError(stopFailed(o.error.code));
    });
  };

  const attach = (files: readonly File[]) => drafts.attach(draftKey, files);
  // A file still uploading holds nothing up: the message shows as sending and goes once it is up.
  const sendable = draft.sendable;

  const send = (now = false) => {
    // As the drafts have them now, not as last drawn: typing updates the store without re-rendering, and an upload
    // that ended since is up, not lost between the two.
    const current = drafts.get(draftKey);
    const attached = current.attached;
    const checked = checkMessage(current.text, attached.length);
    if (!checked.ok) {
      if (checked.reason !== "") setDraft((d) => ({ ...d, error: checked.reason }));
      return;
    }
    const files: AttachmentRef[] = [];
    for (const a of attached) {
      const up = a.upload;
      if (up?.ok === false) return setDraft((d) => ({ ...d, error: `${a.name} didn’t upload: ${up.message} Remove it to send.` }));
      if (up?.ok === true) files.push(up.ref);
    }
    // The words leave the box at once; the layer's item holds them (queued when offline, with Edit to take back).
    const curMentions = current.mentions ?? NO_MENTIONS;
    const sentMentions =
      curMentions.length > 0
        ? (mentionBridge.current?.toChatMentions(curMentions) ?? fallbackChatMentions(curMentions))
        : (current.pendingMentions ?? []);
    const keepMentions = curMentions;
    const chips = shiftChips(current.chips ?? [], current.text.trimStart().length - current.text.length);
    const answers = aim?.answers(checked.text);
    if (answers === "closed") return setDraft((d) => ({ ...d, error: "This question is no longer waiting. Your answer wasn’t sent." }));
    models.close();
    setDraft(() => ({ text: "", attached: [] }));
    if (answers !== undefined) {
      onSent?.(true);
      return answers({ text: checked.text, files: files.length === attached.length ? files : drafts.whenUploaded(draftKey, checked.text, attached, keepMentions, chips) });
    }
    onSent?.(replyTo !== undefined || aim !== undefined);
    // The quote stays in the text for every client; the hub gives the lead the whole bubble `replyTo` names.
    const quote = aim?.quote ?? replyTo?.quote ?? "";
    const text = quote === "" ? checked.text : replyText(quote, checked.text).trimEnd();
    const reply = replyTo === undefined ? {} : { replyTo: { messageId: replyTo.id, part: replyTo.part } };
    const named = skills.named(checked.text);
    const input = {
      text,
      ...reply,
      ...(now ? { now } : {}),
      ...(named.length > 0 ? { skills: named } : {}),
      ...(sentMentions.length > 0 ? { mentions: sentMentions } : {}),
      ...(chips.length ? { chips: shiftChips(chips, text.length - checked.text.length) } : {}),
    };
    const followUp = aim?.followUpId();
    if (files.length === attached.length) return void chat.send(projectKey, { ...input, ...(files.length > 0 ? { attachments: files } : {}) }, followUp);
    // Some still upload: it shows as sending with the files up so far, and goes once the rest are; if one fails, it is
    // back in the box saying so.
    const id = followUp ?? crypto.randomUUID();
    const names = text === "" ? attached.filter((a) => a.upload === undefined).map((a) => a.name) : undefined;
    chat.hold(projectKey, { ...input, ...(files.length > 0 ? { attachments: files } : {}) }, id, names);
    void drafts.whenUploaded(draftKey, checked.text, attached, keepMentions, chips).then((all) => {
      if (all === undefined) chat.discard(projectKey, id);
      else if (all === "left") chat.cut(projectKey, id);
      else void chat.release(projectKey, id, all);
    });
  };

  // A reply goes to the box: the cursor follows it.
  useEffect(() => {
    if (replyTo !== undefined) box.current?.focus();
  }, [replyTo]);

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (models.onKeyDown(e)) return;
    if ((e.key === "Backspace" || e.key === "Delete") && !e.nativeEvent.isComposing && draft.chips?.length) {
      const { selectionStart, selectionEnd } = e.currentTarget;
      const pos = selectionStart - (e.key === "Backspace" ? 1 : 0);
      const hit = selectionStart === selectionEnd && draft.chips.find((chip) => chip.start <= pos && pos < chip.end);
      if (hit) {
        e.preventDefault();
        replaceChip(hit.start, hit.end);
        return;
      }
    }
    if (mentionBridge.current?.onKeyDown(e) === true) return;
    if (skills.onKeyDown(e)) return;
    // Fast path for normal typing keys: avoid cloning React's SyntheticEvent unless Escape/ArrowUp/Enter was pressed.
    if (e.key !== "Escape" && e.key !== "ArrowUp" && e.key !== "Enter") return;
    const key = { ...e, isComposing: e.nativeEvent.isComposing };
    if (e.key === "Escape" && replyTo !== undefined) {
      e.preventDefault();
      onCancelReply?.();
      return;
    }
    if (recall !== undefined && recallsOn(key, drafts.get(draftKey))) {
      e.preventDefault();
      setDraft((d) => ({ ...d, text: recall, mentions: undefined, chips: inlineChips(recall, recallChips) }));
      return;
    }
    const how = composerSendOn(key, working === true);
    if (how === undefined) return;
    e.preventDefault();
    send(how === "now");
  };

  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = [...e.clipboardData.files];
    if (files.length > 0) {
      e.preventDefault();
      // A pasted screenshot is "image.png" on every platform: number it so two read apart.
      return attach(
        files.map((f) => {
          if (!f.type.startsWith("image/")) return f;
          pastes.current += 1;
          return new File([f], pastedName(f.type, pastes.current), { type: f.type });
        }),
      );
    }
    const pasted = e.clipboardData.getData("text/plain");
    if (pasted.length > PASTE_AS_FILE) {
      e.preventDefault();
      pastes.current += 1;
      attach([new File([pasted], pastedName("text/plain", pastes.current), { type: "text/plain" })]);
    }
  };

  // A file dropped anywhere on the chat attaches here; a link, or a drop outside the chat, is ProjectsHost's (it
  // listens on the window and leaves a drop alone once it is defaultPrevented). Listened on the document, which the
  // event reaches before the window.
  useEffect(() => {
    if (!active) return;
    const files = (e: DragEvent) =>
      e.dataTransfer?.types.includes("Files") === true && e.target instanceof Element && e.target.closest(IN_CHAT) !== null;
    const claim = (e: DragEvent) => {
      if (!files(e)) return;
      // Nor ProjectsHost's "add it as a project" overlay: here a file is for the lead.
      e.stopPropagation();
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
    };
    const drop = (e: DragEvent) => {
      const data = e.dataTransfer;
      if (data === null || !files(e) || hasFolder(data)) return;
      e.preventDefault();
      drafts.attach(draftKey, [...data.files]);
      box.current?.focus();
    };
    document.addEventListener("dragenter", claim);
    document.addEventListener("dragover", claim);
    document.addEventListener("drop", drop);
    return () => {
      document.removeEventListener("dragenter", claim);
      document.removeEventListener("dragover", claim);
      document.removeEventListener("drop", drop);
    };
  }, [drafts, draftKey, active]);

  // The tools render when what they show changes, not on every key: each is a tooltip, a button and their popper.
  // Their clicks call the latest send and stop.
  const latest = useRef({ send, stop });
  useLayoutEffect(() => {
    latest.current = { send, stop };
  });
  // The file window closed without a file: the words go on where they were, as they do after picking one.
  useEffect(() => {
    const input = fileInput.current;
    const back = () => box.current?.focus();
    input?.addEventListener("cancel", back);
    return () => input?.removeEventListener("cancel", back);
  }, []);
  const attachTool = useMemo(
    () => (
      <Tooltip content="Attach a file">
        <Button variant="quiet" size="md" iconOnly aria-label="Attach a file" onClick={() => fileInput.current?.click()}>
          <Paperclip />
        </Button>
      </Tooltip>
    ),
    [],
  );
  const stopTool = useMemo(
    () =>
      showStop ? (
        <Tooltip content={stopping ? `Stopping ${name} and its agents…` : `Stop ${name} and its agents`}>
          <Button variant="secondary" size="md" iconOnly round aria-label={`${stopping ? "Stopping" : "Stop"} ${name} and its agents`} disabled={stopping || stopOffline} onClick={() => latest.current.stop()}>
            <Square />
          </Button>
        </Tooltip>
      ) : null,
    [showStop, stopping, stopOffline, name],
  );
  const sendTool = useMemo(
    () => (
      // While the lead works, how to have it read this now: the pill has no room beside its words for a line of hints.
      <Tooltip content={working === true ? `Send · ${nowKeys()} stops its step and sends now` : "Send"}>
        {/* A press leaves the caret in the box, and with it a phone's keyboard, for the next message. */}
        <Button variant="primary" size="md" iconOnly aria-label="Send" disabled={!sendable} onMouseDown={(e) => e.preventDefault()} onClick={() => latest.current.send()}>
          <ArrowUp />
        </Button>
      </Tooltip>
    ),
    [sendable, working],
  );

  const note = draft.error;
  const said = note ?? stopError;
  return (
    <div className={c.composer} data-composer={active ? "" : undefined} data-screen={active ? "chat.composer" : undefined}>
      {active ? (
        <ComposerCommands
          name={name}
          onFocus={() => box.current?.focus()}
          onAttach={() => fileInput.current?.click()}
          canStop={atWork === "live" && canStop && !stopping}
          onStop={stop}
        />
      ) : null}
      {/* One glass pill: the clip, the words and Send on one row, growing upward as the words wrap; what goes with
          the words (a note, the bubble answered, files) on rows over them. */}
      <div className={c.box}>
        {top}
        {mountMentionPicker ? (
          <Suspense fallback={null}>
            <MentionPickerView
              project={project}
              text={draft.liveText}
              caret={mentionCaret}
              mentions={draftMentions}
              pendingMentions={draft.pendingMentions}
              onHydrate={hydrateMentions}
              onApply={applyMention}
              bridgeRef={mentionBridge}
            />
          </Suspense>
        ) : null}
        {skills.popup}
        {models.popup}
        <div role="status" className={c.note}>
          {said !== undefined ? (
            <Text size="xs" tone="danger">
              {said}
            </Text>
          ) : stopping ? (
            <Text size="xs" tone="quiet">
              Stopping {name} and its agents…
            </Text>
          ) : stopOffline && !cloud ? (
            <Text size="xs" tone="quiet">
              Offline: you can stop {name} and its agents once the workspace is back.
            </Text>
          ) : null}
        </div>
        {replyTo !== undefined ? (
          <div className={c.replying}>
            <Reply className={c.replyIcon} aria-hidden />
            <span className={c.replyQuote}>
              <Truncate size="xs" tone="quiet" expand="none">
                {replyTo.quote !== "" ? replyTo.quote : replyTo.mine === true ? "Replying to your message" : `Replying to ${name}`}
              </Truncate>
            </span>
            <button type="button" className={c.remove} aria-label="Don’t reply to it" onClick={onCancelReply}>
              <X className={c.removeIcon} aria-hidden />
            </button>
          </div>
        ) : null}
        {draft.attached.length > 0 ? (
          <div className={c.chips}>
            {draft.attached.map((a) =>
              a.thumb !== undefined ? (
                <Suspense key={a.local} fallback={null}>
                  <PictureChipView
                    project={project}
                    a={{ ...a, thumb: a.thumb }}
                    onRetry={a.upload && !a.upload.ok && a.file !== undefined ? () => drafts.retry(draftKey, a.local) : undefined}
                    onRemove={() => setDraft((d) => ({ ...d, attached: d.attached.filter((x) => x.local !== a.local) }))}
                  />
                </Suspense>
              ) : (
                <span key={a.local} className={cx(c.chip, a.upload && !a.upload.ok && c.failed)}>
                  <Truncate expand="none" size="xs" tone="inherit">
                    {`${a.name} · ${a.upload ? (a.upload.ok ? fmtBytes(a.bytes) : "didn’t upload") : "uploading…"}`}
                  </Truncate>
                  {a.upload && !a.upload.ok && a.file !== undefined ? (
                    <button type="button" className={c.remove} aria-label={`Try ${a.name} again`} onClick={() => drafts.retry(draftKey, a.local)}>
                      <RotateCw className={c.removeIcon} aria-hidden />
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className={c.remove}
                    aria-label={`Remove ${a.name}`}
                    onClick={() => setDraft((d) => ({ ...d, attached: d.attached.filter((x) => x.local !== a.local) }))}
                  >
                    <X className={c.removeIcon} aria-hidden />
                  </button>
                </span>
              ),
            )}
          </div>
        ) : null}
        <div className={c.lead}>
          {attachTool}
          <input
            ref={fileInput}
            type="file"
            multiple
            hidden
            onChange={(e) => {
              attach([...(e.target.files ?? [])]);
              e.target.value = "";
              box.current?.focus();
            }}
          />
        </div>
        <div className={c.editor}>
          {draftMentions.length > 0 || draft.chips?.length ? (
            <div ref={mirror} className={marks.mirror} dir="auto" aria-hidden="true" data-mention-mirror="">
              {markedText(draft.liveText, draftMentions, draft.chips)}
            </div>
          ) : null}
          <textarea
            {...models.aria}
            ref={box}
            className={c.input}
            // Its words come back after a reload (drafts.ts): typing here alone never holds an update back (held.ts).
            data-kept-on-reload
            // Arabic or Hebrew typed runs right to left: the box follows the first strong letter.
            dir="auto"
            // "It reads this at its next step" only on your turn: the lead's own turns leave the box's words as they are.
            placeholder={aim === undefined ? messagePlaceholder(name, working === true && own && !held, away) : "Reply"}
            rows={1}
            onScroll={(e) => {
              if (mirror.current !== null) mirror.current.scrollTop = e.currentTarget.scrollTop;
            }}
            onFocus={readMentions}
            onKeyDown={onKeyDown}
            onBlur={models.close}
            onMouseDown={models.close}
            onPaste={onPaste}
          />
        </div>
        <div className={c.tools}>
          {stopTool}
          {sendTool}
        </div>
      </div>
    </div>
  );
});

/** The quiet line under one of your messages, with Resend / Edit / Dismiss when it didn't go. */
const sendableOf = (item: ChatItem) => ({
  state: item.state,
  error: item.error,
  delivery: item.delivery,
  client: item.message?.client,
  waitingOn: item.message?.waitingOn,
  payerWait: item.message?.payerWait,
});

/**
 * A quiet receipt as a small mark beside your bubble's foot, its words on hover: a faint check while it goes, a plain
 * check once the hub has it. Nothing under the bubble.
 */
export function ReceiptMarkView({ item, latest }: { item: ChatItem; latest: boolean }) {
  const m = receiptMark(sendableOf(item), latest);
  if (m === undefined) return item.message?.history === undefined ? <span className={c.receiptMark} aria-hidden /> : null;
  return (
    <Tooltip content={m.words}>
      <span className={c.receiptMark} data-mark={m.mark} data-receipt-mark="" tabIndex={-1} aria-label={m.words}>
        <Check aria-hidden className={c.receiptCheck} strokeWidth={2.5} />
      </span>
    </Tooltip>
  );
}

export function MessageReceipt({ project, item, latest = false }: { project: ProjectRef; item: ChatItem; latest?: boolean }) {
  const projectKey = keyOf(project);
  const { chat } = useDataLayer();
  const drafts = useDrafts();
  // A quiet receipt is a mark beside the bubble (ReceiptMarkView), never a sentence under it.
  if (receiptMark(sendableOf(item), latest) !== undefined) return null;
  const r = receiptFor(
    {
      state: item.state,
      error: item.error,
      delivery: item.delivery,
      client: item.message?.client,
    },
    latest,
  );
  if (r === undefined) return null;
  const crid = item.clientRequestId;
  const act = (a: Act) => {
    if (crid === undefined) return;
    if (a === "resend") return void chat.retry(projectKey, crid);
    // The words, files and structured mentions go back in the box (after any already there); the message goes.
    if (a === "edit") drafts.restore(projectKey, item.text, item.attachments, item.mentions, item.chips);
    chat.discard(projectKey, crid);
  };
  return (
    <div className={cx(c.receipt, c[`tone-${r.kind}`])} data-receipt={item.state}>
      <Text size="xs" tone="inherit">
        {r.line}
      </Text>
      {r.kind === "bad" && r.detail ? <IdChip label="Details" id={r.detail} kind="error" size="xs" tone="quiet" /> : null}
      {r.acts !== undefined && crid !== undefined
        ? r.acts.map((a) => (
            <button key={a} type="button" className={c.linkButton} onClick={() => act(a)}>
              {ACT_LABEL[a]}
            </button>
          ))
        : null}
    </div>
  );
}
