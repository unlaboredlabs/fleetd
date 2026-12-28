import { ArrowLeft, ChevronLeft, Menu, Search, X } from "lucide-react";
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { Arriving, Button, cx, tabPlace, underModal, usePhone } from "../../ui";
import type { HubView } from "../../src/data/hubs";
import { useAnalytics } from "../../src/analytics";
import { HubScope, useHub, useToolQuery } from "../../src/data/react";
import { ALL_BOTS, HUB_PAGES } from "../../../shared/settingsPages";
import { botPageLabel } from "./sidebar";
import { sectionTab, useSections } from "./Frames";
import { useMoveShown } from "../admin/MoveToCloud";
import { useServesEndpoints } from "./endpoints/data";
import { useServesOptions } from "./tool-options/data";
import { useSetupsShown } from "./setupsRead";
import { guideBadge, guideScreen } from "../setup/reopen";
import { hasStart } from "../start/kept";
import { StartLeft } from "../start/startLeft";
import { useServes } from "../admin/role";
import { ProjectAvatar } from "../projects/ProjectAvatar";
import { navigate } from "../shell/navigation";
import { HeadSlot, useProjects } from "./parts";
import { isProjectTab, pageOf, projectFor, PROJECT_TABS, useSettingsRoute } from "./route";
import { openItem } from "./reveal";
import { useInboxServed } from "../inbox/on";
import { PAGE_LABEL, openOption, optionsFor, searchSettings, whereOf } from "./search";
import { preloadAllSettings, preloadSettingsTab, SettingsScreen } from "./SettingsScreen";
import { onWeb } from "../../src/web";
import n from "./sheet.module.css";

const noInput = {};

/**
 * The sheet over the app, on `hub` (absent, the hub in scope): the hub its route names, which may be another than the
 * app's under it. A switch of hub (a Hub page's Managing) keeps the sheet on screen, its head and the page's frame with
 * it: only its index and page start afresh, in the other hub's scope, a query keeping the client it was made with.
 */
export function SettingsSheet({ hub: on, onClose }: { hub?: HubView; onClose: () => void }) {
  const here = useHub();
  const hub = on ?? here;
  const sheet = useRef<HTMLDivElement>(null);
  const phone = usePhone();
  // A phone opens on the list of pages, as its own Settings does; a link goes to its page. With several workspaces the
  // address ends in the one it is on (`?at=`).
  const [showIndex, setShowIndex] = useState(() => phone && /^#\/settings(\/general)?(\?|$)/u.test(window.location.hash));
  const [head, setHead] = useState<HTMLDivElement | null>(null);
  // Esc closes the sheet, unless something in it took the key first (a menu, a dialog, a search with words in it).
  useEffect(() => {
    const on = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      const controls = document.querySelectorAll('[role="dialog"][data-state="open"], [role="menu"], [role="listbox"]');
      if ([...controls].some((control) => !control.closest("[inert]"))) return;
      if (showIndex) setShowIndex(false);
      else onClose();
    };
    window.addEventListener("keydown", on);
    return () => window.removeEventListener("keydown", on);
  }, [onClose, showIndex]);
  // A page's bar shows while it scrolls, and fades a moment after.
  useEffect(() => {
    const el = sheet.current;
    if (el === null) return;
    const timers = new Map<Element, ReturnType<typeof setTimeout>>();
    const on = (e: Event) => {
      if (!(e.target instanceof HTMLElement)) return;
      const target = e.target;
      target.setAttribute("data-scrolling", "");
      clearTimeout(timers.get(target));
      timers.set(
        target,
        setTimeout(() => target.removeAttribute("data-scrolling"), 900),
      );
    };
    el.addEventListener("scroll", on, true);
    return () => {
      el.removeEventListener("scroll", on, true);
      timers.forEach((t) => clearTimeout(t));
    };
  }, []);
  // A modal: the app under it (what comes before the scrim) is out of reach and blurred until the sheet closes.
  useEffect(() => underModal(sheet.current?.parentElement ?? null), []);
  // The web's tab says Settings over the screen under it (ui/lib/tabTitle).
  useEffect(() => tabPlace("Settings"), []);
  // Focus goes into the sheet, on the sheet itself, so the first Tab reaches the search and nothing shows a ring.
  useEffect(() => {
    sheet.current?.focus({ preventScroll: true });
    // On desktop, warm every Settings tab chunk as soon as the sheet opens (in case it opened before idle preload ran).
    if (!onWeb()) void preloadAllSettings();
  }, []);
  return (
    <div
      className={n.scrim}
      data-sheet="settings"
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <div
        ref={sheet}
        className={n.sheet}
        data-index-open={showIndex || undefined}
        role="dialog"
        aria-modal="true"
        aria-label="Settings"
        tabIndex={-1}
      >
        <Button className={n.menu} variant="ghost" iconOnly aria-label="Settings pages" title="Settings pages" aria-expanded={showIndex} onClick={() => setShowIndex(!showIndex)}>
          {phone ? <ChevronLeft aria-hidden /> : <Menu aria-hidden />}
        </Button>
        <div className={n.navigation} onClick={(event) => {
          if (event.target instanceof Element && event.target.closest("button")) setShowIndex(false);
        }}>
          <HubScope key={hub.id} hub={hub}>
            <Index />
          </HubScope>
        </div>
        <div className={n.page}>
          <div className={n.head}>
            <div ref={setHead} className={n.headSlot} />
            <Button
              variant="ghost"
              iconOnly
              aria-label="Close settings"
              title="Close (Esc)"
              className={n.close}
              onClick={onClose}
            >
              <X aria-hidden />
            </Button>
          </div>
          <HubScope key={hub.id} hub={hub}>
            <HeadSlot.Provider value={head}>
              <SettingsScreen />
            </HeadSlot.Provider>
          </HubScope>
        </div>
      </div>
    </div>
  );
}

type Entry = {
  key: string;
  label: string;
  current: boolean;
  badge?: string | undefined;
  go: () => void;
};

/**
 * The Setup guide row while required steps are left: the first run's guide, opened again.
 * On a self-hosted workspace its required steps (setup_list); on a fleetd cloud team with Get started (hasStart), Get
 * started's steps (`startLeft`). It says how many are left (guideBadge). Done, the row goes; Settings search still
 * opens the guide.
 */
function useGuideEntry(administers: boolean, startLeft: number | null): Entry | null {
  const hub = useHub();
  const served = useServes("setup_list") && hub.cloud !== true;
  const setup = useToolQuery("setup_list", noInput, { enabled: served && administers });
  if (!administers) return null;
  if (!served && !hasStart(hub)) return null;
  const left = served ? (setup.data?.requiredLeft ?? null) : startLeft;
  if (left === null || left <= 0) return null;
  return {
    key: "hub.setup",
    label: HUB_PAGES.setup,
    current: false,
    badge: guideBadge(left),
    go: () => navigate(guideScreen(hub)),
  };
}

function BotIndex({ project }: { project: string }) {
  const projects = useProjects();
  const summary = projects?.find((item) => `${item.machineId}/${item.projectId}` === project);
  const { tab } = useSettingsRoute();
  const current = tab === "prompts" ? "bot-memory" : tab === "project-vault" ? "projects" : pageOf(tab);
  const title = summary?.title ?? "Bot";
  return (
    <nav className={n.index} aria-label="Settings" onKeyDown={walkIndex}>
      <button className={n.returnLink} onClick={() => navigate({ id: "settings", tab: "projects" })}>
        <ArrowLeft size={15} aria-hidden />
        {ALL_BOTS}
      </button>
      <div className={n.botTitle}>
        {summary && <ProjectAvatar project={summary} size={36} />}
        <span className={n.itemLabel} title={title}>{title}</span>
      </div>
      <div className={n.group} role="group" aria-label={title}>
        {PROJECT_TABS.map((key) => (
          <Item key={key} entry={{
            key,
            label: botPageLabel(key),
            current: current === key,
            go: () => navigate({ id: "settings", tab: key, for: project }),
          }} />
        ))}
      </div>
    </nav>
  );
}

function Item({ entry }: { entry: Entry }) {
  const ref = useRef<HTMLButtonElement>(null);
  const active = entry.current;
  useEffect(() => {
    if (active) ref.current?.scrollIntoView({ block: "nearest" });
  }, [active]);
  const warm = () => {
    void preloadSettingsTab(entry.key);
  };
  return (
    <button
      type="button"
      ref={ref}
      className={n.item}
      aria-current={entry.current ? "page" : undefined}
      onClick={() => {
        // The page you're on: its address stays, so an item open on it closes here, back to its list.
        if (entry.current) openItem.close?.();
        entry.go();
      }}
      onPointerEnter={warm}
      onFocus={warm}
    >
      <span className={n.itemLabel}>{entry.label}</span>
      {entry.badge === undefined ? null : (
        <span className={n.badge}>{entry.badge}</span>
      )}
    </button>
  );
}

/**
 * The sheet's index. On a fleetd cloud team, with Get started's steps left (its own chunk, as the You menu reads it):
 * until it comes, none.
 */
function Index() {
  const route = useSettingsRoute();
  const projects = useProjects();
  const cloud = useHub().cloud === true;
  const list = route.tab === "projects" && route.for === null;
  const project = isProjectTab(route.tab) && !list ? projectFor(route, projects) : null;
  if (project !== null) return <BotIndex project={project} />;
  if (!cloud) return <IndexOf startLeft={null} />;
  return (
    <Arriving fallback={<IndexOf startLeft={null} />}>
      <StartLeft>{(left) => <IndexOf startLeft={left} />}</StartLeft>
    </Arriving>
  );
}

function IndexOf({ startLeft }: { startLeft: number | null }) {
  const { sections, administers, vault, billing } = useSections();
  const hub = useHub();
  const { id, cloud } = hub;
  const { available: analytics } = useAnalytics(hub);
  const { tab } = useSettingsRoute();
  const active = sectionTab(tab, billing);
  const guide = useGuideEntry(administers, startLeft);
  const moves = useMoveShown(administers) !== undefined;
  const setups = useSetupsShown();
  const endpoints = useServesEndpoints();
  const options = useServesOptions();
  const inbox = useInboxServed();
  const [query, setQuery] = useState("");
  const searching = query.trim() !== "";
  const results = searchSettings(query, optionsFor(administers, vault, billing, cloud === true, moves, setups, endpoints, analytics, !onWeb(), options, inbox));
  return (
    <nav className={n.index} aria-label="Settings" onKeyDown={walkIndex}>
      <div className={n.indexHead}>
        <span className={n.indexTitle}>Settings</span>
      </div>
      <SearchField query={query} setQuery={setQuery} />
      {searching ? (
        <div className={n.group} role="list" aria-label="Results">
          {results.length === 0 ? (
            <p className={n.none}>No setting is called that.</p>
          ) : (
            results.map((o) => (
              <button
                key={o.key}
                type="button"
                data-result
                className={cx(n.item, n.result)}
                onClick={() => {
                  openOption(o);
                  setQuery("");
                }}
              >
                <span className={n.itemLabel}>{o.label}</span>
                {whereOf(o) === null ? null : <span className={n.where}>{whereOf(o)}</span>}
              </button>
            ))
          )}
        </div>
      ) : (
        <>
          {sections.map(({ title, pages }) => (
            <div className={n.group} key={title} role="group" aria-label={title}>
              <span className={n.groupTitle}>{title}</span>
              {pages.map((key) => (
                <Item key={key} entry={{
                  key,
                  label: PAGE_LABEL[key],
                  current: active === key || (key === "projects" && tab === "hub.prompts" && administers),
                  go: () => navigate({ id: "settings", tab: key, at: id }),
                }} />
              ))}
            </div>
          ))}
          {guide && <Item entry={guide} />}
        </>
      )}
    </nav>
  );
}

/**
 * ↑ and ↓ walk the index's rows (or a search's results), Home and End go to its ends, as macOS System Settings'
 * sidebar does; ↑ from the first row goes back to the search. Tab still reaches each row, and Return opens one.
 */
function walkIndex(e: KeyboardEvent<HTMLElement>) {
  const from = e.target;
  if (!(from instanceof HTMLButtonElement) || !["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
  const rows = [...e.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
  const at = rows.indexOf(from);
  if (at === -1) return;
  e.preventDefault();
  const search = e.currentTarget.querySelector<HTMLElement>("input[type='search']");
  const to = { ArrowDown: rows[at + 1], ArrowUp: rows[at - 1] ?? search, Home: rows[0], End: rows.at(-1) }[e.key];
  to?.focus();
}

function SearchField({
  query,
  setQuery,
}: {
  query: string;
  setQuery: (q: string) => void;
}) {
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") {
      e.currentTarget.closest("nav")?.querySelector<HTMLButtonElement>("[data-result]")?.click();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      // To the first result, or with nothing typed, the index's first row.
      const nav = e.currentTarget.closest("nav");
      (nav?.querySelector<HTMLElement>("[data-result]") ?? nav?.querySelector<HTMLElement>("button:not(:disabled)"))?.focus();
    } else if (e.key === "Escape" && query !== "") {
      e.preventDefault();
      setQuery("");
    }
  };
  return (
    <label className={n.search}>
      <Search aria-hidden className={n.searchGlyph} />
      <input
        type="search"
        aria-label="Search settings"
        placeholder="Search settings"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={onKey}
      />
    </label>
  );
}
