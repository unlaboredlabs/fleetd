// A screen another covers whole (the chats list under a chat) holds the state as it was when it was covered, and so
// draws nothing again while it can't be seen: on a busy workspace the state changes several times a second, and every
// reader of it would draw again with each change. React Navigation's freezeOnBlur doesn't freeze the screen right under
// the open one on the new architecture (it keeps it for the back swipe), and that is the one that costs. Back on top,
// it takes the state as it is now. A sheet leaves the screen under it showing, so that one stays live.
import type { NavigationProp, NavigationState, ParamListBase, RouteProp } from "@react-navigation/native";
import { useContext, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { HubStoreContext, type HubContextValue, type HubStore } from "../hubContext";
import type { State } from "../store";
import { caught } from "./Caught";
import { StripRoom } from "./StripRoom";
import { useAppShown } from "./beingLife";

/** The screens that cover the whole screen under them when they're pushed over it: not sheets, which leave it showing. */
export const COVERING: ReadonlySet<string> = new Set([
  "Chat",
  "Settings",
  "ChatInfo",
  "Screen",
  "Photo",
  "Bots",
  "Bot",
  "Devices",
  "Billing",
  "AgentConnector",
  "ConnectorConnection",
  "ConnectModel",
  "Claude",
  "Google",
  "OpenAI",
  "Vault",
  "About",
  "Licence",
  "VaultItem",
]);

/** Whether the route `key` has one that covers it whole right above it. */
export const coveredIn = (state: Pick<NavigationState, "routes"> | undefined, key: string): boolean => {
  const routes = state?.routes ?? [];
  const at = routes.findIndex((r) => r.key === key);
  const above = at < 0 ? undefined : routes[at + 1];
  return above !== undefined && COVERING.has(above.name);
};

/** The hub as a covered screen reads it: what it read when it was covered, and the live one again once it isn't. */
export const heldHub = (held: HubContextValue | undefined, live: HubContextValue, covered: boolean): HubContextValue => (covered && held !== undefined ? held : live);

const still = (state: State): HubStore => ({ subscribe: () => () => undefined, getState: () => state });

/**
 * A root screen's content, held while another screen covers it without subscribing Covered itself to live hub state.
 * A screen born already covered (e.g. Chats underneath a reopened Chat on cold start) defers mounting until after the
 * first screen has shown, keeping cold-start main-thread work strictly on the visible screen while still pre-mounting
 * it before any back-swipe.
 */
export function Covered({ navigation, route, children }: { navigation: NavigationProp<ParamListBase>; route: RouteProp<ParamListBase>; children: ReactElement }) {
  const liveStore = useContext(HubStoreContext);
  const [covered, setCovered] = useState(() => coveredIn(navigation.getState(), route.key));
  useEffect(() => {
    const look = () => setCovered(coveredIn(navigation.getState(), route.key));
    look();
    return navigation.addListener("state", look);
  }, [navigation, route.key]);
  const appUp = useAppShown();
  const [mounted, setMounted] = useState(() => !covered);
  useEffect(() => {
    if (mounted) return;
    if (!covered) {
      setMounted(true);
      return;
    }
    if (!appUp) return;
    let raf = 0;
    const timer = setTimeout(() => {
      raf = requestAnimationFrame(() => setMounted(true));
    }, 120);
    return () => {
      clearTimeout(timer);
      if (raf !== 0) cancelAnimationFrame(raf);
    };
  }, [mounted, covered, appUp]);
  const frozenRef = useRef<HubStore | null>(null);
  const store = useMemo(() => {
    if (!covered || liveStore === null) {
      frozenRef.current = null;
      return liveStore;
    }
    // Snapshot the state once when entering covered state (or when deferred mount happens).
    frozenRef.current ??= still(liveStore.getState());
    return frozenRef.current;
  }, [covered, liveStore, mounted]);
  if (!mounted) return <></>;
  return <HubStoreContext.Provider value={store}>{children}</HubStoreContext.Provider>;
}

/** The layout of a root screen another can cover (App.tsx). */
export const coveredRoom = ({ navigation, route, children }: { navigation: NavigationProp<ParamListBase>; route: RouteProp<ParamListBase>; children: ReactElement }): ReactElement => (
  <Covered navigation={navigation} route={route}>
    {children}
  </Covered>
);

/** A stack screenLayout combining Caught, StripRoom, and Covered (e.g. SettingsScreens, where Bots/Vault cover Settings). */
export const coveredStripRoom = ({ navigation, route, children }: { navigation: NavigationProp<ParamListBase>; route: RouteProp<ParamListBase>; children: ReactElement }): ReactElement =>
  caught(
    route.name,
    <StripRoom>
      <Covered navigation={navigation} route={route}>
        {children}
      </Covered>
    </StripRoom>,
    navigation,
  );
