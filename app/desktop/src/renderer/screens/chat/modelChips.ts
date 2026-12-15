import type { AiChipModel, ChatChip, ModelChip } from "../../../shared/contracts";

export type DraftChip = ChatChip & { start: number; end: number };
export type ReplacedSelection = { start: number; end: number };

export const chipText = (name: string, chip: ModelChip) => [name, chip.effort, chip.speed].filter(Boolean).join(" ");

export const offered = (model: AiChipModel, chip: ModelChip) =>
  model.model === chip.model && (chip.effort === undefined || model.efforts.includes(chip.effort)) && (chip.speed === undefined || model.speeds.includes(chip.speed));

export const inlineChips = (text: string, chips?: readonly ChatChip[]): DraftChip[] => {
  const spans: DraftChip[] = [];
  let from = 0;
  for (const chip of chips ?? []) {
    const { start, end } = chip;
    if (start === undefined || end === undefined || !Number.isInteger(start) || !Number.isInteger(end) || start < from || end <= start || end > text.length) continue;
    spans.push({ ...chip, start, end });
    from = end;
  }
  return spans;
};

export const shiftChips = (chips: readonly DraftChip[], offset: number): DraftChip[] =>
  chips.map((chip) => ({ ...chip, start: chip.start + offset, end: chip.end + offset }));

export function editChips(before: string, after: string, chips: readonly DraftChip[], caret = after.length, replaced?: ReplacedSelection): DraftChip[] {
  const delta = after.length - before.length;
  let start = 0;
  const limit = Math.min(caret, caret - delta, replaced?.start ?? before.length);
  while (start < limit && before[start] === after[start]) start++;
  let end = before.length;
  while (end > (replaced?.end ?? start) && end + delta > start && before[end - 1] === after[end + delta - 1]) end--;
  return chips.flatMap((chip) => {
    if (chip.end <= start) return [chip];
    if (chip.start >= end) return shiftChips([chip], delta);
    return [];
  });
}
