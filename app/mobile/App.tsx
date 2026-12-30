// The app: pair with a hub once, then its chats, where its approvals are answered too. The paired hub lives in secure
// storage (vault.ts); one Session talks to it while the app runs, and checks its link whenever the app comes back to
// the front. Pairing makes the phone's notification key; Disconnect signs the phone out on the hub, after a confirm, and
// forgets both. A build given fleetd cloud's values also signs in (screens/Cloud.tsx): each of the account's teams is a
// hub this phone keeps a key for, beside the person's own; one is shown at a time, its notifications the ones that
// come, and Settings switches between them. A pairing link (`fleetd://pair?…`, from a QR code scanned with iOS's
// Camera) opens the app and, once confirmed, pairs it. A Shortcuts action's link (src/shortcutLink.ts) opens a chat, or Chats on Needs You.
//
// Navigation is iOS's own (react-native-screens): Chats, as Messages on iOS 26, with a compact bar on top and the
// search field and filters in a toolbar at the bottom, no tab bar; the person's avatar at its top left pushes
// Settings, a stack with a large title of its own, and a chat is pushed over the list, which a swipe from the edge
// takes back. An approval has no screen of its own: its chat floats to the top of Chats, and its card in the chat
// answers it. A window with room for two (the iPhone Duo unfolded, an iPad: src/split.ts) has Chats beside the chat,
// as Messages on an iPad: the list in a pane of its own on the left, the root stack on the right, where a chat picked
// in the list takes the open one's place.
import { StackActions, createNavigationContainerRef, NavigationContainer, NavigationIndependentTree, useNavigation, type InitialState, type NavigationContainerRef } from "@react-navigation/native";
import { createNativeStackNavigator, type NativeStackNavigationOptions } from "@react-navigation/native-stack";
import { requireOptionalNativeModule } from "expo";
import * as SplashScreen from "expo-splash-screen";
import { StatusBar } from "expo-status-bar";
import * as SystemUI from "expo-system-ui";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { ActionSheetIOS, Alert, AppState, Linking, Platform, StyleSheet, Text, View } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { KeyboardProvider } from "react-native-keyboard-controller";
import { runOnJS, useFrameCallback, useSharedValue } from "react-native-reanimated";
import { initialWindowMetrics, SafeAreaProvider } from "react-native-safe-area-context";
import { sendAgain } from "./src/appErrors";
import { appErrors, catchUncaught } from "./src/appErrorsDevice";
import { metrics } from "./src/metricsDevice";
import { readOwner } from "./src/reads";
import { diskCache, diskPreviews, forgetCache, forgetHubs, forgetPreviews } from "./src/cacheStore";
import { watchNetwork } from "./src/networkWatch";
import { registerFirstScreen } from "./src/firstScreen";
import { perfMark, perfOn, recordUiFrames, startJsFrameMeter } from "./src/openPerf";
import { watchUpdates } from "./src/appUpdateWatch";
import { thisBuild, useNewBuild, watchNewBuild } from "./src/appBuildDevice";
import { webSocketTransport } from "./src/hub/socket";
import { afterForget, afterSignIn, endSession, revokeDropped, revokeOver, sameAccount, shownAfterSignIn, shownHub, signOutAll, SIGN_OUT_TRY_MS, type KeptHub, type SavedAccount } from "./src/cloud/account";
import { builtCloudConfig } from "./src/cloud/config";
import { cloudDomain } from "../desktop/src/shared/accounts";
import { ASK_OWNER, NOT_IN_WORKSPACE, notInWords, WORKSPACE_DELETED } from "../desktop/src/shared/hub";
import { isPhoneLink, parsePhoneLink } from "../desktop/src/shared/phoneLink";
import { accountPreview, askedOn, deleteAccount } from "./src/accountDelete";
import { noCloud, pairAgainTitle, pairLinkStep, refusedWords, signInAgain } from "./src/hub/pairLink";
import { HubMetaContext, HubStoreContext, SessionContext, useHubSelect, useSession, type ChatsParams, type HubMeta, type HubStore, type PairParams, type RootParams, type SettingsParams } from "./src/hubContext";
import { pushDeps, setOpenHub, useTappedRoute } from "./src/notifications";
import { notificationPlace, type NotificationPlace } from "./src/notifyWhen";
import { lazyMount } from "./src/ui/lazy";
import { WorkspacePickerHost } from "./src/workspacePickerHost";
import { DEVICE } from "./src/device";
import { pinStoreFor, readAs, readStoreFor, sectionStoreFor, sharePrefs } from "./src/prefsStore";
import { sameHub } from "./src/devices";
import { chatAt, type Route } from "./src/push";
import { Chats, searchBar } from "./src/screens/Chats";
import type { OnSignedIn } from "./src/screens/Cloud";
import { backTo, infoOptions, manageScreens, newChatOptions, pushed, sheet } from "./src/screens/manage";
import { parseShortcutLink, type ShortcutLink } from "./src/shortcutLink";
import { alertStopped, openPreview } from "./src/preview";
import { Session } from "./src/session";
import type { Key, State } from "./src/store";
import { onHome, openChatKey, splitOf } from "./src/split";
import { devicesStack, tapGoesNowhere, tappedStack } from "./src/tapped";
import { intoField, refusalWords } from "./src/screens/inbox/takeBack";
import { searchColors } from "./src/ui/searchColors";
import { navigationTheme, type, useTheme, type Palette } from "./src/theme";
import { appShown } from "./src/ui/beingLife";
import { haptics } from "./src/ui/haptics";
import { BesideContext, BesideOpenKeyContext, useBeside, useStrip, useWindowWidth, type Beside } from "./src/ui/pane";
import { Caught, caught } from "./src/ui/Caught";
import { coveredRoom as covered, coveredStripRoom } from "./src/ui/Covered";
import { DrawerLayout, type DrawerHandle } from "./src/ui/Drawer";
import { useDrawerListGround } from "./src/ui/drawerGesture";
import { ownRoom, sheetRoom, stripRoom, useStripBars } from "./src/ui/StripRoom";
import { SwipeGroup, useSwipeGroup } from "./src/ui/SwipeRow";
import { forgetPaired, forgetPush, loadAccount, loadHubs, loadPaired, loadPairedSync, pairWith, saveAccount, saveHubs, withShown } from "./src/vault";

const cloud = builtCloudConfig();
const chatScreenOptions = (t: Palette): NativeStackNavigationOptions =>
  Platform.OS === "ios" ? { headerShown: false } : { headerBackButtonDisplayMode: "minimal", headerTintColor: t.label, headerTitleAlign: "center", headerStyle: { backgroundColor: t.bg } };

const nav = createNavigationContainerRef<RootParams>();
// An error nothing caught is kept before the app goes on (or ends): it reaches the workspace with the next link.
catchUncaught();

/** The layout of a root screen another can cover (Covered.tsx), in a Caught (Caught.tsx) as every screen is (StripRoom.tsx). */
const coveredRoom = (props: Parameters<typeof covered>[0]) => caught(props.route.name, covered(props), props.navigation);
const pairNav = createNavigationContainerRef<PairParams>();

// The splash stays until the first screen is on screen (its stack's transitionEnd, iOS's viewDidAppear), with the chats
// as last seen (cache.ts): left to itself it goes on React's first frame, an empty one while secure storage is read,
// and the app opened on a blank screen for a moment. It never stays longer than SPLASH_MOST_MS.
const SPLASH_MOST_MS = 3000;
void SplashScreen.preventAutoHideAsync().catch(() => undefined);
let splashUp = true;
const firstScreen = (): void => {
  if (!splashUp) return;
  perfMark("splash");
  splashUp = false;
  SplashScreen.hide();
  // The bots start moving now: drawn as the first screen was, they held up its frame (beingLife.ts).
  appShown();
  // Pre-warm Chat module once boot settles so neither cold-boot JS nor UI frames stall.
  setTimeout(() => {
    void require("./src/screens/Chat");
  }, 1200);
};
registerFirstScreen(firstScreen);
setTimeout(firstScreen, SPLASH_MOST_MS);

/** Where a Shortcuts action opens the app, left by it (modules/shortcut-link): iOS opens no scheme of ours for one. */
const shortcutLinks =
  Platform.OS === "ios" ? requireOptionalNativeModule<{ take(): string | null; addListener(event: "onOpened", listener: () => void): { remove(): void } }>("FleetdShortcutLink") : null;

/** The newest link the app was opened with (or while running), until it is handled. */
const useOpenedLink = (): [string | null, () => void] => {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    void Linking.getInitialURL().then((u) => u && setUrl(u));
    const sub = Linking.addEventListener("url", (e) => setUrl(e.url));
    const take = () => {
      const left = shortcutLinks?.take() ?? null;
      if (left !== null) setUrl(left);
    };
    take();
    const opened = shortcutLinks?.addListener("onOpened", take);
    return () => {
      sub.remove();
      opened?.remove();
    };
  }, []);
  const handled = useCallback(() => setUrl(null), []);
  return [url, handled];
};

export default function App() {
  const t = useTheme();
  // Read the active paired hub synchronously on launch so Hub boots and dials on frame 1 without waiting for
  // secondary keychain reads (`hubs`, `account`). Falls back to async loadPaired() when sync SecureStore isn't available.
  const [paired, setPaired] = useState<KeptHub | null | undefined>(() => {
    const sync = loadPairedSync();
    if (sync !== undefined) perfMark("vault");
    return sync;
  });
  // Every hub this phone keeps a key for, and who is signed in to fleetd cloud (loaded off the boot critical path).
  const [hubs, setHubs] = useState<readonly KeptHub[]>(() => (paired === undefined || paired === null ? [] : [paired]));
  const [account, setAccount] = useState<SavedAccount | null>(null);
  const [note, setNote] = useState<string | undefined>(undefined);
  // A new over-the-air update runs as the app comes back after a while away (src/appUpdate.ts).
  useEffect(watchUpdates, []);
  // Whether this build still takes updates, or a newer one waits in TestFlight (src/appBuild.ts).
  useEffect(watchNewBuild, []);
  // Hydrate full hub list & cloud account (and paired if sync read wasn't available).
  useEffect(() => {
    void (async () => {
      const needPaired = paired === undefined;
      const [shownRaw, kept, saved] = await Promise.all([
        needPaired ? loadPaired().catch(() => null) : Promise.resolve(paired),
        loadHubs(null).catch(() => null),
        loadAccount().catch(() => null),
      ]);
      const shown: KeptHub | null = shownRaw;
      const list = kept === null ? (shown === null ? [] : [shown]) : withShown(kept, shown);
      if (kept !== null) sharePrefs(list);
      setAccount(saved);
      setHubs(list);
      if (needPaired) {
        perfMark("vault");
        setPaired(shown === null ? null : (list.find((h) => h.hub === shown.hub) ?? shown));
      } else if (shown !== null) {
        const enriched = list.find((h) => h.hub === shown.hub);
        if (enriched !== undefined && (enriched.cloud !== shown.cloud || enriched.invited !== shown.invited || enriched.hubName !== shown.hubName)) {
          setPaired(enriched);
        }
      }
    })();
    // Only once on launch.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  /**
   * Shows `next` (null: none, the first screen), `list` the hubs kept; a hub shown gets a notification key pair of its own.
   * `fresh`: for another person, so nothing kept of the last hub shown opens there; messages waiting to go stay on the
   * phone, unseen, for the one who wrote them.
   */
  const show = useCallback(async (next: KeptHub | null, list: readonly KeptHub[], fresh = false) => {
    try {
      await saveHubs(list);
      setHubs(list);
      if (next === null) await Promise.all([forgetPaired(), forgetPush()]);
      else await pairWith(next);
    } finally {
      // Last, as the session going may write its own until then.
      if (list.length === 0 || fresh) forgetCache(list.length > 0);
    }
    setPaired(next);
  }, []);
  // Disconnect, or a key the hub refused: that hub goes, and the next one kept shows, or the first screen. Pair Again
  // from the refused hub's link (`pairAgain`) goes to the pairing screens, where the link's code pairs it.
  const forget = useCallback(
    (why?: string, pairAgain = false) => {
      const { next, hubs: rest } = afterForget(hubs, paired?.hub, pairAgain);
      setNote(rest.length === 0 ? why : undefined);
      // Again once its session is gone, which may write its own until then.
      const clear = () => forgetHubs(paired == null ? [] : [paired.hub], rest.length);
      clear();
      void show(next, rest).catch(() => setPaired(null)).finally(clear);
    },
    [hubs, paired, show],
  );
  // Signed in: the account's teams beside the person's own hubs, the first of them shown. A new sign-in's session
  // replaces the one kept, which ends as signing out would end it; each key it replaces, and an earlier account's
  // teams, are revoked on their hubs from memory as they leave the keychain.
  const signedIn = useCallback<OnSignedIn>(
    async (out) => {
      const before = account;
      await saveAccount(out.account);
      setAccount(out.account);
      // A sign-in from Open on your phone's QR code has no session to end (an empty id).
      if (cloud !== null && before !== null && before.sessionId !== "" && before.sessionId !== out.account.sessionId) void endSession(fetch, cloud, before.sessionId);
      const { hubs: list, dropped, fresh } = afterSignIn(hubs, out.teams, sameAccount(before, out.account));
      void revokeDropped((h) => revokeOver({ hub: h.hub, key: h.key, transport: webSocketTransport }), dropped);
      forgetPreviews(dropped.filter((h) => !list.some((k) => k.hub === h.hub)).map((h) => h.hub));
      setNote(undefined);
      await show(shownAfterSignIn(list, out.picked ?? out.teams.find((team) => team.ok)?.hub.hub), list, fresh);
    },
    [account, hubs, show],
  );
  // Signed out, `rest` the hubs left: a team shown gives way to the person's own hub, or the first screen.
  const signedOut = useCallback(
    async (rest: readonly KeptHub[]) => {
      // The screens change first and the keychain follows: each write starts here, none waiting on another, so a
      // sign-in after this one is saved after them.
      const writes: Array<Promise<unknown>> = [saveAccount(null).catch(() => undefined)];
      setAccount(null);
      if (paired?.cloud === true && rest.length === 0) {
        // Nothing of the person's own to show: the first screen at once, as show(null) leads to after its writes.
        setHubs(rest);
        setPaired(null);
        writes.push(saveHubs(rest), forgetPaired(), forgetPush());
      } else if (paired?.cloud === true) writes.push(show(rest[0] ?? null, rest));
      else writes.push(saveHubs(rest).then(() => setHubs(rest)));
      await Promise.all(writes);
      // The teams' picture previews and waiting messages go with them; the hub that stays keeps its own.
      forgetHubs(hubs.filter((h) => !rest.some((r) => r.hub === h.hub)).map((h) => h.hub), rest.length);
    },
    [hubs, paired, show],
  );
  useEffect(() => {
    if (paired === null) readAs(null);
  }, [paired]);
  const theme = useMemo(() => navigationTheme(t), [t]);
  // A pairing link from outside the app (iOS's Camera, a page, a message): a phone that isn't paired asks first, once
  // the pairing screens are up, as anyone can send one; a paired one says how to switch hubs.
  const [link, handled] = useOpenedLink();
  // Bumped each time the pairing screens come up: a link that came first goes on then.
  const [pairShown, setPairShown] = useState(0);
  // A Shortcuts action's link, until the paired hub's screens go there.
  const [opened, setOpened] = useState<ShortcutLink | null>(null);
  // The paired hub's address once it refused this phone's key (Hub): its own pairing link then pairs again.
  const [refusedHub, setRefusedHub] = useState<string | null>(null);
  // A link's hub and code to pair with once the refused hub is forgotten and the pairing screens are up.
  const repair = useRef<{ readonly hub: string; readonly code: string } | null>(null);
  useEffect(() => {
    if (link === null || paired === undefined) return;
    const shortcut = parseShortcutLink(link);
    if (shortcut !== null) {
      // A phone that isn't paired shows its pairing screens.
      if (paired !== null) setOpened(shortcut);
      return handled();
    }
    // Open on your phone's link, from fleetd.sh's page the phone's Camera opened: the welcome signs in with it, asked
    // first, as anyone can send one. A phone already in a workspace says where to sign out first.
    if (isPhoneLink(link)) {
      if (cloud === null) {
        const { title, message } = noCloud(Platform.OS === "ios");
        Alert.alert(title, message);
        return handled();
      }
      if (paired !== null) {
        Alert.alert(`Connected to ${paired.hubName}`, "To sign in with another account, first sign out in Settings.");
        return handled();
      }
      if (!pairNav.isReady()) return;
      handled();
      const grant = parsePhoneLink(link);
      if (grant === null) {
        haptics.warning();
        Alert.alert("This QR code is damaged", "Show a new one: Open on your phone, in the web or desktop app.");
        return;
      }
      Alert.alert("Sign In to fleetd?", `Only with a QR code from your own computer.`, [
        { text: "Cancel", style: "cancel" },
        { text: "Sign In", isPreferred: true, onPress: () => pairNav.navigate("Welcome", { grant }) },
      ]);
      return;
    }
    const step = pairLinkStep(link, "outside", paired?.hubName ?? null, cloud === null ? null : cloudDomain(cloud.accountsUrl), DEVICE, refusedHub);
    if (step.t === "ignore") return handled();
    if (step.t === "repair") {
      handled();
      const { hub, code } = step;
      Alert.alert(step.title, step.message, [
        { text: "Cancel", style: "cancel" },
        {
          text: "Pair Again",
          onPress: () => {
            repair.current = { hub, code };
            forget(undefined, true);
          },
        },
      ]);
      return;
    }
    if (step.t === "paired") {
      Alert.alert(step.title, step.message);
      return handled();
    }
    if (step.t === "refuse") {
      haptics.warning();
      Alert.alert(step.failure.message, step.failure.fix?.replace(/`/gu, ""));
      return handled();
    }
    // From outside, a good link always asks first.
    if (step.t !== "confirm") return handled();
    if (!pairNav.isReady()) return;
    handled();
    const { hub, code } = step;
    Alert.alert(step.title, step.message, [
      { text: "Cancel", style: "cancel" },
      { text: "Connect", onPress: () => pairNav.navigate("Pair", { hub, code, auto: true }) },
    ]);
  }, [link, paired, pairShown, handled, refusedHub, forget]);
  // The refused hub forgotten: its link's code pairs once the pairing screens are up; another hub shown drops it.
  useEffect(() => {
    if (repair.current === null) return;
    if (paired !== null) {
      if (paired !== undefined && !sameHub(paired.hub, repair.current.hub)) repair.current = null;
      return;
    }
    if (!pairNav.isReady()) return;
    const { hub, code } = repair.current;
    repair.current = null;
    pairNav.navigate("Pair", { hub, code, auto: true });
  }, [paired, pairShown]);
  // Behind every screen, as during a push or a keyboard's slide: the scheme's ground, not the build's one color.
  useEffect(() => {
    void SystemUI.setBackgroundColorAsync(t.bg).catch(() => undefined);
  }, [t.bg]);
  return (
    <GestureHandlerRootView style={styles.fill}>
    <KeyboardProvider preload={false}>
    {/* The window's insets as the app starts, from the native side at once: without them the provider drew nothing until
        its view's first layout reported them, a third of a second and more before the chats could show. */}
    <SafeAreaProvider initialMetrics={initialWindowMetrics}>
      <StatusBar style="auto" />
      <View style={[styles.fill, { backgroundColor: t.bg }]}>
        {/* What fails outside a screen (the navigator, a provider) shows Something went wrong too, the app as a whole reloaded. */}
        <Caught screen="App">
        {paired === undefined ? null : paired === null ? (
          <NavigationContainer ref={pairNav} theme={theme} onReady={() => setPairShown((n) => n + 1)}>
            <Pairing
              note={note}
              onPaired={async (p) => {
                await show(p, [...hubs.filter((h) => h.hub !== p.hub), p]);
                setNote(undefined);
              }}
              onSignedIn={signedIn}
            />
          </NavigationContainer>
        ) : (
          <Hub
            key={`${paired.hub} ${paired.key}`}
            paired={paired}
            hubs={hubs}
            account={account}
            onForget={forget}
            onRefused={setRefusedHub}
            onShow={(h) => void show(h, hubs).catch(() => Alert.alert("Couldn't switch workspaces", `This ${DEVICE} couldn't write its keychain. Try again.`))}
            onSignedIn={signedIn}
            onSignedOut={signedOut}
            opened={opened}
            onOpened={() => setOpened(null)}
          />
        )}
        </Caught>
        {/* A sign-in's workspace picker, on the first screen or from Settings alike. */}
        <WorkspacePickerHost />
        {perfOn ? <PerfFrameProbe /> : null}
      </View>
    </SafeAreaProvider>
    </KeyboardProvider>
    </GestureHandlerRootView>
  );
}

/** A large title that collapses into a translucent bar, as Settings'. */
const largeTitle = (t: Palette): NativeStackNavigationOptions => ({
  headerLargeTitleEnabled: true,
  headerLargeTitleShadowVisible: false,
  headerTintColor: t.label,
  headerTitleStyle: { color: t.label },
  headerLargeTitleStyle: { color: t.label },
  ...(Platform.OS === "ios" ? {} : { headerStyle: { backgroundColor: t.bg }, headerShadowVisible: false }),
});

const PairStack = createNativeStackNavigator<PairParams>();

const Pairing = lazyMount(() => {
  const { Pair, Scan, Welcome } = require("./src/screens/Connect") as typeof import("./src/screens/Connect");
  const { ReviewSignIn } = require("./src/screens/Cloud") as typeof import("./src/screens/Cloud");
  return function PairingScreens({ note, onPaired, onSignedIn }: { note: string | undefined; onPaired: (p: KeptHub) => Promise<void>; onSignedIn: OnSignedIn }) {
    const t = useTheme();
    const stripBars = useStripBars(t.grouped);
    return (
      <PairStack.Navigator screenLayout={stripRoom} screenListeners={{ transitionEnd: firstScreen }} screenOptions={{ headerTintColor: t.label, headerTitleStyle: { color: t.label }, headerShadowVisible: false, ...(Platform.OS === "ios" ? {} : { headerStyle: { backgroundColor: t.grouped } }), contentStyle: { backgroundColor: t.grouped }, ...stripBars }}>
        <PairStack.Screen name="Welcome" options={{ headerShown: false, contentStyle: { backgroundColor: t.bg } }}>
          {(props) => <Welcome {...props} note={note} onSignedIn={onSignedIn} />}
        </PairStack.Screen>
        <PairStack.Screen name="OwnHub" options={{ title: "", headerTransparent: true, headerBackButtonDisplayMode: "minimal", contentStyle: { backgroundColor: t.bg } }}>
          {(props) => <Welcome {...props} note={undefined} onSignedIn={onSignedIn} own />}
        </PairStack.Screen>
        <PairStack.Screen name="ReviewSignIn" options={{ title: "Review Code", headerBackButtonDisplayMode: "minimal" }}>
          {() => <ReviewSignIn onSignedIn={onSignedIn} />}
        </PairStack.Screen>
        <PairStack.Screen name="Scan" component={Scan} options={{ headerShown: false, presentation: "fullScreenModal", contentStyle: { backgroundColor: "#000000" } }} />
        <PairStack.Screen name="Pair" options={{ title: "Enter Code", headerBackButtonDisplayMode: "minimal" }}>
          {(props) => <Pair {...props} onPaired={onPaired} />}
        </PairStack.Screen>
      </PairStack.Navigator>
    );
  };
});

const InboxSide = lazyMount(() => (require("./src/screens/inbox/Inbox") as typeof import("./src/screens/inbox/Inbox")).InboxSide);
const LazyNotifyAsk = lazyMount(() => (require("./src/screens/NotifyAsk") as typeof import("./src/screens/NotifyAsk")).NotifyAsk);

const LazySignInAgain = lazyMount(() => {
  const { useSignIn } = require("./src/screens/Cloud") as typeof import("./src/screens/Cloud");
  return function SignInAgain({ request, onSignedIn }: { request: { readonly id: number; readonly hub: KeptHub }; onSignedIn: OnSignedIn }) {
    const { again, note } = useSignIn(onSignedIn);
    const handled = useRef(0);
    useEffect(() => {
      if (handled.current === request.id) return;
      handled.current = request.id;
      again(request.hub);
    }, [request, again]);
    useEffect(() => {
      if (note !== null) Alert.alert("Couldn't Sign In", `${note.message} ${note.fix ?? ""}`.trim());
    }, [note]);
    return null;
  };
});

/** Tracks whether the swipe-aside drawer is open so DeferredNotifyAsk and NotifyAsk treat the open list as Home. */
let drawerOpenState = false;
const drawerOpenListeners = new Set<(open: boolean) => void>();
const isDrawerOpenNotify = (): boolean => drawerOpenState;
const subscribeDrawerOpenNotify = (listener: (open: boolean) => void): (() => void) => {
  drawerOpenListeners.add(listener);
  return () => {
    drawerOpenListeners.delete(listener);
  };
};
const setDrawerOpenNotify = (open: boolean): void => {
  if (drawerOpenState === open) return;
  drawerOpenState = open;
  for (const listener of drawerOpenListeners) listener(open);
};

/** Defers loading NotifyAsk until the person has visited a chat and returned to Chats (or opened the chats list). */
function DeferredNotifyAsk({ nav }: { nav: NavigationContainerRef<RootParams> }) {
  const [opened] = useState(Date.now);
  const [ready, setReady] = useState(false);
  const place = useRef<NotificationPlace>("before");
  useEffect(() => {
    if (ready) return;
    const read = () => {
      if (!nav.isReady()) return;
      const screen = drawerOpenState ? "Home" : nav.getRootState()?.routes.at(-1)?.name;
      place.current = notificationPlace(place.current, screen);
      if (place.current === "left") setReady(true);
    };
    read();
    const offNav = nav.addListener("state", read);
    const offDrawer = subscribeDrawerOpenNotify(read);
    return () => {
      offNav();
      offDrawer();
    };
  }, [nav, ready]);
  return ready ? <LazyNotifyAsk nav={nav} since={opened} initialPlace="left" isDrawerOpen={isDrawerOpenNotify} subscribeDrawerOpen={subscribeDrawerOpenNotify} /> : null;
}

let taps = 0;

/** Active drawer handle from Root so notifications, shortcuts and Open Approvals can open or close it cleanly. */
let activeDrawer: DrawerHandle | null = null;
/** Clears Root's reopenOnReturn flag before a notification or link resets the stack, so its destination isn't covered by the list. */
let clearReopenOnReturn: (() => void) | null = null;

/**
 * Opens where a tapped notification goes, an approval's chat at its card, a screen's live view over its chat (push.ts
 * chatAt), over the chats list and nothing else (tapped.ts): false while not known yet.
 */
const go = (route: Route, state: Pick<State, "requests" | "requestsRead" | "projects">, hub: string): boolean => {
  // A new sign-in's: this hub's Devices, to sign it out there; another hub's (shown before a switch) just opens the app.
  if (route.t === "devices") {
    if (sameHub(route.hub, hub)) {
      clearReopenOnReturn?.();
      nav.reset(devicesStack(nav.getRootState()?.routes ?? []) as Parameters<typeof nav.reset>[0]);
      activeDrawer?.close(true, true);
    }
    return true;
  }
  const at = chatAt(route, state.requests, state.requestsRead);
  if (at === undefined) return false;
  if (at === null || tapGoesNowhere(state.projects, at)) return true;
  // A screen that won't let go (an edited skill's "Discard changes?") keeps the stack as it is.
  clearReopenOnReturn?.();
  nav.reset(tappedStack(nav.getRootState()?.routes ?? [], at, ++taps) as Parameters<typeof nav.reset>[0]);
  activeDrawer?.close(true, true);
  return true;
};

/** Where Open Approvals' link sets the list beside the chat's pane on Needs You, while it is there (Root). */
let askBeside: ((asked: { filter: "needsYou"; at: number }) => void) | null = null;

/**
 * Open Approvals' link: Chats on Needs You. Beside the chat's pane, the list there, whatever the pane shows staying
 * as it is; on a narrow phone, slides the drawer open to the list.
 */
const openApprovals = (): void => {
  const asked = { filter: "needsYou" as const, at: ++taps };
  if (askBeside !== null) {
    askBeside(asked);
    activeDrawer?.open(false);
  } else {
    nav.navigate("Home", { screen: "Chats", params: asked });
  }
};

/** Asks before a destructive step, as iOS does: an action sheet, or Android's alert. */
const confirm = (title: string, message: string, action: string, onYes: () => void, onNo: () => void = () => undefined): void => {
  haptics.warning();
  if (Platform.OS === "ios") {
    ActionSheetIOS.showActionSheetWithOptions({ title, message, options: [action, "Cancel"], destructiveButtonIndex: 0, cancelButtonIndex: 1 }, (i) => (i === 0 ? onYes() : onNo()));
  } else {
    Alert.alert(title, message, [
      { text: "Cancel", style: "cancel", onPress: onNo },
      { text: action, style: "destructive", onPress: onYes },
    ]);
  }
};

interface HubProps {
  readonly paired: KeptHub;
  readonly hubs: readonly KeptHub[];
  readonly account: SavedAccount | null;
  readonly onForget: (why?: string) => void;
  /** The hub's address while it refuses this phone's key, else null: its pairing link then pairs again. */
  readonly onRefused: (hub: string | null) => void;
  /** Shows another hub kept. */
  readonly onShow: (hub: KeptHub) => void;
  readonly onSignedIn: OnSignedIn;
  /** The account's teams are signed out, `rest` the hubs left. */
  readonly onSignedOut: (rest: readonly KeptHub[]) => Promise<void>;
  readonly opened: ShortcutLink | null;
  readonly onOpened: () => void;
}

function Hub({ paired, hubs, account, onForget, onRefused, onShow, onSignedIn, onSignedOut, opened, onOpened }: HubProps) {
  const session = useMemo(() => {
    const made = new Session({ hub: paired.hub, key: paired.key, transport: webSocketTransport, push: pushDeps, pins: pinStoreFor(paired.hub), sections: sectionStoreFor(paired.hub), reads: readStoreFor(paired.hub, paired.key), cache: diskCache, previews: diskPreviews, onAnswered: () => metrics.did("approval_answered") });
    // Before a screen draws, so an error of its first drawing knows whose it is.
    metrics.show({ hub: paired.hub, owner: readOwner(paired.hub, paired.key), cloud: paired.cloud === true, state: () => made.state.hub });
    // Start dialling immediately in parallel with React's first render and native view mounting.
    made.start();
    perfMark("session");
    return made;
  }, [paired.hub, paired.key]);
  useEffect(() => () => metrics.leave(readOwner(paired.hub, paired.key)), [paired.hub, paired.key]);
  // Before anything here is marked read: another person's marks, or another workspace's, stay theirs.
  useLayoutEffect(() => readAs({ hub: paired.hub, key: paired.key }), [paired.hub, paired.key]);
  // Narrow selectors so Hub itself NEVER re-renders on chat_delta, live, latest, orders, etc.
  const leftOut = useSyncExternalStore(session.subscribe, () => session.getState().leftOut);
  const refused = useSyncExternalStore(session.subscribe, () => {
    const h = session.getState().hub;
    return h.phase === "refused" ? h.message : undefined;
  });
  const store = useMemo((): HubStore => ({ subscribe: session.subscribe, getState: session.getState }), [session]);
  const t = useTheme();
  const theme = useMemo(() => navigationTheme(t), [t]);
  // Read once, as the navigator starts: a tapped notification's chat replaces it (tryPending).
  const [reopened] = useState(() => reopenedState(session.reopen));
  // A tapped notification before the navigator is ready, or before an approval's chat is known, waits for them.
  const pending = useRef<Route | null>(null);
  // Open Approvals' link, which waits for the navigator too.
  const approvals = useRef(false);
  const tryPending = useCallback(() => {
    if (!nav.isReady()) return;
    if (approvals.current) {
      approvals.current = false;
      openApprovals();
    }
    if (pending.current === null) return;
    if (go(pending.current, session.getState(), paired.hub)) pending.current = null;
  }, [session, paired.hub]);
  useTappedRoute((route) => {
    pending.current = route;
    tryPending();
  });
  useEffect(() => {
    tryPending();
    const offNav = nav.addListener("state", tryPending);
    const offSession = session.subscribe(() => {
      if (pending.current !== null || approvals.current) tryPending();
    });
    return () => {
      offNav();
      offSession();
    };
  }, [session, tryPending]);
  useEffect(() => {
    if (opened === null) return;
    if (opened.t === "chat") pending.current = { t: "chat", key: opened.key };
    else if (opened.t === "preview") void openPreview(session, opened.name, opened.to).then((s) => alertStopped(session, opened.name, opened.to, s));
    else approvals.current = true;
    onOpened();
    tryPending();
  }, [opened, onOpened, tryPending, session]);

  // Read before the link is up, as this phone registers for notifications with what it muted.
  useLayoutEffect(() => {
    setOpenHub({ hub: paired.hub, session });
    return () => setOpenHub(null);
  }, [session, paired.hub]);
  useEffect(() => {
    // Only from behind: Control Center, a system alert or Face ID make the app inactive a moment, and its link lives.
    let was = AppState.currentState;
    const sub = AppState.addEventListener("change", (s) => {
      if (s === "active" && was === "background") {
        session.wake();
        metrics.front();
      }
      if (s === "background") session.sleep();
      was = s;
    });
    const unwatch = watchNetwork(() => session.networkChanged());
    return () => {
      sub.remove();
      unwatch();
      session.stop();
    };
  }, [session]);

  // The app's errors go to this workspace's log: those kept from before (the one a crash ended on) at once, and what
  // waits again each time the link is back. A workspace from before the tool takes none, and they aren't sent again.
  useEffect(() => {
    appErrors.sendTo(async (errors) => {
      const r = await session.call("app_error_report", { errors: [...errors] });
      return r.ok || !sendAgain(r.error);
    });
    const offLive = session.onLive(() => {
      metrics.live();
      void appErrors.flush();
    });
    const at = () => {
      const route = nav.isReady() ? nav.getCurrentRoute()?.name : undefined;
      appErrors.at(route);
      metrics.at(route);
    };
    at();
    const offState = nav.addListener("state", at);
    return () => {
      offLive();
      offState();
      appErrors.sendTo(null);
    };
  }, [session]);

  // This phone's build goes to the workspace with each link, and again once fleetd.sh says it takes no more updates, so
  // the lead and agents see which build and update it runs (people_list). A workspace from before the tool has none.
  const behind = useNewBuild().newest;
  // An inbox answer the hub didn't take: its words are back in its question's field.
  useEffect(
    () =>
      session.onInboxRefused((key, what) => {
        haptics.warning();
        const { title, message, back } = refusalWords(what);
        if (back !== undefined) intoField(key, back.id, back.text);
        Alert.alert(title, message);
      }),
    [session],
  );
  useEffect(() => {
    const report = () => void session.call("app_build_report", { app: thisBuild() }).catch(() => undefined);
    if (session.state.hub.phase === "live") report();
    return session.onLive(report);
  }, [session, behind]);

  // Signing out of the hub shown: its key is revoked on purpose, so the hub refusing it is no news to say.
  const leaving = useRef(false);
  // The screens' hub: a cloud team paired with a code is a team to them once its hub_info says so.
  const shown = useMemo(() => shownHub(paired, leftOut), [paired, leftOut]);
  const meta = useMemo((): HubMeta => {
    const signOut = () =>
      void session.signOut().then((r) => {
        if (r.ok) return onForget();
        leaving.current = false;
        Alert.alert(`The workspace didn't sign this ${DEVICE} out`, `${r.error.message} Forget the workspace here anyway? Then sign the ${DEVICE} out under Settings › Account › Your devices in the desktop app.`, [
          { text: "Cancel", style: "cancel" },
          { text: "Forget anyway", style: "destructive", onPress: () => onForget() },
        ]);
      });
    const disconnect = () =>
      confirm(`Disconnect from ${paired.hubName}?`, `This ${DEVICE} signs out of the workspace and stops getting its notifications. Pairing again takes a new code.`, "Disconnect", () => {
        leaving.current = true;
        signOut();
      });
    const forgetHub = (why?: string) => {
      // Gone already, by the close of its deletion (the refused effect below): a second forget would clear that line.
      if (leaving.current) return;
      leaving.current = true;
      onForget(why);
    };
    // This hub's notifications stop before another's start: each hub shown gets its own key pair.
    const switchTo = (hub: KeptHub) => {
      haptics.select();
      void session.leave().finally(() => onShow(hub));
    };
    const signedIn: OnSignedIn = async (out) => {
      await session.leave().catch(() => undefined);
      await onSignedIn(out);
    };
    const teams = hubs.filter((h) => h.cloud === true);
    const names = teams.map((h) => h.hubName).join(", ");
    const signOutCloud = () =>
      new Promise<void>((resolve) =>
        confirm(
          "Sign Out of fleetd?",
          `This ${DEVICE} drops its key on ${names === "" ? "your fleetd workspaces" : names} and stops getting their notifications. Agents keep running, and workspaces you run yourself stay as they are.`,
          "Sign Out",
          () => {
            if (paired.cloud === true) leaving.current = true;
            const out = signOutAll(
              {
                config: cloud,
                fetch,
                // Every team kept, not only the one shown, each over a link of its own: the shown one's goes with its screens.
                revoke: (h) => revokeOver({ hub: h.hub, key: h.key, transport: webSocketTransport }, SIGN_OUT_TRY_MS),
              },
              account,
              hubs,
            );
            // Forgotten here first, back on the sign-in screen at once; the network's part goes on behind it.
            void onSignedOut(out.hubs).finally(resolve);
            void out.cleanup.then(({ kept }) => {
              if (kept.length > 0) Alert.alert("Some workspaces weren't reached", `${kept.join(", ")} couldn't be reached, so this ${DEVICE} stays in its Devices until someone signs it out there.`);
            });
          },
          resolve,
        ),
      );
    // Deleted, the cloud revoked every key of the account already: its workspaces only leave this phone, as at sign-out.
    const noWorkspace = { message: `None of your fleetd workspaces is on this ${DEVICE}.`, fix: "Sign in again, then delete the account." };
    const previewCloudAccount: HubMeta["previewCloudAccount"] = () => {
      const on = askedOn(paired, hubs);
      return on === null ? Promise.resolve({ ok: false, failure: noWorkspace }) : accountPreview(on);
    };
    const deleteCloudAccount: HubMeta["deleteCloudAccount"] = async (email) => {
      const on = askedOn(paired, hubs);
      if (on === null) return noWorkspace;
      const out = await deleteAccount(on, email);
      if (!out.ok) return out.failure;
      if (paired.cloud === true) leaving.current = true;
      await onSignedOut(hubs.filter((h) => h.cloud !== true));
      return null;
    };
    return { session, paired: shown, disconnect, forget: forgetHub, hubs, account, switchTo, signedIn, signOutCloud, previewCloudAccount, deleteCloudAccount };
  }, [session, paired, shown, hubs, account, onForget, onShow, onSignedIn, onSignedOut]);

  // A workspace of the account whose key was refused, as when its company's sign-in is due: signing in is its way back,
  // over the screens as they are, and says here why it didn't work. Loaded only when Sign In is tapped.
  const byAccount = paired.cloud === true && account !== null && cloud !== null;
  const [signInReq, setSignInReq] = useState<{ readonly id: number; readonly hub: KeptHub } | null>(null);

  // The screens, drawn again only for what they read themselves (through useHubSelect/useHub, the navigation's own).
  const screens = useMemo(
    () => (
      <NavigationContainer ref={nav} theme={theme} {...(reopened === undefined ? {} : { initialState: reopened })}>
        <Root initialHasChat={reopened !== undefined} />
      </NavigationContainer>
    ),
    [theme, reopened],
  );

  // A refused key is the one link state that asks something of the person: iOS's own alert, over whatever shows.
  useEffect(() => {
    onRefused(refused === undefined || refused === WORKSPACE_DELETED || refused === NOT_IN_WORKSPACE ? null : paired.hub);
    return () => onRefused(null);
  }, [refused, onRefused, paired.hub]);
  // Once per refusal: the effect runs again as the hubs kept change (a repair forgetting this one), and an alert
  // outlives the screen that raised it.
  const alerted = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (refused === undefined || leaving.current || alerted.current === refused) return;
    alerted.current = refused;
    // Its workspace was deleted (fleetd cloud's final close): nothing to pair again. It leaves this phone, which then
    // shows the next workspace kept, or the first screen with that line (iPhone sweep S1: "Connecting…" forever).
    if (refused === WORKSPACE_DELETED) {
      leaving.current = true;
      haptics.warning();
      if (hubs.some((h) => h.hub !== paired.hub)) Alert.alert(`${paired.hubName} Was Deleted`, "It's no longer on fleetd, so it left this phone.");
      onForget(WORKSPACE_DELETED);
      return;
    }
    // Taken out of the workspace: no code brings it back, so it leaves this phone the same way, saying whom to ask.
    if (refused === NOT_IN_WORKSPACE) {
      leaving.current = true;
      haptics.warning();
      if (hubs.some((h) => h.hub !== paired.hub)) Alert.alert(`You’re No Longer in ${paired.hubName}`, ASK_OWNER);
      onForget(notInWords(paired.hubName));
      return;
    }
    haptics.warning();
    if (byAccount) {
      const { title, words } = signInAgain(DEVICE, paired.hubName);
      Alert.alert(title, words, [
        { text: "Not Now", style: "cancel" },
        { text: "Sign In", onPress: () => setSignInReq((prev) => ({ id: (prev?.id ?? 0) + 1, hub: paired })) },
      ]);
      return;
    }
    Alert.alert(pairAgainTitle(DEVICE), refusedWords(DEVICE, paired.hubName), [
      { text: "Not Now", style: "cancel" },
      { text: "Pair Again", onPress: () => onForget(`This ${DEVICE}'s key was refused: pair it again.`) },
    ]);
  }, [refused, onForget, hubs, paired, byAccount]);

  return (
    <SessionContext.Provider value={session}>
      <HubMetaContext.Provider value={meta}>
        <HubStoreContext.Provider value={store}>
          {screens}
          <DeferredNotifyAsk nav={nav} />
          {signInReq === null ? null : <LazySignInAgain request={signInReq} onSignedIn={meta.signedIn} />}
        </HubStoreContext.Provider>
      </HubMetaContext.Provider>
    </SessionContext.Provider>
  );
}

/**
 * The chat that was open when the app was last closed, over the chats list, where it was scrolled to: the app opens
 * where it was left, as Messages does, rather than on the list.
 */
const reopenedState = (reopen: Session["reopen"]): InitialState | undefined =>
  reopen === undefined
    ? undefined
    : {
        index: 1,
        routes: [
          { name: "Home", params: undefined },
          { name: "Chat", params: { key: reopen.key, at: { offset: reopen.at.offset, rows: reopen.at.rows } } },
        ],
      };

const RootStack = createNativeStackNavigator<RootParams>();

function Root({ initialHasChat }: { readonly initialHasChat: boolean }) {
  const t = useTheme();
  const session = useSession();
  const split = splitOf(useWindowWidth());
  const wide = split !== undefined;
  const openKey = useOpenChatKey(true);
  const [asked, setAsked] = useState<Beside["asked"]>(undefined);
  const drawerRef = useRef<DrawerHandle | null>(null);
  // If Settings or New Bot was opened from an open drawer over a chat, returning back to that chat reopens the list.
  const reopenOnReturn = useRef(false);
  const [question, setQuestion] = useState<RootParams["InboxQuestion"]>();
  const [stackTop, setStackTop] = useState<{ readonly noChat: boolean; readonly canDrag: boolean }>(() => ({
    noChat: !initialHasChat,
    canDrag: initialHasChat,
  }));

  useEffect(() => {
    const sync = () => {
      if (!nav.isReady()) return;
      const routes = nav.getRootState()?.routes ?? [];
      const top = routes[routes.length - 1];
      const isHome = top === undefined || top.name === "Home";
      setQuestion(top?.name === "InboxQuestion" ? top.params as RootParams["InboxQuestion"] : undefined);
      const isDirectChat = top !== undefined && top.name === "Chat" && onHome(routes, routes.length - 1);
      setStackTop((prev) => (prev.noChat === isHome && prev.canDrag === isDirectChat ? prev : { noChat: isHome, canDrag: isDirectChat }));
      if (isDirectChat && reopenOnReturn.current) {
        reopenOnReturn.current = false;
        drawerRef.current?.open(true);
      } else if (isHome) {
        reopenOnReturn.current = false;
      }
    };
    sync();
    return nav.addListener("state", sync);
  }, []);

  useEffect(() => {
    askBeside = setAsked;
    const clear = () => {
      reopenOnReturn.current = false;
    };
    clearReopenOnReturn = clear;
    return () => {
      askBeside = null;
      if (clearReopenOnReturn === clear) clearReopenOnReturn = null;
      setDrawerOpenNotify(false);
      setAsked(undefined);
    };
  }, []);

  // Expose active drawer handle for notification / shortcut handlers.
  const handleRef = useMemo(
    () => ({
      get current() {
        return drawerRef.current;
      },
      set current(h: DrawerHandle | null) {
        drawerRef.current = h;
        activeDrawer = h;
      },
    }),
    [],
  );

  const openFromList = useCallback(
    (key: Key, messageId?: string) => {
      reopenOnReturn.current = false;
      const switched = openBeside(key, messageId, session);
      drawerRef.current?.close(false, switched);
    },
    [session],
  );

  const pushFromList = useCallback(
    (push: () => void, restoreOnBack: boolean) => {
      if (!wide && drawerRef.current?.isOpen() === true) {
        reopenOnReturn.current = restoreOnBack && !stackTop.noChat;
        drawerRef.current.close(true, true);
      }
      push();
    },
    [wide, stackTop.noChat],
  );

  const beside = useMemo(
    (): Beside => ({
      open: openFromList,
      settings: () => pushFromList(() => nav.navigate("Settings"), true),
      settingsAt: (screen) => pushFromList(() => nav.navigate("Settings", { screen, initial: screen === "ConnectModel" }), true),
      newChat: () => pushFromList(() => nav.navigate("NewProject"), true),
      report: (key, name) => pushFromList(() => nav.navigate("ChatInfo", { screen: "Artifact", params: { key, name } }), false),
      wide,
      asked,
    }),
    [openFromList, pushFromList, wide, asked],
  );

  const onDrawerOpenChange = useCallback((open: boolean) => {
    setDrawerOpenNotify(open);
  }, []);

  const chatsList = useMemo(() => <ChatsBeside />, []);
  // On the unfolded Duo the inbox takes the list's pane, leaving the full chat pane for the question.
  const list = useMemo(() => {
    if (!wide || question === undefined) return chatsList;
    return (
      <InboxSide
        current={question}
        open={(id) => nav.navigate("InboxQuestion", { key: question.key, id })}
        close={() => {
          const routes = nav.getRootState()?.routes;
          if (routes?.at(-1)?.name === "InboxQuestion") nav.dispatch(StackActions.pop(routes.at(-2)?.name === "Inbox" ? 2 : 1));
        }}
      />
    );
  }, [wide, question, chatsList]);

  return (
    <BesideContext.Provider value={beside}>
      <BesideOpenKeyContext.Provider value={openKey}>
        <DrawerLayout
          split={split}
          canDrag={stackTop.canDrag}
          noChat={stackTop.noChat}
          list={list}
          onOpenChange={onDrawerOpenChange}
          handleRef={handleRef}
        >
          {/* A screen under another (the chats list under a chat) doesn't draw again while it's covered (ui/Covered.tsx):
              on a busy workspace the state changes several times a second. */}
          {/* Each screen keeps out of the iPhone Duo's side strip (ui/StripRoom.tsx), but those holding a stack of their
              own, whose screens keep out themselves, and the chat, which puts its buttons in the strip. */}
          <RootStack.Navigator screenLayout={stripRoom} screenListeners={{ transitionEnd: firstScreen }} screenOptions={{ headerTintColor: t.label, contentStyle: { backgroundColor: t.bg }, freezeOnBlur: true }}>
            <RootStack.Screen name="Home" component={Home} layout={coveredRoom} options={{ headerShown: false, title: "Chats" }} />
            <RootStack.Screen name="Settings" component={SettingsScreens} layout={coveredRoom} options={{ headerShown: false }} />
            {/* One screen per chat, and per live screen: opening another pushes it, never swaps the open one's in place.
                Beside the list (wide or swipe-aside drawer), one picked there takes the open one's place at once without
                a push transition, and one straight on Home has no native back swipe to Home. */}
            <RootStack.Screen
              name="Chat"
              getComponent={() => (require("./src/screens/Chat") as typeof import("./src/screens/Chat")).Chat}
              layout={coveredRoom}
              getId={({ params }) => params.key}
              options={({ route, navigation }) => ({
                ...chatScreenOptions(t),
                ...infoOptions(t, () => nav.navigate("ChatInfo", { screen: "Info", params: { key: route.params.key } })),
                ...(besideList(navigation.getState().routes, route.key) ? { animation: "none" as const, gestureEnabled: false, headerBackVisible: false } : {}),
              })}
            />
            {/* What waits in a chat, over it, and one question of it: the chat's own bar, strip and room (screens/inbox). */}
            <RootStack.Screen name="Inbox" getComponent={() => (require("./src/screens/inbox/Inbox") as typeof import("./src/screens/inbox/Inbox")).Inbox} layout={ownRoom} options={{ ...chatScreenOptions(t), title: "Inbox" }} />
            <RootStack.Screen name="InboxQuestion" getComponent={() => (require("./src/screens/inbox/Question") as typeof import("./src/screens/inbox/Question")).InboxQuestion} layout={ownRoom} options={{ ...chatScreenOptions(t), title: "", ...(wide ? { headerBackVisible: false, gestureEnabled: false, animation: "none" as const } : {}) }} />
            <RootStack.Screen name="Screen" getComponent={() => (require("./src/screens/Screen") as typeof import("./src/screens/Screen")).Screen} getId={({ params }) => params.sessionId} options={{ headerShown: false, presentation: "fullScreenModal", gestureEnabled: false, contentStyle: { backgroundColor: t.dark ? "#000000" : t.grouped } }} />
            <RootStack.Screen name="ScreenList" getComponent={() => (require("./src/screens/ScreenList") as typeof import("./src/screens/ScreenList")).ScreenList} layout={sheetRoom} options={{ ...sheet(t, "Screens"), headerLargeTitleEnabled: false }} />
            <RootStack.Screen name="Phone" getComponent={() => (require("./src/screens/Phone") as typeof import("./src/screens/Phone")).Phone} layout={sheetRoom} options={{ ...sheet(t, "Phone"), headerLargeTitleEnabled: false }} />
            <RootStack.Screen name="BotDetails" getComponent={() => (require("./src/screens/BotCard") as typeof import("./src/screens/BotCard")).BotDetails} layout={sheetRoom} options={{ ...sheet(t, "Details"), presentation: "formSheet", sheetAllowedDetents: [0.55, 1], sheetGrabberVisible: true, headerLargeTitleEnabled: false }} />
            {manageScreens(RootStack, t)}
          </RootStack.Navigator>
        </DrawerLayout>
      </BesideOpenKeyContext.Provider>
    </BesideContext.Provider>
  );
}

/** Whether the chat whose route is `key` stands straight on Home, beside the list. */
const besideList = (routes: readonly { name: string; key: string }[], key: string): boolean =>
  onHome(
    routes,
    routes.findIndex((r) => r.key === key),
  );

/**
 * A chat picked in the list beside the chat's pane: the one open already takes the new params (a search hit in it),
 * any other takes the pane's whole stack, over Home, in place of whatever was there.
 * Returns true when switching to another chat (so the closing drawer doesn't mark the previous chat read).
 */
const openBeside = (key: Key, messageId: string | undefined, session: Session): boolean => {
  if (!nav.isReady()) return false;
  const routes = nav.getRootState()?.routes ?? [];
  const top = routes[routes.length - 1];
  if (top?.name === "Chat" && openChatKey(routes) === key) {
    if (messageId !== undefined) nav.navigate("Chat", { key, messageId, tap: ++taps });
    return false;
  }
  const params = messageId === undefined ? { key } : { key, messageId, tap: ++taps };
  session.openChat(key);
  const home = routes[0];
  nav.reset({ index: 1, routes: [home ?? { name: "Home" }, { name: "Chat", params }] } as Parameters<typeof nav.reset>[0]);
  return true;
};

/** The chat open in the root stack while the list is beside it, so the list marks its row. */
const useOpenChatKey = (on: boolean): Key | undefined => {
  const [key, setKey] = useState<Key | undefined>(undefined);
  useEffect(() => {
    if (!on) return;
    const read = () => setKey(nav.isReady() ? openChatKey(nav.getRootState()?.routes ?? []) : undefined);
    read();
    return nav.addListener("state", read);
  }, [on]);
  return on ? key : undefined;
};

/** Home: the chats list, or beside the list, what the chat's pane shows with no chat open. */
function Home() {
  return useBeside() === null ? <ChatsHome /> : <NoChatOpen />;
}

/** The chat's pane with no chat in it, as Messages' on an iPad: its own ground, and one quiet line. */
function NoChatOpen() {
  const t = useTheme();
  // Centred in the room the iPhone Duo's side strip leaves (ui/StripRoom.tsx), its ground under the strip too.
  const strip = useStrip();
  return (
    <View style={[styles.fill, styles.center, { backgroundColor: t.thread, paddingLeft: strip?.left ?? 0, paddingRight: strip?.right ?? 0 }]}>
      <Text style={[type.subhead, { color: t.tertiary }]}>No chat selected</Text>
    </View>
  );
}

/**
 * The chats list in the pane beside the chat: a navigation tree of its own, for its bars, whose chats, Settings and +
 * go to the root stack beside it (Chats reads them from useBeside).
 */
function ChatsBeside() {
  const t = useTheme();
  const listBg = useDrawerListGround() ?? t.bg;
  const theme = useMemo(() => {
    const base = navigationTheme(t);
    return listBg === t.bg ? base : { ...base, colors: { ...base.colors, background: listBg } };
  }, [t, listBg]);
  return (
    <NavigationIndependentTree>
      <NavigationContainer theme={theme}>
        <ChatsHome beside />
      </NavigationContainer>
    </NavigationIndependentTree>
  );
}

const ChatsStack = createNativeStackNavigator<ChatsParams>();
const SettingsStack = createNativeStackNavigator<SettingsParams>();

/**
 * The chats list in a stack of its own, whose bar and toolbar (ui/Toolbar.tsx) slide away under a chat. `beside` the
 * chat on iOS, the list draws its own bars (screens/BesideBars.tsx) and iOS's stays hidden, with nothing in it.
 */
function ChatsHome({ beside = false }: { beside?: boolean }) {
  const t = useTheme();
  const listBg = useDrawerListGround() ?? t.bg;
  const empty = useHubSelect((state) => state.projects !== undefined && Object.keys(state.projects).length === 0);
  const swiped = useSwipeGroup();
  return (
    <SwipeGroup swipes={swiped}>
      {/* A touch on the screen away from the rows closes the open one: the list's space, and the native bars' avatar,
          +, filters button and search field, which only a view around the navigator hears. */}
      <View style={styles.fill} onTouchStart={swiped.touched}>
        <ChatsStack.Navigator screenLayout={stripRoom} screenOptions={{ headerTintColor: t.label, headerShadowVisible: false, contentStyle: { backgroundColor: listBg }, ...(Platform.OS === "ios" ? {} : { headerStyle: { backgroundColor: listBg } }) }}>
          <ChatsStack.Screen name="Chats" navigationKey={empty ? "empty" : "list"} component={Chats} options={beside ? { headerShown: false } : empty ? {} : { headerSearchBarOptions: { ...searchBar, ...searchColors(t) }, ...newChatOptions(t, () => nav.navigate("NewProject")) }} />
        </ChatsStack.Navigator>
      </View>
    </SwipeGroup>
  );
}

/**
 * Settings, from the avatar on Chats: a stack of its own with its large title, as the chat's Info, and a way back.
 * Devices (a new sign-in's notification), About and the first run's pages are pushed over it with a small title; the
 * Vault with a large title of its own, as iOS's Passwords, its items pushed over it and its forms as sheets.
 */
function SettingsScreens() {
  const t = useTheme();
  const root = useNavigation();
  const stripBars = useStripBars(t.grouped);
  const documentBars = useStripBars(t.bg);
  // A page with a large title of its own has the Settings page's bar, not a pushed page's ground: iOS 26 draws a large
  // title invisible over a bar with a ground, a blank gap where Connections' title stood (W822). Elsewhere, as pushed.
  const large = (title: string): NativeStackNavigationOptions => ({
    ...pushed(t, title),
    headerLargeTitleEnabled: true,
    ...(Platform.OS === "ios" ? { headerStyle: {}, headerLargeStyle: {}, ...stripBars } : {}),
  });
  return (
    <SettingsStack.Navigator screenLayout={coveredStripRoom} screenOptions={{ ...largeTitle(t), contentStyle: { backgroundColor: t.grouped }, ...stripBars }}>
      {/* Settings is a document (List.tsx plain sections): on the page's own ground, not the grouped one. */}
      <SettingsStack.Screen name="Settings" getComponent={() => (require("./src/screens/Settings") as typeof import("./src/screens/Settings")).Settings} options={{ ...backTo(t, () => root.goBack()), contentStyle: { backgroundColor: t.bg }, ...documentBars }} />
      <SettingsStack.Screen name="Bots" getComponent={() => (require("./src/screens/BotSettings") as typeof import("./src/screens/BotSettings")).Bots} options={{ ...pushed(t, "Bots"), headerLargeTitleEnabled: false, ...documentBars }} />
      <SettingsStack.Screen name="Bot" getComponent={() => (require("./src/screens/BotSettings") as typeof import("./src/screens/BotSettings")).Bot} options={({ route }) => ({ ...pushed(t, route.params.title), headerLargeTitleEnabled: false, ...documentBars })} />
      <SettingsStack.Screen name="Devices" getComponent={() => (require("./src/screens/Devices") as typeof import("./src/screens/Devices")).Devices} options={{ ...pushed(t, "Devices"), headerLargeTitleEnabled: false }} />
      <SettingsStack.Screen name="Billing" getComponent={() => (require("./src/screens/Billing") as typeof import("./src/screens/Billing")).Billing} options={large("Billing")} />
      <SettingsStack.Screen name="AgentConnector" getComponent={() => (require("./src/screens/AgentConnector") as typeof import("./src/screens/AgentConnector")).AgentConnector} options={large("Agent connector")} />
      <SettingsStack.Screen name="ConnectorConnection" getComponent={() => (require("./src/screens/AgentConnector") as typeof import("./src/screens/AgentConnector")).ConnectorConnection} options={({ route }) => ({ ...pushed(t, route.params.name), headerLargeTitleEnabled: false })} />
      <SettingsStack.Screen name="ConnectModel" getComponent={() => (require("./src/screens/FirstRun") as typeof import("./src/screens/FirstRun")).ConnectModel} options={({ navigation }) => ({ ...pushed(t, "Connect a model"), headerLargeTitleEnabled: false, ...(navigation.getState().index === 0 ? backTo(t, () => root.goBack()) : {}) })} />
      <SettingsStack.Screen name="Claude" getComponent={() => (require("./src/screens/Claude") as typeof import("./src/screens/Claude")).Claude} options={{ ...pushed(t, "Anthropic"), headerLargeTitleEnabled: false }} />
      <SettingsStack.Screen name="Google" getComponent={() => (require("./src/screens/Google") as typeof import("./src/screens/Google")).Google} options={{ ...pushed(t, "Google"), headerLargeTitleEnabled: false }} />
      <SettingsStack.Screen name="OpenAI" getComponent={() => (require("./src/screens/OpenAI") as typeof import("./src/screens/OpenAI")).OpenAI} options={{ ...pushed(t, "OpenAI"), headerLargeTitleEnabled: false }} />
      <SettingsStack.Screen name="Vault" getComponent={() => (require("./src/screens/vault/Vault") as typeof import("./src/screens/vault/Vault")).Vault} options={large("Vault")} />
      <SettingsStack.Screen name="About" getComponent={() => (require("./src/screens/Licences") as typeof import("./src/screens/Licences")).About} options={{ ...pushed(t, "About"), headerLargeTitleEnabled: false }} />
      <SettingsStack.Screen name="Licence" getComponent={() => (require("./src/screens/Licences") as typeof import("./src/screens/Licences")).Licence} options={({ route }) => ({ ...pushed(t, route.params.name), headerLargeTitleEnabled: false })} />
      <SettingsStack.Screen name="VaultItem" getComponent={() => (require("./src/screens/vault/VaultItem") as typeof import("./src/screens/vault/VaultItem")).VaultItem} options={{ ...pushed(t, ""), headerLargeTitleEnabled: false }} />
      <SettingsStack.Screen name="VaultEdit" getComponent={() => (require("./src/screens/vault/VaultEdit") as typeof import("./src/screens/vault/VaultEdit")).VaultEdit} layout={sheetRoom} options={{ ...sheet(t, ""), headerLargeTitleEnabled: false }} />
      <SettingsStack.Screen name="VaultImport" getComponent={() => (require("./src/screens/vault/VaultImport") as typeof import("./src/screens/vault/VaultImport")).VaultImport} layout={sheetRoom} options={{ ...sheet(t, "Import from 1Password"), headerLargeTitleEnabled: false }} />
      <SettingsStack.Screen name="VaultMove" getComponent={() => (require("./src/screens/vault/VaultMove") as typeof import("./src/screens/vault/VaultMove")).VaultMove} layout={sheetRoom} options={{ ...sheet(t, ""), headerLargeTitleEnabled: false }} />
    </SettingsStack.Navigator>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  center: { alignItems: "center", justifyContent: "center" },
});

/** Mounted only when EXPO_PUBLIC_FLEETD_PERF=1: records native UI-thread and JS-thread frame intervals into open-perf.json. */
function PerfFrameProbe() {
  useEffect(startJsFrameMeter, []);
  const acc = useSharedValue({ span: 0, n: 0, d20: 0, d33: 0, max: 0, stall: 0 });
  useFrameCallback((info) => {
    const dt = info.timeSincePreviousFrame;
    if (dt === null || dt <= 0 || dt >= 2000) return;
    const s = acc.value;
    const span = s.span + dt;
    const n = s.n + 1;
    const d20 = s.d20 + (dt > 20 ? 1 : 0);
    const d33 = s.d33 + (dt > 33.34 ? 1 : 0);
    const max = dt > s.max ? dt : s.max;
    const stall = s.stall + (dt > 16.7 ? dt - 16.7 : 0);
    if (span >= 500) {
      runOnJS(recordUiFrames)(span, n, d20, d33, max, stall);
      acc.value = { span: 0, n: 0, d20: 0, d33: 0, max: 0, stall: 0 };
    } else {
      acc.value = { span, n, d20, d33, max, stall };
    }
  }, true);
  return null;
}
