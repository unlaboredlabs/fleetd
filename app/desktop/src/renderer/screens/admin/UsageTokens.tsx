// Usage's lead: what the workspace's models took and what those tokens are worth at API prices ("Token value"), over
// time by model, and where they went: by model, kind of work, bot and person. Token value is never a bill: on a
// person's own plan nobody pays it. The part that ran on the workspace's own keys, which their providers do bill, is
// said beside it. What the workspace pays for fleetd's computers is Cloud spend, a section of its own (Usage.tsx).
import { useMemo, useState, type ReactNode } from "react";
import type { WorkspaceUsageCounts, WorkspaceUsageModel, WorkspaceUsageOutput, WorkspaceUsageTokens, WorkspaceUsageWork } from "../../../shared/contracts";
import { Text, cx } from "../../ui";
import { SettingsSection } from "../settings/parts";
import { isConnectionModel } from "../../../shared/connections";
import { modelName } from "../../../shared/modelLabel";
import { allTokens, before, change, columnsOf, count, dayLabel, hours, part, seriesOf, ticks, tokens, usd, usdTick, type Column, type Period } from "../../../shared/usage";
import { Columns, type CardRow, type ChartSeries } from "./UsageChart";
import { Table, useFold, type Head, type TableRow } from "./UsageTable";
import u from "./usage.module.css";

const KIND: Record<WorkspaceUsageWork["kind"], { name: string; hint: string }> = {
  lead: { name: "Leads", hint: "Leads' turns in their chats" },
  agent: { name: "Agents", hint: "Agents that write or read code" },
  review: { name: "Reviews", hint: "Reviews of pull requests and screen checks" },
  other: { name: "Helpers", hint: "Short runs of fleetd's own: titles, summaries, checks" },
};

export const NOT_A_BILL = "What these tokens are worth at the providers' published API prices. On someone's own plan nobody is billed it.";
type Measure = "value" | "tokens";

/** The answer with each model called as the rest of the app calls it: one its endpoint gives no name, by its ID's last part. */
export const named = (usage: WorkspaceUsageOutput): WorkspaceUsageOutput => {
  if (usage.models === undefined) return usage;
  const all = usage.models.map((m) => ({ name: m.modelName, model: m.model }));
  const name = (m: WorkspaceUsageModel): WorkspaceUsageModel => ({ ...m, modelName: modelName({ name: m.modelName, model: m.model }, all) });
  return { ...usage, models: usage.models.map(name), ...(usage.work === undefined ? {} : { work: usage.work.map((w) => ({ ...w, models: w.models.map(name) })) }) };
};
/** In a value's place: an endpoint may well have a price, and not have said what a run cost. */
const noValue = (model?: string): string => (isConnectionModel(model) ? "Cost unknown" : "No price");

/** The colours models had in the periods seen so far, so a switch of period repaints none. */
const held = new Map<string, string>();
const colour = (slot: string) => `var(--model-${slot})`;

export interface Tokens {
  readonly total: WorkspaceUsageTokens;
  readonly columns: readonly Column[];
  readonly series: readonly ChartSeries[];
  /** The chart's series, and so the colour, each model is in. */
  readonly slotOf: ReadonlyMap<string, string>;
  /** What a series whose tokens have no known price says in its value's place. */
  readonly none: ReadonlyMap<string, string>;
}

export const useTokens = (usage: WorkspaceUsageOutput): Record<Measure, Tokens> | undefined =>
  useMemo(() => {
    const total = usage.total.tokens;
    if (total === undefined) return undefined;
    const columns = columnsOf(usage.days);
    const of = seriesOf(usage.models ?? [], held);
    const slotOf = new Map(of.flatMap((x) => x.models.map((m) => [m, x.slot] as const)));
    const unpriced = new Set((usage.models ?? []).filter((m) => (m.tokens.unpricedTokens ?? 0) > 0).map((m) => m.model));
    const none = new Map(of.filter((x) => x.models.some((m) => unpriced.has(m))).map((x) => [x.slot, noValue(x.models.length === 1 ? x.models[0] : undefined)] as const));
    const series = (measure: Measure): ChartSeries[] =>
      of.map((x) => ({
        key: x.slot,
        label: x.label,
        fill: colour(x.slot),
        value: (c) => x.models.reduce((a, m) => a + (c.models.get(m)?.[measure === "value" ? "valueUsd" : "tokens"] ?? 0), 0),
      }));
    return { value: { total, columns, series: series("value"), slotOf, none }, tokens: { total, columns, series: series("tokens"), slotOf, none } };
  }, [usage]);

/** A day's card: its token value and tokens, then each model's. */
const cardOf = (t: Record<Measure, Tokens>) => (c: Column): CardRow[] => [
  { name: "All models", figures: [usd(c.valueUsd), tokens(c.tokens)], strong: true },
  ...t.value.series
    .map((x, i) => ({ x, value: x.value(c), tokens: t.tokens.series[i]?.value(c) ?? 0 }))
    .filter((r) => r.tokens > 0)
    .toSorted((a, b) => b.value - a.value || b.tokens - a.tokens)
    .map((r) => ({ fill: r.x.fill, name: r.x.label, figures: [r.value > 0 ? usd(r.value) : (t.value.none.get(r.x.key) ?? usd(0)), tokens(r.tokens)] })),
];

export function TokenChart({ t, measure, lit, height }: { t: Record<Measure, Tokens>; measure: Measure; lit?: string | undefined; height?: number }) {
  const weekly = (t.value.columns[0]?.from ?? "") !== (t.value.columns[0]?.to ?? "");
  return (
    <Columns
      label={`${measure === "value" ? "Token value" : "Tokens"} per ${weekly ? "week" : "day"}, by model`}
      columns={t[measure].columns}
      series={t[measure].series}
      stacked
      lit={lit}
      {...(height === undefined ? {} : { height })}
      ticks={(max) => ticks(max, measure === "value" ? 0.01 : 1)}
      tickLabel={measure === "value" ? usdTick : tokens}
      heads={["Token value", "Tokens"]}
      card={cardOf(t)}
    />
  );
}

/** One of the headline's figures; pressed, it is what the chart draws. */
export function Headline(p: { label: string; value: string; under?: ReactNode; delta?: ReturnType<typeof change>; hint: string; on?: boolean; onPick?: () => void }) {
  const body = (
    <>
      <Text size="sm" tone="quiet" className={u.headLabel}>
        {p.label}
      </Text>
      <span className={u.headValue}>
        <span className={u.big}>{p.value}</span>
        {p.delta === undefined ? null : (
          <Text size="sm" tone={p.delta.tone} tabular>
            {p.delta.text}
          </Text>
        )}
      </span>
      {p.under === undefined ? null : (
        <Text size="xs" tone="quiet">
          {p.under}
        </Text>
      )}
    </>
  );
  return p.onPick === undefined ? (
    <div className={u.headline} role="group" aria-label={p.label} title={p.hint}>
      {body}
    </div>
  ) : (
    <button type="button" className={cx(u.headline, u.headPick)} aria-pressed={p.on === true} aria-label={`${p.label} ${p.value}: draw it in the chart`} title={p.hint} onClick={p.onPick}>
      {body}
    </button>
  );
}

export function Kinds({ t }: { t: WorkspaceUsageTokens }) {
  const parts = [
    ["Input", t.inputTokens, "Input no cache served, at the full input price"],
    ["Cache read", t.cacheReadTokens, "Input a cache served, at a small part of the input price"],
    ["Cache write", t.cacheWriteTokens, "Input written to a cache for the next request"],
    ["Output", t.outputTokens, "What the models wrote, reasoning included"],
  ] as const;
  return (
    <dl className={u.kinds} aria-label="Tokens by kind">
      {parts.map(([name, n, hint]) => (
        <div key={name} title={hint}>
          <dt>{name}</dt>
          <dd>{tokens(n)}</dd>
        </div>
      ))}
    </dl>
  );
}

const SPLIT_HEADS: readonly Head[] = [
  { key: "runs", label: "Runs", hint: "Turns, agents and reviews that ran." },
  { key: "hours", label: "Hours", hint: "Their time from start to end." },
  { key: "tokens", label: "Tokens", hint: "Input, cached input and output together." },
  { key: "value", label: "Token value", hint: NOT_A_BILL },
];

/** Tokens ran, and none of them has a known price: their value isn't 0, it isn't known. */
const unvalued = (t: WorkspaceUsageTokens): boolean => t.valueUsd === 0 && (t.unpricedTokens ?? 0) > 0;
export const valueOf = (t: WorkspaceUsageTokens | undefined, model?: string): string => {
  if (t === undefined) return "";
  if (unvalued(t)) return noValue(model);
  return usd(t.valueUsd);
};
const kindsLine = (t: WorkspaceUsageTokens): string =>
  [
    `Input ${tokens(t.inputTokens)}, cache read ${tokens(t.cacheReadTokens)}, cache write ${tokens(t.cacheWriteTokens)}, output ${tokens(t.outputTokens)}`,
    ...(t.billedUsd !== undefined ? [`${usd(t.billedUsd)} of its value ran on the workspace's keys`] : []),
    ...(t.estimated === true ? ["Worked out from its tokens where the runner reports no value"] : []),
    ...((t.unpricedTokens ?? 0) > 0 ? [`${tokens(t.unpricedTokens ?? 0)} tokens have no known price`] : []),
  ].join(". ");

const splitCells = (t: WorkspaceUsageTokens, whole: number, model?: string): ReactNode[] => [
  count(t.runs),
  hours(t.runMs),
  <span key="t" title={kindsLine(t)}>
    {tokens(allTokens(t))}
  </span>,
  <Valued key="v" t={t} whole={whole} model={model} />,
];

/** A token value after its part of the whole. */
export function Valued({ t, whole, model }: { t: WorkspaceUsageTokens | undefined; whole: number; model?: string | undefined }) {
  if (t === undefined) return null;
  return (
    <span className={u.valued} title={kindsLine(t)}>
      <Text size="xs" tone="quiet" tabular className={u.part}>
        {part(t.valueUsd, whole)}
      </Text>
      <span className={u.valuedBig}>{valueOf(t, model)}</span>
    </span>
  );
}

const modelRow = (m: WorkspaceUsageModel, t: Tokens, whole: number, prefix = ""): TableRow => ({
  key: `${prefix}${m.model}`,
  name: m.modelName,
  lights: t.slotOf.get(m.model) ?? "other",
  head: (
    <span className={u.who} title={m.companyName}>
      <span className={u.dot} style={{ background: colour(t.slotOf.get(m.model) ?? "other") }} aria-hidden />
      <Text className={u.cut}>{m.modelName}</Text>
    </span>
  ),
  cells: splitCells(m.tokens, whole, m.model),
});

const modelRows = (usage: WorkspaceUsageOutput, t: Tokens): TableRow[] => (usage.models ?? []).map((m) => modelRow(m, t, t.total.valueUsd));
const workRows = (usage: WorkspaceUsageOutput, t: Tokens): TableRow[] =>
  (usage.work ?? []).map((w) => ({
    key: w.kind,
    name: KIND[w.kind].name,
    head: (
      <Text className={u.cut} title={KIND[w.kind].hint}>
        {KIND[w.kind].name}
      </Text>
    ),
    cells: splitCells(w.tokens, t.total.valueUsd),
    under: w.models.map((m) => modelRow(m, t, t.total.valueUsd, `${w.kind}/`)),
  }));

/** The period's token value and tokens against the one before, and what of it a provider bills. */
export function TokenHeadlines({ usage, days, measure, onMeasure }: { usage: WorkspaceUsageOutput; days: Period; measure?: Measure; onMeasure?: (m: Measure) => void }) {
  const t = usage.total.tokens;
  if (t === undefined) return null;
  const p = usage.previous.tokens;
  const versus = `against ${before(days)}`;
  const unpriced = t.unpricedTokens ?? 0;
  const billedLate = usage.billedSince !== undefined && Date.parse(usage.billedSince) > Date.parse(usage.since) ? new Date(usage.billedSince) : undefined;
  // All of it on the workspace's own keys: then it is what a provider bills.
  const allBilled = t.billedUsd !== undefined && t.billedUsd >= t.valueUsd * 0.995;
  return (
    <div className={u.headlines}>
      <Headline
        label="Token value"
        value={valueOf(t)}
        delta={p === undefined || unvalued(t) || unvalued(p) ? undefined : change(t.valueUsd, p.valueUsd, "none")}
        under={allBilled ? "At API prices" : "At API prices, not a bill"}
        hint={`${NOT_A_BILL} Compared ${versus}.`}
        {...(onMeasure === undefined ? {} : { on: measure === "value", onPick: () => onMeasure("value") })}
      />
      <Headline
        label="Tokens"
        value={tokens(allTokens(t))}
        delta={change(allTokens(t), p === undefined ? undefined : allTokens(p), "none")}
        under={unpriced > 0 ? `${tokens(unpriced)} without a known price` : `${count(t.runs)} runs`}
        hint={`Input, cached input and output of ${count(t.runs)} runs, ${versus}.${unpriced > 0 ? ` ${tokens(unpriced)} have no known price: they are no part of the token value.` : ""}`}
        {...(onMeasure === undefined ? {} : { on: measure === "tokens", onPick: () => onMeasure("tokens") })}
      />
      {t.billedUsd === undefined ? null : (
        <Headline
          label="On your API keys"
          value={usd(t.billedUsd)}
          under={billedLate === undefined ? "Billed by the providers" : `Billed by the providers since ${dayOf(billedLate)}`}
          hint={`The part of the token value known to have run on the workspace's own API keys and endpoints, which their providers bill.${billedLate === undefined ? "" : " Runs before that day don't say what they ran on, so they aren't in it."}`}
        />
      )}
    </div>
  );
}

/** In the figures' place while the workspace adds up the runs recorded before: all of them come at once, never a part. */
export function TokensPending() {
  return (
    <section className={u.pending} aria-label="Token value" role="status">
      <Text strong>Adding up your token history</Text>
      <Text size="sm" tone="quiet">
        Token value and tokens show here once every run is counted.
      </Text>
    </section>
  );
}

const dayOf = (at: Date): string => dayLabel([at.getFullYear(), at.getMonth() + 1, at.getDate()].join("-"));
/** The first day can be a part of one, so its time is said too. */
export function Since({ usage }: { usage: WorkspaceUsageOutput }) {
  if (usage.tokensSince === undefined || Date.parse(usage.tokensSince) <= Date.parse(usage.since)) return null;
  const at = new Date(usage.tokensSince);
  const whole = at.getHours() === 0 && at.getMinutes() === 0;
  const day = dayOf(at);
  return (
    <Text size="xs" tone="quiet" title="Runs before this weren't recorded, so the first day may be only a part of one.">
      {`Counted since ${day}${whole ? "" : `, ${at.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}`}`}
    </Text>
  );
}

/** Runs that ended without telling their tokens: said, as the figures are too low by them. */
export function MissingRuns({ n }: { n: number }) {
  if (n === 0) return null;
  return (
    <Text size="xs" tone="quiet" title="What these runs took was never recorded in full, so the figures leave out what is missing.">
      {`${count(n)} ${n === 1 ? "run" : "runs"} without full token figures`}
    </Text>
  );
}

// ---- where it goes ----------------------------------------------------------------------------------------------------

type Dim = "model" | "work" | "bot" | "person";
interface Slice {
  readonly key: string;
  readonly name: string;
  readonly n: number;
  readonly fill?: string;
}
/** By token value; by tokens where nothing that ran has a known price. */
const sizeOf = (t: Tokens): ((x: WorkspaceUsageTokens | undefined) => number) =>
  unvalued(t.total) ? (x) => (x === undefined ? 0 : allTokens(x)) : (x) => x?.valueUsd ?? 0;
const slicesOf = (usage: WorkspaceUsageOutput, t: Tokens): Record<Dim, Slice[]> => {
  const size = sizeOf(t);
  const by = (c: WorkspaceUsageCounts) => size(c.tokens);
  return {
    model: (usage.models ?? []).map((m) => ({ key: m.model, name: m.modelName, n: size(m.tokens), fill: colour(t.slotOf.get(m.model) ?? "other") })),
    work: (usage.work ?? []).map((w) => ({ key: w.kind, name: KIND[w.kind].name, n: size(w.tokens) })),
    bot: usage.bots.map((b, i) => ({ key: String(i), name: b.name, n: by(b.counts) })).toSorted((a, b) => b.n - a.n),
    person: [...usage.members.map((m) => ({ key: m.person.personId, name: m.person.name, n: by(m.counts) })), { key: "none", name: "No one", n: by(usage.unattributed) }].toSorted((a, b) => b.n - a.n),
  };
};
const DIMS: readonly (readonly [Dim, string])[] = [["model", "By model"], ["work", "By kind of work"], ["bot", "By bot"], ["person", "By person"]];
const INK = [78, 52, 34, 22, 14, 9];

function Strip({ slices }: { slices: readonly Slice[] }) {
  const whole = slices.reduce((a, x) => a + x.n, 0);
  return (
    <span className={u.strip} aria-hidden>
      {whole <= 0
        ? null
        : slices
            .filter((x) => x.n / whole > 0.004)
            .map((x, i) => <span key={x.key} style={{ flexGrow: x.n / whole, background: x.fill ?? `color-mix(in srgb, var(--text) ${String(INK[Math.min(i, INK.length - 1)])}%, transparent)` }} />)}
    </span>
  );
}

/** Where the token value goes, four ways: each way a button with its largest part and its whole as a strip, over the table
 * of the one picked. `people` and `bots`: their tables, which hold what they did besides. */
export function WhereItGoes({ usage, t, people, bots, onPoint }: { usage: WorkspaceUsageOutput; t: Tokens; people: { heads: readonly Head[]; rows: readonly TableRow[] }; bots: { heads: readonly Head[]; rows: readonly TableRow[] }; onPoint: (k: string | undefined) => void }) {
  const [dim, setDim] = useState<Dim>((usage.models ?? []).length === 0 ? "person" : "model");
  const slices = useMemo(() => slicesOf(usage, t), [usage, t]);
  const table = dim === "model" ? { heads: SPLIT_HEADS, rows: modelRows(usage, t) } : dim === "work" ? { heads: SPLIT_HEADS, rows: workRows(usage, t) } : dim === "bot" ? bots : people;
  const label = DIMS.find(([d]) => d === dim)?.[1] ?? "";
  const fold = useFold(table.rows);
  return (
    <SettingsSection title="Where it goes" aside={fold.button}>
      <div className={u.dims}>
        {DIMS.map(([d, name]) => {
          const first = slices[d].find((x) => x.n > 0);
          return (
            <button key={d} type="button" aria-pressed={d === dim} className={u.dim} onClick={() => setDim(d)}>
              <Text size="xs" tone="quiet">
                {name}
              </Text>
              <span className={u.dimLead}>
                <Text strong className={u.cut}>
                  {first?.name ?? "Nothing yet"}
                </Text>
                <Text size="xs" tone="quiet" tabular className={u.dimPart}>
                  {first === undefined ? "" : part(first.n, sizeOf(t)(t.total))}
                </Text>
              </span>
              <Strip slices={slices[d]} />
            </button>
          );
        })}
      </div>
      {table.rows.length === 0 ? <Text tone="quiet">Nothing ran in this period.</Text> : <Table label={label} heads={table.heads} rows={fold.shown} onPoint={onPoint} />}
    </SettingsSection>
  );
}
