// The rich blocks a Markdown report (an artifact) may hold: a fenced block whose language is the kind (```chart,
// ```stats, ```heatmap, ```diagram, ```checks) and whose body is a small JSON spec. Agents write data, never styling;
// the apps draw it in their own theme. One definition for the hub (which warns the publisher), the desktop and web
// renderer, and the phone's.
//
// `parseReportBlock` reads a fence: a good spec comes back normalized (defaults filled, shorthand expanded), a bad one
// as a one-line note and whatever of its data reads as a table, so a mistake never breaks the report.
//
// A chart's fields are the chat's chart block's (contracts ChartBlock: chart, title, unit, x, series), plus a few of a
// report's own; a chat chart is drawn by the same renderer.
//
// Plain code with no imports beyond this folder: the desktop and the phone (Hermes) both run it.

import { plainNumber } from "./format";
import { SERIES_MAX } from "./palette";

export const REPORT_BLOCK_KINDS = ["chart", "stats", "heatmap", "diagram", "checks"] as const;
export type ReportBlockKind = (typeof REPORT_BLOCK_KINDS)[number];

export const isReportBlockKind = (lang: string | null | undefined): lang is ReportBlockKind =>
  lang !== null && lang !== undefined && (REPORT_BLOCK_KINDS as readonly string[]).includes(lang);

/** Every kind's optional heading. */
export interface Heading {
  readonly title?: string;
  readonly subtitle?: string;
}

export type ChartType = "line" | "area" | "bar";

export interface ReportSeries {
  readonly name: string;
  /** One per x label, in order. */
  readonly values: readonly number[];
}

export interface ReportChart extends Heading {
  readonly kind: "chart";
  readonly chart: ChartType;
  /** The labels along the category axis. ISO days (2026-09-28) or months (2026-09) read as dates. */
  readonly x: readonly string[];
  readonly series: readonly ReportSeries[];
  /** The values' unit: "%", "ms", "$", "tokens"… */
  readonly unit?: string;
  /** Bars or areas stacked on each other. */
  readonly stacked: boolean;
  /** Bars running sideways, the categories down the left. */
  readonly horizontal: boolean;
}

export interface StatDelta {
  readonly text: string;
  readonly direction: "up" | "down" | "flat";
  /** Whether the change is good news: by `good` (which way is better), neutral when flat. */
  readonly tone: "good" | "bad" | "neutral";
}

export interface StatTile {
  readonly label: string;
  readonly value: string;
  readonly delta?: StatDelta;
  /** A line under the value: "vs last week", "141,082 train / 4,549 val". */
  readonly note?: string;
  readonly spark?: readonly number[];
}

export interface ReportStats extends Heading {
  readonly kind: "stats";
  readonly tiles: readonly StatTile[];
}

export interface ReportHeatmap extends Heading {
  readonly kind: "heatmap";
  readonly rows: readonly string[];
  readonly columns: readonly string[];
  /** One row of values per row label, one value per column; null for no data. */
  readonly values: readonly (readonly (number | null)[])[];
  readonly unit?: string;
  /** The scale legend's two ends: "Quiet" and "Peak"; else the lowest and highest values. */
  readonly low?: string;
  readonly high?: string;
}

export interface DiagramNode {
  readonly id: string;
  readonly label: string;
  readonly sub?: string;
  readonly group?: string;
  readonly highlight: boolean;
}

export interface DiagramEdge {
  readonly from: string;
  readonly to: string;
  readonly label?: string;
}

export interface DiagramGroup {
  readonly id: string;
  readonly label: string;
}

export interface ReportDiagram extends Heading {
  readonly kind: "diagram";
  /** In the order the bands stack; every node's group is here. */
  readonly groups: readonly DiagramGroup[];
  readonly nodes: readonly DiagramNode[];
  readonly edges: readonly DiagramEdge[];
}

export type CheckStatus = "pass" | "fail" | "warn";

export interface CheckItem {
  readonly label: string;
  readonly status: CheckStatus;
  readonly note?: string;
}

export interface ReportChecks extends Heading {
  readonly kind: "checks";
  readonly items: readonly CheckItem[];
}

export type ReportBlock = ReportChart | ReportStats | ReportHeatmap | ReportDiagram | ReportChecks;

/** A bad block's data, as plain cells. */
export interface FallbackTable {
  readonly columns: readonly string[];
  readonly rows: readonly (readonly string[])[];
}

export type ParsedReportBlock =
  | { readonly ok: true; readonly block: ReportBlock }
  | {
      readonly ok: false;
      readonly kind: ReportBlockKind;
      /** One line: what was wrong. */
      readonly note: string;
      readonly title?: string;
      /** Its data as a table, when it holds any that reads as one; else the renderer shows the source. */
      readonly table?: FallbackTable;
    };

// Limits: past these a block is too big to read as a picture.
export const LIMITS = {
  text: 200,
  x: 400,
  tiles: 12,
  spark: 120,
  heatRows: 60,
  heatColumns: 60,
  nodes: 40,
  edges: 80,
  checks: 200,
} as const;

type Json = Record<string, unknown>;

class Bad extends Error {}
const bad = (why: string): never => {
  throw new Bad(why);
};

const isObject = (v: unknown): v is Json => v !== null && typeof v === "object" && !Array.isArray(v);
const quoted = (s: string) => `"${s.length > 40 ? `${s.slice(0, 39)}…` : s}"`;

function text(v: unknown, where: string, required: true): string;
function text(v: unknown, where: string, required: false): string | undefined;
function text(v: unknown, where: string, required: boolean): string | undefined {
  if (v === undefined || v === null) return required ? bad(`${where} is missing`) : undefined;
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  if (typeof v !== "string") return bad(`${where} should be text`);
  const t = v.replace(/\s+/gu, " ").trim();
  if (t === "") return required ? bad(`${where} is empty`) : undefined;
  if (t.length > LIMITS.text) return bad(`${where} is longer than ${String(LIMITS.text)} characters`);
  return t;
}

function list(v: unknown, where: string, min: number, max: number): unknown[] {
  if (!Array.isArray(v)) return bad(`${where} should be a list`);
  if (v.length < min) return bad(min === 1 ? `${where} is empty` : `${where} needs at least ${String(min)} items`);
  if (v.length > max) return bad(`${where} has ${String(v.length)} items; the most is ${String(max)}`);
  return v;
}

const num = (v: unknown, where: string): number =>
  typeof v === "number" && Number.isFinite(v) ? v : bad(`${where} should be a number, not ${v === undefined ? "nothing" : JSON.stringify(v)}`);

function known(o: Json, keys: readonly string[], what: string): void {
  const extra = Object.keys(o).find((k) => !keys.includes(k));
  if (extra !== undefined) bad(`${what} has no field ${quoted(extra)} (it takes ${keys.join(", ")})`);
}

function heading(o: Json): Heading {
  const title = text(o.title, "title", false);
  const subtitle = text(o.subtitle, "subtitle", false);
  return { ...(title === undefined ? {} : { title }), ...(subtitle === undefined ? {} : { subtitle }) };
}

const HEADING = ["title", "subtitle"];

function chart(o: Json): ReportChart {
  known(o, [...HEADING, "chart", "type", "x", "series", "unit", "stacked", "horizontal"], "a chart");
  const given = o.chart ?? o.type ?? "line";
  const type: ChartType = given === "line" || given === "area" || given === "bar" ? given : bad(`chart is line, area or bar, not ${JSON.stringify(given)}`);
  const x = list(o.x, "x", 1, LIMITS.x).map((v, i) => text(v, `x[${String(i)}]`, true));
  const series = list(o.series, "series", 1, Number.POSITIVE_INFINITY);
  if (series.length > SERIES_MAX) bad(`a chart draws at most ${String(SERIES_MAX)} series, this one has ${String(series.length)}: fold the rest into "Other"`);
  const names = new Set<string>();
  const out = series.map((s, i) => {
    if (!isObject(s)) return bad(`series[${String(i)}] should be {"name": …, "values": […]}`);
    known(s, ["name", "values"], `series[${String(i)}]`);
    const name = text(s.name, `series[${String(i)}].name`, true);
    if (names.has(name)) bad(`two series are named ${quoted(name)}`);
    names.add(name);
    const values = list(s.values, `series ${quoted(name)} values`, 0, LIMITS.x).map((v, j) => num(v, `series ${quoted(name)} value ${String(j + 1)}`));
    if (values.length !== x.length) bad(`series ${quoted(name)} has ${String(values.length)} values for ${String(x.length)} x labels`);
    return { name, values };
  });
  const stacked = o.stacked === true;
  const horizontal = o.horizontal === true;
  if (o.stacked !== undefined && typeof o.stacked !== "boolean") bad("stacked is true or false");
  if (o.horizontal !== undefined && typeof o.horizontal !== "boolean") bad("horizontal is true or false");
  if (stacked && type === "line") bad("stacked is for bar and area charts");
  if (horizontal && type !== "bar") bad("horizontal is for bar charts");
  if (stacked && out.some((s) => s.values.some((v) => v < 0))) bad("a stacked chart's values can't be negative");
  const unit = text(o.unit, "unit", false);
  return { kind: "chart", ...heading(o), chart: type, x, series: out, ...(unit === undefined ? {} : { unit }), stacked, horizontal };
}

const SIGNED = /^\s*([+\-−–▲▼↑↓])?/u;

function delta(v: unknown, good: "up" | "down" | "none", where: string): StatDelta {
  let shown: string;
  let direction: StatDelta["direction"];
  if (typeof v === "number" && Number.isFinite(v)) {
    direction = v > 0 ? "up" : v < 0 ? "down" : "flat";
    shown = v > 0 ? `+${String(v)}` : v < 0 ? `−${String(-v)}` : "0";
  } else {
    shown = text(v, where, true);
    const sign = SIGNED.exec(shown)?.[1];
    direction = sign === "+" || sign === "▲" || sign === "↑" ? "up" : sign === "-" || sign === "−" || sign === "–" || sign === "▼" || sign === "↓" ? "down" : "flat";
    shown = shown.replace(/^[▲▼↑↓]\s*/u, "").replace(/^[-–]/u, "−");
    if (direction === "up" && !shown.startsWith("+")) shown = `+${shown}`;
  }
  const tone = direction === "flat" || good === "none" ? "neutral" : (direction === good) ? "good" : "bad";
  return { text: shown, direction, tone };
}

function stats(o: Json | unknown[]): ReportStats {
  const root: Json = Array.isArray(o) ? { tiles: o } : o;
  known(root, [...HEADING, "tiles"], "a stats block");
  const tiles = list(root.tiles, "tiles", 1, LIMITS.tiles).map((t, i): StatTile => {
    const where = `tile ${String(i + 1)}`;
    if (!isObject(t)) return bad(`${where} should be {"label": …, "value": …}`);
    known(t, ["label", "value", "delta", "good", "note", "spark"], where);
    const label = text(t.label, `${where} label`, true);
    const value = typeof t.value === "number" && Number.isFinite(t.value) ? plainNumber(t.value, 2) : text(t.value, `${label}'s value`, true);
    const wanted = t.good ?? "up";
    const good = wanted === "up" || wanted === "down" || wanted === "none" ? wanted : bad(`${label}'s good is "up", "down" or "none"`);
    const note = text(t.note, `${label}'s note`, false);
    const spark = t.spark === undefined ? undefined : list(t.spark, `${label}'s spark`, 2, LIMITS.spark).map((v, j) => num(v, `${label}'s spark value ${String(j + 1)}`));
    return {
      label,
      value,
      ...(t.delta === undefined || t.delta === null ? {} : { delta: delta(t.delta, good, `${label}'s delta`) }),
      ...(note === undefined ? {} : { note }),
      ...(spark === undefined ? {} : { spark }),
    };
  });
  return { kind: "stats", ...heading(root), tiles };
}

function heatmap(o: Json): ReportHeatmap {
  known(o, [...HEADING, "rows", "columns", "values", "unit", "low", "high"], "a heatmap");
  const rows = list(o.rows, "rows", 1, LIMITS.heatRows).map((v, i) => text(v, `rows[${String(i)}]`, true));
  const columns = list(o.columns, "columns", 1, LIMITS.heatColumns).map((v, i) => text(v, `columns[${String(i)}]`, true));
  const values = list(o.values, "values", 1, LIMITS.heatRows);
  if (values.length !== rows.length) bad(`values has ${String(values.length)} rows for ${String(rows.length)} row labels`);
  const cells = values.map((r, i) => {
    const row = list(r, `values row ${String(i + 1)}`, 0, LIMITS.heatColumns);
    if (row.length !== columns.length) bad(`values row ${String(i + 1)} (${quoted(rows[i] ?? "")}) has ${String(row.length)} values for ${String(columns.length)} columns`);
    return row.map((v, j) => (v === null ? null : num(v, `the value at ${quoted(rows[i] ?? "")}, ${quoted(columns[j] ?? "")}`)));
  });
  if (cells.every((r) => r.every((v) => v === null))) bad("values holds no numbers");
  const unit = text(o.unit, "unit", false);
  const low = text(o.low, "low", false);
  const high = text(o.high, "high", false);
  return {
    kind: "heatmap",
    ...heading(o),
    rows,
    columns,
    values: cells,
    ...(unit === undefined ? {} : { unit }),
    ...(low === undefined ? {} : { low }),
    ...(high === undefined ? {} : { high }),
  };
}

function diagram(o: Json): ReportDiagram {
  known(o, [...HEADING, "groups", "nodes", "edges"], "a diagram");
  const groups: DiagramGroup[] = [];
  const groupIds = new Set<string>();
  if (o.groups !== undefined) {
    list(o.groups, "groups", 0, LIMITS.nodes).forEach((g, i) => {
      const id = typeof g === "string" ? text(g, `groups[${String(i)}]`, true) : isObject(g) ? text(g.id ?? g.label, `groups[${String(i)}].id`, true) : bad(`groups[${String(i)}] should be a name or {"id": …, "label": …}`);
      if (isObject(g)) known(g, ["id", "label"], `group ${quoted(id)}`);
      if (groupIds.has(id)) bad(`two groups are named ${quoted(id)}`);
      groupIds.add(id);
      groups.push({ id, label: (isObject(g) ? text(g.label, `group ${quoted(id)} label`, false) : undefined) ?? id });
    });
  }
  const ids = new Set<string>();
  const nodes = list(o.nodes, "nodes", 1, LIMITS.nodes).map((n, i): DiagramNode => {
    if (typeof n === "string") {
      const id = text(n, `nodes[${String(i)}]`, true);
      if (ids.has(id)) bad(`two nodes have the id ${quoted(id)}`);
      ids.add(id);
      return { id, label: id, highlight: false };
    }
    if (!isObject(n)) return bad(`nodes[${String(i)}] should be {"id": …, "label": …}`);
    const id = text(n.id ?? n.label, `nodes[${String(i)}].id`, true);
    known(n, ["id", "label", "sub", "group", "highlight"], `node ${quoted(id)}`);
    if (ids.has(id)) bad(`two nodes have the id ${quoted(id)}`);
    ids.add(id);
    const label = text(n.label, `node ${quoted(id)} label`, false) ?? id;
    const sub = text(n.sub, `node ${quoted(id)} sub`, false);
    const group = text(n.group, `node ${quoted(id)} group`, false);
    if (group !== undefined && !groupIds.has(group)) {
      groupIds.add(group);
      groups.push({ id: group, label: group });
    }
    if (n.highlight !== undefined && typeof n.highlight !== "boolean") bad(`node ${quoted(id)} highlight is true or false`);
    return { id, label, ...(sub === undefined ? {} : { sub }), ...(group === undefined ? {} : { group }), highlight: n.highlight === true };
  });
  const edges = (o.edges === undefined ? [] : list(o.edges, "edges", 0, LIMITS.edges)).map((e, i): DiagramEdge => {
    if (!isObject(e)) return bad(`edges[${String(i)}] should be {"from": …, "to": …}`);
    known(e, ["from", "to", "label"], `edges[${String(i)}]`);
    const from = text(e.from, `edges[${String(i)}].from`, true);
    const to = text(e.to, `edges[${String(i)}].to`, true);
    if (!ids.has(from)) bad(`an edge starts at ${quoted(from)}, which is no node's id`);
    if (!ids.has(to)) bad(`an edge ends at ${quoted(to)}, which is no node's id`);
    if (from === to) bad(`an edge runs from ${quoted(from)} to itself`);
    const label = text(e.label, `the label of ${from} → ${to}`, false);
    return { from, to, ...(label === undefined ? {} : { label }) };
  });
  return { kind: "diagram", ...heading(o), groups: groups.filter((g) => nodes.some((n) => n.group === g.id)), nodes, edges };
}

const STATUS_WORDS: Record<string, CheckStatus> = { pass: "pass", fail: "fail", warn: "warn" };

function checks(o: Json | unknown[]): ReportChecks {
  const root: Json = Array.isArray(o) ? { items: o } : o;
  known(root, [...HEADING, "items"], "a checks block");
  const items = list(root.items, "items", 1, LIMITS.checks).map((it, i): CheckItem => {
    const where = `item ${String(i + 1)}`;
    if (!isObject(it)) return bad(`${where} should be {"label": …, "status": "pass"}`);
    known(it, ["label", "status", "note"], where);
    const label = text(it.label, `${where} label`, true);
    const status = typeof it.status === "string" ? STATUS_WORDS[it.status] : undefined;
    if (status === undefined) return bad(`${quoted(label)} status is pass, fail or warn, not ${it.status === undefined ? "missing" : JSON.stringify(it.status)}`);
    const note = text(it.note, `${quoted(label)} note`, false);
    return { label, status, ...(note === undefined ? {} : { note }) };
  });
  return { kind: "checks", ...heading(root), items };
}

/** A good spec, normalized; throws `Bad` with what's wrong. */
function check(kind: ReportBlockKind, value: unknown): ReportBlock {
  const allowsList = kind === "stats" || kind === "checks";
  if (!isObject(value) && !(allowsList && Array.isArray(value))) bad(allowsList ? "the block is a JSON object or list" : "the block is a JSON object");
  const v = value as Json;
  switch (kind) {
    case "chart":
      return chart(v);
    case "stats":
      return stats(v);
    case "heatmap":
      return heatmap(v);
    case "diagram":
      return diagram(v);
    case "checks":
      return checks(v);
  }
}

// A bad block's data as a table: read warily, every cell plain text.

const cell = (v: unknown): string =>
  typeof v === "string" ? v.replace(/\s+/gu, " ").trim().slice(0, LIMITS.text) : typeof v === "number" || typeof v === "boolean" ? String(v) : v === null || v === undefined ? "" : Array.isArray(v) ? v.map(cell).join(", ").slice(0, LIMITS.text) : "…";
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const MAX_ROWS = 400;

function objectsTable(items: unknown[]): FallbackTable | undefined {
  const objs = items.filter(isObject);
  if (objs.length === 0) {
    const plain = items.filter((v) => !isObject(v));
    return plain.length === 0 ? undefined : { columns: ["Value"], rows: plain.slice(0, MAX_ROWS).map((v) => [cell(v)]) };
  }
  const columns: string[] = [];
  for (const o of objs) for (const k of Object.keys(o)) if (!columns.includes(k)) columns.push(k);
  return { columns, rows: objs.slice(0, MAX_ROWS).map((o) => columns.map((c) => cell(o[c]))) };
}

/** Whatever of `value` reads as a table. */
export function fallbackTable(value: unknown): FallbackTable | undefined {
  if (Array.isArray(value)) return objectsTable(value);
  if (!isObject(value)) return value === undefined ? undefined : { columns: ["Value"], rows: [[cell(value)]] };
  const x = arr(value.x);
  const series = arr(value.series).filter(isObject);
  if (x.length > 0 && series.length > 0) {
    return {
      columns: ["", ...series.map((s) => cell(s.name))],
      rows: x.slice(0, MAX_ROWS).map((label, i) => [cell(label), ...series.map((s) => cell(arr(s.values)[i]))]),
    };
  }
  const rows = arr(value.rows);
  const columns = arr(value.columns);
  if (rows.length > 0 && columns.length > 0) {
    const values = arr(value.values);
    return { columns: ["", ...columns.map(cell)], rows: rows.slice(0, MAX_ROWS).map((r, i) => [cell(r), ...columns.map((_, j) => cell(arr(values[i])[j]))]) };
  }
  if (arr(value.edges).length > 0) {
    const label = new Map(arr(value.nodes).filter(isObject).map((n) => [cell(n.id ?? n.label), cell(n.label ?? n.id)]));
    return {
      columns: ["From", "To", "Label"],
      rows: arr(value.edges)
        .filter(isObject)
        .slice(0, MAX_ROWS)
        .map((e) => [label.get(cell(e.from)) ?? cell(e.from), label.get(cell(e.to)) ?? cell(e.to), cell(e.label)]),
    };
  }
  for (const key of ["tiles", "items", "nodes"]) {
    const t = arr(value[key]);
    if (t.length > 0) return objectsTable(t);
  }
  const scalars = Object.entries(value).filter(([k, v]) => k !== "title" && k !== "subtitle" && !isObject(v));
  return scalars.length === 0 ? undefined : { columns: ["Field", "Value"], rows: scalars.map(([k, v]) => [k, cell(v)]) };
}

/** Where JSON.parse gave up, as "line 3" when it says, else its own words. */
function jsonWhy(error: unknown, source: string): string {
  const msg = error instanceof Error ? error.message : String(error);
  const pos = /position (\d+)/u.exec(msg)?.[1];
  if (pos !== undefined) return `the JSON doesn't parse at line ${String(source.slice(0, Number(pos)).split("\n").length)}`;
  const line = /line (\d+)/u.exec(msg)?.[1];
  return line !== undefined ? `the JSON doesn't parse at line ${line}` : "the JSON doesn't parse";
}

/** A fence's body as its kind's block, or what was wrong and its data as a table. */
export function parseReportBlock(kind: ReportBlockKind, source: string): ParsedReportBlock {
  let value: unknown;
  try {
    value = JSON.parse(source);
  } catch (error) {
    return { ok: false, kind, note: jsonWhy(error, source) };
  }
  try {
    return { ok: true, block: check(kind, value) };
  } catch (error) {
    if (!(error instanceof Bad)) throw error;
    const title = isObject(value) && typeof value.title === "string" ? cell(value.title) : undefined;
    const table = fallbackTable(value);
    return { ok: false, kind, note: error.message, ...(title === undefined || title === "" ? {} : { title }), ...(table === undefined ? {} : { table }) };
  }
}

// A whole report's fences, for the publisher's warnings.

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})[ \t]*([^\s`]*)/u;

export interface ReportFence {
  readonly kind: ReportBlockKind;
  /** 1-based line of the opening fence. */
  readonly line: number;
  readonly source: string;
}

/** The report blocks in a Markdown document, in order: top-level fences whose language is a kind. */
export function reportFences(markdown: string): ReportFence[] {
  const lines = markdown.split(/\r?\n/u);
  const out: ReportFence[] = [];
  for (let i = 0; i < lines.length; i++) {
    const open = FENCE_OPEN.exec(lines[i] ?? "");
    const marker = open?.[1];
    if (marker === undefined) continue;
    const lang = (open?.[2] ?? "").toLowerCase();
    let end = i + 1;
    while (end < lines.length) {
      const close = /^ {0,3}(`{3,}|~{3,})\s*$/u.exec(lines[end] ?? "")?.[1];
      if (close !== undefined && close[0] === marker[0] && close.length >= marker.length) break;
      end++;
    }
    if (isReportBlockKind(lang)) out.push({ kind: lang, line: i + 1, source: lines.slice(i + 1, end).join("\n") });
    i = end;
  }
  return out;
}

/** One line per bad block in `markdown`: where it is and what's wrong; empty when every block draws. */
export function reportBlockWarnings(markdown: string): string[] {
  return reportFences(markdown).flatMap((f) => {
    const got = parseReportBlock(f.kind, f.source);
    return got.ok ? [] : [`The ${f.kind} block at line ${String(f.line)} shows as a plain table: ${got.note}.`];
  });
}
