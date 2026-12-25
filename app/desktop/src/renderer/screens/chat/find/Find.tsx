// The chat's search (⌘F): a glass field floating at the top row's end, over the conversation. Results come as you
// type, newest first with your words marked, under it; filters are chips in the field, typed (`from:lead`, `has:link`,
// `on:2026-10-14`) or picked from the list. Enter opens the selected hit in the chat; after that Enter and ⇧Enter (or
// ↓ and ↑, or ⌘G and ⇧⌘G from anywhere) step to the next older and newer one, with "3 of 48" at the field's end. Esc closes it, and the chat goes
// back to where you were. The hub searches the whole chat (chat_find), asked on each key; until it answers, the list
// holds what the messages already here have (atHand.ts), and says so when the hub couldn't answer.
import { ChevronDown, ChevronUp, Search, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import type { ChatFindHit, ChatFindInput } from "../../../../shared/contracts";
import { Button, cx } from "../../../ui";
import { useDataLayer } from "../../../src/data/react";
import { projectKey } from "../../../src/data/store";
import { useNow } from "../../live/clock";
import type { ProjectRef } from "../slots";
import { useCommands } from "../../palette";
import { whenOf, whoOf } from "../pins/pins";
import { atHand } from "./atHand";
import { asks, chipLabel, chipOf, countLabel, findInput, offers, withChip, type Chip, type Who } from "./model";
import { marked } from "./marked";
import { oneAtATime } from "./oneAtATime";
import s from "./find.module.css";

const PAGE = 20;

interface Found {
  readonly hits: readonly ChatFindHit[];
  readonly more: boolean;
  readonly count?: number | undefined;
  readonly countMore?: boolean | undefined;
  /** The hub hasn't read all of the chat's older messages into its search yet. */
  readonly indexing?: boolean | undefined;
  /** The hub couldn't say, for the first page or the next. */
  readonly failed?: boolean | undefined;
}

export interface FindProps {
  readonly project: ProjectRef;
  /** The bot's name, for the lead's hits. */
  readonly bot: string;
  readonly who: Who;
  /** Opens the chat at a hit. */
  readonly onJump: (messageId: string) => void;
  /** Esc or ×: the field goes, and the chat back to where it was. */
  readonly onClose: () => void;
  /** Bumped by each ⌘F: the field takes the focus again. */
  readonly focus: number;
  /** The names people go by now, by id. */
  readonly names: ReadonlyMap<string, string>;
}

export function Find(props: FindProps) {
  const { project, onJump, onClose, who } = props;
  const layer = useDataLayer();
  const input = useRef<HTMLInputElement>(null);
  const [text, setText] = useState("");
  const [chips, setChips] = useState<readonly Chip[]>([]);
  const [answer, setAnswer] = useState<Found & { readonly to: ChatFindInput }>();
  /** Bumped to ask the same again. */
  const [tries, setTries] = useState(0);
  /** The list under the field: open while typing, closed once a hit is open in the chat. */
  const [listOpen, setListOpen] = useState(true);
  /** The row the list's selection is on. */
  const [selected, setSelected] = useState(0);
  /** The hit open in the chat: its message. */
  const [opened, setOpened] = useState<string>();
  const [inTurn] = useState(oneAtATime);
  const list = useRef<HTMLDivElement>(null);
  /** Moved by the keyboard: that row is brought into the list's view; the pointer's moves never scroll it. */
  const keyed = useRef(false);
  const nowMs = useNow(true, 60_000);

  // ⌘F again, with the field open: back to it, as it was.
  useEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, [props.focus]);

  const last = text.split(/\s+/).at(-1) ?? "";
  // The filters to pick: on an empty field with none picked yet, or while one is being typed. Once a filter is picked
  // and nothing is typed, the list is its hits.
  const offered = useMemo(() => (listOpen ? offers(text, chips, who) : []), [listOpen, text, who, chips]);
  const words = offered.length > 0 && last.includes(":") ? text.slice(0, text.length - last.length) : text;

  const wanted = words.trim();
  const question = useMemo(() => (asks(wanted, chips) ? findInput(project, wanted, chips, who.me) : undefined), [project, wanted, chips, who.me]);
  const asked = useRef(question);
  const here = useMemo(
    () => (question === undefined ? [] : atHand(layer.store.getState().chats[projectKey(question.projectRef)]?.messages ?? [], question, PAGE)),
    [layer, question],
  );
  // On each key: the first page of what the words and chips find.
  useEffect(() => {
    asked.current = question;
    if (question === undefined) return;
    void inTurn(async () => {
      if (asked.current !== question) return;
      const r = await layer.call("chat_find", { ...question, limit: PAGE });
      if (asked.current === question) setAnswer({ to: question, ...(r.ok ? r.output : { hits: here, more: false, failed: true }) });
    });
    return () => {
      asked.current = undefined;
    };
  }, [layer, question, here, inTurn, tries]);
  const loading = question !== undefined && answer?.to !== question;
  // Until the next answer the last one's count and note stay, and with nothing at hand its hits too, so nothing blinks
  // with each key.
  const found: Found | undefined = question === undefined ? undefined : loading && here.length > 0 ? { ...answer, hits: here, more: false } : answer;
  const place = opened === undefined ? -1 : (found?.hits.findIndex((h) => h.messageId === opened) ?? -1);
  const at = place < 0 ? undefined : place;

  const paging = useRef(false);
  const more = useCallback(async (): Promise<readonly ChatFindHit[] | undefined> => {
    const tail = answer?.hits.at(-1);
    if (answer === undefined || answer.to !== question || !answer.more || tail === undefined || paging.current) return undefined;
    paging.current = true;
    const r = await layer.call("chat_find", { ...answer.to, before: tail.messageId, limit: PAGE });
    paging.current = false;
    if (asked.current !== answer.to) return undefined;
    const hits = r.ok ? [...answer.hits, ...r.output.hits] : answer.hits;
    setAnswer({ ...answer, hits, more: r.ok ? r.output.more : true, failed: !r.ok });
    return hits;
  }, [answer, question, layer]);

  const failed = found?.failed === true;
  const again = useCallback(() => {
    // What failed is read again: the next page, or the first.
    setAnswer(answer?.more === true ? { ...answer, failed: false } : undefined);
    if (answer?.more === true) void more();
    else setTries((n) => n + 1);
  }, [answer, more]);
  // The link is back.
  useEffect(() => (failed ? layer.store.subscribe((s, was) => s.fresh && !was.fresh && again()) : undefined), [failed, layer, again]);

  useEffect(() => {
    if (!keyed.current) return;
    keyed.current = false;
    list.current?.querySelector(`#find-hit-${String(selected)}`)?.scrollIntoView({ block: "nearest" });
  }, [selected]);

  const jump = (i: number, hits = found?.hits) => {
    const hit = hits?.[i];
    if (hit === undefined) return;
    setOpened(hit.messageId);
    setSelected(i);
    setListOpen(false);
    onJump(hit.messageId);
    if (hits !== undefined && i >= hits.length - 3) void more();
  };
  /** The next older (1) or newer (-1) hit, read on past the loaded page when there is more. */
  const step = async (d: 1 | -1) => {
    const hits = found?.hits;
    if (hits === undefined || hits.length === 0) return;
    const next = (at ?? -1) + d;
    if (next < 0) return;
    if (next >= hits.length) {
      const longer = await more();
      if (longer !== undefined && next < longer.length) jump(next, longer);
      // The list says why there is no older one.
      else if (longer !== undefined) setListOpen(true);
      return;
    }
    jump(next);
  };

  // ⌘G and ⇧⌘G, wherever the focus is: with the list still open, the first press opens the hit it is on, as Enter does.
  useCommands(
    [
      { id: "chat.findNext", title: "Find next", group: "actions", searchOnly: true, run: () => (opened === undefined ? jump(selected) : void step(1)) },
      { id: "chat.findPrevious", title: "Find previous", group: "actions", searchOnly: true, run: () => void step(-1) },
    ],
    [],
  );

  /** The field's new words and filters. */
  const change = (to: string, filters: readonly Chip[]) => {
    setText(to);
    setChips(filters);
    setSelected(0);
    setOpened(undefined);
    if (!asks(to, filters)) setAnswer(undefined);
  };
  const addChip = (chip: Chip, rest: string) => {
    change(rest, withChip(chips, chip));
    setListOpen(true);
    input.current?.focus();
  };
  const rows = offered.length > 0 ? offered.length : (found?.hits.length ?? 0);
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onClose();
      return;
    }
    if (e.key === "Backspace" && text === "" && chips.length > 0) {
      e.preventDefault();
      change(text, chips.slice(0, -1));
      return;
    }
    if (e.key === " " && last.includes(":")) {
      const chip = chipOf(last, who, Date.now());
      if (chip !== undefined) {
        e.preventDefault();
        addChip(chip, text.slice(0, text.length - last.length));
      }
      return;
    }
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const d = e.key === "ArrowDown" ? 1 : -1;
      if (listOpen && rows > 0) {
        const next = Math.min(Math.max(selected + d, 0), rows - 1);
        keyed.current = next !== selected;
        setSelected(next);
        if (offered.length === 0 && found !== undefined && next >= found.hits.length - 3) void more();
      } else void step(d);
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      if (listOpen && offered.length > 0) {
        const chip = offered[Math.min(selected, offered.length - 1)];
        if (chip !== undefined) addChip(chip, words);
        return;
      }
      const typed = last.includes(":") ? chipOf(last, who, Date.now()) : undefined;
      if (typed !== undefined) {
        addChip(typed, text.slice(0, text.length - last.length));
        return;
      }
      if (listOpen && (found?.hits.length ?? 0) > 0) jump(selected);
      else void step(e.shiftKey ? -1 : 1);
    }
  };

  // Nothing found is said only once the whole chat was searched for these very words.
  const count = found?.count === 0 && (loading || found.indexing === true) ? undefined : countLabel(found?.count, found?.countMore === true, at);
  const note = offered.length > 0 ? undefined : failed ? "Couldn’t search the whole chat." : found?.indexing === true ? "Older messages are still being made searchable." : undefined;
  const showList = listOpen && (offered.length > 0 || (found !== undefined && found.hits.length > 0) || note !== undefined);
  return (
    <div className={s.find} role="search" data-floats="" data-find="">
      <div className={s.field} onMouseDown={(e) => e.target === e.currentTarget && e.preventDefault()}>
        <Search className={s.glass} aria-hidden />
        {chips.map((c, i) => (
          <span key={`${String(i)}${chipLabel(c)}`} className={s.chip}>
            {chipLabel(c)}
            <button type="button" className={s.unchip} aria-label={`Remove ${chipLabel(c)}`} onClick={() => change(text, chips.filter((x) => x !== c))}>
              <X aria-hidden />
            </button>
          </span>
        ))}
        <input
          ref={input}
          className={s.input}
          value={text}
          placeholder={chips.length === 0 ? "Search" : ""}
          aria-label="Search this chat"
          aria-expanded={showList && rows > 0}
          aria-controls="find-results"
          role="combobox"
          spellCheck={false}
          onChange={(e) => {
            change(e.target.value, chips);
            setListOpen(true);
          }}
          onFocus={() => setListOpen(true)}
          onKeyDown={onKey}
        />
        {count !== undefined ? (
          <span className={cx(s.count, loading && s.counting)} aria-live="polite">
            {count}
          </span>
        ) : null}
        <span className={s.steps}>
          <Button variant="quiet" iconOnly aria-label="Newer result" disabled={at === undefined || at === 0} onMouseDown={(e) => e.preventDefault()} onClick={() => void step(-1)}>
            <ChevronUp />
          </Button>
          <Button
            variant="quiet"
            iconOnly
            aria-label="Older result"
            disabled={found === undefined || found.hits.length === 0 || ((at ?? -1) >= found.hits.length - 1 && !found.more)}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => void step(1)}
          >
            <ChevronDown />
          </Button>
          <Button variant="quiet" iconOnly aria-label="Close search" onClick={onClose}>
            <X />
          </Button>
        </span>
      </div>
      {showList ? (
        <div className={s.results}>
          {rows > 0 ? (
            <div ref={list} className={s.list}>
              <div id="find-results" role="listbox" aria-label={offered.length > 0 ? "Filters" : "Results"}>
                {offered.length > 0
                  ? offered.map((c, i) => (
                      <div
                        key={chipLabel(c)}
                        role="option"
                        aria-selected={i === selected}
                        className={cx(s.row, s.filter, i === selected && s.selected)}
                        onMouseDown={(e) => e.preventDefault()}
                        onMouseEnter={() => setSelected(i)}
                        onClick={() => addChip(c, words)}
                      >
                        {chipLabel(c)}
                      </div>
                    ))
                  : found?.hits.map((h, i) => (
                      <div
                        key={h.messageId}
                        role="option"
                        aria-selected={i === selected}
                        className={cx(s.row, i === selected && s.selected)}
                        onMouseDown={(e) => e.preventDefault()}
                        onMouseEnter={() => setSelected(i)}
                        onClick={() => jump(i)}
                        id={`find-hit-${String(i)}`}
                      >
                        <span className={s.head}>
                          <span className={s.who}>{whoOf(h, props.bot, who.me, props.names)}</span>
                          <span className={s.when}>{whenOf(h.createdAt, nowMs)}</span>
                        </span>
                        <span className={s.line}>{marked(h.text, h.marks)}</span>
                      </div>
                    ))}
              </div>
              {offered.length === 0 && found?.more === true && !failed ? <MoreRow list={list} onMore={more} /> : null}
            </div>
          ) : null}
          {note === undefined ? null : (
            <div className={s.note} role="status">
              {note}
              {failed ? (
                <Button variant="quiet" onMouseDown={(e) => e.preventDefault()} onClick={again}>
                  Try again
                </Button>
              ) : null}
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
}

/** The list's last row while more hits are left: scrolling near it reads the next page, as the chat's own ends do. */
function MoreRow({ list, onMore }: { list: { readonly current: HTMLDivElement | null }; onMore: () => unknown }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) void onMore();
      },
      { root: list.current, rootMargin: "0px 0px 120px 0px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [list, onMore]);
  return <div ref={ref} className={s.more} aria-hidden />;
}
