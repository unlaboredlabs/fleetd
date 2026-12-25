import { app, BrowserWindow, Menu, shell, type MenuItemConstructorOptions } from "electron";
import type { MenuCommand } from "../shared/menu";
import { RELEASE_BUILD } from "./build";
import type { Opener } from "./opener";
import { stepTextSize } from "./textSize";
import { accelerator, isShortcutId } from "../shared/shortcuts";
import { aboutVersions } from "../shared/updates";

const REPO_URL = "https://github.com/unlaboredlabs/fleetd";
const DOCS_URL = "https://fleetd.sh/docs";

/**
 * A menu item that runs a palette command. Its key is shared/shortcuts.ts's: the renderer's keymap runs it, so a
 * click here only covers the mouse. Linux doesn't register the accelerator at all (it would fire twice there);
 * macOS needs it registered to show it, and hands a key the page didn't take to the menu, which ignores it.
 */
const item = (opener: Opener, id: MenuCommand, label: string): MenuItemConstructorOptions => ({
  // The id is the command id, so the renderer's enabled list (menuState.ts) finds the item.
  id,
  label,
  ...(isShortcutId(id) ? { accelerator: accelerator(id), registerAccelerator: process.platform === "darwin" } : {}),
  // With the window closed (macOS), a click opens it and runs the command once the page is up.
  click: (_item, window, event) => {
    // The page took the key, or let it go. With no window there was none to.
    if (event.triggeredByAccelerator && window !== undefined) return;
    opener.command(id);
  },
});

/**
 * The full app menu; on a Mac, its app menu also opens Set up this Mac for agents. Edit uses Chromium's own roles, so Undo/Cut/Copy/Paste/Select All act on whichever text field
 * has focus, and macOS adds its dictation and emoji items to it.
 */
export const installMenu = (
  opener: Opener,
  help: { readonly revealLogs: () => void; readonly copyDiagnostics: () => void; readonly reportProblem: () => void; readonly licences: () => void },
  /** On a Mac: opens Set up this Mac for agents (main/macSetup.ts). */
  macSetup?: () => void,
): void => {
  const mac = process.platform === "darwin";
  app.setAboutPanelOptions(aboutVersions(app.getVersion(), mac));
  const separator = { type: "separator" } as const;
  // The page's own updates status answers it (screens/updates), so a click never stacks a dialog.
  const zoom = (label: string, accelerator: string, step: -1 | 0 | 1): MenuItemConstructorOptions => ({
    label,
    accelerator,
    click: () => stepTextSize(BrowserWindow.getAllWindows(), step, mac),
  });
  const updates = item(opener, "app.checkForUpdates", "Check for Updates…");
  const template: Array<MenuItemConstructorOptions> = [
    ...(mac
      ? [
          {
            label: app.name,
            submenu: [
              { role: "about" },
              updates,
              separator,
              item(opener, "settings.open", "Settings…"),
              ...(macSetup === undefined ? [] : [{ label: "Set Up This Mac for Agents…", click: macSetup }]),
              separator,
              { role: "services" },
              separator,
              { role: "hide" },
              { role: "hideOthers" },
              { role: "unhide" },
              separator,
              { role: "quit" },
            ],
          } satisfies MenuItemConstructorOptions,
        ]
      : []),
    {
      label: "File",
      submenu: [
        item(opener, "go:projects.add", "New Bot…"),
        item(opener, "composer.focus", "Focus Composer"),
        separator,
        ...(mac ? [{ role: "close" } as const] : [item(opener, "settings.open", "Settings…"), separator, { role: "quit" } as const]),
      ],
    },
    {
      label: "Edit",
      submenu: [
        { role: "undo" },
        { role: "redo" },
        separator,
        { role: "cut" },
        { role: "copy" },
        { role: "paste" },
        ...(mac ? [{ role: "pasteAndMatchStyle" } as const] : []),
        { role: "delete" },
        { role: "selectAll" },
        separator,
        item(opener, "chat.find", "Find in Chat"),
        item(opener, "chat.findNext", "Find Next"),
        item(opener, "chat.findPrevious", "Find Previous"),
      ],
    },
    {
      label: "View",
      submenu: [
        item(opener, "factory.open", "Factory"),
        item(opener, "go:time", "Agent Time"),
        separator,
        item(opener, "palette.toggle", "Command Palette"),
        item(opener, "shortcuts.show", "Keyboard Shortcuts"),
        item(opener, "sidebar.toggle", "Toggle Sidebar"),
        item(opener, "panel.toggle", "Toggle Panel"),
        separator,
        item(opener, "hub.previous", "Previous Workspace"),
        item(opener, "hub.next", "Next Workspace"),
        separator,
        zoom("Actual Size", "CmdOrCtrl+0", 0),
        zoom("Zoom In", "CmdOrCtrl+Plus", 1),
        // ⌘+ without its Shift, as every Mac app takes it.
        { ...zoom("Zoom In", "CmdOrCtrl+=", 1), visible: false },
        zoom("Zoom Out", "CmdOrCtrl+-", -1),
        separator,
        { role: "togglefullscreen" },
        // Reload and devtools only in dev and test builds: a reload drops the live view's state for nothing, and
        // devtools reach window.fleetd. Keyed on the build, not app.isPackaged (the executable's name).
        ...(RELEASE_BUILD ? [] : [separator, { role: "reload" } as const, { role: "toggleDevTools" } as const]),
      ],
    },
    {
      label: "Bot",
      submenu: [
        item(opener, "project.previous", "Previous Bot"),
        item(opener, "project.next", "Next Bot"),
        item(opener, "project.nextNeedsYou", "Next Bot That Needs You"),
      ],
    },
    { role: "windowMenu" },
    {
      role: "help",
      submenu: [
        { label: "fleetd on GitHub", click: () => void shell.openExternal(REPO_URL) },
        { label: "Docs", click: () => void shell.openExternal(DOCS_URL) },
        separator,
        // A mail to support with the diagnostics filled in (shared/support.ts).
        { label: "Report a Problem…", click: help.reportProblem },
        // For a bug report: the app log (main/applog.ts) and the version, OS, connection and recent log lines.
        { label: "Reveal Logs", click: help.revealLogs },
        { label: "Copy Diagnostics", click: help.copyDiagnostics },
        separator,
        // The open-source notices shipped in Resources/licenses (electron-builder.yml).
        { label: "Open Source Licences", click: help.licences },
        ...(mac ? [] : [separator, updates, { role: "about" } as const]),
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
};
