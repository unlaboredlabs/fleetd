// What a bubble or a chat row does when pressed and held: on iOS, iOS's own context menu (modules/context-menu), which
// lifts the view in its shape over a blurred screen as Messages does, on the main thread with nothing for JavaScript to
// do until an action is picked; elsewhere, Menu's drawn one, the view drawn again over a blur. VoiceOver gets the same
// actions as the view's own.
import { requireNativeView } from "expo";
import { useMemo, useRef, useState, type ComponentRef, type ComponentType, type ReactNode } from "react";
import { Platform, Pressable, View, type GestureResponderEvent, type AccessibilityActionEvent, type AccessibilityState, type NativeSyntheticEvent, type PressableProps, type StyleProp, type ViewStyle } from "react-native";
import { sfSymbol } from "./Icon";
import { Menu, type MenuItem, type Rect } from "./Menu";

const EMPTY_VOICE: ReadonlyArray<{ label: string; onPress: () => void }> = [];

interface NativeProps {
  readonly actions: ReadonlyArray<{ id: string; title: string; systemImage: string; destructive: boolean; instant: boolean }>;
  readonly menuTitle?: string | undefined;
  readonly previewRadius: number;
  readonly previewColor?: string | undefined;
  readonly onAction: (e: NativeSyntheticEvent<{ id: string }>) => void;
  readonly onClosed: () => void;
  readonly style?: StyleProp<ViewStyle>;
  readonly children: ReactNode;
}

const NativeMenu: ComponentType<NativeProps> | null = Platform.OS === "ios" ? requireNativeView<NativeProps>("FleetdContextMenu") : null;

// An instant action runs while iOS's menu is still going away. A field focused under it then loses its keyboard's
// animation (the composer leaps up by the keyboard's height, the keyboard slides in after), so focus waits for it to go.
let closing: ReturnType<typeof setTimeout> | undefined;
const waiting: Array<() => void> = [];
const closed = () => {
  clearTimeout(closing);
  closing = undefined;
  for (const fn of waiting.splice(0)) fn();
};
/** Runs `fn` once no hold menu is going away: now, or as it goes. */
export const afterMenu = (fn: () => void): void => {
  if (closing === undefined) fn();
  else waiting.push(fn);
};

export function HoldMenu({
  items,
  title,
  radius,
  color,
  align = "left",
  onPress,
  glideSpeed,
  accessibilityRole,
  accessibilityLabel,
  accessibilityHint,
  accessibilityState,
  voiceActions = EMPTY_VOICE,
  style,
  preview,
  children,
}: {
  items: readonly MenuItem[];
  /** A quiet line over the actions: when a message was sent. */
  title?: string | undefined;
  /** The lifted view's corner radius. */
  radius: number;
  /** What the lifted view stands on, for a view with no ground of its own (a chat row). */
  color?: string | undefined;
  align?: "left" | "right";
  onPress?: (() => void) | undefined;
  /** For iOS chat rows and pins, the list's speed at touch-down, undefined at rest. */
  glideSpeed?: (() => number | undefined) | undefined;
  accessibilityRole?: "button" | "header" | undefined;
  accessibilityLabel?: string | undefined;
  accessibilityHint?: string | undefined;
  /** Selected: a chat row whose chat is open beside the list. */
  accessibilityState?: AccessibilityState | undefined;
  /** What VoiceOver can do inside the view, a finger's taps there (a link, a code block's Copy): after the menu's actions. */
  voiceActions?: ReadonlyArray<{ label: string; onPress: () => void }>;
  style?: PressableProps["style"];
  /** What the drawn menu lifts, when not the view as it is (a bubble without its tail); may be lazy to avoid extra work while closed. */
  preview?: ReactNode | (() => ReactNode);
  children: ReactNode;
}) {
  const ref = useRef<ComponentRef<typeof View>>(null);
  const [at, setAt] = useState<Rect | null>(null);
  const run = (label: string) => {
    for (let i = 0; i < items.length; i++) if (items[i]!.label === label) return items[i]!.onPress();
    for (let i = 0; i < voiceActions.length; i++) if (voiceActions[i]!.label === label) return voiceActions[i]!.onPress();
  };
  const a11yKey =
    items.map((m) => m.label).join("\0") + (voiceActions.length === 0 ? "" : `\x01${voiceActions.map((m) => m.label).join("\0")}`);
  const a11yActions = useMemo(
    () =>
      voiceActions.length === 0
        ? items.map((m) => ({ name: m.label, label: m.label }))
        : [...items, ...voiceActions].map((m) => ({ name: m.label, label: m.label })),
    // Labels define the static accessibility actions array; callbacks read latest items via `run`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [a11yKey],
  );
  const nativeKey = NativeMenu === null ? "" : items.map((m) => `${m.label}|${m.icon}|${m.destructive ? 1 : 0}|${m.instant ? 1 : 0}`).join("\0");
  const nativeActions = useMemo(
    () =>
      NativeMenu === null
        ? undefined
        : items.map((m) => ({ id: m.label, title: m.label, systemImage: sfSymbol(m.icon), destructive: m.destructive === true, instant: m.instant === true })),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [nativeKey],
  );
  const onA11y = (e: AccessibilityActionEvent) => run(e.nativeEvent.actionName);
  const Button = NativeMenu !== null && glideSpeed !== undefined ? GlideButton : Pressable;
  // On iOS, static bubbles (no tap handler or pressed style) need neither Pressable nor collapsable={false},
  // while keeping `accessible` true (matching Pressable's default) so VoiceOver and UIKit keep each bubble as one leaf.
  const face =
    NativeMenu !== null && onPress === undefined && typeof style !== "function" ? (
      <View
        accessible
        accessibilityRole={accessibilityRole}
        accessibilityLabel={accessibilityLabel}
        accessibilityHint={accessibilityHint}
        accessibilityState={accessibilityState}
        accessibilityActions={a11yActions}
        onAccessibilityAction={onA11y}
        style={style}
      >
        {children}
      </View>
    ) : (
      <Button
        {...(NativeMenu !== null && glideSpeed !== undefined ? { glideSpeed } : {})}
        ref={NativeMenu === null ? ref : undefined}
        collapsable={NativeMenu === null ? false : undefined}
        onPress={onPress}
        {...(NativeMenu === null && items.length > 0 ? { onLongPress: () => ref.current?.measureInWindow((x: number, y: number, width: number, height: number) => setAt({ x, y, width, height })), delayLongPress: 300 } : {})}
        accessibilityRole={accessibilityRole}
        accessibilityLabel={accessibilityLabel}
        accessibilityHint={accessibilityHint}
        accessibilityState={accessibilityState}
        accessibilityActions={a11yActions}
        onAccessibilityAction={onA11y}
        style={style}
      >
        {children}
      </Button>
    );
  if (NativeMenu !== null) {
    return (
      <NativeMenu
        actions={nativeActions!}
        menuTitle={title}
        previewRadius={radius}
        previewColor={color}
        onAction={(e) => {
          // Its close ends in about a second; the timer only stands in for a menu whose view went with it.
          if (items.some((m) => m.label === e.nativeEvent.id && m.instant === true)) closing ??= setTimeout(closed, 2000);
          run(e.nativeEvent.id);
        }}
        onClosed={closed}
      >
        {face}
      </NativeMenu>
    );
  }
  return (
    <>
      {face}
      {at === null ? null : (
        <Menu
          at={at}
          preview={<View style={color === undefined ? null : { backgroundColor: color }}>{typeof preview === "function" ? preview() : (preview ?? children)}</View>}
          items={items}
          title={title}
          align={align}
          onClose={() => setAt(null)}
        />
      )}
    </>
  );
}

/** About two and a half chat rows per second. */
const READABLE_SPEED = 200;

// During deceleration ScrollView captures the responder before Pressable can. The row still gets
// the raw touch. Remember that row and speed at touch-down, then handle just that touch in onTouchEnd.
function GlideButton({ glideSpeed, onPress, style, ...props }: PressableProps & { glideSpeed?: () => number | undefined }) {
  const [lit, setLit] = useState(false);
  const down = useRef<{ x: number; y: number; time: number; open: PressableProps["onPress"] } | null>(null);
  const cancel = () => {
    down.current = null;
    setLit(false);
  };
  const isTap = ({ nativeEvent: e }: GestureResponderEvent) => {
    const d = down.current;
    return d !== null && (Math.hypot(e.pageX - d.x, e.pageY - d.y) <= 10 && e.timestamp - d.time <= 300);
  };
  return (
    <Pressable
      {...props}
      style={lit && typeof style === "function" ? style({ pressed: true }) : style}
      onTouchStart={({ nativeEvent: e }) => {
        const speed = glideSpeed?.();
        if (speed === undefined || e.touches.length !== 1) return cancel();
        const slow = Math.abs(speed) <= READABLE_SPEED;
        down.current = { x: e.pageX, y: e.pageY, time: e.timestamp, open: slow ? onPress : undefined };
        setLit(slow);
      }}
      onTouchMove={(e) => {
        if (down.current !== null && !isTap(e)) {
          down.current.open = undefined;
          setLit(false);
        }
      }}
      onTouchCancel={cancel}
      // React dispatches a normal press before onTouchEnd. Never run both.
      onPress={(e) => { if (down.current === null) onPress?.(e); }}
      onTouchEnd={(e) => {
        if (isTap(e)) down.current?.open?.(e);
        cancel();
      }}
    />
  );
}
