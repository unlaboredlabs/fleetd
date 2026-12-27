// Match the hub's session_prompts.memory_view. Keep the public text safe for older readers as well as today's.
import type { PersonId } from "fleetd/contracts";
import { gitBlobSha } from "fleetd/hub/prompts/render";

export type MemoryView = { personId: PersonId; section: string; offset: number };
const hidden = "This older prompt may contain personal memory, so its text is hidden.";

/** {} marks a known shared prompt. A missing or unreadable view proves nothing about the text or its recap. */
function viewOf(raw: unknown, length: number): MemoryView | "shared" | undefined {
  if (typeof raw !== "string") return;
  try {
    const view = JSON.parse(raw);
    if (!view || typeof view !== "object" || Array.isArray(view)) return;
    if (!Object.keys(view).length) return "shared";
    const { personId, section, offset } = view;
    if (typeof personId === "string" && personId && typeof section === "string" && Number.isInteger(offset) && offset >= 0 && offset <= length) {
      return { personId, section, offset };
    }
  } catch {
    // As with a record of an older kind, hide the text rather than failing the read or the entire export.
  }
}

/** An owner export takes only the shared prompt and its own section. Never flatten the two for a future reader. */
export function promptForExport(row: Record<string, unknown>, person: PersonId): void {
  const view = viewOf(row.memory_view, (row.text as string).length);
  if (!view) {
    row.text = hidden;
    row.text_sha = gitBlobSha(hidden);
    row.memory_view = null;
  } else {
    row.memory_view = JSON.stringify(view !== "shared" && view.personId === person ? view : {});
  }
}

/** Reassemble only for the original person. A later change of membership or an admin grant is irrelevant. */
export function promptForViewer(row: { text: string; memory_view: string | null }, viewer?: PersonId): string {
  const view = viewOf(row.memory_view, row.text.length);
  if (!view) return hidden;
  if (view === "shared" || view.personId !== viewer) return row.text;
  return row.text.slice(0, view.offset) + view.section + row.text.slice(view.offset);
}
