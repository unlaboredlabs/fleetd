// The OS side of push.ts, through expo-notifications with the platforms' own push (APNs, FCM), never Expo's service:
// the device token, Android's channels, the background task that opens and posts an Android notification, the
// notification buttons and what they do, the app icon's badge, what a tap opens, what shows while the app is open (not
// the chat on screen) and what goes once read. index.ts loads this module first,
// so the task and the button handler exist when the OS starts the app in the background for an FCM data message or a
// button. iOS shows its notifications through the Notification Service Extension instead.
import * as Device from "expo-device";
import * as Notifications from "expo-notifications";
import * as TaskManager from "expo-task-manager";
import { useEffect } from "react";
import { AppState, Platform } from "react-native";
import { webSocketTransport } from "./hub/socket";
import {
  act,
  actOf,
  androidShown,
  CATEGORIES,
  CATEGORY_SUMMARIES,
  CHANNELS,
  chatsFor,
  getLiveClient,
  inApp,
  opensRoute,
  readClears,
  pushedPayload,
  setLiveClient,
  tapRoute,
  withHub,
  type Acted,
  type Channel,
  type HubLink,
  type PushDeps,
  type Route,
  type Shown,
} from "./push";
import { parseCached } from "./cache";
import { diskCache } from "./cacheStore";
import type { PushChats } from "./desktop";
import { getPrefs, onPrefs } from "./prefsStore";
import type { Session } from "./session";
import { switchesNow } from "./notifySwitchesStore";
import { TEST_NOTIFICATION } from "./notifySwitches";
import type { KeyPair } from "./seal";
import type { Key } from "./store";
import { loadPaired, loadPushDevice, loadPushKeys, pushKeys, savePushDevice } from "./vault";

const TASK = "fleetd-push";

/** The chat on screen, whose notifications don't show while the app is open (push.ts inApp). */
let onScreen: Key | null = null;

/** The hub the app has open: whose chats are its own, and what was read there and not sent yet. Null when the OS started the app for a notification alone. */
let open: { readonly hub: string; readonly session: Session } | null = null;
export const setOpenHub = (now: typeof open): void => {
  open = now;
};

/** This phone's muted and unread chats of `hub`, never another hub's: its chats as the app has them, else as it last did. */
const chatsOf = (hub: string): PushChats => {
  const prefs = getPrefs();
  if (prefs.muted.length === 0 && prefs.unread.length === 0) return { muted: [], unread: [] };
  const projects = (open?.hub === hub ? open.session.state.projects : undefined) ?? parseCached(diskCache.load(), hub)?.projects;
  return chatsFor(prefs, (key) => projects?.[key] !== undefined);
};

/** In-memory cache of the phone's push keypair to avoid repeated SecureStore + X25519 derivation per notification. */
let cachedKeys: KeyPair | null = null;
const getKeys = async (fresh = false): Promise<KeyPair | null> => {
  if (!fresh && cachedKeys !== null) return cachedKeys;
  const loaded = await loadPushKeys();
  cachedKeys = loaded;
  return loaded;
};

export const pushDeps: PushDeps = {
  platform: Platform.OS === "ios" ? "ios" : "android",
  deviceName: Device.deviceName ?? (Platform.OS === "ios" ? "iPhone" : "Android phone"),
  keys: async () => {
    const pair = await pushKeys();
    cachedKeys = pair;
    return pair;
  },
  token: async () => {
    // Never asks in the screens run's simulator build (mac.yml's ios screens, app/mobile/scripts/screens.sh): its
    // driver can't answer a system prompt on the iPhone Duo simulator. Unset, and so gone, in every other build.
    if (process.env.EXPO_PUBLIC_FLEETD_SCREENS === "1") return null;
    // Never asks: iOS's prompt comes only from the app's own question first (NotifyAsk) or Settings' Notifications row
    // (askNotifications). Until it's allowed, the phone isn't registered.
    if (!(await Notifications.getPermissionsAsync()).granted) return null;
    const token = await Notifications.getDevicePushTokenAsync();
    return typeof token.data === "string" ? token.data : null;
  },
  onToken: (listener) => {
    const sub = Notifications.addPushTokenListener((token) => {
      if (typeof token.data === "string") listener(token.data);
    });
    return () => sub.remove();
  },
  saveDevice: savePushDevice,
  loadDevice: loadPushDevice,
  notify: switchesNow,
  chats: () => (open === null ? { muted: [], unread: [] } : chatsOf(open.hub)),
  onScreen: (key) => {
    onScreen = key;
  },
  onClient: setLiveClient,
};

/** Settings' Send a test: one shown now on this phone, whatever the switches say. */
export const sendTest = async (): Promise<void> => {
  await channels();
  await Notifications.scheduleNotificationAsync({ content: { ...TEST_NOTIFICATION, data: {} }, trigger: Platform.OS === "android" ? { channelId: "other" satisfies Channel } : null });
};

/** iOS's (or Android's) own prompt, asked once the person chose to turn notifications on: whether they're allowed. */
export const askNotifications = async (): Promise<boolean> => (await Notifications.requestPermissionsAsync()).granted;

let channelsPromise: Promise<void> | null = null;
const channels = (): Promise<void> => {
  if (channelsPromise !== null) return channelsPromise;
  channelsPromise = Promise.all(
    Object.entries(CHANNELS).map(([id, channel]) =>
      Notifications.setNotificationChannelAsync(id, {
        name: channel.name,
        importance: channel.sound ? Notifications.AndroidImportance.HIGH : Notifications.AndroidImportance.LOW,
        sound: channel.sound ? "default" : null,
        enableVibrate: channel.sound,
      }),
    ),
  )
    .then(() => undefined)
    .catch((err) => {
      channelsPromise = null;
      throw err;
    });
  return channelsPromise;
};

const post = async (shown: Shown): Promise<void> => {
  await channels();
  await Notifications.scheduleNotificationAsync({
    ...(shown.id === undefined ? {} : { identifier: shown.id }),
    content: {
      title: shown.title,
      body: shown.body,
      // The payload too, for its buttons: Android's notification is the app's own, never seen by the relay.
      data: { ...(shown.route === undefined ? {} : { route: shown.route }), payload: shown.payload },
      ...(shown.category === undefined ? {} : { categoryIdentifier: shown.category }),
      ...(shown.badge === undefined ? {} : { badge: shown.badge }),
      priority: shown.urgent ? Notifications.AndroidNotificationPriority.MAX : Notifications.AndroidNotificationPriority.HIGH,
    },
    trigger: { channelId: shown.channel satisfies Channel },
  });
};

const link = async (): Promise<HubLink | null> => {
  const paired = await loadPaired();
  return paired === null ? null : { hub: paired.hub, key: paired.key, transport: webSocketTransport, liveClient: getLiveClient, chats: () => chatsOf(paired.hub) };
};

const newId = (): string => `n${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;

/** Responses already acted on: iOS hands a button's response to the listener and keeps it as the last one too. */
const acted = new Set<string>();

/**
 * A button on a notification (Approve, Deny, Reply), with the app in front, behind or started for it: acts with this
 * phone's key, then puts the outcome where the notification was (same id, no sound) and sets the badge. A tap and
 * Review open the app instead (useTappedRoute).
 */
const onResponse = async (response: Notifications.NotificationResponse): Promise<void> => {
  const request = response.notification.request;
  const once = `${request.identifier}/${response.actionIdentifier}/${String(response.notification.date)}`;
  if (opensRoute(response.actionIdentifier, Notifications.DEFAULT_ACTION_IDENTIFIER) || acted.has(once)) return;
  acted.add(once);
  const trigger = request.trigger as { payload?: unknown } | null;
  let payload = pushedPayload(trigger?.payload, request.content.data, null);
  if (payload === null) {
    payload = pushedPayload(trigger?.payload, request.content.data, await getKeys());
    if (payload === null && cachedKeys !== null) payload = pushedPayload(trigger?.payload, request.content.data, await getKeys(true));
  }
  const a = payload === null ? undefined : actOf(response.actionIdentifier, response.userText, payload);
  const hub = await link();
  if (payload === null || a === undefined || hub === null) return;
  show(request.identifier, await act(a, payload, hub, newId));
};

const show = (identifier: string, { followUp, badge }: Acted): void => {
  if (badge !== undefined) void Notifications.setBadgeCountAsync(badge);
  // A reply sent: gone, as in Messages (Android otherwise keeps it spinning).
  if (followUp === null) return void Notifications.dismissNotificationAsync(identifier);
  void Notifications.scheduleNotificationAsync({
    identifier,
    content: {
      title: followUp.title,
      body: followUp.body,
      sound: false,
      data: followUp.route === undefined ? {} : { route: followUp.route },
      ...(badge === undefined ? {} : { badge }),
    },
    trigger: Platform.OS === "android" ? { channelId: "quiet" satisfies Channel } : null,
  });
};

/** The buttons, one category at a time: each call reads the registered set and writes it back, so calls at once keep only the last. */
const categories = async (): Promise<void> => {
  for (const [id, actions] of Object.entries(CATEGORIES)) {
    await Notifications.setNotificationCategoryAsync(
      id,
      actions.map((a) => ({ ...a, options: { ...a.options } })),
      { categorySummaryFormat: CATEGORY_SUMMARIES[id as keyof typeof CATEGORIES] },
    );
  }
};

/** Where a shown notification goes, as a tap would. */
const routeOfShown = (request: Notifications.NotificationRequest, keys: KeyPair | null): Route | undefined =>
  tapRoute(request.content.data, (request.trigger as { payload?: unknown } | null)?.payload, keys);

/** Chats read, here or on another device: their messages go from Notification Center, as Messages clears a conversation once read. */
const clearRead = async (read: readonly Key[]): Promise<void> => {
  const presented = await Notifications.getPresentedNotificationsAsync();
  if (presented.length === 0) return;
  let keys: KeyPair | null | undefined;
  const dismiss: string[] = [];
  for (const n of presented) {
    let route = routeOfShown(n.request, null);
    if (route === undefined) {
      if (keys === undefined) keys = await getKeys();
      route = routeOfShown(n.request, keys);
    }
    if (read.some((key) => readClears(route, key))) dismiss.push(n.request.identifier);
  }
  if (dismiss.length > 0) await Promise.all(dismiss.map((id) => Notifications.dismissNotificationAsync(id)));
};

/** The badge again from the hub, once it has what was read here: as the app goes behind, after the person acted in it. */
const refreshBadge = async (): Promise<void> => {
  const hub = await link();
  if (hub === null) return;
  const r = await withHub(hub, async (client) => {
    if (open?.hub === hub.hub) {
      await open.session.sendReads((tool, input) => client.call(tool, input));
      // Left before its list came: which chats muted here are its own isn't known yet.
      if (open?.session.state.projects === undefined) return undefined;
    }
    return client.call("push_badge", { chats: chatsOf(hub.hub) });
  });
  if (r.ok && r.value?.ok === true) await Notifications.setBadgeCountAsync(r.value.output.badge);
};

// Android: every FCM data message, in the foreground, in the background or with the app closed. Its only data is
// `c`; one that doesn't open (another key, a newer version, a stranger with the token) shows nothing. With the app
// behind or closed, a button's response comes here too.
TaskManager.defineTask<Notifications.NotificationTaskPayload>(TASK, async ({ data }) => {
  if (Platform.OS !== "android") return;
  if ("actionIdentifier" in data) return onResponse(data);
  let shown = androidShown(data, await getKeys());
  if (shown === null && cachedKeys !== null) shown = androidShown(data, await getKeys(true));
  if (shown?.payload.kind === "badge") {
    // The icon's number alone: something was read or answered on another device.
    if (shown.badge !== undefined) await Notifications.setBadgeCountAsync(shown.badge);
  } else if (shown !== null) await post(shown);
});

/**
 * At launch: the buttons, the background task, what the app shows while it is open (what the task posted; not the
 * raw data message) and the button handler, also for the response that started the app.
 */
export const setUpNotifications = (): void => {
  Notifications.setNotificationHandler({
    handleNotification: async (n) => {
      const words = (n.request.content.title ?? "") !== "" || (n.request.content.body ?? "") !== "";
      // The chat on screen only counts while the app is in front: Android's task posts with it behind too.
      const looking = AppState.currentState === "active" ? onScreen : null;
      let route: Route | undefined;
      if (words && looking !== null) {
        route = routeOfShown(n.request, null);
        if (route === undefined) route = routeOfShown(n.request, await getKeys());
      }
      const show = words && (looking === null || inApp(route, looking));
      return { shouldShowBanner: show, shouldShowList: show, shouldPlaySound: show && n.request.content.sound !== null, shouldSetBadge: true };
    },
  });
  void categories();
  Notifications.addNotificationResponseReceivedListener((r) => void onResponse(r));
  const last = Notifications.getLastNotificationResponse();
  if (last !== null && last !== undefined) void onResponse(last);
  AppState.addEventListener("change", (s) => {
    if (s === "background") void refreshBadge();
  });
  // Read further (the chat open at its newest, Mark as Read, or on another device): not a chat seen for the first time.
  onPrefs((now, was) => {
    // Another sign-in's marks, as it is shown, were read before.
    if (now.read === was.read || now.readOwner !== was.readOwner) return;
    const read = Object.entries(now.read).flatMap(([key, seq]) => (seq > (was.read[key] ?? Infinity) ? [key] : []));
    if (read.length > 0) void clearRead(read).catch(() => undefined);
  });
  if (Platform.OS === "android") {
    void channels();
    void Notifications.registerTaskAsync(TASK);
  }
};

/** Routes the last notification tapped, also the one that launched the app, once: it is cleared once read. */
export const useTappedRoute = (onRoute: (route: Route) => void): void => {
  const response = Notifications.useLastNotificationResponse();
  useEffect(() => {
    if (response === null || response === undefined) return;
    Notifications.clearLastNotificationResponse();
    // A button acts from the notification (onResponse); only a tap or Review opens a screen.
    if (!opensRoute(response.actionIdentifier, Notifications.DEFAULT_ACTION_IDENTIFIER)) return;
    const request = response.notification.request;
    const trigger = request.trigger as { payload?: unknown } | null;
    const direct = tapRoute(request.content.data, trigger?.payload, null);
    if (direct !== undefined) {
      onRoute(direct);
      return;
    }
    void getKeys().then(async (keys) => {
      let route = tapRoute(request.content.data, trigger?.payload, keys);
      if (route === undefined && cachedKeys !== null) route = tapRoute(request.content.data, trigger?.payload, await getKeys(true));
      if (route !== undefined) onRoute(route);
    });
    // Once per response: the screen's callback changes with each render.
  }, [response]);
};
