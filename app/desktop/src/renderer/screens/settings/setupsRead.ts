// The recommended setups as read, for what shows them (Setups.tsx) and what needs to know whether they show: the page
// they stand first on, and Settings' search, which loads none of that page.
import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useData, useToolQuery } from "../../src/data/react";
import { useNoMachine } from "./claudeParts";
import { useLive } from "./hub";

const noInput = {};

/** The setups as the workspace reads them; one that doesn't serve them (`ai_setups`) is never asked. */
export const useSetups = () => {
  const served = useData((s) => s.features.includes("ai_setups"));
  return useToolQuery("ai_setups_get", noInput, { enabled: useLive() && served });
};

/** Whether the section shows, for Settings' search. Asked as Settings opens, so the page mostly has it at once. */
export const useSetupsShown = (): boolean => {
  const view = useSetups().data;
  return view !== undefined && (view.on !== undefined || view.setups.length > 0);
};

/** Whether a setup could be on here, for when that can't be read: a provider one runs on is connected. Undefined until known. */
export function useCouldBeOn(): boolean | undefined {
  const live = useLive();
  const noMachine = useNoMachine();
  const models = useToolQuery("ai_models_get", noInput, { enabled: live });
  const keyed = useToolQuery("claude_accounts_get", noInput, { enabled: live });
  if (models.isLoading || keyed.isLoading) return undefined;
  const connected = (company: string) => models.data?.companies.some((c) => c.company === company && c.connected) === true;
  // A workspace where no machine has said anything yet counts Claude as connected.
  return connected("openai") || (connected("claude") && (!noMachine || keyed.data?.hubApi !== undefined || keyed.data?.me?.subscription !== undefined));
}

/** How long the page waits for its first section, at most. */
const WAIT_MS = 3000;

/**
 * Whether the page still waits for its first section: until then it shows none of its rows, so none moves as the
 * section comes over them.
 */
export function useSetupsWait(): boolean {
  const { isLoading, data, error } = useSetups();
  const unknown = useCouldBeOn() === undefined && data === undefined && error !== null;
  const [late, setLate] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setLate(true), WAIT_MS);
    return () => clearTimeout(timer);
  }, []);
  return (isLoading || unknown) && !late;
}

/**
 * Keeps the page's rows where they are when the section over them comes or grows while the page is open (a provider
 * connected, a slow answer). Scrolled down, the browser does it itself; at the very top it doesn't. A setup that is on,
 * and one read again after it couldn't be, grow in place: that is what the person looks at.
 */
export function useRowsStay(page: RefObject<HTMLElement | null>): void {
  const on = useSetups().data?.on !== undefined;
  const was = useRef<{ top: number; section: boolean; unread: boolean } | undefined>(undefined);
  useLayoutEffect(() => {
    const el = page.current;
    const top = el?.querySelector<HTMLElement>("[data-part='ai']")?.offsetTop;
    const section = el?.querySelector<HTMLElement>("[data-part='ai.setup']");
    const before = was.current;
    was.current = top === undefined ? undefined : { top, section: section != null, unread: section?.dataset["unread"] !== undefined };
    if (el === null || top === undefined || before === undefined || el.scrollTop !== 0 || top <= before.top) return;
    if (before.section && (on || before.unread)) return;
    el.scrollTo({ top: top - before.top });
  });
}
