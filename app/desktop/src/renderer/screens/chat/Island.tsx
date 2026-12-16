// The island over the composer (W651): one small glass capsule, centred in the band, as wide as what it says. What the
// lead does now, in words only when they say more than its avatar's motion does ("Reading `rounding.ts`", never a bare
// "Thinking"), but never while the bot stands in the reply's place (WakeRow.tsx) or on the lead's own turns: those
// leave the band as it is; its glyph alone, still, only offline beside the composer's held Stop; a glyph per agent at
// work (three at most, those waiting on you first, in the attention color) and how many;
// a red dot while main is red. Nothing to say, nothing drawn. A click (or Enter) opens a card above it: main's
// reason in full, a row per agent (live/Lanes), and the count of the agents' DMs, a way to Activity's log of them; a
// second click, a press outside or Escape closes it. With none of those (the lead's step alone), it is no button. A file name too long for the room is cut once, in the middle.
import { useId, useLayoutEffect, useRef, useState, useEffect } from "react";
import { useSteady } from "../../../shared/steady";
import { cx, InlineCode, StateGlyph, Text } from "../../ui";
import { useData, useDataIf, useToolQuery } from "../../src/data/react";
import { leadLaneId, selectLeadAtWork } from "../../src/data/selectors";
import { projectKey } from "../../src/data/store";
import { useDmTotal } from "../dms/hooks";
import { countWords } from "../dms/count";
import { HubText } from "../projects/HubText";
import { panelRoute, toHash } from "../shell/routes";
import { Lanes, middleEllipsis, PixelStrip, selectStrip, sparkAt, stripHeadline, useNow, type Strip, type StripAgent } from "../live";
import { leadDoing, sentenceCase } from "./activity";
import type { ProjectRef } from "./slots";
import s from "./island.module.css";
import { wakeShown } from "../../../shared/wake";
import { useOwnTurnIn, useWake } from "./wake";

/** Steps the lead's avatar already says by its motion: the island says nothing for them. */
const BARE = new Set(["working", "thinking", "writing"]);

/** How many 2 s buckets the pill's strip of work shows. */
const PILL_COLS = 6;

/** The whole fleet's agents list: the card's rows for the agents a trimmed board leaves off (live/strip.ts offBoard). */
const ALL_AGENTS = {} as const;

export function Island({ project, warning }: { project: ProjectRef; warning: string | undefined }) {
  useToolQuery("agents_list", ALL_AGENTS);
  const loaded = useData(selectStrip(project));
  const strip = loaded === undefined || loaded.agents === 0 ? undefined : loaded;
  // A computer's start is the bot's in the reply's place to say (WakeRow.tsx): never held here, so it can't linger once
  // the wake is over.
  const starting = useData((st) => st.live.lanes[leadLaneId(project)]?.activity?.activity.kind === "starting");
  const said = useData((st) => leadDoing(st, projectKey(project)));
  const now = starting && said !== undefined ? "working" : said;
  // Held steady through its short tool calls (shared/steady.ts); thinking, or working with nothing more known, is the
  // quiet state between them.
  const doing = useSteady(now, now ?? "", now === undefined || now === "thinking" || now === "working");
  // The lead at its turn: while your message waits the bot in the reply's place says it (WakeRow.tsx), and on its own
  // turns (an agent's news, an automation) only its avatar by its name in the title does, never anything over the
  // composer that comes and goes with each. So nothing here says it, the step in words included, nor the last step held
  // steady a second past a turn's end (seen on the cloud: "Checking with fleetd" over the composer as a turn ended).
  const waking = wakeShown(useWake(projectKey(project)));
  const own = useOwnTurnIn(projectKey(project));
  const step = !own || waking || doing === undefined || BARE.has(doing) ? undefined : sentenceCase(doing);
  // The lead's glyph only offline, with the composer's Stop held on your turn: its last known work, still. Live, the
  // bot in the reply's place says your turn and the title's avatar the lead's own, so no glyph comes and goes here with
  // each turn, nor moves what needs you beside it. The agents' DMs are in the card whenever it opens (agents at work, a
  // red main) and always in Activity's DMs.
  const atWork = useData(selectLeadAtWork(projectKey(project)));
  const dms = countWords(useDmTotal(project));
  const lead = atWork === "held" && own && step === undefined && strip === undefined;
  // The card has something to show: the agents, main's reason or the agents' DMs. Without, the island is no button.
  const opens = strip !== undefined || warning !== undefined || dms !== undefined;
  const box = useRef<HTMLDivElement>(null);
  const cardId = useId();
  const [open, setOpen] = useState(false);
  // Open, a press anywhere outside the island closes it.
  useEffect(() => {
    if (!open) return;
    const outside = (e: PointerEvent) => {
      if (e.target instanceof Node && !box.current?.contains(e.target)) setOpen(false);
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);
  if (strip === undefined && step === undefined && !lead && warning === undefined) return null;
  const leadLabel = lead ? sentenceCase(doing ?? "working") : undefined;
  const label = [step ?? leadLabel, strip === undefined ? undefined : stripHeadline(strip), warning === undefined ? undefined : "checks fail on main"].filter(Boolean).join(", ");
  const close = () => setOpen(false);
  const says = (
    <>
      {step === undefined ? null : <Step words={step} />}
      {!lead ? null : (
        <span className={s.glyph}>
          <StateGlyph state={doing === "thinking" ? "thinking" : "working"} size="sm" still />
        </span>
      )}
      {strip === undefined ? null : <Fleet strip={strip} />}
      {warning === undefined ? null : <span className={s.red} aria-hidden />}
    </>
  );
  return (
    <div
      ref={box}
      className={s.island}
      data-island=""
      data-fit={step?.includes("`") === true ? "" : undefined}
      data-open={open ? "" : undefined}
      onKeyDown={(e) => {
        if (e.key === "Escape" && open) {
          e.stopPropagation();
          close();
        }
      }}
    >
      {opens ? (
        <button type="button" className={s.press} aria-label={label} aria-expanded={open} aria-controls={open ? cardId : undefined} onClick={() => setOpen((o) => !o)}>
          {says}
        </button>
      ) : (
        <span className={s.press} role="group" aria-label={label} data-still="">
          {says}
        </span>
      )}
      {open && opens ? <Card id={cardId} strip={strip} warning={warning} dms={dms} project={project} onClose={close} /> : null}
    </div>
  );
}

/** The lead's step: its words, then a file name as code, which alone gives way to a narrow band. */
function Step({ words }: { words: string }) {
  const at = words.indexOf("`");
  const end = words.lastIndexOf("`");
  if (at === -1 || end <= at) return <span className={s.words}>{words}</span>;
  return (
    <span className={s.step}>
      <span className={s.words}>{words.slice(0, at).trimEnd()}</span>
      <FitName name={words.slice(at + 1, end)} />
    </span>
  );
}

let measure: CanvasRenderingContext2D | null | undefined;
/** The width of one character of `el`'s (monospaced) font. */
const charWidth = (el: HTMLElement): number => {
  measure ??= document.createElement("canvas").getContext("2d");
  if (!measure) return 7;
  measure.font = getComputedStyle(el).font;
  return measure.measureText("0000000000").width / 10 || 7;
};

/** The fewest characters a cut name keeps: its start, an ellipsis and its end. */
const MIN_CHARS = 9;

/**
 * A name as code, as wide as it is whole (an unseen copy holds that width), cut once in the middle to the room the
 * island has, so it never ends mid-word and both its start and its extension show.
 */
function FitName({ name }: { name: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [fits, setFits] = useState<number>();
  useLayoutEffect(() => {
    const el = ref.current;
    const code = el?.firstElementChild;
    if (!el || !(code instanceof HTMLElement)) return;
    const pad = parseFloat(getComputedStyle(code).paddingLeft) + parseFloat(getComputedStyle(code).paddingRight);
    // Never narrower than its fewest characters, so the cut copy is never clipped; nor the island narrower than
    // everything else it says and that.
    const least = Math.ceil(pad + MIN_CHARS * charWidth(code));
    el.style.minWidth = `${String(least)}px`;
    const island = el.closest<HTMLElement>("[data-island]");
    const press = island?.firstElementChild;
    let lastWidth = -1;
    let lastMin = "";
    const ro = new ResizeObserver(() => {
      const cw = el.clientWidth;
      if (cw === lastWidth) return;
      lastWidth = cw;
      const nextFits = Math.max(MIN_CHARS, Math.floor((cw - pad) / charWidth(code)));
      setFits((was) => (was === nextFits ? was : nextFits));
      if (!island || !(press instanceof HTMLElement)) return;
      // Hidden in a band too narrow for the step (island.module.css), the name sets no floor.
      const nextMin = el.offsetWidth === 0 ? "" : `${String(Math.ceil(press.offsetWidth - el.offsetWidth + least))}px`;
      if (nextMin !== lastMin) {
        lastMin = nextMin;
        island.style.minWidth = nextMin;
      }
    });
    ro.observe(el);
    return () => {
      ro.disconnect();
      if (island) island.style.minWidth = "";
    };
  }, []);
  const shown = fits === undefined ? name : middleEllipsis(name, fits);
  return (
    <span ref={ref} className={s.name} title={shown === name ? undefined : name}>
      <InlineCode>{name}</InlineCode>
      <InlineCode>{shown}</InlineCode>
    </span>
  );
}

/** The agents in play, in words: how many want you, how many are at work after a strip of their work together (each
 * column their average 2 s), how many wait after a still dot. The figures are plain text in tabular numerals: a
 * change swaps the digit, nothing moves, replays or flashes; the strip steps once a bucket, the beat of the work. */
function Fleet({ strip }: { strip: Strip }) {
  const attention = strip.lanes.filter((a) => a.group === "attention").length;
  const working = strip.lanes.filter((a) => a.group === "working");
  const waiting = strip.lanes.filter((a) => a.group === "waiting").length;
  return (
    <span className={s.fleet}>
      {attention > 0 ? (
        <span className={s.part}>
          <AttentionMark />
          <span className={s.count}>{attention}</span>
          <span className={s.word}>{attention === 1 ? "needs you" : "need you"}</span>
        </span>
      ) : null}
      {working.length > 0 ? (
        <span className={s.part}>
          <WorkStrip working={working} />
          <span className={s.count}>{working.length}</span>
          <span className={s.word}>working</span>
        </span>
      ) : null}
      {waiting > 0 ? (
        <span className={cx(s.part, s.waitingPart)}>
          <span className={s.dot} aria-hidden />
          <span className={s.count}>{waiting}</span>
          <span className={s.word}>waiting</span>
        </span>
      ) : null}
      {strip.more > 0 ? (
        <span className={s.part}>
          <span className={s.count}>{strip.more}</span>
          <span className={s.word}>more</span>
        </span>
      ) : null}
    </span>
  );
}

/** The pill's strip of work: the agents' work together, on average, in each of the last buckets, slid on by the second. */
function WorkStrip({ working }: { working: readonly StripAgent[] }) {
  const skew = useDataIf((d) => d?.live.skewMs ?? 0);
  const now = useNow(true) + skew;
  const each = working.flatMap((a) => (a.spark === undefined ? [] : [sparkAt(a.spark, now, PILL_COLS)]));
  const samples = Array.from({ length: PILL_COLS }, (_, i) => (each.length === 0 ? 0 : each.reduce((sum, e) => sum + (e[i] ?? 0), 0) / each.length));
  return <PixelStrip kind="work" samples={samples} cols={PILL_COLS} className={s.strip} />;
}

/** What wants attention: one block in the attention colour. */
function AttentionMark() {
  return (
    <span className={cx(s.glyph, s.needs)}>
      <StateGlyph state="waiting" size="sm" />
    </span>
  );
}

/**
 * Opened above the island: main's reason in full, the agents a row each, and the agents' DMs. With the DMs alone, a
 * capsule like the island, centred over it, not a card as wide as the composer around one line.
 */
function Card({ id, project, strip, warning, dms, onClose }: { id: string; project: ProjectRef; strip: Strip | undefined; warning: string | undefined; dms: string | undefined; onClose: () => void }) {
  const only = strip === undefined && warning === undefined;
  return (
    <div id={id} className={s.card} data-island-card="" data-only={only ? "" : undefined}>
      {warning === undefined ? null : (
        <p className={s.reason}>
          <span className={s.red} aria-hidden />
          <Text size="xs" tone="inherit">
            <HubText>{warning}</HubText>
          </Text>
        </p>
      )}
      {strip === undefined ? null : <Lanes id={`${id}-lanes`} project={project} strip={strip} onOpened={onClose} />}
      {dms === undefined ? null : (
        <a className={s.dms} href={toHash(panelRoute(project, { tab: "activity", dms: true }))} onClick={onClose}>
          {dms}
        </a>
      )}
    </div>
  );
}
