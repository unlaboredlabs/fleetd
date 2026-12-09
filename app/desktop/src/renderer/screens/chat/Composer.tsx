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
import { Fragment, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type KeyboardEvent, type ReactNode } from "react";
import type { AttachmentRef, ChatMention } from "../../../shared/contracts";
import type { DraftMention, MentionEdit } from "../../../shared/mentions";
import type { MentionBridge } from "./MentionPicker";
import type { ChatItem } from "../../src/data/chat";
import { useData, useDataLayer } from "../../src/data/react";
import { projectKey as keyOf } from "../../src/data/store";
import { selectCanStop, selectLeadAtWork, selectLeadHeld, selectLeadWorking } from "../../src/data/selectors";
import { Button, cx, IdChip, preloadable, preloadWhenIdle, Text, Tooltip, Truncate } from "../../ui";
import { useCommands } from "../palette";
import { nowKeys } from "../live/Steer";
import { composerSendOn } from "../live/steerModel";
import { fmtBytes, PASTE_AS_FILE, pastedName } from "./attachments";
import { ACT_LABEL, checkMessage, placeholder, receiptFor, receiptMark, recallsOn, stopFailed, type Act } from "./composerModel";
import { useDraft, useDrafts } from "./drafts";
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
  /** The bubble your next message answers. */
  replyTo?: ReplyTarget | undefined;
  onCancelReply?: () => void;
  /** Docked to the box's top, inside its outline (and its focus ring), over the words. */
  top?: ReactNode;
}

const NO_MENTIONS: readonly DraftMention[] = [];

const fallbackChatMentions = (mentions: readonly DraftMention[]): ChatMention[] =>
  mentions.map((m): ChatMention =>
    m.target.kind === "bot"
      ? { kind: "bot", machineId: m.target.machineId, projectId: m.target.projectId, title: m.target.name }
      : { kind: "person", personId: m.target.personId, name: m.target.name },
  );

/** Renders the inline chip mirror segments without pulling `shared/mentions.ts` into the first chat load. */
function renderMirror(text: string, mentions: readonly DraftMention[]): ReactNode[] {
  const out: ReactNode[] = [];
  let cursor = 0;
  for (let i = 0; i < mentions.length; i++) {
    const m = mentions[i];
    if (m === undefined || m.start < cursor || m.end > text.length || m.start >= m.end) continue;
    if (m.start > cursor) out.push(<Fragment key={`t${i}`}>{text.slice(cursor, m.start)}</Fragment>);
    out.push(
      <mark key={`m${m.start}-${i}`} className={c.mentionMark} data-composer-mention={m.target.kind}>
        {text.slice(m.start, m.end)}
      </mark>,
    );
    cursor = m.end;
  }
  if (cursor < text.length) out.push(<Fragment key="tail">{text.slice(cursor)}</Fragment>);
  return out;
}

export function ChatComposer({ project, onSent, autoFocus, recall, replyTo, onCancelReply, top }: ChatComposerProps) {
  const projectKey = keyOf(project);
  const [draft, setDraft, drafts] = useDraft(projectKey);
  const draftMentions = draft.mentions ?? NO_MENTIONS;
  const working = useData(selectLeadWorking(projectKey));
  // Its start held or its turn parked at a usage limit: a message waits for that, not for its next step.
  const held = useData(selectLeadHeld(projectKey));
  // The hub restarting: what is sent waits for it, and the box says so.
  const away = useData((d) => ((d.hub.phase === "connecting" || d.hub.phase === "retrying") && d.hub.restarting !== undefined ? hubName(d.hub.hub) : undefined));
  const { chat } = useDataLayer();
  const box = useRef<HTMLTextAreaElement>(null);
  const mirror = useRef<HTMLDivElement>(null);
  const pendingCaret = useRef<{ readonly text: string; readonly caret: number } | null>(null);
  const mentionBridge = useRef<MentionBridge | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const pastes = useRef(0);
  const mentionsServed = useData((st) => st.features.includes(MENTIONS_FEATURE));
  const [mentionCaret, setMentionCaret] = useState(0);
  const mountMentionPicker = (mentionsServed && draft.text.includes("@")) || draftMentions.length > 0 || (draft.pendingMentions?.length ?? 0) > 0;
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
  const skills = useSkillPicker(
    project,
    draft.text,
    (text) =>
      setDraft((d) => {
        const prev = d.mentions ?? NO_MENTIONS;
        const nextMentions = prev.length === 0 ? prev : (mentionBridge.current?.reconcile(d.text, text, prev) ?? prev);
        return { ...d, text, ...(nextMentions.length > 0 ? { mentions: nextMentions } : { mentions: undefined }) };
      }),
    box,
  );
  useLayoutEffect(() => {
    if (mirror.current !== null && box.current !== null) mirror.current.scrollTop = box.current.scrollTop;
    const pending = pendingCaret.current;
    if (pending !== null) {
      pendingCaret.current = null;
      if (box.current !== null && box.current.value === pending.text) box.current.setSelectionRange(pending.caret, pending.caret);
    }
  }, [draft.text, draftMentions]);
  const canStop = useData(selectCanStop);
  // Asked for until the lead's turn ends (or the call says it can't): Stop stays pressed meanwhile.
  const [stopping, setStopping] = useState(false);
  const [stopError, setStopError] = useState<string>();
  // Stop only on your turn (one your message waited on, until it ends): the lead's own turns (an agent's news, an
  // automation), most of which end quietly, change nothing here. They stop from the chat's title or the palette.
  // Offline, a lead last known to be working on yours keeps its Stop, disabled, with why under the box.
  const atWork = useData(selectLeadAtWork(projectKey));
  const own = useOwnTurnIn(projectKey);
  const stopOffline = own && atWork === "held";
  const showStop = own && ((atWork === "live" && canStop) || stopOffline);

  // The turn ended: a new one starts with Stop unpressed.
  const [wasWorking, setWasWorking] = useState(working);
  if (working !== wasWorking) {
    setWasWorking(working);
    if (working !== true) {
      setStopping(false);
      setStopError(undefined);
    }
  }
  useEffect(() => {
    if (working === true) chat.probeStop();
  }, [working, chat]);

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

  useCommands(
    [
      { id: "composer.focus", title: "Focus the composer", group: "actions", run: () => box.current?.focus() },
      { id: "composer.attach", title: "Attach a file", group: "actions", run: () => fileInput.current?.click() },
      { id: "lead.stop", title: "Stop the lead and its agents", group: "actions", detail: "Ends the lead’s turn and stops the bot’s agents", enabled: () => atWork === "live" && canStop && !stopping, run: stop },
    ],
    [],
  );

  const attach = (files: readonly File[]) => drafts.attach(projectKey, files);
  const checked = checkMessage(draft.text, draft.attached.length);
  // A file still uploading holds nothing up: the message shows as sending and goes once it is up.
  const sendable = checked.ok;

  const send = (now = false) => {
    if (!checked.ok) {
      if (checked.reason !== "") setDraft((d) => ({ ...d, error: checked.reason }));
      return;
    }
    // As the drafts have them now, not as last drawn: an upload that ended since is up, not lost between the two.
    const attached = (drafts.store.getState()[projectKey] ?? draft).attached;
    const files: AttachmentRef[] = [];
    for (const a of attached) {
      const up = a.upload;
      if (up?.ok === false) return setDraft((d) => ({ ...d, error: `${a.name} didn’t upload: ${up.message} Remove it to send.` }));
      if (up?.ok === true) files.push(up.ref);
    }
    // The words leave the box at once; the layer's item holds them (queued when offline, with Edit to take back).
    const sentMentions =
      draftMentions.length > 0
        ? (mentionBridge.current?.toChatMentions(draftMentions) ?? fallbackChatMentions(draftMentions))
        : (draft.pendingMentions ?? []);
    const keepMentions = draftMentions;
    setDraft(() => ({ text: "", attached: [] }));
    onSent?.(replyTo !== undefined);
    // The quote stays in the text for every client; the hub gives the lead the whole bubble `replyTo` names.
    const text = replyTo === undefined || replyTo.quote === "" ? checked.text : replyText(replyTo.quote, checked.text);
    const reply = replyTo === undefined ? {} : { replyTo: { messageId: replyTo.id, part: replyTo.part } };
    const named = skills.named(checked.text);
    const input = {
      text,
      ...reply,
      ...(now ? { now } : {}),
      ...(named.length > 0 ? { skills: named } : {}),
      ...(sentMentions.length > 0 ? { mentions: sentMentions } : {}),
    };
    if (files.length === attached.length) return void chat.send(projectKey, { ...input, ...(files.length > 0 ? { attachments: files } : {}) });
    // Some still upload: it shows as sending with the files up so far, and goes once the rest are; if one fails, it is
    // back in the box saying so.
    const id = crypto.randomUUID();
    chat.hold(projectKey, { ...input, ...(files.length > 0 ? { attachments: files } : {}) }, id);
    void drafts.whenUploaded(projectKey, checked.text, attached, keepMentions).then((all) => {
      if (all === undefined) chat.discard(projectKey, id);
      else void chat.release(projectKey, id, all);
    });
  };

  // A reply goes to the box: the cursor follows it.
  useEffect(() => {
    if (replyTo !== undefined) box.current?.focus();
  }, [replyTo]);

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (mentionBridge.current?.onKeyDown(e) === true) return;
    if (skills.onKeyDown(e)) return;
    const key = { ...e, isComposing: e.nativeEvent.isComposing };
    if (e.key === "Escape" && replyTo !== undefined) {
      e.preventDefault();
      onCancelReply?.();
      return;
    }
    if (recall !== undefined && recallsOn(key, draft)) {
      e.preventDefault();
      setDraft((d) => ({ ...d, text: recall, mentions: undefined }));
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
      drafts.attach(projectKey, [...data.files]);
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
  }, [drafts, projectKey]);

  // The tools render when what they show changes, not on every key: each is a tooltip, a button and their popper.
  // Their clicks call the latest send and stop.
  const latest = useRef({ send, stop });
  useLayoutEffect(() => {
    latest.current = { send, stop };
  });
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
        <Tooltip content={stopping ? "Stopping the lead and its agents…" : "Stop the lead and its agents"}>
          <Button variant="secondary" size="md" iconOnly round aria-label={stopping ? "Stopping the lead and its agents" : "Stop the lead and its agents"} disabled={stopping || stopOffline} onClick={() => latest.current.stop()}>
            <Square />
          </Button>
        </Tooltip>
      ) : null,
    [showStop, stopping, stopOffline],
  );
  const sendTool = useMemo(
    () => (
      // While the lead works, how to have it read this now: the pill has no room beside its words for a line of hints.
      <Tooltip content={working === true ? `Send · ${nowKeys()} stops its step and sends now` : "Send"}>
        <Button variant="primary" size="md" iconOnly aria-label="Send" disabled={!sendable} onClick={() => latest.current.send()}>
          <ArrowUp />
        </Button>
      </Tooltip>
    ),
    [sendable, working],
  );

  const note = draft.error;
  const said = note ?? stopError;
  return (
    <div className={c.composer} data-composer data-screen="chat.composer">
      {/* One glass pill: the clip, the words and Send on one row, growing upward as the words wrap; what goes with
          the words (a note, the bubble answered, files) on rows over them. */}
      <div className={c.box}>
        {top}
        {mountMentionPicker ? (
          <Suspense fallback={null}>
            <MentionPickerView
              project={project}
              text={draft.text}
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
        <div role="status" className={c.note}>
          {said !== undefined ? (
            <Text size="xs" tone="danger">
              {said}
            </Text>
          ) : stopping ? (
            <Text size="xs" tone="quiet">
              Stopping the lead and its agents…
            </Text>
          ) : stopOffline ? (
            <Text size="xs" tone="quiet">
              Offline: stop the lead and its agents once the workspace is back.
            </Text>
          ) : null}
        </div>
        {replyTo !== undefined ? (
          <div className={c.replying}>
            <Reply className={c.replyIcon} aria-hidden />
            <span className={c.replyQuote}>
              <Truncate size="xs" tone="quiet" expand="none">
                {replyTo.quote === "" ? "Replying to the lead" : replyTo.quote}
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
                    a={{ ...a, thumb: a.thumb }}
                    onRetry={a.upload && !a.upload.ok && a.file !== undefined ? () => drafts.retry(projectKey, a.local) : undefined}
                    onRemove={() => setDraft((d) => ({ ...d, attached: d.attached.filter((x) => x.local !== a.local) }))}
                  />
                </Suspense>
              ) : (
                <span key={a.local} className={cx(c.chip, a.upload && !a.upload.ok && c.failed)}>
                  <Truncate expand="none" size="xs" tone="inherit">
                    {`${a.name} · ${a.upload ? (a.upload.ok ? fmtBytes(a.bytes) : "didn’t upload") : "uploading…"}`}
                  </Truncate>
                  {a.upload && !a.upload.ok && a.file !== undefined ? (
                    <button type="button" className={c.remove} aria-label={`Try ${a.name} again`} onClick={() => drafts.retry(projectKey, a.local)}>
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
            }}
          />
        </div>
        <div className={c.editor}>
          {draftMentions.length > 0 ? (
            <div ref={mirror} className={c.mirror} dir="auto" aria-hidden="true" data-mention-mirror="">
              {renderMirror(draft.text, draftMentions)}
              {draft.text.endsWith("\n") ? "\u200b" : null}
            </div>
          ) : null}
          <textarea
            ref={box}
            className={c.input}
            // Its words come back after a reload (drafts.ts): typing here alone never holds an update back (held.ts).
            data-kept-on-reload
            // Arabic or Hebrew typed runs right to left: the box follows the first strong letter.
            dir="auto"
            aria-label="Message the lead"
            // "It reads this at its next step" only on your turn: the lead's own turns leave the box's words as they are.
            placeholder={placeholder(working === true && own && !held, away)}
            rows={1}
            value={draft.text}
            autoFocus={autoFocus}
            onScroll={(e) => {
              if (mirror.current !== null) mirror.current.scrollTop = e.currentTarget.scrollTop;
            }}
            onSelect={(e) => {
              skills.track(e.currentTarget);
              setMentionCaret(e.currentTarget.selectionStart);
              mentionBridge.current?.track(e.currentTarget, draftMentions);
            }}
            onChange={(e) => {
              const text = e.target.value;
              const nextMentions = draftMentions.length === 0 ? draftMentions : (mentionBridge.current?.reconcile(draft.text, text, draftMentions) ?? draftMentions);
              skills.track(e.target);
              setMentionCaret(e.target.selectionStart);
              mentionBridge.current?.track(e.target, nextMentions);
              setDraft((d) => {
                const { error: _e, ...rest } = d;
                return { ...rest, text, ...(nextMentions.length > 0 ? { mentions: nextMentions } : { mentions: undefined }) };
              });
            }}
            onKeyDown={onKeyDown}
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
}

/** The quiet line under one of your messages, with Resend / Edit / Dismiss when it didn't go. */
const sendableOf = (item: ChatItem) => ({
  state: item.state,
  error: item.error,
  delivery: item.delivery,
  client: item.message?.client,
  waitingOn: item.message?.waitingOn,
});

/**
 * A quiet receipt as a small mark beside your bubble's foot, its words on hover: a faint check while it goes, a plain
 * check once the hub has it. Nothing under the bubble.
 */
export function ReceiptMarkView({ item, latest }: { item: ChatItem; latest: boolean }) {
  const m = receiptMark(sendableOf(item), latest);
  if (m === undefined) return null;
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
    if (a === "edit") drafts.restore(projectKey, item.text, item.attachments, item.mentions);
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
