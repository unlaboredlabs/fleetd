// Asks the hub for reports, files and older messages matching Chats' search query once typing rests (Found.tsx draws
// the rows; kept separate so cold start doesn't pull in artifact and file-opening screens).
import { useEffect, useRef, useState } from "react";
import { FIND_MAX, FIND_REST_MS } from "../chatFind";
import { foundOf, type Found } from "../found";
import type { Session } from "../session";

/** The hub's answer for `query`; the last one stays while the next is on its way, so the rows don't blink. */
export const useFound = (session: Session, query: string, on: boolean): { readonly found: Found | undefined; readonly asking: boolean; readonly failed: boolean } => {
  const [got, setGot] = useState<{ readonly words: string; readonly found: Found | undefined; readonly failed: boolean }>();
  const asked = useRef(0);
  // One letter finds everything.
  const words = on && query.length > 1 ? query.slice(0, FIND_MAX) : "";
  useEffect(() => {
    const n = ++asked.current;
    if (words === "") return setGot(undefined);
    const rest = setTimeout(() => {
      void session.findEverywhere(words).then((r) => {
        if (asked.current !== n) return;
        setGot({ words, failed: !r.ok, found: r.ok ? foundOf(r.output, session.state.projects ?? {}, session.state.me) : undefined });
      });
    }, FIND_REST_MS);
    return () => clearTimeout(rest);
  }, [session, words]);
  if (words === "") return { found: undefined, asking: false, failed: false };
  return { found: got?.found, asking: got?.words !== words, failed: got?.words === words && got.failed };
};
