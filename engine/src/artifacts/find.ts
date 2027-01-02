// `workspace_find` (the hub's hub/find/tools.ts): a person's search over every bot they may read at once, for the apps'
// search box: the messages, the reports by their newest version and the files by theirs that hold every word, each by
// its title or name and its words. Those holding the words in a row lead, and among equals those of the bot the person
// has open. Messages come from the chats' own index (../chat/find.ts), reports and files from
// theirs (./doc_find.ts). A bot on a machine the caller may not read, an archived one and one being deleted are in no
// answer: the bots are picked first, and searched inside.
import type { ChatFindHit, ChatMessage, ProjectRef, WorkspaceFindInput, WorkspaceFindOutput } from "fleetd/contracts";
import { parseWords, phraseOf, type Term } from "fleetd/hub/chat/find_rules";
import { allows, type Call, type Caller, together, type Tx } from "../area.ts";
import { findAcross, hitOf } from "../chat/find.ts";
import { hiddenHere } from "../hidden.ts";
import { shownTitles } from "../projects/store.ts";
import { botKey } from "../viewer.ts";
import { findDocs } from "./doc_find.ts";

/** How many of each the search shows when not told. */
const LIMIT = 6;

/**
 * The bots a search of the caller's covers: each one they may see, on a machine they may read, neither archived nor being deleted.
 * Only what the asker sees: only the found bots' archived ones are left out.
 */
async function botsOf(tx: Tx, caller: Caller): Promise<ProjectRef[]> {
  const [hidden, shown, archived] = await together(
    hiddenHere(tx),
    shownTitles(tx),
    tx<{ machine_id: string; project_id: string }[]>`select machine_id, project_id from project_settings where archived_ms is not null`,
  );
  const away = new Set(archived.map((r) => `${r.machine_id}/${r.project_id}`));
  return shown.filter((r) => !away.has(`${r.machineId}/${r.projectId}`) && !hidden.bots.has(botKey(r)) && allows(caller, "read", r.machineId)).map((r) => ({ machineId: r.machineId, projectId: r.projectId }));
}

/** A message's hit, its line where the words are in a row when they are. */
function lineOf(m: ChatMessage, terms: Term[]): ChatFindHit {
  const phrase = phraseOf(terms);
  const exact = phrase && hitOf(m, [phrase]);
  return exact && exact.marks.length > 0 ? exact : hitOf(m, terms);
}

export async function workspaceFind({ caller, ...run }: Pick<Call, "tx" | "team" | "caller">, input: WorkspaceFindInput & { near?: ProjectRef }): Promise<WorkspaceFindOutput> {
  const terms = parseWords(input.words);
  if (terms.length === 0) return { messages: [], reports: [], files: [] };
  const bots = await botsOf(run.tx, caller);
  if (bots.length === 0) return { messages: [], reports: [], files: [] };
  const limit = input.limit ?? LIMIT;
  const near = bots.find((b) => b.machineId === input.near?.machineId && b.projectId === input.near.projectId);
  const [chats, docs] = await together(findAcross(run, bots, near, terms, limit), findDocs(run.tx, run.team, bots, near, terms, limit));
  return {
    messages: chats.hits.map((h) => ({ projectRef: h.projectRef, hit: lineOf(h.message, terms) })),
    reports: docs.reports,
    files: docs.files,
    ...(chats.indexing || docs.indexing ? { indexing: true as const } : {}),
  };
}
