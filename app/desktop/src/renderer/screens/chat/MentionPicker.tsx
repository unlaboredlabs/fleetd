// The composer's `@` picker & mention draft helpers: bots in the workspace (with their icon) and people who can see
// this bot, read from `chat_mentions` and filtered as you type. Keyboard first (↑/↓ move, Enter/Tab pick, Esc closes);
// mouse picks without taking focus from the box. Loaded lazily once the chat is idle (or on first `@`) so it stays out
// of the first chat bundle.
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type RefObject } from "react";
import type { ChatMention, ChatMentionableBot, ChatMentionablePerson, ProjectRef } from "../../../shared/contracts";
import { filterMentionables, insertMention } from "../../../shared/mentionPicker";
import {
  backspaceMention,
  draftMentionsFrom,
  mentionKey,
  mentionToken,
  reconcileMentions,
  segmentsOf,
  uniqueTargets,
  type DraftMention,
  type MentionEdit,
  type MentionTarget,
} from "../../../shared/mentions";
import { useData, useToolQuery } from "../../src/data/react";
import { Avatar, cx, Text } from "../../ui";
import { ProjectAvatar } from "../projects/ProjectAvatar";
import s from "./mentionPicker.module.css";

const AVATAR = 18;

type MentionOption =
  | { readonly kind: "bot"; readonly machineId: string; readonly projectId: string; readonly name: string; readonly bot: ChatMentionableBot }
  | { readonly kind: "person"; readonly personId: string; readonly name: string; readonly person: ChatMentionablePerson };

const toTarget = (o: MentionOption): MentionTarget =>
  o.kind === "bot"
    ? { kind: "bot", machineId: o.machineId, projectId: o.projectId, name: o.name }
    : { kind: "person", personId: o.personId, name: o.name };

export const toChatMentions = (mentions: readonly DraftMention[]): ChatMention[] =>
  uniqueTargets(mentions).map((t): ChatMention =>
    t.kind === "bot"
      ? { kind: "bot", machineId: t.machineId, projectId: t.projectId, title: t.name }
      : { kind: "person", personId: t.personId, name: t.name },
  );

export interface MentionBridge {
  readonly onKeyDown: (e: KeyboardEvent<HTMLTextAreaElement>) => boolean;
  readonly reconcile: (prevText: string, nextText: string, prevMentions: readonly DraftMention[]) => readonly DraftMention[];
  readonly track: (el: HTMLTextAreaElement, nextMentions: readonly DraftMention[]) => void;
  readonly toChatMentions: (mentions: readonly DraftMention[]) => ChatMention[];
}

function PersonOptionAvatar({ person }: { person: ChatMentionablePerson }) {
  const got = useToolQuery(
    "person_avatar_get",
    { personId: person.personId },
    { enabled: person.avatar !== undefined, keepPrevious: true },
  );
  const src = person.avatar === undefined || got.data === undefined ? undefined : `data:${got.data.mime};base64,${got.data.dataB64}`;
  return <Avatar name={person.name} size={AVATAR} src={src} className={s.avatar} />;
}

/** Inline mention highlight backdrop painted directly behind the native composer textarea. */
export function MentionMirror({
  mirrorRef,
  text,
  mentions,
}: {
  readonly mirrorRef: RefObject<HTMLDivElement | null>;
  readonly text: string;
  readonly mentions: readonly DraftMention[];
}) {
  return (
    <div ref={mirrorRef} className={s.mirror} dir="auto" aria-hidden="true" data-mention-mirror="">
      {segmentsOf(text, mentions).map((seg, i) =>
        seg.kind === "text" ? (
          <Fragment key={`t${i}`}>{seg.text}</Fragment>
        ) : (
          <mark key={`m${seg.mention.start}-${i}`} className={s.mentionMark} data-composer-mention={seg.mention.target.kind}>
            {seg.text}
          </mark>
        ),
      )}
      {text.endsWith("\n") ? "\u200b" : null}
    </div>
  );
}

export interface MentionPickerProps {
  readonly project: ProjectRef;
  readonly text: string;
  readonly caret: number;
  readonly mentions: readonly DraftMention[];
  readonly pendingMentions?: readonly ChatMention[] | undefined;
  readonly onHydrate?: (restored: readonly DraftMention[]) => void;
  readonly onApply: (edit: MentionEdit) => void;
  readonly bridgeRef: { current: MentionBridge | null };
}

export function MentionPicker({ project, text, caret, mentions, pendingMentions, onHydrate, onApply, bridgeRef }: MentionPickerProps) {
  const live = useData((st) => st.hub.phase === "live");
  const served = useData((st) => st.features.includes("chat_mentions"));
  const list = useToolQuery("chat_mentions", { projectRef: project }, { enabled: live && served });

  // Hydrate structured mentions restored via Edit on a queued/refused send into inline chip spans.
  useLayoutEffect(() => {
    if (pendingMentions === undefined || pendingMentions.length === 0 || onHydrate === undefined) return;
    const targets: MentionTarget[] = pendingMentions.map((m) =>
      m.kind === "bot"
        ? { kind: "bot", machineId: m.machineId, projectId: m.projectId, name: m.title }
        : { kind: "person", personId: m.personId, name: m.name },
    );
    const rebuilt = draftMentionsFrom(text, targets);
    const merged = [...mentions];
    for (const r of rebuilt) if (!merged.some((m) => m.start < r.end && m.end > r.start)) merged.push(r);
    merged.sort((a, b) => a.start - b.start);
    onHydrate(merged);
  }, [pendingMentions, text, mentions, onHydrate]);

  const candidates = useMemo((): readonly MentionOption[] => {
    const data = list.data;
    if (data === undefined) return [];
    const bots: MentionOption[] = data.bots.map((bot) => ({
      kind: "bot",
      machineId: bot.machineId,
      projectId: bot.projectId,
      name: bot.title,
      bot,
    }));
    const people: MentionOption[] = data.people.map((person) => ({
      kind: "person",
      personId: person.personId,
      name: person.name,
      person,
    }));
    return [...bots, ...people];
  }, [list.data]);

  const [index, setIndex] = useState(0);
  const [closedAt, setClosedAt] = useState<number | null>(null);
  const token = mentionToken(text, Math.min(caret, text.length), mentions);
  const options = useMemo(
    () => (token === null || token.start === closedAt ? [] : filterMentionables(token.query, candidates)),
    [token, closedAt, candidates],
  );
  const at = Math.min(index, Math.max(options.length - 1, 0));

  const anchor = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const [place, setPlace] = useState<CSSProperties>({});
  const open = options.length > 0;

  useLayoutEffect(() => {
    if (!open) return;
    const measure = () => {
      const r = anchor.current?.getBoundingClientRect();
      if (r) setPlace({ left: r.left + 8, width: Math.min(Math.max(r.width - 16, 0), 260), bottom: window.innerHeight - r.top + 6 });
    };
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [open]);

  // Keep the keyboard-highlighted option visible as the user steps through a longer list.
  useEffect(() => {
    if (!open) return;
    const active = listRef.current?.querySelector<HTMLElement>('[data-active="true"]');
    active?.scrollIntoView({ block: "nearest" });
  }, [open, at]);

  const choose = (option: MentionOption) => {
    if (token === null) return;
    const edit = insertMention(text, caret, token.start, toTarget(option), mentions);
    onApply(edit);
    setIndex(0);
  };

  useLayoutEffect(() => {
    bridgeRef.current = {
      reconcile: reconcileMentions,
      toChatMentions,
      track: (el, nextMentions) => {
        if (closedAt !== null && mentionToken(el.value, el.selectionStart, nextMentions)?.start !== closedAt) setClosedAt(null);
      },
      onKeyDown: (e) => {
        if (options.length > 0 && !e.nativeEvent.isComposing) {
          const move = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
          if (move !== 0) setIndex((at + move + options.length) % options.length);
          else if ((e.key === "Tab" || e.key === "Enter") && !e.shiftKey) {
            const o = options[at];
            if (o) choose(o);
          } else if (e.key === "Escape") setClosedAt(token?.start ?? null);
          else return false;
          e.preventDefault();
          return true;
        }
        if (e.key === "Backspace" && !e.metaKey && !e.ctrlKey && !e.altKey && !e.nativeEvent.isComposing && mentions.length > 0) {
          const el = e.currentTarget;
          const edit = backspaceMention(text, el.selectionStart, el.selectionEnd, mentions);
          if (edit !== null) {
            e.preventDefault();
            onApply(edit);
            return true;
          }
        }
        return false;
      },
    };
    return () => {
      bridgeRef.current = null;
    };
  });

  if (options.length === 0) return null;

  const firstPerson = options.findIndex((o) => o.kind === "person");
  const hasBots = options.some((o) => o.kind === "bot");

  return (
    <div className={s.anchor} ref={anchor}>
      <ul ref={listRef} className={s.list} style={place} role="listbox" aria-label="Mention a bot or teammate" data-mention-picker="">
        {options.map((o, i) => {
          const showBotsHeader = i === 0 && hasBots;
          const showPeopleHeader = i === firstPerson;
          const active = i === at;
          return (
            <Fragment key={mentionKey(o)}>
              {showBotsHeader ? (
                <li role="presentation" className={s.group}>
                  Bots
                </li>
              ) : null}
              {showPeopleHeader ? (
                <li role="presentation" className={cx(s.group, hasBots && s.groupGap)}>
                  People
                </li>
              ) : null}
              <li
                role="option"
                aria-selected={active}
                className={s.option}
                data-active={active ? "true" : undefined}
                data-mention-option={o.kind}
                onMouseMove={() => {
                  if (index !== i) setIndex(i);
                }}
                onMouseDown={(e) => {
                  e.preventDefault();
                  choose(o);
                }}
              >
                {o.kind === "bot" ? (
                  <ProjectAvatar project={o.bot} size={AVATAR} className={s.avatar} />
                ) : (
                  <PersonOptionAvatar person={o.person} />
                )}
                <Text size="md" className={s.name}>
                  {o.name}
                </Text>
              </li>
            </Fragment>
          );
        })}
      </ul>
    </div>
  );
}
