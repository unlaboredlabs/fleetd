// Menu bar (macOS) and tray (Linux) indicator while a bot is actively using this computer.
//
// Calm by design:
//  - When nothing runs, no icon or extra sign is shown (zero presence beyond whatever icon the app already has).
//  - While a bot runs a command or uses files here, shows a native status item / tray with the bot's name,
//    what it is running, and a one-click Stop item (works offline too).
//  - Never flashes or steals window focus.
//  - Clears immediately when the run ends, Stop is clicked, the switch turns off, or the child crashes/exits.
import type { Menu, MenuItemConstructorOptions, Tray } from "electron";
import type { HubId } from "../shared/hubs";
import { personalComputerMenuBarTitle } from "../shared/macPersonalScreen";
import { truncateCommand, type PersonalComputerActive, type PersonalComputerRun } from "../shared/personalComputer";

export interface TrayLike {
  setTitle(title: string): void;
  setToolTip(toolTip: string): void;
  setContextMenu(menu: Menu | null): void;
  destroy(): void;
}

export interface PersonalComputerTrayDeps {
  readonly platform: NodeJS.Platform;
  createTray(): TrayLike;
  buildMenu(template: MenuItemConstructorOptions[]): Menu;
  stop(hub: HubId, runId: string): unknown;
  openSettings(): void;
}

export interface PersonalComputerTrayState {
  readonly visible: boolean;
  readonly title: string;
  readonly tooltip: string;
  readonly labels: readonly string[];
}

/** A menu's label shows a lone `&` as nothing: it marks the next letter as a shortcut. */
const menuText = (text: string): string => text.replaceAll("&", "&&");

const runHeadline = (run: PersonalComputerRun): string =>
  run.inputMode === "pointer_keys"
    ? `${run.bot} is using your pointer and keyboard`
    : `${run.bot} is using this computer`;

/** Builds the native menu entries shown in the macOS menu bar or Linux system tray while a bot is active. */
export function buildTrayTemplate(
  runs: readonly PersonalComputerRun[],
  actions: { readonly stop: (hub: HubId, runId: string) => void; readonly openSettings: () => void },
): MenuItemConstructorOptions[] {
  const items: MenuItemConstructorOptions[] = [];
  for (const [i, run] of runs.entries()) {
    if (i > 0) items.push({ type: "separator" });
    items.push({ label: menuText(runHeadline(run)), enabled: false });
    items.push({ label: menuText(truncateCommand(run.command, 52)), enabled: false });
    items.push({
      label: runs.length > 1 ? menuText(`Stop ${run.bot}`) : "Stop",
      click: () => actions.stop(run.hub, run.runId),
    });
  }
  items.push({ type: "separator" });
  if (runs.length > 1) items.push({ label: "Stop all", click: () => runs.forEach((run) => actions.stop(run.hub, run.runId)) });
  items.push({ label: "Open fleetd", click: () => actions.openSettings() });
  return items;
}

export class PersonalComputerTray {
  readonly #deps: PersonalComputerTrayDeps;
  #tray: TrayLike | null = null;
  #menu: Menu | null = null;
  #state: PersonalComputerTrayState = { visible: false, title: "", tooltip: "", labels: [] };

  constructor(deps: PersonalComputerTrayDeps) {
    this.#deps = deps;
  }

  /** Inspectable snapshot of what the menu bar / tray currently shows (for tests and QA). */
  state(): PersonalComputerTrayState {
    return this.#state;
  }

  /** Current native menu built for the tray, or null when idle (used for QA inspection). */
  menu(): Menu | null {
    return this.#menu;
  }

  /** Updates the tray to match currently running commands; removes it immediately when idle. */
  update(active: PersonalComputerActive): void {
    const runs = active.runs;
    const primary = runs.find((run) => run.inputMode === "pointer_keys") ?? runs[0];
    if (primary === undefined) {
      this.#clear();
      return;
    }
    const baseTitle = personalComputerMenuBarTitle(primary.bot, primary.inputMode ?? "command");
    const title =
      this.#deps.platform === "darwin"
        ? runs.length > 1
          ? `${baseTitle} +${String(runs.length - 1)}`
          : baseTitle
        : "";
    const tooltip =
      runs.length > 1
        ? primary.inputMode === "pointer_keys"
          ? `${primary.bot} is using your pointer and keyboard (+${String(runs.length - 1)} more)`
          : `${primary.bot} and ${String(runs.length - 1)} more using this computer`
        : `${runHeadline(primary)} — ${truncateCommand(primary.command, 60)}`;
    const template = buildTrayTemplate(runs, {
      stop: (hub, runId) => void this.#deps.stop(hub, runId),
      openSettings: () => this.#deps.openSettings(),
    });
    const labels = template.flatMap((item) => (typeof item.label === "string" ? [item.label] : []));

    if (this.#tray === null) {
      this.#tray = this.#deps.createTray();
    }
    if (this.#deps.platform === "darwin") {
      this.#tray.setTitle(title);
    }
    this.#tray.setToolTip(tooltip);
    this.#menu = this.#deps.buildMenu(template);
    this.#tray.setContextMenu(this.#menu);
    this.#state = { visible: true, title, tooltip, labels };
  }

  #clear(): void {
    this.#menu = null;
    if (this.#tray !== null) {
      try {
        this.#tray.setContextMenu(null);
        this.#tray.destroy();
      } catch {
        // Tray may already be destroyed during shutdown.
      }
      this.#tray = null;
    }
    this.#state = { visible: false, title: "", tooltip: "", labels: [] };
  }

  dispose(): void {
    this.#clear();
  }
}

/** Adapter wrapping Electron's real Tray into TrayLike. */
export const asTrayLike = (tray: Tray): TrayLike => ({
  setTitle: (title) => tray.setTitle(title),
  setToolTip: (toolTip) => tray.setToolTip(toolTip),
  setContextMenu: (menu) => tray.setContextMenu(menu),
  destroy: () => tray.destroy(),
});
