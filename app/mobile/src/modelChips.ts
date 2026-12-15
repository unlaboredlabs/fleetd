import type { AiChipModel, AiPreset, ChatChip, ModelChip } from "./desktop";
import { textDiff } from "./mentions";

export type DraftChip = ModelChip & { readonly start: number; readonly end: number };
export type Catalog = { models: readonly AiChipModel[]; presets: readonly AiPreset[] };
export type Step = { kind: "model" } | { kind: "effort" | "speed"; model: AiChipModel; pick: ModelChip };
export type Choice = {
  group: "Presets" | "Models" | "Effort" | "Speed";
  label: string;
  detail?: string;
  next: Step | { kind: "insert"; pick: ModelChip; text: string };
};

export const opensPicker = (key: string | undefined, text: string, caret: number): boolean =>
  key === "/" && text[caret - 1] === "/" && (caret === 1 || /\s/u.test(text[caret - 2] ?? ""));

const insert = (model: AiChipModel, pick: ModelChip) => ({
  kind: "insert" as const,
  pick,
  text: [model.name, pick.effort, pick.speed].filter(Boolean).join(" "),
});

const speedStep = (model: AiChipModel, pick: ModelChip): Choice["next"] =>
  model.speeds.length === 0 ? insert(model, pick) : { kind: "speed", model, pick };

export const choices = ({ models, presets }: Catalog, step: Step, query: string): Choice[] => {
  const rows: Choice[] = [];
  const needle = query.toLowerCase();
  const matches = (word: string) => word.toLowerCase().includes(needle);
  if (step.kind === "model") {
    for (const { name, ...pick } of presets) {
      const model = models.find((entry) => entry.model === pick.model);
      if (!model || (pick.effort && !model.efforts.includes(pick.effort)) || (pick.speed && !model.speeds.includes(pick.speed))) continue;
      const next = insert(model, pick);
      if (matches(name) || matches(next.text)) rows.push({ group: "Presets", label: name, detail: next.text, next });
    }
    for (const model of models) {
      if (!matches(model.name) && !matches(model.model)) continue;
      const pick = { model: model.model };
      const next: Choice["next"] = model.efforts.length ? { kind: "effort", model, pick } : speedStep(model, pick);
      rows.push({ group: "Models", label: model.name, next });
    }
  } else {
    const { model, pick } = step;
    if (step.kind === "effort") {
      for (const effort of model.efforts) rows.push({ group: "Effort", label: effort, next: speedStep(model, { ...pick, effort }) });
      rows.push({ group: "Effort", label: "Skip", next: speedStep(model, pick) });
    } else {
      rows.push({ group: "Speed", label: "Standard", next: insert(model, pick) });
      for (const speed of model.speeds) rows.push({ group: "Speed", label: speed, next: insert(model, { ...pick, speed }) });
    }
    return rows.filter((row) => matches(row.label));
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

export const editChips = (before: string, after: string, chips: readonly DraftChip[], caret: number) => {
  const delta = after.length - before.length;
  let diff = textDiff(before, after);
  if (caret > 0 && delta === -1 && before.slice(0, caret - 1) + before.slice(caret) === after) {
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
