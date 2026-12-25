// The app menu items that run palette commands. Their menu item ids are the command ids, and the renderer reports
// which are enabled now (app:menuState), so an item greys out where its command does nothing, as in the GPUI app.
export const MENU_COMMANDS = [
  "settings.open",
  "app.checkForUpdates",
  "go:projects.add",
  "composer.focus",
  "chat.find",
  "chat.findNext",
  "chat.findPrevious",
  "factory.open",
  "go:time",
  "palette.toggle",
  "shortcuts.show",
  "sidebar.toggle",
  "panel.toggle",
  "hub.previous",
  "hub.next",
  "project.previous",
  "project.next",
  "project.nextNeedsYou",
] as const;
export type MenuCommand = (typeof MENU_COMMANDS)[number];

/** Menu commands that are hidden, not greyed, while off: a screen this hub doesn't have (Factory before metrics). */
export const MENU_HIDDEN_WHEN_OFF: ReadonlySet<MenuCommand> = new Set<MenuCommand>(["factory.open"]);
