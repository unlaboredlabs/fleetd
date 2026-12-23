// The recommended setups as read, for what shows them (Setups.tsx) and what needs to know whether they show: the page
// they stand first on, and Settings' search, which loads none of that page.
import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useData, useToolQuery } from "../../src/data/react";
import { useNoMachine } from "./claudeParts";
import { useLive } from "./hub";
import { onWorksHere, ownConnect } from "./ownConnect";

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

/** How long the row's own word that it works is seen before the page moves. */
const SEEN_MS = 700;

/** Whether the person is at something the page mustn't move under: typing, a menu or dialog, another sign-in. */
const busy = (page: HTMLElement): boolean =>
  document.activeElement?.matches("input, textarea, select, [contenteditable]") === true ||
  document.querySelector(':is([role="dialog"][data-state="open"], [role="menu"], [role="listbox"]):not([inert] *)') !== null ||
  page.querySelector("[data-company] form, [data-plan-sign-in]") !== null;

/** Brings the page to its top in one glide, or at once where motion is reduced. */
function toTop(page: HTMLElement): void {
  const from = page.scrollTop;
  page.scrollTo({ top: 0 });
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const style = getComputedStyle(page);
  // Written in ms, and in seconds once built.
  const long = style.getPropertyValue("--dur-panel-in").trim();
  page.firstElementChild?.animate([{ transform: `translateY(${String(-from)}px)` }, { transform: "translateY(0px)" }], {
    duration: (parseFloat(long) || 0) * (long.endsWith("ms") ? 1 : 1000),
    easing: style.getPropertyValue("--ease-panel").trim() || "ease-out",
  });
}

/** Glides to the section left just over the page's rows, once the row of the provider that brought it has said it works. */
function reveal(page: RefObject<HTMLElement | null>, over: RefObject<number | undefined>): void {
  const left = over.current;
  if (left === undefined || ownConnect()?.works !== true) return;
  over.current = undefined;
  setTimeout(() => {
    const el = page.current;
    if (el !== null && el.scrollTop === left && !busy(el)) toTop(el);
  }, SEEN_MS);
}

/**
 * Keeps the page's rows where they are when the section over them comes or grows while the page is open (a provider
 * connected elsewhere, a slow answer). Scrolled down, the browser does it itself; at the very top it doesn't. A setup
 * that is on, and one read again after it couldn't be, grow in place: that is what the person looks at. A section that
 * comes because of the provider the person just connected here is brought into view once its row has said it works.
 */
export function useRowsStay(page: RefObject<HTMLElement | null>): void {
  const on = useSetups().data?.on !== undefined;
  const was = useRef<{ top: number; section: boolean; unread: boolean } | undefined>(undefined);
  /** Where the page was left with the person's own setup just over it. */
  const over = useRef<number | undefined>(undefined);
  useEffect(() => onWorksHere(() => reveal(page, over)), [page]);
  useLayoutEffect(() => {
    const el = page.current;
    const top = el?.querySelector<HTMLElement>("[data-part='ai']")?.offsetTop;
    const section = el?.querySelector<HTMLElement>("[data-part='ai.setup']");
    const before = was.current;
    was.current = top === undefined ? undefined : { top, section: section != null, unread: section?.dataset["unread"] !== undefined };
    if (el === null || top === undefined || before === undefined || el.scrollTop !== 0 || top <= before.top) return;
    if (before.section && (on || before.unread)) return;
    el.scrollTo({ top: top - before.top });
    if (before.section || ownConnect() === undefined) return;
    over.current = el.scrollTop;
    reveal(page, over);
  });
}
