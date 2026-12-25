// The sidebar's foot (W530, W714, W1105): your picture, and beside it Connections, the one place opened from here in one
// click (ConnectionsButton). Your picture opens your menu: who you are, this app's own update when there is one, the
// other places (Screens, the Factory), Open on your phone (PhoneDialog.tsx: a QR code the phone app signs in with), then
// Settings, Appearance, the Sidebar's own view options (they were the hub row's ⋯), Keyboard shortcuts and Help; on the
// web, Sign out. Your name is in its tooltip and at the menu's head
// (W870: a name beside it crowded the foot and was cut short anyway); this app's update to take, going on or not taken
// is a small mark on your picture, its words in the tooltip after your name and its row in the menu (AppItem), and so is
// a screen that needs you, in the warning's colour. Hubs, and what is off with them, a hub's update among it, are the hub
// row's (Sidebar.tsx HubSwitcher), which useHubsMark and useHubUpdate mark.
import { Blocks } from "lucide-react";
import { memo, useState } from "react";
import { useData, useHub, useHubs, useToolQuery } from "../../src/data/react";
import { Arriving, Avatar, Menu, MenuContent, MenuTrigger, preloadable, preloadOnReach, preloadWhenIdle, Tooltip, useShownYet } from "../../ui";
import { ConnectionsSheet } from "../connections/sheet";
import { openConnections, useConnectionsOpen } from "../connections/state";
import { onWeb } from "../../src/web";
import { useHubRole } from "../admin/role";
import { useAppLine } from "./sidebarPlatform";
import { useWorkMark } from "./workMark";
import { useHubState } from "./hubFeed";
import { useHubRows } from "./hubRows";
import type { Screen } from "./routes";
import s from "./sidebar.module.css";
import { linkMark, type HubMark } from "./youMenu";

const NO_INPUT = {} as const;

/** Your menu's rows and Open on your phone's dialog, loaded on use: on the web once the app is idle, on the desktop at once. */
const YouRows = preloadable(() => import("./YouRows").then((m) => m.YouRows));
const PhoneDialog = preloadable(() => import("./PhoneDialog").then((m) => m.PhoneDialog));
if (onWeb()) preloadWhenIdle(YouRows, PhoneDialog);
else for (const part of [YouRows, PhoneDialog]) part.preload().catch(() => undefined);

/** Your picture's data: URL, undefined while you have none or it loads. */
const usePersonPicture = (personId: string | undefined, avatar: string | undefined): string | undefined => {
  const got = useToolQuery("person_avatar_get", { personId: personId ?? "" }, { enabled: personId !== undefined && avatar !== undefined, keepPrevious: true });
  return avatar === undefined || got.data === undefined ? undefined : `data:${got.data.mime};base64,${got.data.dataB64}`;
};

/** The most pressing of `marks`: a refusal over the rest. */
const worst = (marks: ReadonlyArray<HubMark | null>): HubMark | null =>
  marks.find((m) => m?.tone === "danger") ?? marks.find((m) => m !== null) ?? null;

/** What is off with the hub in scope, the most pressing: its row's dot in the hub switcher. */
export const useOwnMark = (): HubMark | null => {
  const self = useHub();
  return worst([linkMark(useHubState(), self.label, undefined, self.cloud === true && self.codePaired !== true), useWorkMark()]);
};

/** Each hub's link mark, from what every hub's watcher publishes, the frame's own hub from its live state. */
const useLinkMarks = (): ReadonlyArray<HubMark | null> => {
  const hubs = useHubs();
  const rows = useHubRows();
  const self = useHub();
  const here = useHubState();
  const several = hubs.length > 1;
  return hubs.map((h) => {
    const state = h.id === self.id ? here : rows.get(h.id)?.state;
    return state === undefined ? null : linkMark(state, several ? h.label : null, undefined, h.cloud === true && h.codePaired !== true);
  });
};

/** Screens on the hub: how many are live and how many ask for you. */
const useScreensCount = () => {
  // The hub feature that brings screens_count (screensPage/data's THUMBS; named here so the shell loads none of the page).
  const served = useData((d) => d.features.includes("screen_thumbs"));
  const shown = useShownYet(5_000);
  const count = useToolQuery("screens_count", NO_INPUT, { enabled: served && shown }).data;
  return { asking: count?.asking ?? 0, live: count?.live ?? 0 };
};

/** What the Screens row says: how many are live, and how many need you. */
const screensWords = (live: number, asking: number): { readonly hint: string | undefined; readonly needs: string | undefined } => ({
  hint: live > 0 ? `${String(live)} live` : undefined,
  needs: asking > 0 ? (asking === 1 ? "a screen needs you" : `${String(asking)} screens need you`) : undefined,
});

export interface YouProps {
  readonly screen: Screen;
  /** The hub reports metrics (or hasn't said yet): the Factory opens on Output, else on Agent time. */
  readonly factory: boolean;
  readonly go: (screen: Screen) => void;
}

/**
 * What is off on any hub (a link refused or out of reach; for an admin a machine or setup steps), the most pressing:
 * the hub switcher's mark, since the hubs and what to do about them live there.
 */
export const useHubsMark = (): HubMark | null => worst([...useLinkMarks(), useWorkMark()]);

/**
 * You, at the sidebar's foot: your picture, your name in its tooltip and its label, which opens your menu (W714, W1105):
 * who you are, this app's update when there is one, the places (Screens, the Factory), then Settings,
 * Appearance, Sidebar, Keyboard shortcuts and Help, each shortcut at its row's end; on the web, Sign out. Hubs aren't
 * here: they are the hub row's (Sidebar.tsx HubSwitcher), with what is off with each.
 */
export const You = memo(function You({ screen, factory, go }: YouProps) {
  const role = useHubRole();
  const { asking, live } = useScreensCount();
  const screens = screensWords(live, asking);
  const me = role.me;
  const picture = usePersonPicture(me?.personId, me?.avatar);
  // This app's own update, the one thing the menu under your name acts on: a hub's is the hub switcher's.
  const app = useAppLine();
  const name = me?.name ?? "You";
  const said = [name, app?.text, screens.needs].filter((x) => x != null).join(", ");
  const roleWord = me === undefined ? "" : me.role.charAt(0).toUpperCase() + me.role.slice(1);
  const [phone, setPhone] = useState(false);

  return (
    <div className={s.you}>
      <Menu>
        <Tooltip content={said} side="top">
          <MenuTrigger asChild>
            <button type="button" className={s.me} aria-label={said} data-opens="you">
              <span className={s.meAvatar}>
                {/* Until the workspace says who you are, a plain circle: not a "Y" for You in a colour that then changes. */}
                {me === undefined ? <span className={s.meBlank} /> : <Avatar name={name} size={24} src={picture} />}
                {/* This app's update to take, going on or not taken: a small mark, its words in the tooltip and its row in the menu. */}
                {screens.needs !== undefined ? <span className={s.meMark} aria-hidden /> : app === null ? null : <span className={s.meMark} data-tone="update" aria-hidden />}
              </span>
            </button>
          </MenuTrigger>
        </Tooltip>
        <MenuContent side="top" align="start" className={s.youCard} aria-label="You">
          <Arriving fallback={null}>
            <YouRows name={name} picture={picture} role={roleWord} screens={screens} screen={screen} factory={factory} go={go} onPhone={() => setPhone(true)} />
          </Arriving>
        </MenuContent>
      </Menu>
      {/* Its own boundary: the dialog's code still loading holds back nothing but the dialog, never the sidebar. */}
      <Arriving fallback={null}>
        <PhoneDialog open={phone} onClose={() => setPhone(false)} />
      </Arriving>
    </div>
  );
});

/** Connections, beside your picture for everyone: a row's look, lit as the open row is while its sheet is up. */
export const ConnectionsButton = memo(function ConnectionsButton() {
  const open = useConnectionsOpen() !== false;
  return (
    <button type="button" className={s.place} aria-haspopup="dialog" aria-expanded={open} data-opens="connections" {...preloadOnReach(ConnectionsSheet)} onClick={openConnections}>
      <Blocks aria-hidden />
      <span>Connections</span>
    </button>
  );
});
