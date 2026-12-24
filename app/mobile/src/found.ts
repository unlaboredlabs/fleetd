// What the hub finds for the chats list's search (workspace_find): the reports, files and messages of every bot the
// person may read that hold the words, back to the start. The phone's own search (search.ts) answers first, from what it
// holds; this adds to it a moment later. Pure, so it is unit-tested.
import { whoOf } from "./chatFind";
import type { ArtifactFormat, ChatFile, HubState, ProjectSummary, WorkspaceFindOutput } from "./desktop";
import { MAX_HITS, type Marks, type MessageHit } from "./search";
import { keyOf, type Key } from "./store";

/** Of each kind asked for: workspace_find's most. */
export const FOUND_LIMIT = 20;
/** Reports, and files, shown over the messages; a word more finds the rest. */
const SHOWN = 5;

/** The hub searches every bot at once. */
export const findShown = (hub: HubState): boolean => hub.phase === "live" && hub.features?.includes("workspace_find") === true;

export type FoundItem = {
  readonly key: Key;
  readonly title: string;
  /** Where the words are in `title`. */
  readonly marks: Marks;
  /** The words' place in its text, when they aren't all in its title. */
  readonly line?: { readonly text: string; readonly marks: Marks } | undefined;
  readonly at: string;
} & ({ readonly t: "report"; readonly name: string; readonly format: ArtifactFormat } | { readonly t: "file"; readonly file: ChatFile });

export interface Found {
  readonly reports: readonly FoundItem[];
  readonly files: readonly FoundItem[];
  readonly messages: readonly MessageHit[];
  /** The hub is still reading older ones in. */
  readonly indexing: boolean;
}

export const foundOf = (out: WorkspaceFindOutput, projects: Readonly<Record<Key, ProjectSummary>>, me: string | undefined): Found => {
  const known = (key: Key) => projects[key] !== undefined;
  return {
    reports: out.reports
      .map((r): FoundItem => ({ t: "report", key: keyOf(r.projectRef), name: r.name, format: r.format, title: r.title, marks: r.titleMarks, line: r.line, at: r.at }))
      .filter((r) => known(r.key))
      .slice(0, SHOWN),
    files: out.files
      .map((f): FoundItem => ({ t: "file", key: keyOf(f.projectRef), file: f.file, title: f.file.name, marks: f.nameMarks, line: f.line, at: f.file.at }))
      .filter((f) => known(f.key))
      .slice(0, SHOWN),
    messages: out.messages.flatMap(({ hit, projectRef }): MessageHit[] => {
      const key = keyOf(projectRef);
      const bot = projects[key]?.title;
      if (bot === undefined) return [];
      const who = whoOf(hit, me, bot);
      return [{ key, messageId: hit.messageId, seq: hit.seq, at: hit.createdAt, author: hit.author, snippet: hit.text, marks: hit.marks, ...(who === bot ? {} : { who }) }];
    }),
    indexing: out.indexing === true,
  };
};

/** The hub's hits and the phone's own together, each message once (as the hub found it), newest first. */
export const allHits = (hub: readonly MessageHit[], held: readonly MessageHit[]): readonly MessageHit[] => {
  if (hub.length === 0) return held;
  const has = new Set(hub.map((h) => h.messageId));
  return [...hub, ...held.filter((h) => !has.has(h.messageId))].sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0)).slice(0, MAX_HITS);
};
