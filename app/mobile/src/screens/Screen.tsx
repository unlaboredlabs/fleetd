// A project's or agent's live screen, full screen over its chat: the page as its agent sees it, who has control, and the one
// control that matters (Take Over, or Hand Back once it's yours). Opened from the screen's card in the chat, from the
// push that says its agent needs you, or as a screen of your own (New Screen, which is yours from its start and ends
// with End Screen).
//
// It watches the screen through the hub (browser_watch) as the desktop's live view does, drawing at most MAX_FPS frames
// a second, two images stacked so a new frame never flashes while it decodes. Pinch zooms about the fingers, two
// fingers move the zoomed page. Yours, one finger drives the page (screen.ts): a tap clicks, a drag scrolls, a touch
// held a moment presses and drags, for a slider or a press-and-hold check; the keyboard button types into the page.
// Leaving while it's yours asks whether to hand it back first, so its agent isn't left waiting. A browser that's yours
// has Safari's moves too: tap its site at the top to type where it goes (screen.ts addressOf), reload beside it, and
// back and forward by the keyboard button. A phone screen of yours has its control strip over those actions
// (DeviceStrip), and when its device turns or a Duo opens, the page turns or grows to its new shape (turn.ts). A phone
// screen shows inside its own device (DeviceFrame): in 3D by default, a drag while you watch turning it.
import type { NativeStackScreenProps } from "@react-navigation/native-stack";
import { StatusBar } from "expo-status-bar";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentRef } from "react";
import { ActionSheetIOS, ActivityIndicator, Alert, AppState, Image, Platform, Pressable, StyleSheet, Text, TextInput, View, type LayoutChangeEvent } from "react-native";
import { GestureDetector, usePanGesture, usePinchGesture, useSimultaneousGestures } from "react-native-gesture-handler";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import Animated, { useAnimatedStyle, useSharedValue, withSpring } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { scheduleOnRN } from "react-native-worklets";
import { bodyOf, flatOf, moveOf, noPageYet, poseOf, turnBetween, zoomAbout, type BrowserFrame, type BrowserInput } from "../desktop";
import { shallowEqual, useHubSelect, useSession, type RootParams } from "../hubContext";
import { addressable, addressOf, ASKED_AGAIN, cardOf, clampView, controlLine, controlOf, ENDED_ASKING, ENTER, FramePacer, hostOf, KeyField, KIND_WORD, MAX_ZOOM, NAVIGATE, PageTouches, pixelsPerPoint, toFrame, type Navigation, type Size } from "../screen";
import { shape, space, type, useTheme } from "../theme";
import { useAnnounce } from "../ui/announce";
import { Avatar } from "../ui/Avatar";
import { Glass, GlassGroup } from "../ui/Glass";
import { haptics } from "../ui/haptics";
import { Icon } from "../ui/Icon";
import { DeviceFrame } from "./DeviceFrame";
import { DeviceStrip } from "./DeviceStrip";
import { PhoneDock } from "./PhoneDock";
import { orbit, phoneMode, recordingLine, showEndInMenu, stageFrame, turnScale, turnTransform, type FrameSlots } from "./phoneView";
import { usePhonePane } from "./usePhonePane";
import { useReduceMotion } from "../ui/motion";
import type { MenuItem } from "../ui/Menu";
import { useAskAgain } from "./ScreenCards";
import { PerfStrip } from "./PerfCard";
import { PerfMeter, setPerfOpen, usePerfOpen, useScreenPerf } from "../screenPerf";

const SETTLE = { damping: 26, stiffness: 260, mass: 1 } as const;
/**
 * Where the page goes in `box` for a picture of `size`: a phone screen's device (its body, pose and frame, the picture
 * inside its bezel), else the picture itself fitted to the box; and the picture's points per pixel there.
 */
function layoutOf(kind: "ios" | "android" | undefined, model: string | undefined, fold: string | undefined, orientation: string | undefined, size: Size | undefined, box: Size, flat: boolean) {
  const frame = size ?? { width: 1280, height: 800 };
  const body = bodyOf(kind, model, size);
  const pose = body === undefined ? undefined : poseOf(body, fold, orientation, size);
  const shape = flat || body === undefined || pose === undefined ? undefined : flatOf(body, pose);
  const deviceWidth = shape === undefined ? 0 : Math.min(box.width, box.height * shape.aspect);
  const device = shape === undefined ? undefined : { width: deviceWidth, height: deviceWidth / shape.aspect };
  const bezel = shape === undefined ? 0 : deviceWidth * shape.bezelX;
  const fitted = Math.min(box.width / frame.width, box.height / frame.height);
  const page = device === undefined ? { width: frame.width * fitted, height: frame.height * fitted } : { width: device.width - 2 * bezel, height: device.height - 2 * bezel };
  return { body, pose, device: flat ? page : device, page, fit: page.width / frame.width };
}

/** A device pose's turn (deviceModel's roll, anticlockwise) as the orientation word turn.ts reads. */
const ROLL_WORD: Readonly<Record<number, string>> = { 0: "portrait", 90: "landscape_left", [-90]: "landscape_right", 180: "portrait_upside_down" };
/** How far past its bounds a pinch goes before it springs back. */
const OVERZOOM = 1.25;
/** The page's corners at rest, inset from the screen's edges. */
const PAGE_RADIUS = shape.block;
/** How long the touch hint shows once the page is yours. */
const HINT_MS = 4000;

/** Metadata extracted from live frames that actually affects Screen chrome or device geometry. */
interface FrameMeta {
  readonly width: number | undefined;
  readonly height: number | undefined;
  readonly url: string | undefined;
  readonly control: BrowserFrame["control"] | undefined;
  readonly hasFrame: boolean;
}

const EMPTY_FRAME_META: FrameMeta = { width: undefined, height: undefined, url: undefined, control: undefined, hasFrame: false };

/**
 * Isolated live-frame store shared between Screen and its ScreenFrames leaf(s) (1 on phone/browser, 2 on Duo).
 * Keeps 15-30 fps JPEG frame updates strictly inside ScreenFrames so Screen, DeviceFrame (10 Reanimated planes),
 * DeviceStrip, PhoneDock, and GestureDetector render 0 times/sec while video streams.
 */
class FrameChannel {
  #slots: FrameSlots = { top: "a" };
  #newest: BrowserFrame | undefined = undefined;
  #loads = new WeakMap<BrowserFrame, number>();
  readonly #listeners = new Set<() => void>();
  copies = 1;
  meter: PerfMeter | undefined = undefined;
  onMoveTo: (frame: BrowserFrame) => void = () => {};
  onFresh: (fresh: boolean) => void = () => {};
  onError: (isNewest: boolean) => void = () => {};
  onMeta: (next: FrameMeta) => void = () => {};

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  getSlots = (): FrameSlots => this.#slots;

  get newestUrl(): string | undefined {
    return this.#newest?.url;
  }

  #emit(): void {
    for (const listener of this.#listeners) listener();
  }

  #shown(): BrowserFrame | undefined {
    return (this.#slots[this.#slots.top] ?? this.#slots.a ?? this.#slots.b)?.frame;
  }

  #syncMeta(frame: BrowserFrame): void {
    const sized = this.#shown() ?? frame;
    this.onMeta({
      width: sized.width,
      height: sized.height,
      url: frame.url,
      control: frame.control,
      hasFrame: true,
    });
  }

  offer(frame: BrowserFrame, watch: number): void {
    this.#newest = frame;
    const shown = this.#shown();
    // Skip re-decoding and remounting an identical static frame (common on idle simulator streams).
    if (
      shown !== undefined &&
      this.#slots.loading !== true &&
      shown.width === frame.width &&
      shown.height === frame.height &&
      shown.jpegB64 === frame.jpegB64
    ) {
      this.meter?.drawn(frame);
      this.onMoveTo(frame);
      this.onFresh(true);
      this.#syncMeta(frame);
      return;
    }
    const next = stageFrame(this.#slots, frame, watch);
    if (next !== this.#slots) {
      this.#slots = next;
      this.#emit();
    }
    this.#syncMeta(frame);
  }

  loaded(slot: "a" | "b", frame: BrowserFrame): void {
    const n = (this.#loads.get(frame) ?? 0) + 1;
    this.#loads.set(frame, n);
    if (n < this.copies) return;
    if (n === this.copies) this.meter?.drawn(frame);
    if (frame === this.#newest) {
      this.onMoveTo(frame);
      this.onFresh(true);
    }
    if (this.#slots[slot]?.frame === frame && this.#slots.top !== slot && frame === this.#newest) {
      this.#slots = { ...this.#slots, top: slot, loading: false };
      this.#emit();
      this.#syncMeta(frame);
    }
  }

  failed(frame: BrowserFrame): void {
    this.onError(frame === this.#newest);
  }

  stopWatch(): void {
    this.#newest = undefined;
    this.onFresh(false);
  }
}

/** Leaf component that renders only the 2 stacked JPEG frame images, re-rendering independently of Screen/DeviceFrame. */
const ScreenFrames = memo(function ScreenFrames({
  channel,
  ended,
  connectingText,
  noPage,
}: {
  channel: FrameChannel;
  ended: boolean;
  connectingText: string;
  /** Words in place of a browser no page was opened in, which is one white rectangle. */
  noPage: string | undefined;
}) {
  const t = useTheme();
  const slots = useSyncExternalStore(channel.subscribe, channel.getSlots);
  const shownFrame = (slots[slots.top] ?? slots.a ?? slots.b)?.frame;
  const image = (slot: "a" | "b") => {
    const imageSlot = slots[slot];
    if (imageSlot === undefined) return null;
    const f = imageSlot.frame;
    return (
      <Image
        key={`${slot}:${imageSlot.key}`}
        source={{ uri: `data:image/jpeg;base64,${f.jpegB64}` }}
        onLoad={() => channel.loaded(slot, f)}
        onError={() => channel.failed(f)}
        fadeDuration={0}
        style={[StyleSheet.absoluteFill, { zIndex: slots.top === slot ? 1 : 0 }]}
        accessibilityIgnoresInvertColors
      />
    );
  };
  return (
    <>
      {image("a")}
      {image("b")}
      {shownFrame === undefined && !ended ? (
        <View style={styles.center}>
          <ActivityIndicator color={t.secondary} />
          <Text style={[type.footnote, { color: t.secondary }]}>{connectingText}</Text>
        </View>
      ) : null}
      {shownFrame !== undefined && noPage !== undefined && !ended ? (
        <View style={[styles.center, styles.noPage, { backgroundColor: t.dark ? "#1C1C1E" : "#FFFFFF" }]}>
          <Text style={[type.footnote, styles.centerText, { color: t.secondary }]}>{noPage}</Text>
        </View>
      ) : null}
    </>
  );
});

export function Screen({ navigation, route }: NativeStackScreenProps<RootParams, "Screen">) {
  const t = useTheme();
  const insets = useSafeAreaInsets();
  const session = useSession();
  const { key, sessionId } = route.params;
  // Narrow subscription: Screen ignores all other chats, messages, orders, and requests.
  const slice = useHubSelect(
    (s) => ({
      project: s.projects?.[key],
      listed: s.screens[key]?.find((sc) => sc.sessionId === sessionId),
      screensLoaded: s.screens[key] !== undefined,
      live: s.hub.phase === "live",
      canNavigate: s.hub.phase === "live" && s.hub.features?.includes(NAVIGATE) === true,
    }),
    shallowEqual,
  );
  const project = slice?.project;
  const who = project?.title ?? "Its agent";
  const listed = slice?.listed;
  const screensLoaded = slice?.screensLoaded === true;
  const hubLive = slice?.live === true;
  const hubCanNavigate = slice?.canNavigate === true;
  const card = listed === undefined ? undefined : cardOf(listed);
  const ended = listed !== undefined && listed.state !== "live";
  const phoneKind = card?.kind === "ios" || card?.kind === "android" ? card.kind : undefined;
  const simulator = phoneKind !== undefined && listed?.phone !== true;
  const pane = usePhonePane(simulator && !ended);
  const reduce = useReduceMotion();
  const [active, setActive] = useState(AppState.currentState === "active");
  const [fresh, setFresh] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [delayed, setDelayed] = useState(false);
  const connected = active && hubLive;
  const watching = !ended && (!simulator || connected);
  useEffect(() => {
    if (!simulator) return;
    const sub = AppState.addEventListener("change", (phase) => setActive(phase === "active"));
    setActive(AppState.currentState === "active");
    return () => sub.remove();
  }, [simulator]);
  useEffect(() => {
    setDelayed(false);
    if (!simulator || !watching || fresh) return;
    const timer = setTimeout(() => setDelayed(true), 5000);
    return () => clearTimeout(timer);
  }, [simulator, watching, fresh, attempt]);

  // Read its screens when they aren't known yet (a push opened it straight away).
  useEffect(() => {
    if (!screensLoaded) void session.readScreens(key);
  }, [session, key, screensLoaded]);

  // Isolated frame channel: JPEG frame arrivals update ScreenFrames directly without re-rendering Screen or DeviceFrame.
  const [channel] = useState(() => new FrameChannel());
  const watchId = useRef(0);
  const [frameMeta, setFrameMeta] = useState<FrameMeta>(EMPTY_FRAME_META);
  // The performance card's counts, only while it is open.
  const perfOn = usePerfOpen();
  const meter = useMemo(() => (perfOn ? new PerfMeter() : undefined), [perfOn, sessionId]);
  channel.meter = meter;
  const perfNow = useScreenPerf(meter);
  // Every measure under the strip, while the person keeps it open.
  const [perfMore, setPerfMore] = useState(false);
  const moveTo = useRef<(frame: BrowserFrame) => void>(() => {});
  channel.onMoveTo = (f) => moveTo.current(f);
  channel.onFresh = (next) => setFresh((prev) => (prev === next ? prev : next));
  channel.onError = (isNewest) => {
    if (simulator && isNewest) {
      setFresh(false);
      setDelayed(true);
    }
  };
  channel.onMeta = (next) => {
    setFrameMeta((prev) =>
      prev.width === next.width &&
      prev.height === next.height &&
      prev.url === next.url &&
      prev.control === next.control &&
      prev.hasFrame === next.hasFrame
        ? prev
        : next,
    );
  };
  useEffect(() => {
    if (!watching) return;
    const watch = ++watchId.current;
    const pacer = new FramePacer<BrowserFrame>((f) => channel.offer(f, watch));
    const off = session.onFrame((f) => {
      if (f.sessionId !== sessionId) return;
      channel.meter?.arrived(f);
      pacer.offer(f);
    });
    session.watch(sessionId);
    return () => {
      off();
      pacer.stop();
      channel.stopWatch();
      session.watch(null);
    };
  }, [session, sessionId, watching, attempt, channel]);

  const control = controlOf(listed, frameMeta.control === undefined ? undefined : { control: frameMeta.control });
  const yours = control === "human";
  const [inspecting, setInspecting] = useState(false);
  const mode = phoneMode(control, fresh && connected && !ended, inspecting);
  const driving = simulator ? mode === "drive" : yours && !ended;
  useEffect(() => {
    if (!yours) setInspecting(false);
  }, [yours]);
  const own = card?.own === true;
  // It ended while it asked you, before you took it over: Ask Again, until you did.
  const endedAsking = ended ? card?.endedAsking : undefined;
  const askAgain = useAskAgain(session);

  // Taking over and handing back, with the hub's word on how it went.
  const [asking, setAsking] = useState<"human" | "agent" | "end" | null>(null);
  const setControl = useCallback(
    async (to: "human" | "agent"): Promise<boolean> => {
      setAsking(to);
      const r = await session.control(sessionId, to);
      setAsking(null);
      if (r.ok) {
        haptics.success();
        return true;
      }
      haptics.warning();
      Alert.alert(to === "human" ? "Couldn't Take Over" : "Couldn't Hand Back", r.error.message);
      // It may have ended meanwhile: the list as the hub has it now, so the view says so.
      void session.readScreens(key);
      return false;
    },
    [session, sessionId, key],
  );
  const end = useCallback(async () => {
    setAsking("end");
    const r = await session.call("screen_end", { sessionId });
    setAsking(null);
    if (!r.ok) return Alert.alert("Couldn't End the Screen", r.error.message);
    haptics.success();
    void session.readScreens(key);
    navigation.goBack();
  }, [session, sessionId, key, navigation]);

  // Leaving while it's yours: hand it back first, or keep it (the card in the chat still opens it).
  const close = () => {
    if (!yours || own || ended) return navigation.goBack();
    const title = `Hand back to ${who}?`;
    const message = `${who} waits while you have control.`;
    const back = () => void setControl("agent").then((ok) => ok && navigation.goBack());
    if (Platform.OS === "ios") {
      ActionSheetIOS.showActionSheetWithOptions({ title, message, options: ["Hand Back", "Keep Control", "Cancel"], cancelButtonIndex: 2 }, (i) => {
        if (i === 0) back();
        if (i === 1) navigation.goBack();
      });
    } else {
      Alert.alert(title, message, [
        { text: "Cancel", style: "cancel" },
        { text: "Keep Control", onPress: () => navigation.goBack() },
        { text: "Hand Back", onPress: back },
      ]);
    }
  };

  // The page's box and the frame's size, which the gestures read on the UI thread.
  const [box, setBox] = useState<Size>({ width: 1, height: 1 });
  // The page takes the shape of the picture that shows (the one on top), never of one still loading under it: a device
  // that took the new shape a frame early would stretch the old picture across it.
  const frameSize: Size = useMemo(() => ({ width: frameMeta.width ?? 1280, height: frameMeta.height ?? 800 }), [frameMeta.width, frameMeta.height]);
  // A phone screen's device around its picture (DeviceFrame): the frame fits the box, the picture inside its bezel;
  // any other screen's picture fits the box itself. The picture's shape says which device and how it stands.
  const [three, setThree] = useState(true);
  const flat = simulator && !three;
  const placed = useCallback(
    (size: Size | undefined) => layoutOf(phoneKind, listed?.model, listed?.fold, listed?.orientation, size, box, flat),
    [phoneKind, listed?.model, listed?.fold, listed?.orientation, box, flat],
  );
  const { body, pose, device, page, fit } = useMemo(
    () => placed(frameMeta.hasFrame ? frameSize : undefined),
    [placed, frameMeta.hasFrame, frameSize],
  );
  channel.copies = body?.kind === "duo" ? 2 : 1;
  const yaw = useSharedValue(0);
  const pitch = useSharedValue(0);
  const turnsV = useSharedValue(false);
  useEffect(() => {
    turnsV.value = three && device !== undefined;
  }, [turnsV, three, device]);
  const boxV = useSharedValue<Size>(box);
  const frameV = useSharedValue({ ...frameSize, fit });
  const onLayout = (e: LayoutChangeEvent) => {
    const next = { width: e.nativeEvent.layout.width, height: e.nativeEvent.layout.height };
    setBox(next);
    boxV.value = next;
  };
  const zoom = useSharedValue(1);
  const x = useSharedValue(0);
  const y = useSharedValue(0);
  const front = useCallback((animate: boolean) => {
    const reset = (to: number) => animate && !reduce ? withSpring(to, SETTLE) : to;
    yaw.value = reset(0);
    pitch.value = reset(0);
    zoom.value = reset(1);
    x.value = reset(0);
    y.value = reset(0);
  }, [reduce, yaw, pitch, zoom, x, y]);
  useLayoutEffect(() => {
    frameV.value = { ...frameSize, fit };
    if (simulator) front(false);
  }, [frameV, frameSize, fit, simulator, front, three]);
  const settle = () => {
    "worklet";
    const v = clampView(boxV.value, frameV.value, { zoom: zoom.value, x: x.value, y: y.value }, frameV.value.fit);
    zoom.value = withSpring(v.zoom, SETTLE);
    x.value = withSpring(v.x, SETTLE);
    y.value = withSpring(v.y, SETTLE);
  };
  const multi = useSharedValue(false);
  const pinch = usePinchGesture({
    onActivate: () => {
      "worklet";
      multi.value = true;
    },
    onUpdate: (e) => {
      "worklet";
      const to = Math.min(MAX_ZOOM * OVERZOOM, Math.max(1 / OVERZOOM, zoom.value * e.scaleChange));
      x.value = zoomAbout(x.value, e.focalX - boxV.value.width / 2, zoom.value, to);
      y.value = zoomAbout(y.value, e.focalY - boxV.value.height / 2, zoom.value, to);
      zoom.value = to;
    },
    onFinalize: () => {
      "worklet";
      settle();
    },
  });
  const pan = usePanGesture({
    minPointers: 2,
    onUpdate: (e) => {
      "worklet";
      x.value += e.changeX;
      y.value += e.changeY;
    },
    onFinalize: () => {
      "worklet";
      settle();
    },
  });

  // One finger. Its gesture runs on the UI thread, where what it captured stays as the view first drew it (the page
  // not yet yours): it only moves the zoomed page while you watch (yoursV, a shared value) and hands each touch to the
  // JS thread, where PageTouches (screen.ts) reads whether the page is yours as the touch lands.
  const latest = useRef({ driving, box, frameSize, fit });
  latest.current = { driving, box, frameSize, fit };
  const yoursV = useSharedValue(driving);
  useLayoutEffect(() => {
    yoursV.value = driving;
    if (driving && simulator) front(false);
  }, [yoursV, driving, simulator, front]);
  const touches = useMemo(
    () =>
      new PageTouches({
        yours: () => latest.current.driving,
        where: (px, py) => {
          const { box: b, frameSize: f, fit: k } = latest.current;
          return { at: { x: px, y: py }, frame: toFrame({ x: px, y: py }, b, f, { zoom: zoom.value, x: x.value, y: y.value }, k), t: Date.now() };
        },
        scale: () => pixelsPerPoint(latest.current.box, latest.current.frameSize, { zoom: zoom.value, x: x.value, y: y.value }, latest.current.fit),
        send: (input) => {
          session.input(sessionId, input);
          if (input.kind === "mouse" && input.action === "pressed") haptics.tap();
        },
      }),
    [session, sessionId, zoom, x, y],
  );
  const touchDown = useCallback((px: number, py: number) => touches.down(px, py), [touches]);
  const touchMove = useCallback((px: number, py: number, pointers: number) => touches.move(px, py, pointers), [touches]);
  const touchUp = useCallback((px: number, py: number) => touches.up(px, py), [touches]);
  const touchPinch = useCallback(() => touches.pinch(), [touches]);
  const one = usePanGesture({
    minDistance: 0,
    maxPointers: 1,
    // A second finger ends this gesture before any update counts two: its touch says so first.
    onTouchesDown: (e) => {
      "worklet";
      multi.value = e.numberOfTouches > 1;
      if (multi.value) scheduleOnRN(touchPinch);
    },
    onTouchesCancel: () => {
      "worklet";
      scheduleOnRN(touchPinch);
    },
    onBegin: (e) => {
      "worklet";
      if (yoursV.value && e.numberOfPointers === 1) scheduleOnRN(touchDown, e.x, e.y);
    },
    onUpdate: (e) => {
      "worklet";
      if (multi.value || e.numberOfPointers > 1) return;
      if (yoursV.value) {
        scheduleOnRN(touchMove, e.x, e.y, e.numberOfPointers);
        return;
      }
      // A device in 3D at rest turns under the finger; zoomed in, the finger moves the page.
      if (turnsV.value && zoom.value < 1.01) {
        if (simulator) {
          const angle = orbit(yaw.value, pitch.value, e.changeX, e.changeY);
          yaw.value = angle.yaw;
          pitch.value = angle.pitch;
          return;
        }
        yaw.value = Math.max(-80, Math.min(80, yaw.value + e.changeX * 0.5));
        pitch.value = Math.max(-50, Math.min(50, pitch.value - e.changeY * 0.5));
        return;
      }
      if (!simulator || zoom.value > 1) {
        x.value += e.changeX;
        y.value += e.changeY;
      }
    },
    onFinalize: (e) => {
      "worklet";
      if (multi.value) scheduleOnRN(touchPinch);
      else scheduleOnRN(touchUp, e.x, e.y);
      if (!yoursV.value && !multi.value) settle();
      if (!simulator) {
        yaw.value = withSpring(0, SETTLE);
        pitch.value = withSpring(0, SETTLE);
      }
    },
  });
  // Handed back, ended or closed mid-touch: the finger lets go.
  useEffect(() => {
    if (!driving) touches.release();
  }, [driving, touches]);
  useEffect(() => () => touches.release(), [touches]);
  const gestures = useSimultaneousGestures(pinch, pan, one);
  const moved = useAnimatedStyle(() => ({ transform: [{ translateX: x.value }, { translateY: y.value }, { scale: zoom.value }] }));

  // The keyboard: a hidden field whose changes go to the page (screen.ts KeyField); put away, a new empty one.
  const keys = useRef<ComponentRef<typeof TextInput>>(null);
  const [field] = useState(() => new KeyField());
  const [fieldKey, setFieldKey] = useState(0);
  const [typing, setTyping] = useState(false);
  const toggleKeys = () => {
    haptics.tap();
    if (typing) keys.current?.blur();
    else keys.current?.focus();
  };
  const send = (inputs: readonly BrowserInput[]) => {
    if (!driving) return;
    for (const input of inputs) session.input(sessionId, input);
  };
  useEffect(() => {
    if (!driving) keys.current?.blur();
  }, [driving]);

  // The address bar: the site at the top becomes a field while you type where the page goes.
  const [editing, setEditing] = useState(false);
  const [address, setAddress] = useState("");
  const go = (to: Navigation) => {
    haptics.tap();
    session.input(sessionId, to);
  };
  // A touch, typing or page move the hub refused (a hub or node without page moves, a screen no longer yours): said,
  // never dropped.
  const [refused, setRefused] = useState<string | null>(null);
  useAnnounce(refused === null ? undefined : `The page didn't take that. ${refused}`);
  useEffect(
    () =>
      session.onInputError((e) => {
        haptics.warning();
        setRefused(e.message);
      }),
    [session],
  );
  useEffect(() => {
    if (refused === null) return;
    const timer = setTimeout(() => setRefused(null), HINT_MS);
    return () => clearTimeout(timer);
  }, [refused]);
  const submitAddress = () => {
    const url = addressOf(address);
    setEditing(false);
    if (url === null) return haptics.warning();
    go({ kind: "navigate", url });
  };

  // The touch hint, once each time the page becomes yours.
  const [hint, setHint] = useState(false);
  useEffect(() => {
    if (!yours || simulator) return setHint(false);
    setHint(true);
    const timer = setTimeout(() => setHint(false), HINT_MS);
    return () => clearTimeout(timer);
  }, [yours, simulator]);

  // The page at rest: the whole frame, fit in the box, its corners rounded. When its device turns or a Duo opens, it
  // turns or grows to its new shape from where it stood (the orientation, a moment ahead of the frame, says which way).
  const spin = useSharedValue(0);
  const growX = useSharedValue(1);
  const growY = useSharedValue(1);
  const stood = useRef<{ page: Size; orientation: string | undefined } | null>(null);
  // A device's turn is its pose's, read from the picture itself (deviceModel): the session's orientation can come late
  // or early, and a fold (a Duo opened, folded, stood as a laptop) is not a turn: it grows to its new shape, the
  // device's own halves moving (DeviceFrame).
  const orientation = pose === undefined ? listed?.orientation : ROLL_WORD[pose.roll];
  // Where it stands now, for the next picture's move.
  useEffect(() => {
    stood.current = { page: { width: page.width, height: page.height }, orientation };
  });
  moveTo.current = (frame) => {
    const was = stood.current;
    if (was === null || reduce || flat) return;
    const next = placed({ width: frame.width, height: frame.height });
    const turnedTo = next.pose === undefined ? listed?.orientation : ROLL_WORD[next.pose.roll];
    const move = moveOf(was.page, next.page, turnBetween(was.orientation, turnedTo));
    if (move === null) return;
    if (move.kind === "turn") {
      spin.value = move.degrees;
      growX.value = move.scale;
      growY.value = move.scale;
    } else {
      // Grown from the old size keeping the new shape's proportions: scaled apart, a Duo opening (its tall cover to its
      // wide inner display) would squash the picture for the move's first frames.
      const k = Math.min(move.scaleX, move.scaleY);
      growX.value = k;
      growY.value = k;
    }
    spin.value = withSpring(0, SETTLE);
    growX.value = withSpring(1, SETTLE);
    growY.value = withSpring(1, SETTLE);
  };
  const turningDuo = simulator && pose?.panel === "inner" ? device : undefined;
  const turning = useAnimatedStyle(() => {
    const scale = turningDuo && turnScale(boxV.value, turningDuo, spin.value, growX.value);
    return { transform: turnTransform(flat, spin.value, scale ?? growX.value, scale ?? growY.value) };
  });
  const host = hostOf(frameMeta.url);
  const canGo = addressable(hubCanNavigate, card?.kind, control, ended);
  const keyboardUp = typing || editing;
  useEffect(() => {
    if (!canGo) setEditing(false);
  }, [canGo]);
  const kind = card === undefined ? "screen" : KIND_WORD[card.kind];
  const connecting = simulator ? !fresh : control === "agent" && card?.reason === undefined && !frameMeta.hasFrame;
  let status = controlLine(control, who, own);
  if (ended) status = "Ended";
  else if (simulator && !connected) status = "Reconnecting…";
  else if (connecting) status = simulator && delayed ? "Waiting for a frame…" : "Connecting…";
  else if (simulator && mode === "inspect") status = "Inspecting. Touches stay here";
  useAnnounce(status);
  const ground = t.dark ? "#000000" : t.grouped;
  // The iPhone Duo unfolded has no top inset (its status is a column at the side): the bar stands where iOS stands its
  // own bars there, not against the window's edge.
  const barTop = insets.top > 0 ? insets.top : BAR_TOP_BARE;
  // A phone screen of yours has its control strip over the actions, which the touch hint stands clear of.
  const strip = !simulator && yours && !ended && listed !== undefined && phoneKind !== undefined && (listed.controls?.length ?? 0) > 0;
  const model = listed?.model ?? (phoneKind === "ios" ? "iPhone" : "Android");
  const togglePerf = () => {
    haptics.tap();
    setPerfOpen(!perfOn);
    setPerfMore(false);
  };
  const toggleMode = () => {
    haptics.tap();
    setThree(!three);
  };
  const angle = (degrees: number) => {
    front(false);
    yaw.value = reduce ? degrees : withSpring(degrees, SETTLE);
  };
  const viewItems: MenuItem[] = [];
  if (!driving && three) {
    viewItems.push({ label: "View Left Side", icon: "rotateLeft", onPress: () => angle(42) }, { label: "View Right Side", icon: "rotateRight", onPress: () => angle(-42) });
  }
  if (driving) viewItems.push({ label: three ? "Show Flat" : "Show in 3D", icon: three ? "flat" : "threeD", onPress: toggleMode });
  viewItems.push(
    { label: "Zoom In", icon: "plus", onPress: () => { front(false); zoom.value = reduce ? 2 : withSpring(2, SETTLE); } },
    { label: "Fit Display", icon: "scan", onPress: () => front(true) },
    { label: perfOn ? "Hide Performance" : "Performance", icon: "perf", onPress: togglePerf },
  );
  if (showEndInMenu(own, connected, driving) && asking === null) {
    viewItems.push({ label: "End Screen", icon: "stop", destructive: true, onPress: () => void end() });
  }
  const phoneAction = () => {
    if (mode === "waiting") {
      if (delayed && connected) return { label: "Retry", press: () => { setAttempt((value) => value + 1); void session.readScreens(key); } };
      return undefined;
    }
    if (mode === "inspect") return { label: "Control", press: () => setInspecting(false) };
    if (driving) return own
      ? { label: "End Screen", press: () => void end(), busy: asking === "end", destructive: true }
      : { label: "Hand Back", press: () => void setControl("agent"), busy: asking === "agent" };
    if (control === "handing_back") return undefined;
    return { label: "Take Over", press: () => void setControl("human"), busy: asking === "human" };
  };
  const hintLine = driving ? "Tap or swipe to control. Pinch to zoom." : flat ? "Pinch to zoom. Drag to pan." : "Drag to turn. Pinch to zoom.";
  const paneEdge = pane === undefined ? undefined : { left: pane.left + pane.gap + space.lg };
  const laptopBar = simulator && !pane && insets.top === 0 && box.width >= 500 && (insets.left > 0 || insets.right > 0);

  const connectingText = `Connecting to ${who}'s ${kind}…`;
  const noPage = simulator || yours || !frameMeta.hasFrame ? undefined : noPageYet(frameMeta.url, own);
  const pageContent = useMemo(
    () => <ScreenFrames channel={channel} ended={ended} connectingText={connectingText} noPage={noPage} />,
    [channel, ended, connectingText, noPage],
  );
  const deviceScreen = useMemo(() => <View style={styles.fill}>{pageContent}</View>, [pageContent]);
  const onScreensChanged = useCallback(() => void session.readScreens(key), [session, key]);

  return (
    <View style={[styles.fill, { backgroundColor: ground }]}>
      <StatusBar style={t.dark ? "light" : "dark"} />
      <KeyboardAvoidingView behavior="padding" style={styles.fill}>
        <View style={[styles.stage, { paddingTop: barTop + BAR + space.sm, paddingBottom: space.sm }, simulator && { paddingTop: barTop + 50, paddingHorizontal: 4, paddingBottom: 4 }, pane && { paddingTop: Math.max(insets.top, space.md), paddingBottom: Math.max(insets.bottom, space.md), marginRight: pane.right + pane.gap }]}>
          <GestureDetector gesture={gestures}>
            <View
              style={styles.box}
              onLayout={onLayout}
              accessible
              accessibilityLabel={`${who}'s ${kind}${host === "" ? "" : `, ${host}`}. ${simulator ? hintLine : yours ? "Tap to click, drag to scroll, touch and hold to drag." : "Pinch to zoom."}`}
            >
              <Animated.View style={[device ?? page, moved]}>
                {device !== undefined && body !== undefined && pose !== undefined ? (
                  <Animated.View style={turning}>
                    <DeviceFrame body={body} pose={pose} size={device} three={three} folds={!driving} yaw={yaw} pitch={pitch} screen={deviceScreen} />
                  </Animated.View>
                ) : (
                  <Animated.View
                    style={[
                      styles.page,
                      { borderRadius: PAGE_RADIUS, backgroundColor: t.dark ? "#1C1C1E" : "#FFFFFF" },
                      flat ? { borderRadius: 0 } : yours && { borderColor: t.accent, borderWidth: 2 },
                      turning,
                    ]}
                  >
                    {pageContent}
                  </Animated.View>
                )}
              </Animated.View>
            </View>
          </GestureDetector>
          {ended ? (
            <View style={[StyleSheet.absoluteFill, styles.center]} pointerEvents="none">
              <Glass appear style={styles.endedGlass}>
                <Text style={[type.headline, styles.centerText, { color: t.label }]}>{endedAsking === undefined ? "This screen has ended" : `${ENDED_ASKING}.`}</Text>
                <Text style={[type.footnote, styles.centerText, { color: t.secondary }]}>
                  {endedAsking === undefined
                    ? simulator ? recordingLine(listed) : "Its recording is in the desktop app, under Screens."
                    : endedAsking.askedAgain
                      ? `${ASKED_AGAIN}.`
                      : "Ask its agent to open a new one and ask you again."}
                </Text>
              </Glass>
            </View>
          ) : null}
        </View>

        {/* What it asks of you, under the bar, while it waits for you. */}
        {card?.reason !== undefined && !ended ? (
          <View style={[styles.ask, { top: barTop + BAR + space.md }, paneEdge]}>
            <Glass appear style={styles.askGlass}>
              <View style={styles.askIcon}>
                <Icon name="hand" size={ASK_ICON} color={t.warning} />
              </View>
              <View style={styles.askText}>
                <Text style={[type.subhead, styles.strong, { color: t.label }]}>{`${who} needs you`}</Text>
                <Text style={[type.subhead, { color: t.label }]}>{card.reason}</Text>
              </View>
            </Glass>
          </View>
        ) : null}

        {/* The performance strip, over the page under the bar: the page stays where it is. Opened, a tap outside closes it. */}
        {perfOn && !ended && perfMore ? <Pressable style={StyleSheet.absoluteFill} accessibilityLabel="Close the measures" onPress={() => setPerfMore(false)} /> : null}
        {perfOn && !ended ? (
          <View style={[styles.perf, { top: barTop + BAR + space.sm }, paneEdge]} pointerEvents="box-none">
            <PerfStrip now={perfNow} kind={card?.kind} open={perfMore} onOpen={setPerfMore} />
          </View>
        ) : null}

        {/* The bar: close, and who it is and who drives. */}
        <View style={[styles.bar, { top: barTop }, simulator && styles.phoneBar, laptopBar && styles.laptopBar, paneEdge]} pointerEvents="box-none">
          <Glass interactive style={simulator ? styles.phoneRound : styles.round}>
            <Pressable accessibilityRole="button" accessibilityLabel="Close" style={styles.roundHit} onPress={close}>
              <Icon name="close" size={20} color={t.label} weight="semibold" />
            </Pressable>
          </Glass>
          {simulator ? (
            <View accessible accessibilityRole="header" style={styles.phoneTitle}>
              <Text style={[type.callout, styles.strong, { color: t.label }]} numberOfLines={1} maxFontSizeMultiplier={1.2}>{model}</Text>
              <Text style={[type.caption, { color: t.secondary }]} numberOfLines={1} maxFontSizeMultiplier={1.2} accessibilityLiveRegion="polite">{status}</Text>
            </View>
          ) : editing ? (
            <Glass style={[styles.title, styles.field]}>
              <TextInput
                value={address}
                onChangeText={setAddress}
                onSubmitEditing={submitAddress}
                onBlur={() => setEditing(false)}
                autoFocus
                selectTextOnFocus
                keyboardType="url"
                returnKeyType="go"
                autoCorrect={false}
                autoCapitalize="none"
                spellCheck={false}
                autoComplete="off"
                textContentType="URL"
                clearButtonMode="while-editing"
                placeholder="Search or enter address"
                placeholderTextColor={t.tertiary}
                selectionColor={t.accent}
                keyboardAppearance={t.dark ? "dark" : "light"}
                accessibilityLabel="Address"
                style={[type.body, styles.fieldInput, { color: t.label }]}
              />
            </Glass>
          ) : (
            <Pressable
              disabled={!canGo}
              accessibilityRole={canGo ? "button" : "header"}
              accessibilityHint={canGo ? "Type where the page goes" : undefined}
              onPress={() => {
                haptics.tap();
                keys.current?.blur();
                setAddress(channel.newestUrl ?? "");
                setEditing(true);
              }}
              style={({ pressed }) => [styles.titleHit, pressed && styles.pressed]}
            >
              <Glass style={styles.title}>
                <Avatar name={who} size={28} picture={project} />
                <View style={styles.titleText}>
                  <Text style={[type.headline, { color: t.label }]} numberOfLines={1} maxFontSizeMultiplier={1.3}>
                    {host === "" ? (canGo ? "Enter an address" : who) : host}
                  </Text>
                  <Text style={[type.caption2, { color: yours ? t.accent : t.secondary }]} numberOfLines={1} maxFontSizeMultiplier={1.3} accessibilityLiveRegion="polite">
                    {status}
                  </Text>
                </View>
              </Glass>
            </Pressable>
          )}
          {simulator && !ended && listed !== undefined ? (
            <DeviceStrip screen={listed} name={model} three={three} onThree={setThree} onChanged={onScreensChanged} menu={{ driving, items: viewItems }} />
          ) : editing || ended ? null : (
            <Glass interactive style={styles.round}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Performance"
                accessibilityState={{ selected: perfOn }}
                style={styles.roundHit}
                onPress={togglePerf}
              >
                <Icon name="perf" size={19} color={perfOn ? t.accent : t.label} weight="semibold" />
              </Pressable>
            </Glass>
          )}
          {canGo && !editing ? (
            <Glass interactive style={styles.round}>
              <Pressable accessibilityRole="button" accessibilityLabel="Reload the page" style={styles.roundHit} onPress={() => go({ kind: "reload" })}>
                <Icon name="reload" size={19} color={t.label} weight="semibold" />
              </Pressable>
            </Glass>
          ) : editing || ended ? (
            <View style={styles.round} />
          ) : null}
        </View>

        {/* An input the hub refused. */}
        {refused === null ? null : (
          <View style={[styles.ask, { top: barTop + BAR + space.md }, paneEdge]} accessibilityLiveRegion="assertive">
            <Glass appear style={styles.askGlass}>
              <View style={styles.askIcon}>
                <Icon name="error" size={ASK_ICON} color={t.danger} />
              </View>
              <View style={styles.askText}>
                <Text style={[type.subhead, styles.strong, { color: t.label }]}>The page didn't take that</Text>
                <Text style={[type.subhead, { color: t.label }]}>{refused}</Text>
              </View>
            </Glass>
          </View>
        )}

        {/* The touch hint, a moment after it's yours. */}
        {hint && !typing ? (
          <View style={[styles.hint, { bottom: insets.bottom + TOOLBAR + space.lg + (strip ? STRIP : 0) }]} pointerEvents="none">
            <Glass appear style={styles.hintGlass}>
              <Text style={[type.footnote, { color: t.label }]}>Tap to click. Drag to scroll. Hold to drag.</Text>
            </Glass>
          </View>
        ) : null}

        {/* The one control, and the keyboard while it's yours. */}
        <View style={[styles.toolbar, { paddingBottom: keyboardUp ? space.sm : Math.max(insets.bottom, space.md) }, pane && { position: "absolute", right: 0, bottom: 0, width: pane.right }]} pointerEvents="box-none">
          {pane && !typing ? <Text style={[type.subhead, styles.paneHint, { color: t.secondary }]}>{hintLine}</Text> : null}
          {strip && listed !== undefined && card !== undefined ? (
            <DeviceStrip screen={listed} name={listed.model ?? (card.kind === "ios" ? "iPhone" : "Android")} three={three} onThree={setThree} onChanged={onScreensChanged} />
          ) : null}
          {ended && endedAsking?.askedAgain === false ? (
            <Action label="Ask Again" icon="hand" prominent busy={askAgain.busy} onPress={() => void askAgain.run(sessionId).then((ok) => ok && navigation.goBack())} />
          ) : ended ? (
            <Action label="Done" onPress={() => navigation.goBack()} prominent />
          ) : simulator ? (
            <PhoneDock
              three={three}
              driving={driving}
              typing={typing}
              onFront={() => { haptics.tap(); front(true); }}
              onMode={toggleMode}
              onInspect={() => { haptics.tap(); setInspecting(true); }}
              onKeys={toggleKeys}
              action={phoneAction()}
            />
          ) : yours ? (
            <GlassGroup style={styles.row} spacing={10}>
              {canGo ? (
                <Glass interactive style={styles.pair}>
                  <Pressable accessibilityRole="button" accessibilityLabel="Back a page" style={styles.roundHit} onPress={() => go({ kind: "back" })}>
                    <Icon name="pageBack" size={19} color={t.label} weight="semibold" />
                  </Pressable>
                  <Pressable accessibilityRole="button" accessibilityLabel="Forward a page" style={styles.roundHit} onPress={() => go({ kind: "forward" })}>
                    <Icon name="pageForward" size={19} color={t.label} weight="semibold" />
                  </Pressable>
                </Glass>
              ) : null}
              <Glass interactive style={styles.round}>
                <Pressable accessibilityRole="button" accessibilityLabel={typing ? "Hide the keyboard" : "Type on the page"} accessibilityState={{ selected: typing }} style={styles.roundHit} onPress={toggleKeys}>
                  <Icon name={typing ? "keyboardHide" : "keyboard"} size={20} color={typing ? t.accent : t.label} />
                </Pressable>
              </Glass>
              {own ? (
                <Action label="End Screen" icon="close" destructive busy={asking === "end"} onPress={() => void end()} />
              ) : (
                <Action label="Hand Back" icon="handBack" prominent busy={asking === "agent"} onPress={() => void setControl("agent")} />
              )}
            </GlassGroup>
          ) : control === "handing_back" ? (
            <Action label={`Handed Back to ${who}`} />
          ) : (
            <Action label="Take Over" icon="hand" prominent busy={asking === "human"} onPress={() => void setControl("human")} />
          )}
        </View>
        <TextInput
          key={fieldKey}
          ref={keys}
          style={styles.keys}
          onChangeText={(next) => send(field.changed(next))}
          onKeyPress={(e) => send(field.pressed(e.nativeEvent.key))}
          onSubmitEditing={() => send(ENTER)}
          submitBehavior="submit"
          onFocus={() => setTyping(true)}
          onBlur={() => {
            setTyping(false);
            field.reset();
            setFieldKey((n) => n + 1);
          }}
          autoCorrect={false}
          autoCapitalize="none"
          spellCheck={false}
          autoComplete="off"
          textContentType="none"
          keyboardAppearance={t.dark ? "dark" : "light"}
          caretHidden
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
        />
      </KeyboardAvoidingView>
    </View>
  );
}

/** A capsule of glass with its words: the screen's one action, prominent (tinted) or plain. */
function Action({ label, icon, onPress, prominent = false, destructive = false, busy = false }: { label: string; icon?: "hand" | "handBack" | "close"; onPress?: () => void; prominent?: boolean; destructive?: boolean; busy?: boolean }) {
  const t = useTheme();
  const tint = prominent ? t.accentFill : destructive ? t.danger : undefined;
  const ink = tint === undefined ? t.label : prominent ? t.onAccent : "#FFFFFF";
  return (
    <Glass interactive style={styles.action} {...(tint === undefined ? {} : { tint })}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityState={{ busy, disabled: onPress === undefined }}
        disabled={busy || onPress === undefined}
        onPress={() => {
          haptics.tap();
          onPress?.();
        }}
        style={({ pressed }) => [styles.actionHit, pressed && styles.pressed]}
      >
        {busy ? <ActivityIndicator color={ink} /> : icon === undefined ? null : <Icon name={icon} size={17} color={ink} weight="semibold" />}
        <Text style={[type.headline, { color: ink }]} numberOfLines={1}>
          {label}
        </Text>
      </Pressable>
    </Glass>
  );
}

/** The bar's height under the status bar, and the toolbar's over the home indicator. */
const BAR = 52;
/** Where the bar stands on a window with no top inset: its buttons' middle 48 pt down, as the native bars' there. */
const BAR_TOP_BARE = 48 - BAR / 2;
const TOOLBAR = 52;
/** The control strip's height and the gap under it (DeviceStrip). */
const STRIP = 54;

const ASK_ICON = 18;

const styles = StyleSheet.create({
  fill: { flex: 1 },
  stage: { flex: 1, paddingHorizontal: space.sm },
  perf: { position: "absolute", left: space.lg, right: space.lg },
  box: { flex: 1, alignItems: "center", justifyContent: "center", overflow: "hidden" },
  page: { flex: 1, overflow: "hidden", borderCurve: "continuous" },
  center: { flex: 1, alignItems: "center", justifyContent: "center", gap: space.sm },
  noPage: { ...StyleSheet.absoluteFill, zIndex: 2, paddingHorizontal: space.xl },
  centerText: { textAlign: "center" },
  endedGlass: { borderRadius: shape.float, borderCurve: "continuous", paddingHorizontal: space.xl, paddingVertical: space.lg, alignItems: "center", gap: space.xs, maxWidth: 300 },
  bar: { position: "absolute", left: space.lg, right: space.lg, height: BAR, flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm },
  round: { width: 48, height: 48, borderRadius: 48 / 2 },
  phoneBar: { height: 44, left: space.md, right: space.md },
  laptopBar: { left: 64, right: 64 },
  phoneRound: { width: 44, height: 44, borderRadius: 44 / 2 },
  phoneTitle: { flex: 1, alignItems: "center" },
  paneHint: { textAlign: "center", margin: space.lg },
  roundHit: { flex: 1, alignItems: "center", justifyContent: "center" },
  titleHit: { flexShrink: 1 },
  field: { flex: 1, paddingLeft: space.lg },
  fieldInput: { flex: 1, height: 48, paddingVertical: 0 },
  pair: { width: 96, height: 48, borderRadius: 48 / 2, flexDirection: "row" },
  title: { flexShrink: 1, flexDirection: "row", alignItems: "center", gap: space.sm, borderRadius: 48 / 2, height: 48, paddingLeft: 10, paddingRight: space.lg },
  titleText: { flexShrink: 1 },
  ask: { position: "absolute", left: space.lg, right: space.lg },
  askGlass: { flexDirection: "row", alignItems: "flex-start", gap: space.md, borderRadius: shape.float, borderCurve: "continuous", paddingHorizontal: space.lg, paddingVertical: space.md },
  // The glyph's middle on its title's line.
  askIcon: { marginTop: (type.subhead.lineHeight - ASK_ICON) / 2 },
  askText: { flex: 1, gap: 2 },
  strong: { fontWeight: "600" },
  hint: { position: "absolute", left: 0, right: 0, alignItems: "center" },
  hintGlass: { borderRadius: shape.highlight, paddingHorizontal: space.lg, paddingVertical: space.sm },
  // In the column under the page, not over it: the keyboard's padding lifts it with the page above.
  toolbar: { alignItems: "center", paddingTop: space.sm },
  row: { flexDirection: "row", alignItems: "center", gap: 10 },
  action: { height: 48, borderRadius: 48 / 2, minWidth: 180 },
  actionHit: { flex: 1, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: space.sm, paddingHorizontal: space.xl },
  pressed: { opacity: 0.6 },
  keys: { position: "absolute", width: 1, height: 1, opacity: 0, left: -10, top: -10 },
});
