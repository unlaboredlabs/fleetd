// What your menu holds, under your picture (You.tsx, which says what each row is for): drawn only once it opens, so it
// loads after the first chat has shown.
import { Archive, ArrowUpRight, Factory, Keyboard, LifeBuoy, LogOut, MessageSquareWarning, Monitor, MonitorSmartphone, Moon, PanelLeft, QrCode, Rows3, Settings, Sun, SunMoon } from "lucide-react";
import type { ReactNode } from "react";
import { display } from "../../../shared/shortcuts";
import { REPORT_PROBLEM } from "../../../shared/support";
import { reportProblem } from "../../src/report";
import { onWeb } from "../../src/web";
import { Avatar, MenuCheckboxItem, MenuItem, MenuLabel, MenuRadioGroup, MenuRadioItem, MenuSeparator, MenuSub, preloadOnReach, THEME_MODES, type ThemeMode, usePhone, useTheme } from "../../ui";
import { openShortcuts } from "../palette/state";
import { reachable } from "./screens";
import { setListView, SORTS, useSidebarView, type SidebarSort } from "./sidebarLayout";
import { AppItem } from "./sidebarPlatform";
import type { YouProps } from "./You";
import s from "./sidebar.module.css";

const platform = window.fleetd.platform;

export interface YouRowsProps extends YouProps {
  readonly name: string;
  readonly picture: string | undefined;
  /** Your role in the workspace, as it is shown; "" until it is known. */
  readonly role: string;
  readonly screens: { readonly hint: string | undefined; readonly needs: string | undefined };
  /** Open on your phone was picked. */
  readonly onPhone: () => void;
}

export function YouRows({ name, picture, role, screens, screen, factory, go, onPhone }: YouRowsProps) {
  // On a phone neither a key nor a way onto a phone says anything.
  const onAPhone = usePhone();
  const keys = (id: Parameters<typeof display>[0]) => (onAPhone ? undefined : display(id, platform));
  return (
    <>
      <MenuLabel className={s.youHead}>
        <Avatar name={name} size={28} src={picture} />
        <span className={s.youWho}>
          <span className={s.youName}>{name}</span>
          {role === "" ? null : <span className={s.youRole}>{role}</span>}
        </span>
      </MenuLabel>
      <MenuSeparator />
      <AppItem />
      <MenuItem
        icon={<MonitorSmartphone aria-hidden />}
        hint={screens.needs !== undefined ? <span className={s.dot} data-want="you" aria-hidden /> : screens.hint}
        aria-label={["Screens", screens.hint, screens.needs].filter((w) => w !== undefined).join(", ")}
        {...(screen.id === "screens" ? { "aria-current": "page" as const } : {})}
        {...preloadOnReach(reachable.screens)}
        onSelect={() => go({ id: "screens", open: null })}
      >
        Screens
      </MenuItem>
      <MenuItem
        icon={<Factory aria-hidden />}
        hint={factory ? keys("factory.open") : undefined}
        {...(screen.id === "factory" || screen.id === "time" ? { "aria-current": "page" as const } : {})}
        {...preloadOnReach(factory ? reachable.factory : reachable.time)}
        onSelect={() => go(factory ? { id: "factory", project: null } : { id: "time", orderId: null })}
      >
        Factory
      </MenuItem>
      <MenuSeparator />
      {onAPhone ? null : (
        <MenuItem icon={<QrCode aria-hidden />} data-opens="phone" onSelect={onPhone}>
          Open on your phone
        </MenuItem>
      )}
      <MenuItem icon={<Settings aria-hidden />} hint={keys("settings.open")} data-opens="settings" {...preloadOnReach(reachable.settings)} onSelect={() => go({ id: "settings", tab: "general" })}>
        Settings
      </MenuItem>
      <AppearanceSub />
      <SidebarSub go={go} />
      {onAPhone ? null : (
        <MenuItem icon={<Keyboard aria-hidden />} hint={keys("shortcuts.show")} onSelect={openShortcuts}>
          Keyboard shortcuts
        </MenuItem>
      )}
      <MenuItem icon={<LifeBuoy aria-hidden />} hint={<ArrowUpRight className={s.youOut} aria-hidden />} onSelect={() => void window.fleetd.openExternal(DOCS)}>
        Help & docs
      </MenuItem>
      <MenuItem icon={<MessageSquareWarning aria-hidden />} onSelect={() => reportProblem()}>
        {REPORT_PROBLEM}
      </MenuItem>
      {onWeb() ? (
        <>
          <MenuSeparator />
          <MenuItem icon={<LogOut aria-hidden />} onSelect={() => void window.fleetd.cloud.signOut().then(() => window.location.assign("/"))}>
            Sign out
          </MenuItem>
        </>
      ) : null}
    </>
  );
}

/**
 * Sidebar, a row that opens how the list is drawn (sidebarLayout.ts), kept on this computer: Sort by's two, Compact
 * rows, and where the archived bots are. View options, not settings; they were the hub row's ⋯ (W1105).
 */
function SidebarSub({ go }: Pick<YouProps, "go">) {
  const view = useSidebarView();
  return (
    <MenuSub icon={<PanelLeft aria-hidden />} label="Sidebar">
      <MenuLabel>Sort by</MenuLabel>
      <MenuRadioGroup value={view.sort} onValueChange={(v) => setListView({ sort: v as SidebarSort })}>
        {SORTS.map((o) => (
          <MenuRadioItem key={o.id} value={o.id}>
            {o.label}
          </MenuRadioItem>
        ))}
      </MenuRadioGroup>
      <MenuSeparator />
      <MenuCheckboxItem icon={<Rows3 aria-hidden />} checked={view.compact} onCheckedChange={(on) => setListView({ compact: on })} onSelect={(e) => e.preventDefault()}>
        Compact rows
      </MenuCheckboxItem>
      <MenuItem icon={<Archive aria-hidden />} onSelect={() => go({ id: "settings", tab: "projects" })}>
        Archived bots
      </MenuItem>
    </MenuSub>
  );
}

/** Appearance, a row that opens Light, Dark and Match system beside it, the one in use ticked and named at its end. */
function AppearanceSub() {
  const { mode, setMode } = useTheme();
  return (
    <MenuSub icon={<SunMoon aria-hidden />} label="Appearance" hint={THEME_MODES.find((m) => m.value === mode)?.label}>
      <MenuRadioGroup value={mode} onValueChange={(v) => setMode(v as ThemeMode)}>
        {THEME_MODES.map((m) => (
          <MenuRadioItem key={m.value} value={m.value} icon={MODE_ICON[m.value]}>
            {m.label}
          </MenuRadioItem>
        ))}
      </MenuRadioGroup>
    </MenuSub>
  );
}

const DOCS = "https://fleetd.sh/docs";

const MODE_ICON: Record<ThemeMode, ReactNode> = { light: <Sun aria-hidden />, dark: <Moon aria-hidden />, system: <Monitor aria-hidden /> };
