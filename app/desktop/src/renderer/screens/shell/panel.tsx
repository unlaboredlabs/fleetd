// The panel beside a project's chat, as the frame holds it. Whether it shows is the window's (sidebarState: it hides
// itself in a narrow window, like the sidebar); what it shows is the route's when the route names a view (a PR link,
// Status's PRs, the palette), else the view you last had. Its width is yours (panelWidth.ts): drag its left edge, or
// focus that edge and use the arrow keys; a double-click resets it. The frame slides it in as its toggle opens it and
// out as it closes it (AppFrame), only by transform, so the chat beside it never lays out again mid-way; leaving the
// project's chat takes it away at once. Its contents load with its first opening, and once it has gone nothing in it
// reads from the hub. Its way in is the chat's pill at the top row's start (no panel icon), ⌥⌘B and the View menu.
import { createContext, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import { Boundary } from "../../src/Boundary";
import { useData } from "../../src/data/react";
import { projectKey } from "../../src/data/store";
import { onWeb } from "../../src/web";
import { Arriving, preloadable, usePhone, useShownYet } from "../../ui";
import { goBack, navigate } from "./navigation";
import { ResizeEdge } from "./ResizeEdge";
import { shownWidth, usePanelWidths, useWindowWidth, widthBounds, type PanelMode, type SavedWidths } from "./panelWidth";
import { backView, hasItem, listView, panelPresentation, panelRoute, projectSkills, type PanelView, type ProjectKey, type Screen } from "./routes";
import { usePanel } from "./sidebarState";
import s from "./shell.module.css";

const ProjectPanelInner = preloadable(() => import("../panel/ProjectPanel").then((m) => m.ProjectPanel));
const ProjectPanel = memo(ProjectPanelInner);
export const projectPanel = { preload: (): Promise<unknown> => ProjectPanelInner.preload() };

export const PANEL_LABEL = "Bot panel";

/**
 * On the web the panel's code is asked for once the chat has shown (its rows, or its error), or after this long, a
 * backstop only: on a slow link the chat takes many seconds, and the panel's code would otherwise share the link with
 * it. Its slot, at its width, is there from the start, so it fills in place. The desktop reads its files from disk and
 * loads it at once.
 */
export const PANEL_AFTER_CHAT_MAX_MS = 60_000;

export interface ProjectPanelState {
  /** The project on screen; the panel is only ever beside a project's chat. */
  readonly project: ProjectKey | null;
  readonly shown: boolean;
  /** Open by its toggle, whether or not a project's chat is on screen to show it beside: the frame slides it as this
   * changes, and only then. */
  readonly open: boolean;
  readonly view: PanelView;
  readonly toggle: () => void;
  /** Wide while what is in it needs the room (a page, a PR's changes), narrow on a simple bot's page, and its widths
   * (panelWidth.ts). */
  readonly mode: PanelMode;
  readonly onWide: (wide: boolean) => void;
  readonly widths: SavedWidths;
  readonly setWidth: (mode: PanelMode, width: number | null) => void;
}

/** The shell's panel, for the chat's pill, which opens and closes it. */
const PanelHandle = createContext<{ readonly shown: boolean; readonly toggle: () => void } | null>(null);
export const PanelHandleProvider = PanelHandle.Provider;
export const usePanelHandle = () => useContext(PanelHandle);

/** One step up from the panel's view, for a phone's Back: from an item its list, from a list the chat. */
export const panelUp = (project: ProjectKey, view: PanelView, simple?: boolean): Screen => {
  // Skills' list is the project's settings.
  if (view.tab === "skills") return projectSkills(project);
  const back = backView(view) ?? (panelPresentation(view, simple) === "saved" ? listView("agents") : null);
  return back === null ? { id: "project", project, message: null } : panelRoute(project, back);
};

/**
 * The panel's state for the screen on show. On a phone it is a place of its own, open while the route names it, so the
 * browser's Back closes it; elsewhere it is a side of the window, open as you left it.
 */
export function useProjectPanel(screen: Screen, phone = false): ProjectPanelState {
  const panel = usePanel();
  const project = screen.id === "project" ? screen.project : null;
  const routed = screen.id === "project" ? screen.panel : undefined;
  const shown = project !== null && (phone ? routed !== undefined : !panel.hidden);

  // A route that names a view opens the panel on it before paint, so a link never shows it closed first.
  const routedKey = routed === undefined ? null : JSON.stringify(routed);
  const routedTab = routed?.tab;
  const { show } = panel;
  useLayoutEffect(() => {
    if (routedTab !== undefined) show(routedTab);
  }, [routedKey, routedTab, show]);

  // Closing it (the toggle, Esc, a narrowing window) drops the view from the route, so the same link opens it again.
  const wasShown = useRef(shown);
  useEffect(() => {
    const closed = wasShown.current && !shown;
    wasShown.current = shown;
    if (closed && screen.id === "project" && screen.panel !== undefined) navigate({ id: "project", project: screen.project, message: screen.message }, { replace: true });
  }, [shown, screen]);

  // The same objects while nothing in them changed, so the frame drawing again for something else (a row's new line)
  // doesn't draw the panel again (PanelSlot and ProjectPanel are memoized).
  const simple = useData((store) => project !== null && store.projects[projectKey(project)]?.simpleMode);
  const view = useMemo(() => routed ?? listView(simple ? "agents" : panel.tab), [routed, simple, panel.tab]);
  const open = !panel.hidden;
  const toggle = useCallback(() => {
    if (!phone || project === null) panel.toggle();
    else if (shown) goBack({ id: "project", project, message: null });
    else navigate(panelRoute(project, view));
  }, [phone, project, shown, view, panel.toggle]); // eslint-disable-line react-hooks/exhaustive-deps
  // Here rather than in the panel: the frame folds the sidebar by them (Shell.tsx), and the panel loads later.
  const [wide, onWide] = useState(false);
  // A simple bot's page, and the two lists it opens, are narrow; what opens from them is as wide as any bot's.
  const presentation = panelPresentation(view, simple);
  const narrow = presentation === "simple" || (presentation === "saved" && !hasItem(view));
  const mode: PanelMode = wide ? "wide" : narrow ? "simple" : "normal";
  const [widths, setWidth] = usePanelWidths();
  return useMemo(() => ({ project, shown, open, view, toggle, mode, onWide, widths, setWidth }), [project, shown, open, view, toggle, mode, widths, setWidth]);
}

/**
 * The panel itself, while it shows, its max leaving room for the sidebar as wide as it is (`sidebarPx`, 0 without one).
 * Esc inside it goes back from an agent, a PR or the decisions to the list they opened from, then closes it and
 * returns focus to the chat's pill; menus and dialogs in it take their own Esc first.
 */
export const PanelSlot = memo(function PanelSlot({ panel, sidebarPx }: { panel: ProjectPanelState; sidebarPx: number }) {
  const { project, view, shown, mode, onWide, widths, setWidth } = panel;
  const aside = useRef<HTMLElement>(null);
  const windowWidth = useWindowWidth();
  const overlay = usePhone();
  useLayoutEffect(() => {
    if (overlay) aside.current?.focus();
  }, [overlay]);
  const bounds = widthBounds(mode, windowWidth, sidebarPx);
  const width = shownWidth(widths[mode], bounds);
  const chatFirst = onWeb();
  const after = useShownYet(PANEL_AFTER_CHAT_MAX_MS);
  const load = !chatFirst || after;

  if (!shown || project === null) return null;
  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    if (e.key !== "Escape" || e.defaultPrevented) return;
    if (document.querySelector('[role="dialog"], [role="menu"], [role="listbox"]') !== null) return;
    e.preventDefault();
    const back = backView(view);
    if (back !== null) {
      // Focus stays in the panel as the item leaves, so a second Esc closes it.
      e.currentTarget.focus();
      navigate(panelRoute(project, back));
      return;
    }
    panel.toggle();
    document.querySelector<HTMLElement>('[data-opens="panel"]')?.focus();
  };
  return (
    <aside
      ref={aside}
      id="project-panel"
      className={s.panel}
      aria-label={PANEL_LABEL}
      tabIndex={-1}
      data-mode={mode}
      style={{ "--panel-size": `${String(width)}px` } as CSSProperties}
      onKeyDown={onKeyDown}
    >
      <Boundary key="panel" part="the panel">
        <Arriving fallback={<div className={s.panelLoading} aria-busy="true" />}>
          {load ? <ProjectPanel project={project} view={view} onWide={onWide} /> : <div className={s.panelLoading} aria-busy="true" />}
        </Arriving>
      </Boundary>
      {/* After the panel: its tab row is a drag box, and Electron takes app-region boxes in document order, so an edge
          before it would drag the window from its top instead of resizing. */}
      {overlay ? null : <ResizeEdge
        edge="left"
        label="Resize the panel"
        controls="project-panel"
        target={aside}
        variable="--panel-size"
        width={width}
        min={bounds.min}
        max={bounds.max}
        onSet={(w) => setWidth(mode, w)}
      />}
    </aside>
  );
});
