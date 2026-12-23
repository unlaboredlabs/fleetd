import { ChevronRight } from "lucide-react";
import { Fragment, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import type { AiChipModel, AiPreset, ModelChip } from "../../../shared/contracts";
import { useData, useToolQuery } from "../../src/data/react";
import { modelLabel, modelName, modelWords } from "../../../shared/modelLabel";
import { cx, Text } from "../../ui";
import { chipText, offered } from "./modelChips";
import s from "./mentionPicker.module.css";

type Step = { kind: "Models" } | { kind: "Effort" | "Speed"; chip: ModelChip };
type Picker = { start: number; end: number; query: string; step: Step; index: number };
type Choice = { group: string; title: string; detail?: string; chip: ModelChip; model: AiChipModel; next?: Step; query?: string };

const matches = (label: string, word: string) => label.toLowerCase().includes(word);

function choices({ step, query }: Picker, models: AiChipModel[], presets: AiPreset[]): Choice[] {
  const search = query.trim().toLowerCase();
  const words = search.split(/\s+/u);
  const rows: Choice[] = [];
  if (step.kind === "Models") {
    for (const preset of presets) {
      const model = models.find((entry) => offered(entry, preset));
      if (!model) continue;
      const { name, ...chip } = preset;
      const detail = chipText(modelLabel(model, models), chip);
      if (words.every((word) => matches(`${name} ${detail}`, word))) rows.push({ group: "Presets", title: name, detail, model, chip });
    }
    for (const model of models) {
      const label = modelWords(model);
      const suffix = words.findIndex((word) => !matches(label, word));
      if (suffix === 0) continue;
      const rest = suffix < 0 ? [] : words.slice(suffix);
      const [effort, speed] = rest;
      const hasSpeed = (word: string) => model.speeds.length > 0 && ["standard", ...model.speeds].some((value) => matches(value, word));
      const chip = { model: model.model };
      const row: Choice = { group: model.connection?.name ?? "Models", title: modelName(model, models), chip, model };
      if (model.efforts.some((value) => !effort || matches(value, effort))) {
        if (rest.length > 2 || (speed && !hasSpeed(speed))) continue;
        row.next = { kind: "Effort", chip };
      } else if (rest.length <= 1 && hasSpeed(effort ?? "")) {
        row.next = { kind: "Speed", chip };
      } else if (rest.length) continue;
      rows.push({ ...row, query: rest.join(" ") });
    }
    return rows;
  }
  const model = models.find((entry) => offered(entry, step.chip));
  if (!model) return [];
  const group = `${chipText(modelLabel(model, models), step.chip)} — ${step.kind}`;
  if (step.kind === "Effort") {
    for (const effort of [...model.efforts, undefined]) {
      const title = effort ?? "Skip";
      if (!matches(title, words[0] ?? "") || words.length > 2) continue;
      if (words[1] && (!model.speeds.length || ![...model.speeds, "standard"].some((speed) => matches(speed, words[1] ?? "")))) continue;
      const chip = effort ? { ...step.chip, effort } : step.chip;
      const row: Choice = { group, title, model, chip, query: words.slice(1).join(" ") };
      if (model.speeds.length) row.next = { kind: "Speed", chip };
      rows.push(row);
    }
  } else {
    for (const speed of [undefined, ...model.speeds]) {
      const title = speed ?? "Standard";
      if (matches(title, search)) rows.push({ group, title, model, chip: speed ? { ...step.chip, speed } : step.chip });
    }
  }
  return rows;
}

export function useModelPicker(apply: (start: number, end: number, chip: ModelChip, label: string) => void) {
  const available = useData((state) => state.fresh && state.hub.phase === "live" && state.features.includes("ai_chips"));
  const [picker, setPicker] = useState<Picker>();
  const enabled = available && picker !== undefined;
  const catalog = useToolQuery("ai_chip_catalog", {}, { enabled });
  const presets = useToolQuery("ai_presets_get", {}, { enabled });
  const ready = enabled && !catalog.isPending && !presets.isPending;
  const rows = ready ? choices(picker, catalog.data?.models ?? [], presets.data?.presets ?? []) : [];
  const index = Math.min(picker?.index ?? 0, rows.length - 1);
  const selected = useRef<HTMLLIElement>(null);
  const listId = useId();
  useLayoutEffect(() => {
    const option = selected.current;
    if (index === 0 && option?.parentElement) option.parentElement.scrollTop = 0;
    else option?.scrollIntoView({ block: "nearest" });
  }, [index, picker?.step]);
  const refreshingEmptyCatalog = !catalog.data?.models.length && catalog.isFetching;
  if (picker && (!available || (ready && !rows.length && !refreshingEmptyCatalog))) setPicker(undefined);

  const close = () => { if (picker) setPicker(undefined); };
  const input = (box: HTMLTextAreaElement, event: Event) => {
    if (!available || event.type !== "input") return;
    const { inputType, data, isComposing } = event as InputEvent;
    if (!picker && data !== "/") return;
    const end = box.selectionStart;
    if (isComposing || (inputType !== "insertText" && inputType !== "deleteContentBackward")) return close();
    if (data === "/" && (end === 1 || /\s/u.test(box.value.charAt(end - 2)))) {
      setPicker({ start: end - 1, end, query: "", step: { kind: "Models" }, index: 0 });
    } else if (picker) {
      if (end <= picker.start || box.value[picker.start] !== "/" || data === "/") return close();
      const query = end < picker.end ? picker.query.slice(0, end - picker.end) : picker.query + box.value.slice(picker.end, end);
      setPicker({ ...picker, end, query, index: 0 });
    }
  };
  const choose = (row: Choice) => {
    if (!picker) return;
    if (row.next) return setPicker({ ...picker, step: row.next, query: row.query ?? "", index: 0 });
    apply(picker.start, picker.end, row.chip, chipText(modelLabel(row.model, catalog.data?.models ?? []), row.chip));
    close();
  };
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (!picker || event.nativeEvent.isComposing) return false;
    const box = event.currentTarget;
    if (box.selectionStart !== picker.end || box.selectionEnd !== picker.end || ["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) {
      close();
      return false;
    }
    const move = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    if (event.key === "Escape") close();
    else if (move && rows.length) setPicker({ ...picker, index: (index + move + rows.length) % rows.length });
    else if ((event.key === "Tab" || event.key === "Enter") && !event.shiftKey) {
      const row = rows[index];
      if (row) choose(row);
    } else return false;
    event.preventDefault();
    event.stopPropagation();
    return true;
  };
  const popup = rows.length ? (
    <ul className={cx(s.list, s.models)} id={listId} role="listbox" aria-label="Model picker">
      {rows.map((row, position) => (
        <Fragment key={`${row.group}:${row.title}:${row.model.model}`}>
          {row.group !== rows[position - 1]?.group ? <li role="presentation" className={cx(s.group, position > 0 && s.groupGap)}>{row.group}</li> : null}
          <li
            id={`${listId}-${position}`}
            role="option"
            aria-selected={position === index}
            data-active={position === index || undefined}
            className={s.option}
            ref={position === index ? selected : undefined}
            onMouseMove={() => { if (picker && index !== position) setPicker({ ...picker, index: position }); }}
            onMouseDown={(event) => { event.preventDefault(); choose(row); }}
          >
            <Text size="sm" className={s.name}>{row.title}</Text>
            {row.detail ? <Text size="xs" tone="quiet" className={s.name}>{row.detail}</Text> : null}
            {row.next ? <ChevronRight className={s.next} size={14} aria-hidden /> : null}
          </li>
        </Fragment>
      ))}
    </ul>
  ) : null;
  const aria = popup ? { "aria-controls": listId, "aria-activedescendant": `${listId}-${index}`, "aria-autocomplete": "list" as const } : {};
  return { popup, input, onKeyDown, close, aria };
}
