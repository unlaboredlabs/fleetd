// The workspace of an address that names a bot and no workspace of yours (an old link, a bookmark): the one that lists
// that bot, never the first in the list. It waits for lists still loading, and says so when none has the bot.
import { useCallback, useSyncExternalStore } from "react";
import type { HubId } from "../../../shared/hubs";
import type { HubView } from "../../src/data/hubs";
import { projectKey } from "../../src/data/store";
import type { HubSaid } from "./navigation";
import type { Screen } from "./routes";

/** Where a bot is: its workspace, `looking` while a list that may have it is still loading, `nowhere` once all are read. */
export type BotPlace = { readonly at: HubId } | "looking" | "nowhere";

/**
 * The bot `screen` opens, when its workspace is still to be found. A tab that knows its workspace looks only for a chat:
 * Settings and the Factory build addresses without one as you move in them, and stay on the workspace they are on.
 */
const soughtBot = (screen: Screen, said: HubSaid): string | null => {
  if (said === "address") return null;
  if (screen.id === "project" || screen.id === "session") return projectKey(screen.project);
  if (said === "tab") return null;
  if (screen.id === "screens") return screen.open === null ? null : projectKey(screen.open.project);
  if (screen.id === "factory") return screen.project === null ? null : projectKey(screen.project);
  return screen.id === "settings" && screen.for?.includes("/") === true ? screen.for : null;
};

const lists = (hub: HubView, bot: string): boolean => bot in hub.layer.store.getState().projects;

/** Whether a workspace's list isn't read yet, so it may still have the bot. */
const isUnread = (hub: HubView): boolean => !hub.layer.store.getState().fresh;

/** The id of the workspace that has `bot`, `at`'s first; null while one is unread, undefined when none has it. */
const find = (hubs: readonly HubView[], at: HubId, bot: string): HubId | null | undefined => {
  const here = hubs.find((h) => h.id === at && lists(h, bot)) ?? hubs.find((h) => lists(h, bot));
  return here?.id ?? (hubs.some(isUnread) ? null : undefined);
};

const follow = (hubs: readonly HubView[], onChange: () => void): (() => void) => {
  const stops = hubs.map((h) => h.layer.store.subscribe(onChange));
  return () => stops.forEach((stop) => stop());
};

/** The names of the workspaces still to answer, in words; "" when all have. */
export const useUnread = (hubs: readonly HubView[]): string =>
  useSyncExternalStore(
    useCallback((onChange: () => void) => follow(hubs, onChange), [hubs]),
    () => new Intl.ListFormat("en", { type: "conjunction" }).format(hubs.filter(isUnread).map((h) => h.label)),
  );

/** Where the bot `screen` opens is; null when there is nothing to look for (one workspace, or the address names it). */
export const useBotPlace = (hubs: readonly HubView[], screen: Screen, at: HubId, said: HubSaid): BotPlace | null => {
  const bot = hubs.length > 1 ? soughtBot(screen, said) : null;
  const subscribe = useCallback(
    (onChange: () => void) => follow(bot === null ? [] : hubs, onChange),
    [hubs, bot],
  );
  const found = useSyncExternalStore(subscribe, () => (bot === null ? null : find(hubs, at, bot)));
  if (bot === null) return null;
  return found === null ? "looking" : found === undefined ? "nowhere" : { at: found };
};
