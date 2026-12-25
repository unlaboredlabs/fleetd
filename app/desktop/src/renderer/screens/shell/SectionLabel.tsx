// What the sidebar draws of your sections (sections.ts): a section's quiet label over its chats, Bots over the chats in
// none the same, which a click folds to the label alone (W798): its name and a quiet chevron beside it, pointing down
// while open and to the side folded, then how many chats it holds a step quieter, and a dot while one of them waits on
// you or has a new message, the rows' own dot. A row's Move to section is in its menu (BotMenu.tsx); the small dialog that
// names a new section or renames one is SectionName.tsx. Both are loaded on use.
import { ChevronDown } from "lucide-react";
import type { ComponentProps } from "react";
import type { ChatSection, ProjectRef } from "../../../shared/contracts";
import { Truncate } from "../../ui";
import { foldedWords, type SectionLine } from "./sections";
import s from "./sidebar.module.css";

interface LabelProps extends Omit<ComponentProps<"button">, "children"> {
  readonly line: Extract<SectionLine<unknown>, { t: "section" }>;
  /** A chat dragged over the section would join it if let go. */
  readonly taking: boolean;
}

/** A section's label, a button that folds it. The menu's trigger props go on it. */
export function SectionLabel({ line, taking, ...rest }: LabelProps) {
  const { section, folded, count, dot } = line;
  return (
    <button
      type="button"
      className={s.sectionHead}
      aria-expanded={!folded}
      aria-description={folded ? foldedWords(count, dot) : undefined}
      data-section-label={section.id}
      data-taking={taking || undefined}
      {...rest}
    >
      <Truncate size="sm" tone="inherit" expand="none" className={s.sectionName}>
        {section.name}
      </Truncate>
      <ChevronDown className={s.sectionHint} data-folded={folded || undefined} aria-hidden />
      {folded ? (
        <span className={s.sectionCount} aria-hidden>
          {count}
        </span>
      ) : null}
      {folded && dot !== undefined ? <span className={s.dot} data-section-dot="" data-want={dot === "you" ? "you" : undefined} aria-hidden /> : null}
    </button>
  );
}

/** What the name dialog is for: a new section with `chat` as its first, or another name for `section`. */
export type Naming = { readonly t: "new"; readonly chat: ProjectRef; readonly title: string } | { readonly t: "rename"; readonly section: ChatSection };
