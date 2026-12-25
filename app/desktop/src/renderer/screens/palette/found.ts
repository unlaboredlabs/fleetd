// What the bots made and said, in the palette under its commands: the reports, files and messages that hold the words
// typed, asked of every workspace that can search them (`workspace_find`) on each key. The last answer stays while the
// next is on its way, so the list doesn't blink with each letter.
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { WorkspaceFindOutput } from "../../../shared/contracts";
import type { HubSetStore, HubView } from "../../src/data/hubs";
import { useHubSet } from "../../src/data/react";
import { selectProjects } from "../../src/data/selectors";
import { projectKey } from "../../src/data/store";
import { oneAtATime } from "../chat/find/oneAtATime";
import { whenOf, whoOf } from "../chat/pins/pins";
import { onHub, panelRoute, toHash, type ProjectKey, type Screen } from "../shell/routes";
import { followHubs } from "./projects";
import type { Command } from "./registry";

/** Rows of each kind: enough to see it, or to type a word more. */
const LIMIT = 5;

type Marks = readonly (readonly [number, number])[];

/** A row found by its words rather than ranked by its title's letters. */
export interface FoundRow extends Command {
  /** Where the words are in `title`. */
  readonly marks: Marks;
  /** The bot it is in and when, and who wrote a message. */
  readonly meta: string;
  /** The words' place in the text, when they aren't all in the title. */
  readonly line?: { readonly text: string; readonly marks: Marks } | undefined;
}

export interface Found {
  readonly rows: readonly FoundRow[];
  /** Asked, and no answer yet. */
  readonly asking: boolean;
  /** What the person should know about the answer: a search that failed, or one that doesn't cover everything yet. */
  readonly note?: string | undefined;
}

const canFind = (h: HubView) => h.layer.store.getState().features.includes("workspace_find");

export const foundRows = (hub: HubView, several: boolean, out: WorkspaceFindOutput, nowMs: number): FoundRow[] => {
  const state = hub.layer.store.getState();
  const titles = new Map((selectProjects(state) ?? []).map((p) => [projectKey(p), p.title]));
  const row = (kind: "reports" | "files" | "messages", id: string, ref: ProjectKey, to: Screen, rest: Pick<FoundRow, "title" | "marks" | "line">, at: string, who?: string): FoundRow => {
    const bot = titles.get(projectKey(ref)) ?? "";
    return {
      id: `found:${hub.id}/${kind}/${projectKey(ref)}/${id}`,
      group: kind,
      ...rest,
      meta: [who, bot, several ? hub.label : "", whenOf(at, nowMs)].filter((w) => w !== undefined && w !== "").join(" · "),
      run: () => {
        window.location.hash = toHash(onHub(to, several ? hub.id : undefined));
      },
    };
  };
  return [
    ...out.reports.map((r) => row("reports", r.name, r.projectRef, panelRoute(r.projectRef, { tab: "artifacts", artifact: r.name }), { title: r.title, marks: r.titleMarks, line: r.line }, r.at)),
    ...out.files.map(({ file, projectRef: ref, nameMarks, line }) =>
      row("files", file.attachmentId, ref, panelRoute(ref, { tab: "artifacts", artifact: null, file: file.attachmentId }), { title: file.name, marks: nameMarks, line }, file.at),
    ),
    ...out.messages.map(({ hit, projectRef: ref }) => {
      const bot = titles.get(projectKey(ref)) ?? "";
      const who = whoOf(hit, bot, state.me, new Map());
      return row("messages", hit.messageId, ref, { id: "project", project: ref, message: hit.messageId }, { title: hit.text, marks: hit.marks }, hit.createdAt, who === bot ? undefined : who);
    }),
  ];
};

const KINDS = ["reports", "files", "messages"] as const;

const search = async (hubs: readonly HubView[], words: string): Promise<Omit<Found, "asking">> => {
  const several = hubs.length > 1;
  const asked = hubs.filter(canFind);
  const answers = await Promise.all(asked.map(async (hub) => ({ hub, got: await hub.layer.call("workspace_find", { words, limit: LIMIT }) })));
  const rows = answers.flatMap(({ hub, got }) => (got.ok ? foundRows(hub, several, got.output, Date.now()) : []));
  const failed = answers.filter(({ got }) => !got.ok).map(({ hub }) => hub.label);
  const note =
    failed.length > 0
      ? `Couldn’t search messages, files and reports${several ? ` on ${failed.join(" and ")}` : ""}. Try again in a moment.`
      : answers.some(({ got }) => got.ok && got.output.indexing === true)
        ? "Older messages, files and reports are still being made searchable."
        : undefined;
  return { rows: KINDS.flatMap((kind) => rows.filter((r) => r.group === kind)), note };
};

const NONE: Found = { rows: [], asking: false };

/** Whether any workspace here can search what its bots made and said. */
export const useCanFind = (): boolean => {
  const hubs = useHubSet();
  return useSyncExternalStore(
    useCallback((onChange) => (hubs === undefined ? () => undefined : followHubs(hubs, onChange)), [hubs]),
    () => hubs?.getState().hubs.some(canFind) ?? false,
  );
};

export function useFound(query: string): Found {
  const hubs: HubSetStore | undefined = useHubSet();
  const words = query.trim();
  const [found, setFound] = useState<Omit<Found, "asking"> & { readonly words: string }>({ rows: [], words: "" });
  const asked = useRef("");
  const [inTurn] = useState(oneAtATime);
  // One letter finds everything.
  const active = useCanFind() && words.length > 1;
  useEffect(() => {
    if (!active || hubs === undefined) return;
    asked.current = words;
    void inTurn(async () => {
      if (asked.current !== words) return;
      const out = await search(hubs.getState().hubs, words);
      if (asked.current === words) setFound({ ...out, words });
    });
    return () => {
      asked.current = "";
    };
  }, [hubs, words, active, inTurn]);
  return useMemo(() => (active ? { ...found, asking: found.words !== words } : NONE), [active, found, words]);
}
