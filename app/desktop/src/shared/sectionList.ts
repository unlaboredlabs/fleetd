// The changes to a person's sections of chats that never look at the chats in them, shared by the desktop's sidebar
// (screens/shell/sections.ts) and the phone's list (app/mobile/src/sections.ts), which name a chat each their own way.
interface Named {
  readonly id: string;
  readonly name: string;
}

/** The hub's limits (chat_sections_set), checked here first so what it would refuse is said before it is sent. */
export const SECTION_NAME_MAX = 40;
export const SECTIONS_MAX = 50;

export const renameSection = <S extends Named>(sections: readonly S[], id: string, name: string): readonly S[] =>
  sections.some((s) => s.id === id && s.name !== name.trim()) ? sections.map((s) => (s.id === id ? { ...s, name: name.trim() } : s)) : sections;

/** Without the section: its chats are in none, back on top of the list. */
export const removeSection = <S extends Named>(sections: readonly S[], id: string): readonly S[] => sections.filter((s) => s.id !== id);

/**
 * The section moved one place up (-1) or down (1) among those on show (`shown`, their ids in order): past the next one
 * you see, and any between that have no chat on show (all pinned or archived), so a move always shows.
 */
export const moveSection = <S extends Named>(sections: readonly S[], id: string, by: -1 | 1, shown: readonly string[]): readonly S[] => {
  const section = sections.find((s) => s.id === id);
  const at = shown.indexOf(id);
  const past = at === -1 ? undefined : shown[at + by];
  const to = sections.findIndex((s) => s.id === past);
  if (section === undefined || to === -1) return sections;
  const next = sections.filter((s) => s.id !== id);
  // Without it, the ones after it are one place up: `to` is before the one passed going up, after it going down.
  next.splice(to, 0, section);
  return next;
};
