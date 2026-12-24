import type { AiChipModel, AiPreset, ChatChip, ModelChip } from "./desktop";
import { modelLabel, modelName, modelWords } from "./desktop";
import { textDiff } from "./mentions";

export type DraftChip = ModelChip & { readonly start: number; readonly end: number };
export type Catalog = { models: readonly AiChipModel[]; presets: readonly AiPreset[] };
export type Step = { kind: "model" } | { kind: "effort" | "speed"; model: AiChipModel; pick: ModelChip };
export type Choice = {
  /** "Presets", "Models", an endpoint's name, "Effort" or "Speed". */
  group: string;
  label: string;
  detail?: string;
  query?: string;
  next: Step | { kind: "insert"; pick: ModelChip; text: string };
};

export const opensPicker = (key: string | undefined, text: string, caret: number): boolean =>
  key === "/" && text[caret - 1] === "/" && (caret === 1 || /\s/u.test(text[caret - 2] ?? ""));

export const androidPickerInput = () => {
  let pending: "key" | (() => void) | undefined;
  const wait = (event: NonNullable<typeof pending>) => {
    pending = event;
    requestAnimationFrame(() => { if (pending === event) pending = undefined; });
  };
  return {
    slash() {
      if (typeof pending !== "function") return wait("key");
      const open = pending;
      pending = undefined;
      open();
    },
    edit(before: string, text: string, caret: number, apply: (key: string | undefined, text: string, caret: number) => void) {
      const keyed = pending === "key";
      pending = undefined;
      const delta = text.length - before.length;
      if (text[caret - 1] === "/" && delta <= 1 && before.startsWith(text.slice(0, caret - 1)) && before.endsWith(text.slice(caret))) {
        if (keyed) return apply("/", text, caret);
        wait(() => apply("/", text, caret));
      }
      const key = delta === -1 ? "Backspace" : delta === 1 && text[caret - 1] !== "/" ? text[caret - 1] : undefined;
      apply(key, text, caret);
    },
  };
};

export const chipCaret = (chip: DraftChip, previous: number, next: number): number => {
  if (previous === chip.end && next === previous - 1) return chip.start;
  if (previous === chip.start && next === previous + 1) return chip.end;
  return next - chip.start < chip.end - next ? chip.start : chip.end;
};

const matches = (label: string, word: string) => label.toLowerCase().includes(word);
const hasSpeed = (model: AiChipModel, word: string) =>
  model.speeds.length > 0 && ["Standard", ...model.speeds].some((speed) => matches(speed, word));

export const choices = ({ models, presets }: Catalog, step: Step, query: string): Choice[] => {
  const insert = (model: AiChipModel, pick: ModelChip) => ({
    kind: "insert" as const,
    pick,
    text: [modelLabel(model, models), pick.effort, pick.speed].filter(Boolean).join(" "),
  });
  const speedStep = (model: AiChipModel, pick: ModelChip): Choice["next"] =>
    model.speeds.length === 0 ? insert(model, pick) : { kind: "speed", model, pick };
  const rows: Choice[] = [];
  const needle = query.trim().toLowerCase();
  const words = needle.split(/\s+/u);
  if (step.kind === "model") {
    for (const { name, ...pick } of presets) {
      const model = models.find((entry) => entry.model === pick.model);
      if (!model || (pick.effort && !model.efforts.includes(pick.effort)) || (pick.speed && !model.speeds.includes(pick.speed))) continue;
      const next = insert(model, pick);
      if (words.every((word) => matches(`${name} ${next.text}`, word))) rows.push({ group: "Presets", label: name, detail: next.text, next });
    }
    for (const model of models) {
      const suffix = words.findIndex((word) => !matches(modelWords(model), word));
      if (suffix === 0) continue;
      const rest = suffix < 0 ? [] : words.slice(suffix);
      const [effort = "", speed] = rest;
      if (rest.length > 2 || (speed && !hasSpeed(model, speed))) continue;
      const pick = { model: model.model };
      const effortMatch = model.efforts.some((level) => matches(level, effort));
      if (!effortMatch && (speed || (effort && !hasSpeed(model, effort)))) continue;
      const next: Choice["next"] = effortMatch ? { kind: "effort", model, pick } : speedStep(model, pick);
      rows.push({ group: model.connection?.name ?? "Models", label: modelName(model, models), next, query: rest.join(" ") });
    }
  } else {
    const { model, pick } = step;
    if (step.kind === "effort") {
      const [level = "", speed = ""] = words;
      if (words.length > 2 || (speed && !hasSpeed(model, speed))) return [];
      for (const effort of [...model.efforts, undefined]) {
        const label = effort ?? "Skip";
        if (matches(label, level)) rows.push({ group: "Effort", label, next: speedStep(model, effort ? { ...pick, effort } : pick), query: speed });
      }
    } else {
      rows.push({ group: "Speed", label: "Standard", next: insert(model, pick) });
      for (const speed of model.speeds) rows.push({ group: "Speed", label: speed, next: insert(model, { ...pick, speed }) });
      return rows.filter((row) => matches(row.label, needle));
    }
  }
  return rows;
};

export const shiftSpans = <Span extends { start: number; end: number }>(spans: readonly Span[], offset: number): Span[] =>
  spans.map((span) => ({ ...span, start: span.start + offset, end: span.end + offset }));

export const chipText = (text: string, chips: readonly DraftChip[], display: boolean): string => {
  if (!chips.length) return text;
  return chipRuns(text, chips).map((run) => !run.chip ? run.text : display
    ? run.text.replace(/ /gu, "\u00a0").replace(/-/gu, "\u2011")
    : run.text.replace(/\u00a0/gu, " ").replace(/\u2011/gu, "-")).join("");
};

export const editChips = (before: string, after: string, chips: readonly DraftChip[], caret: number, selectionStart = caret) => {
  const delta = after.length - before.length;
  let diff = textDiff(before, after);
  if (selectionStart < caret && caret + delta >= selectionStart && after.startsWith(before.slice(0, selectionStart)) && after.endsWith(before.slice(caret))) {
    diff = { start: selectionStart, oldEnd: caret, newEnd: caret + delta };
  } else if (caret > 0 && delta === -1 && before.slice(0, caret - 1) + before.slice(caret) === after) {
    diff = { start: caret - 1, oldEnd: caret, newEnd: caret - 1 };
  } else if (delta > 0 && after.slice(0, caret) + after.slice(caret + delta) === before) {
    diff = { start: caret, oldEnd: caret, newEnd: caret + delta };
  }
  let { start, oldEnd } = diff;
  for (const chip of chips) {
    if (chip.start >= oldEnd || chip.end <= start) continue;
    start = Math.min(start, chip.start);
    oldEnd = Math.max(oldEnd, chip.end);
  }
  const replacement = after.slice(diff.start, diff.newEnd);
  const text = before.slice(0, start) + replacement + before.slice(oldEnd);
  return {
    text,
    caret: start + replacement.length,
    chips: [...chips.filter((chip) => chip.end <= start), ...shiftSpans(chips.filter((chip) => chip.start >= oldEnd), text.length - before.length)],
  };
};

export const chipRanges = (text: string, chips: readonly ChatChip[], offset = 0): DraftChip[] => {
  const ranges: DraftChip[] = [];
  for (const { start, end, ...pick } of chips) {
    if (start === undefined || end === undefined || !Number.isInteger(start) || !Number.isInteger(end)) continue;
    if (start - offset < (ranges.at(-1)?.end ?? 0) || end <= start || end - offset > text.length) continue;
    ranges.push({ ...pick, start: start - offset, end: end - offset });
  }
  return ranges;
};

export const chipRuns = (text: string, chips: readonly DraftChip[]) => {
  const runs: { text: string; chip: boolean }[] = [];
  let start = 0;
  for (const chip of chips) {
    if (chip.start > start) runs.push({ text: text.slice(start, chip.start), chip: false });
    runs.push({ text: text.slice(chip.start, chip.end), chip: true });
    start = chip.end;
  }
  if (start < text.length) runs.push({ text: text.slice(start), chip: false });
  return runs;
};
