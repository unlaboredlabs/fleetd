// The one model menu every pick of what thinks opens (Leads, Agents, a bot's): a field that says the pick, and under
// it a searchable list: Workspace's (a bot's), Auto, then the models switched on in Settings › AI by company, each by
// its name alone. The row under the pointer or the keys shows the reasoning levels that model takes at its end: a level
// picks the model at it; the row itself picks it at the level it had (the nearest it takes, else its default). A model
// with faster speeds (Fast, Ultrafast) shows them on that row too, beside the levels, and says once, under its name,
// that they cost more: a speed sets the row's speed, picked with its level; pressed again it is back to Standard. ↑/↓
// move, ←/→ change the level, Shift+←/→ the speed, Enter picks, Esc closes. This menu's own pick on a model switched off since, or of a
// company no longer connected, keeps its row under its company, saying which, so its level still changes; another
// pick's such model isn't offered here.
import { Check, ChevronDown, ChevronLeft, ChevronRight, Search } from "lucide-react";
import { Fragment, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import type { AiCompany, AiModel, AiPick, Effort } from "../../../shared/contracts";
import { Popover, PopoverContent, PopoverTrigger, cx } from "../../ui";
import { AUTO, companyName, EFFORT_WORD, effortsFor, guessCompany, modelKey, modelOf, nameOf, offWords, pickOf, pinWords, type Speed, SPEED_WORD, speedCost, speedOf, speedsOf, WORKSPACE } from "./modelsModel";
import { makerOf, useProto } from "./endpoints/store";
import m from "./modelMenu.module.css";

type ModelEntry = { key: string; kind: "model"; name: string; note: string | undefined; model: AiModel };
type Entry = { key: string; kind: "workspace"; name: string } | { key: string; kind: "auto"; name: string } | MoreEntry | ModelEntry;
/** A company with too many models for one list: one row that opens them in the menu. */
type MoreEntry = { key: string; kind: "more"; name: string; company: AiCompany };
type Pinned = Extract<AiPick, { model: string }>;

/** The most models of one company a menu lists at once; past it, they are one step in. */
const FOLD = 8;

const NONE: ReadonlySet<AiCompany> = new Set();

/** Every word of `query` is in the entry's name, company or id. */
function matches(e: Entry, query: string): boolean {
  const words = query.toLowerCase().split(/\s+/u).filter((w) => w !== "");
  if (words.length === 0) return true;
  const hay = (e.kind === "model" ? [e.name, companyName(e.model.company), e.model.id] : [e.name]).join(" ").toLowerCase();
  return words.every((w) => hay.includes(w));
}

/** The quiet note a menu row says under a model's name: only why the model isn't offered as it is. */
function modelNote(model: AiModel, unconnected: ReadonlySet<AiCompany>): string | undefined {
  if (model.off === true) return offWords(model, unconnected);
  if (model.refused !== undefined) return "Refused for this workspace";
  return undefined;
}

/** A row's speeds, Standard (none) first, as the Shift+←/→ keys step through them. */
const speedSteps = (model: AiModel): (Speed | undefined)[] => [undefined, ...speedsOf(model)];

export function ModelMenu(props: {
  label: string;
  models: readonly AiModel[];
  /** What Auto runs on now, in a word or two ("Opus 5.5", "lead picks"); empty when nothing yet. */
  auto: string;
  value: AiPick | undefined;
  /** The companies `ai_models_get` says aren't connected: a pin on one of theirs says so. */
  unconnected?: ReadonlySet<AiCompany> | undefined;
  /** A bot's: the workspace's pick in words; Workspace's comes first and `value` undefined is it. */
  workspace?: string | undefined;
  disabled: boolean;
  reviewer?: boolean;
  /** Choosing the current row sends it again (a lead whose switch to it failed: choosing it again retries). */
  again?: boolean | undefined;
  onChange: (p: AiPick | null) => void;
}) {
  const { models, value, reviewer } = props;
  const again = props.again === true;
  const unconnected = props.unconnected ?? NONE;
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [within, setWithin] = useState<AiCompany | undefined>(undefined);
  const { endpoints } = useProto();
  const listId = useId();
  const pinned: Pinned | undefined = value !== undefined && "model" in value ? value : undefined;
  // The pick's row: its model's one row (an older hub's fast-mode entry for a Fast pick), else the pin as it is.
  const pinnedRow = pinned === undefined ? undefined : modelOf(models, pinned);
  const current = value === undefined ? WORKSPACE : pinned === undefined ? AUTO : pinnedRow !== undefined ? modelKey(pinnedRow) : modelKey(pinned);

  const entries = useMemo<Entry[]>(() => {
    const out: Entry[] = [];
    if (props.workspace !== undefined) out.push({ key: WORKSPACE, kind: "workspace", name: "Workspace's" });
    if (!reviewer) out.push({ key: AUTO, kind: "auto", name: "Auto" });
    // The hub lists every pick's model that is off; a menu offers only its own (the hub refuses a new pick on one).
    const listed = models.filter((x) => x.off !== true || modelKey(x) === current);
    // A pin on a model the hub doesn't list now (its company signed out) still shows as what it is.
    if (!reviewer && pinned !== undefined && pinnedRow === undefined) {
      const efforts = effortsFor(models, pinned);
      const speed = speedOf(pinned);
      listed.push({ id: pinned.model, name: nameOf(models, pinned), company: guessCompany(pinned.model), efforts, defaultEffort: pinned.reasoning, off: true, ...(speed === undefined ? {} : { speeds: [speed] }) });
    }
    // The hub lists a pick's model that is off last: it goes under its own company's heading, after that company's models.
    const order = [...new Set(listed.map((x) => x.company))];
    listed.sort((a, b) => order.indexOf(a.company) - order.indexOf(b.company));
    for (const model of listed) out.push({ key: modelKey(model), kind: "model", name: model.name, note: modelNote(model, unconnected), model });
    return out;
  }, [models, pinned, pinnedRow, current, unconnected, props.workspace, reviewer]);
  const maker = (e: Entry | undefined): string | undefined => (e?.kind === "model" ? makerOf(endpoints, e.model) : undefined);
  const listOf = (company: AiCompany | undefined, words: string): Entry[] => {
    if (company !== undefined) return entries.filter((e) => e.kind === "model" && e.model.company === company && matches(e, words)).toSorted((a, b) => (maker(a) ?? "").localeCompare(maker(b) ?? ""));
    if (words.trim() !== "") return entries.filter((e) => matches(e, words));
    const count = (c: AiCompany) => entries.filter((e) => e.kind === "model" && e.model.company === c).length;
    return entries.flatMap((e, i): Entry[] => {
      if (e.kind !== "model" || count(e.model.company) <= FOLD) return [e];
      const next = entries[i + 1];
      const last = next?.kind !== "model" || next.model.company !== e.model.company;
      return [...(e.key === current ? [e] : []), ...(last ? [{ key: `more:${e.model.company}`, kind: "more" as const, name: `${count(e.model.company)} models`, company: e.model.company }] : [])];
    });
  };
  const shown = listOf(within, query);

  // The row under the keys: the current pick's when the menu opens or the search empties, the first match as it narrows.
  const [lit, setLit] = useState(0);
  const pickAt = (company = within) => Math.max(0, listOf(company, "").findIndex((e) => e.key === current));
  /** Into a company's own list, or back out to all, on the row that opened it. */
  const go = (company: AiCompany | undefined) => {
    setLit(company === undefined ? Math.max(0, listOf(undefined, "").findIndex((e) => e.key === `more:${within ?? ""}`)) : pickAt(company));
    setWithin(company);
    setQuery("");
    setDraft(undefined);
    list.current?.scrollTo({ top: 0 });
    search.current?.focus();
  };
  // A level or a speed moved on a row, until Enter or a click picks it at them.
  const [draft, setDraft] = useState<{ key: string; level?: Effort; speed?: Speed | "standard" } | undefined>(undefined);
  const list = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const keyed = useRef(false);
  useEffect(() => {
    if (!keyed.current) return;
    keyed.current = false;
    list.current?.querySelector<HTMLElement>(`[data-index='${lit}']`)?.scrollIntoView({ block: "nearest" });
  }, [lit]);
  // Opened on the pick: it is in view, without the list jumping as it shows.
  useEffect(() => {
    if (!open) return;
    const raf = requestAnimationFrame(() => list.current?.querySelector<HTMLElement>("[aria-selected='true']")?.scrollIntoView({ block: "nearest" }));
    return () => cancelAnimationFrame(raf);
  }, [open]);

  const close = () => {
    setOpen(false);
    setWithin(undefined);
    setQuery("");
    setDraft(undefined);
  };
  /** The level a model row stands at: one moved with the keys, the pick's when it is the pick, else its default. */
  const levelOf = (e: ModelEntry): Effort => {
    if (draft?.key === e.key && draft.level !== undefined) return draft.level;
    const p = pickOf(e.key, models, value);
    return "model" in p ? p.reasoning : e.model.defaultEffort;
  };
  /** The speed a model row stands at: one set on it, the pick's when it is the pick's row, else Standard. */
  const speedAt = (e: ModelEntry): Speed | undefined => {
    if (draft?.key === e.key && draft.speed !== undefined) return draft.speed === "standard" ? undefined : draft.speed;
    if (e.key !== current || pinned === undefined) return undefined;
    // An older hub's fast-mode entry is its own speed.
    return e.model.fast === true ? undefined : speedOf(pinned);
  };
  const setSpeed = (e: ModelEntry, speed: Speed | undefined) => setDraft({ key: e.key, ...(draft?.key === e.key && draft.level !== undefined ? { level: draft.level } : {}), speed: speed ?? "standard" });
  /** Picks a row, at `level` when given, else where the row stands, and at the speed it stands at. */
  const pick = (e: Entry, level?: Effort) => {
    if (e.kind === "more") return go(e.company);
    close();
    if (e.kind === "workspace") {
      if (again || current !== WORKSPACE) props.onChange(null);
      return;
    }
    if (e.kind === "auto") {
      if (again || current !== AUTO) props.onChange({ auto: true });
      return;
    }
    const next: AiPick = { ...(pickOf(e.key, models, value, speedAt(e)) as Pinned), reasoning: level ?? levelOf(e) };
    if (again || JSON.stringify(next) !== JSON.stringify(value)) props.onChange(next);
  };
  const onKey = (ev: KeyboardEvent<HTMLInputElement>) => {
    const e = shown[lit];
    if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
      ev.preventDefault();
      if (shown.length === 0) return;
      keyed.current = true;
      setLit((i) => (i + (ev.key === "ArrowDown" ? 1 : shown.length - 1)) % shown.length);
    } else if (within !== undefined && query === "" && ev.key === "Backspace") {
      ev.preventDefault();
      go(undefined);
    } else if (ev.key === "Enter") {
      ev.preventDefault();
      if (e !== undefined) pick(e);
    } else if ((ev.key === "ArrowLeft" || ev.key === "ArrowRight") && ev.shiftKey && e?.kind === "model" && speedsOf(e.model).length > 0) {
      ev.preventDefault();
      const steps = speedSteps(e.model);
      const at = steps.indexOf(speedAt(e));
      setSpeed(e, steps[Math.min(steps.length - 1, Math.max(0, at + (ev.key === "ArrowRight" ? 1 : -1)))]);
    } else if ((ev.key === "ArrowLeft" || ev.key === "ArrowRight") && !ev.shiftKey && e?.kind === "model" && e.model.efforts.length > 1) {
      // The search's caret moves only while there is a word to move in.
      const input = ev.currentTarget;
      if (query !== "" && !(ev.key === "ArrowRight" ? input.selectionStart === query.length : input.selectionStart === 0)) return;
      ev.preventDefault();
      const levels = e.model.efforts;
      const at = levels.indexOf(levelOf(e));
      const to = levels[Math.min(levels.length - 1, Math.max(0, at + (ev.key === "ArrowRight" ? 1 : -1)))];
      if (to !== undefined) setDraft({ key: e.key, level: to, ...(draft?.key === e.key && draft.speed !== undefined ? { speed: draft.speed } : {}) });
    }
  };

  // Where a model comes from, only when another provider has one of the same name.
  const twin = pinnedRow !== undefined && models.some((x) => x.name === pinnedRow.name && x.company !== pinnedRow.company);
  const from = twin ? ` from ${companyName(pinnedRow.company)}` : "";
  const trigger = reviewer
    ? pinned === undefined ? props.label : quiet(nameOf(models, pinned), modelOf(models, pinned)?.efforts.length === 0 ? "" : EFFORT_WORD[pinned.reasoning])
    : value === undefined
      ? "Workspace's"
      : pinned === undefined
        ? quiet("Auto", props.auto)
        : quiet(`${pinWords(models, pinned)}${from}`, effortsFor(models, pinned).length > 0 ? EFFORT_WORD[pinned.reasoning] : "");
  return (
    <Popover
      open={open}
      onOpenChange={(o) => {
        if (!o) return close();
        setLit(pickAt());
        setOpen(true);
      }}
    >
      <PopoverTrigger asChild disabled={props.disabled}>
        <button type="button" className={m.trigger} aria-label={props.label} aria-haspopup="dialog" disabled={props.disabled} data-model-menu="">
          <span className={m.triggerValue}>{trigger}</span>
          <ChevronDown aria-hidden />
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        className={m.menu}
        aria-label={props.label}
        data-model-menu-list=""
        // React carries the menu's focus and pointer up through its portal to the Settings row around the field, whose
        // hint would then open over the menu.
        onFocus={(ev) => ev.stopPropagation()}
        onPointerMove={(ev) => ev.stopPropagation()}
      >
        <div className={m.search}>
          {within === undefined ? (
            <Search aria-hidden />
          ) : (
            <button type="button" className={m.back} aria-label="All providers" title="All providers" onClick={() => go(undefined)}>
              <ChevronLeft aria-hidden />
            </button>
          )}
          <input
            ref={search}
            className={m.searchInput}
            role="combobox"
            aria-label={`Search ${props.label.toLowerCase()}`}
            aria-expanded
            aria-controls={listId}
            aria-activedescendant={shown[lit] === undefined ? undefined : `${listId}-${lit}`}
            placeholder={within === undefined ? "Search models" : `Search ${companyName(within)}`}
            autoComplete="off"
            spellCheck={false}
            value={query}
            onChange={(ev) => {
              setQuery(ev.target.value);
              setLit(ev.target.value.trim() === "" ? pickAt() : 0);
              setDraft(undefined);
            }}
            onKeyDown={onKey}
          />
        </div>
        <div ref={list} id={listId} className={m.list} role="listbox" aria-label={props.label}>
          {shown.length === 0 ? <div className={m.none}>{`No model matches “${query.trim()}”`}</div> : null}
          {shown.map((e, i) => {
            const before = shown[i - 1];
            const groupOf = (x: Entry | undefined) => (within !== undefined ? maker(x) : x?.kind === "model" ? companyName(x.model.company) : x?.kind === "more" ? companyName(x.company) : undefined);
            const group = groupOf(e);
            const heading = group !== undefined && groupOf(before) !== group ? group : undefined;
            const selected = e.key === current;
            const level = e.kind === "model" ? levelOf(e) : undefined;
            const levels = e.kind === "model" ? e.model.efforts : [];
            const speeds = e.kind === "model" && e.model.off !== true ? speedsOf(e.model) : [];
            const speed = e.kind === "model" ? speedAt(e) : undefined;
            // Only the lit row shows its speeds, and says they cost more; the pick's row says its speed when not lit.
            const note = e.kind !== "model" ? undefined : e.note !== undefined ? e.note : i === lit && speeds.length > 0 ? speedCost(speeds) : undefined;
            const chosenWords = [...(speed === undefined ? [] : [SPEED_WORD[speed]]), ...(level !== undefined && levels.length > 0 ? [EFFORT_WORD[level]] : [])].join(" · ");
            return (
              <Fragment key={e.key}>
                {heading === undefined ? null : (
                  <div className={cx(m.group, i === 0 && m.first)} role="presentation">
                    {heading}
                  </div>
                )}
                <div
                  id={`${listId}-${i}`}
                  data-index={i}
                  data-model={e.key}
                  role="option"
                  aria-selected={selected}
                  className={cx(m.row, i === lit && m.lit, e.kind === "model" && e.model.off === true && m.off)}
                  onPointerMove={() => i !== lit && setLit(i)}
                  onClick={() => pick(e)}
                  {...(e.kind === "model" && e.model.refused !== undefined ? { title: e.model.refused } : {})}
                >
                  <span className={m.words}>
                    <span className={m.name}>{e.name}</span>
                    {e.kind !== "model" || note === undefined ? null : <span className={cx(m.hint, e.note !== undefined && e.model.refused !== undefined && m.refused)}>{note}</span>}
                  </span>
                  {e.kind !== "model" || i !== lit || speeds.length === 0 ? null : (
                    <span className={m.levels} role="group" aria-label={`${e.name}'s speed`} data-speeds="">
                      {speeds.map((sp) => (
                        <button
                          key={sp}
                          type="button"
                          tabIndex={-1}
                          className={m.level}
                          aria-pressed={sp === speed}
                          aria-label={`${e.name} at ${SPEED_WORD[sp]}${sp === speed ? ", press again for Standard" : ""}`}
                          title={sp === speed ? `${SPEED_WORD[sp]}: press again for Standard` : `${SPEED_WORD[sp]}: quicker replies, costs more`}
                          // The menu stays open on a speed, so the search keeps the keys: Enter then picks the row at it.
                          onMouseDown={(ev) => ev.preventDefault()}
                          onClick={(ev) => {
                            ev.stopPropagation();
                            setSpeed(e, sp === speed ? undefined : sp);
                          }}
                        >
                          {SPEED_WORD[sp]}
                        </button>
                      ))}
                    </span>
                  )}
                  {e.kind !== "model" || level === undefined ? null : (reviewer && levels.length > 0) || (i === lit && levels.length > 1) ? (
                    <span className={m.levels} role="group" aria-label={`${e.name}'s reasoning`}>
                      {levels.map((l) => (
                        <button
                          key={l}
                          type="button"
                          tabIndex={-1}
                          className={m.level}
                          aria-pressed={l === level}
                          aria-label={`${e.name} at ${EFFORT_WORD[l]} reasoning`}
                          title={`${EFFORT_WORD[l]} reasoning`}
                          onClick={(ev) => {
                            ev.stopPropagation();
                            pick(e, l);
                          }}
                        >
                          {EFFORT_WORD[l]}
                        </button>
                      ))}
                    </span>
                  ) : selected && chosenWords !== "" ? (
                    <span className={m.levelWord}>{chosenWords}</span>
                  ) : null}
                  <span className={m.tick} aria-hidden>
                    {e.kind === "more" ? <ChevronRight className={m.into} /> : selected ? <Check /> : null}
                  </span>
                </div>
              </Fragment>
            );
          })}
        </div>
      </PopoverContent>
    </Popover>
  );
}

/** "Auto · Opus 5.5": the word, then what it means now, quiet. */
const quiet = (main: string, more: string): ReactNode => (
  <>
    {main}
    {more === "" ? null : <span className={m.more}>{` · ${more}`}</span>}
  </>
);
