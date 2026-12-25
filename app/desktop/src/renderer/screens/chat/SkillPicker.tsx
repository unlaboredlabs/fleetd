// The composer's `$` list (skillPickerModel.ts has the rules): the project's skills that fit what follows `$`, above the
// box. ↑/↓ move, Tab or Enter picks, Esc closes; the mouse picks too. The composer asks it first on each key.
import { Suspense, useMemo, useState, type KeyboardEvent, type RefObject } from "react";
import { preloadable, preloadWhenIdle, useShownYet } from "../../ui";
import { useData, useToolQuery } from "../../src/data/react";
import { completions, namedSkills, pick, skillToken, type SkillOption } from "./skillPickerModel";

// The list itself comes after the first chat, once the app is idle, as the `@` picker does.
const SkillListView = preloadable(() => import("./SkillList").then((m) => m.SkillList));
preloadWhenIdle(SkillListView);

interface ProjectRef {
  readonly machineId: string;
  readonly projectId: string;
}

export function useSkillPicker(project: ProjectRef, text: string, setText: (text: string) => void, box: RefObject<HTMLTextAreaElement | null>) {
  const live = useData((st) => st.hub.phase === "live");
  const hasDollar = text.includes("$");
  // Defer fetching skills until the first chat has shown, unless the person already typed `$`.
  const shown = useShownYet(5_000);
  const queryInput = useMemo(() => ({ projectRef: { machineId: project.machineId, projectId: project.projectId } }), [project.machineId, project.projectId]);
  const list = useToolQuery("skills_list", queryInput, { enabled: live && (hasDollar || shown) });
  const skills: SkillOption[] = useMemo(
    () => (list.data?.skills ?? []).filter((k) => k.shadowedBy === undefined).map((k) => ({ name: k.name, description: k.description })),
    [list.data],
  );
  const known = useMemo(() => new Set(skills.map((k) => k.name)), [skills]);
  const [caret, setCaret] = useState(0);
  const [index, setIndex] = useState(0);
  const [closedAt, setClosedAt] = useState<number | null>(null);
  const token = hasDollar ? skillToken(text, Math.min(caret, text.length)) : null;
  const options = token === null || token.start === closedAt ? [] : completions(token.query, skills);
  const at = Math.min(index, Math.max(options.length - 1, 0));

  const choose = (o: SkillOption) => {
    if (token === null) return;
    const next = pick(text, caret, token.start, o.name);
    setText(next.text);
    setCaret(next.caret);
    setIndex(0);
    requestAnimationFrame(() => box.current?.setSelectionRange(next.caret, next.caret));
  };

  /** True when the key was the list's. */
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>): boolean => {
    if (options.length === 0 || e.nativeEvent.isComposing) return false;
    const move = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
    if (move !== 0) setIndex((at + move + options.length) % options.length);
    else if ((e.key === "Tab" || e.key === "Enter") && !e.shiftKey) {
      const o = options[at];
      if (o) choose(o);
    } else if (e.key === "Escape") setClosedAt(token?.start ?? null);
    else return false;
    e.preventDefault();
    return true;
  };

  /** Keeps the caret, which decides the token; no-op when the text has no `$` so regular typing triggers no extra state update. */
  const track = (el: HTMLTextAreaElement) => {
    if (!el.value.includes("$")) {
      if (closedAt !== null) setClosedAt(null);
      return;
    }
    setCaret(el.selectionStart);
    if (closedAt !== null && skillToken(el.value, el.selectionStart)?.start !== closedAt) setClosedAt(null);
  };

  const popup =
    options.length === 0 ? null : (
      <Suspense fallback={null}>
        <SkillListView options={options} at={at} choose={choose} />
      </Suspense>
    );

  return { onKeyDown, track, popup, named: (t: string) => namedSkills(t, known) };
}
