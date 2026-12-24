// Reading a pull request ahead of its opening, as a chat is (chat/prefetch.ts): GitHub takes most of a second to answer,
// so it is asked as the row is rested on or pressed, and its changes as it opens (PrDetail), beside it: a workspace
// reads both from GitHub at once, and an older one answers the changes after the pull request, in one read of it. Resting
// asks for the changes only when they are what opens, so a pull request nobody opens costs GitHub one read. One read
// each: what was read is kept, and opening it reads nothing again until an event says it changed.
import { useEffect, useMemo, useRef } from "react";
import type { PrFilesOutput } from "../../../shared/contracts";
import type { DataLayer } from "../../src/data/queries";
import { useDataLayer } from "../../src/data/react";
import { PREFETCH_REST_MS, type PrefetchHandlers } from "../chat/prefetch";
import { DIFF_PAGE } from "./diffModel";

interface Pr {
  readonly repo: string;
  readonly number: number;
}

/** The input a page of a PR's files after `page` is asked with (DiffPane's pages). */
export const nextFiles = (page: PrFilesOutput) => (page.nextOffset === undefined ? undefined : { offset: page.nextOffset });

/** One page of one file's diff, as DiffPane asks for it: the same input is the same read. */
export const diffInput = ({ repo, number }: Pr, path: string, offset: number) => ({ repo, number, path, offset, limit: DIFF_PAGE });

const live = (layer: DataLayer): boolean => {
  const s = layer.store.getState();
  return s.fresh && s.hub.phase === "live";
};

/** Reads what Changes opens on: the first page of files and the first file's first lines. */
export async function readChangesAhead(layer: DataLayer, { repo, number }: Pr): Promise<void> {
  if (!live(layer)) return;
  const { queryKey } = layer.toolQuery("pr_files", { repo, number });
  try {
    const read = await layer.queryClient.infiniteQuery({
      queryKey,
      // As useToolPages reads them: pages kept from before are all read again, each at its own offset.
      queryFn: ({ pageParam }) => layer.toolQuery("pr_files", { repo, number, ...pageParam }).queryFn(),
      initialPageParam: {},
      getNextPageParam: nextFiles,
    });
    const first = read.pages[0]?.files.find((f) => (f.diffLines ?? 0) > 0);
    if (first !== undefined) await layer.queryClient.query(layer.toolQuery("pr_diff", diffInput({ repo, number }, first.path, 0)));
  } catch {
    // Changes asks again as it opens, and says why it can't.
  }
}

/** Reads a PR's page, and its changes too when that is what it opens on. */
export function readPrAhead(layer: DataLayer, { repo, number }: Pr, changes: boolean): void {
  if (!live(layer)) return;
  layer.queryClient.query(layer.toolQuery("pr_get", { repo, number })).catch(() => undefined);
  if (changes) void readChangesAhead(layer, { repo, number });
}

/** The handlers that read a PR ahead of its opening, for its row. */
export function usePrAhead({ repo, number }: Pr, changes: boolean): PrefetchHandlers {
  const layer = useDataLayer();
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  return useMemo(() => {
    const cancel = () => {
      clearTimeout(timer.current);
      timer.current = undefined;
    };
    const now = () => {
      cancel();
      readPrAhead(layer, { repo, number }, changes);
    };
    return {
      onPointerEnter: () => {
        cancel();
        timer.current = setTimeout(now, PREFETCH_REST_MS);
      },
      onPointerLeave: cancel,
      onPointerDown: now,
    };
  }, [layer, repo, number, changes]);
}
