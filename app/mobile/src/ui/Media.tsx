// What a message carries besides words: a picture, shown as itself with rounded corners as Messages does, which opens
// full screen to pinch, zoom and share; several pictures, folded into one strip of tiles at a fixed height, which opens
// full screen on the tile's picture to swipe through them all; and any other file, as a card with its kind, name and size that opens in
// iOS's own previewer (Quick Look), with Share in its corner. A picture's bubble reads its preview (session.preview, kept on disk), the
// viewer the picture itself; a file is read only when it is opened, in pieces that resume after a drop.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AccessibilityInfo, ActivityIndicator, Animated, FlatList, Image, Modal, Pressable, ScrollView, StyleSheet, Text, useWindowDimensions, View, type NativeScrollEvent, type NativeSyntheticEvent } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { bubble, bubbleMax, photoSize } from "../bubble";
import { fileSize } from "../chatView";
import { glyphOf, kindOf, type AttachmentGetOutput, type FileGlyph, type HubError } from "../desktop";
import { useSession } from "../hubContext";
import { imageSize } from "../imageSize";
import type { PreviewRef } from "../session";
import { openFile, shareFile } from "../shareFile";
import type { Key } from "../store";
import { space, type, useTheme, type Palette } from "../theme";
import { Glass } from "./Glass";
import { haptics } from "./haptics";
import { Icon, type IconName } from "./Icon";
import { usePaneWidth, useStrip } from "./pane";
import { SkeletonBlock } from "./Skeleton";

type PreviewResult = { readonly ok: true; readonly output: PreviewRef } | { readonly ok: false; readonly error: HubError };

/**
 * A picture's preview for its bubble, read from disk (file:// URI) or the hub: zero base64 kept in JS heap once on
 * disk. One already cached draws in its first frame; one that failed retries on tap or reconnect.
 */
const usePreview = (chatKey: Key, attachmentId: string): { got: PreviewResult | undefined; retry: () => void } => {
  const session = useSession();
  const kept = (): PreviewResult | undefined => {
    const output = session.keptPreviewUri(attachmentId);
    return output === undefined ? undefined : { ok: true, output };
  };
  const [got, setGot] = useState<PreviewResult | undefined>(kept);
  const [tries, setTries] = useState(0);
  useEffect(() => {
    const existing = kept();
    if (existing !== undefined) {
      setGot(existing);
      return;
    }
    let on = true;
    setGot(undefined);
    void session.previewUri(chatKey, attachmentId).then((out) => {
      if (on) setGot(out);
    });
    return () => {
      on = false;
    };
  }, [session, chatKey, attachmentId, tries]);
  const failed = got?.ok === false;
  const retry = useCallback(() => setTries((n) => n + 1), []);
  useEffect(() => (failed ? session.onLive(retry) : undefined), [session, failed, retry]);
  return { got, retry };
};

/** A picture the viewer pages through: its name, and the caption a lead gave it. */
export type ViewerImage = { readonly attachmentId: string; readonly name: string; readonly caption?: string | undefined };

/**
 * A picture opened full screen: the one its bubble showed (until the picture itself is read), and the strip it was
 * opened from, whose pictures a swipe pages through.
 */
export type OpenedImage = { readonly chatKey: Key; readonly attachmentId: string; readonly shown?: PreviewRef | undefined; readonly set?: readonly ViewerImage[] | undefined };

const uriOf = (a: AttachmentGetOutput | PreviewRef): string => ("uri" in a ? a.uri : `data:${a.mime};base64,${a.dataB64}`);

/**
 * A picture in the thread, sized as Messages sizes one (../bubble.ts): its own shape, a soft block while it loads.
 * `known` is its shape as the hub read it (its width over its height): the box is that size from the first frame, the
 * block while it loads and the picture once it comes, so nothing around it moves.
 */
export function ImageBubble({
  chatKey,
  attachmentId,
  name,
  known,
  onOpen,
}: {
  chatKey: Key;
  attachmentId: string;
  name: string;
  known?: number | undefined;
  onOpen: (a: OpenedImage) => void;
}) {
  const t = useTheme();
  const pane = usePaneWidth();
  const { got: read, retry } = usePreview(chatKey, attachmentId);
  const got = read?.ok === true ? read.output : undefined;
  // Its shape as the hub read it; else from its preview's header, at once; from the decoded image only for a header that
  // can't be read.
  const header = useMemo(() => (known !== undefined || got === undefined || got.dataB64 === undefined ? undefined : imageSize(got.dataB64)), [known, got]);
  const [measured, setMeasured] = useState<number | undefined>(undefined);
  useEffect(() => {
    if (known !== undefined || got === undefined || header !== undefined) return;
    Image.getSize(uriOf(got), (w, h) => setMeasured(w / h), () => setMeasured(4 / 3));
  }, [known, got, header]);
  const aspect = known ?? (header === undefined ? measured : header.width / header.height);
  if (read?.ok === false)
    // Why the hub couldn't give it, and a tap reads it again.
    return (
      <Pressable accessibilityRole="button" accessibilityHint="Reads it again" onPress={retry} style={({ pressed }) => [styles.missing, { backgroundColor: t.fillQuiet }, pressed && styles.pressed]}>
        <Icon name="photos" size={18} color={t.secondary} />
        <Text style={[type.footnote, styles.missingText, { color: t.secondary }]}>
          {`${name} couldn't be read. ${read.error.message} `}
          <Text style={{ color: t.accent }}>Try Again</Text>
        </Text>
      </Pressable>
    );
  const { width, height } = photoSize(pane, aspect ?? 4 / 3);
  if (got === undefined || aspect === undefined) return <SkeletonBlock width={width} height={height} radius={bubble.radius} />;
  return (
    <Pressable
      accessibilityRole="imagebutton"
      accessibilityLabel={`Photo, ${name}`}
      accessibilityHint="Opens it full screen"
      onPress={() => onOpen({ chatKey, attachmentId, shown: got })}
    >
      {({ pressed }) => (
        <View style={[styles.image, { width, height, backgroundColor: t.fillQuiet }, pressed && styles.pressed]}>
          <Image source={{ uri: uriOf(got) }} style={{ width, height }} resizeMode="cover" accessibilityIgnoresInvertColors />
        </View>
      )}
    </Pressable>
  );
}

/**
 * Several pictures in one message: one strip at a fixed height, as wide as a bubble's widest, split evenly into at most
 * `tiles` tiles with even gaps, each its picture cropped to fill it; past that the last says how many more ("+3"). The
 * strip's corners are a picture's, its inner ones tight. Its box is set from the first frame, so nothing moves as the
 * pictures come. The desktop app's strip is the same (screens/chat/ImageStrip.tsx).
 */
export const STRIP = { height: 96, gap: 3, tiles: 4, inner: 6 } as const;

/** How many tiles a strip of `count` pictures shows, and how many more its last stands for. */
export const stripTiles = (count: number): { readonly shown: number; readonly more: number } => {
  const shown = Math.min(count, STRIP.tiles);
  return { shown, more: count - shown };
};

export function ImageStrip({ chatKey, images, onOpen }: { chatKey: Key; images: readonly ViewerImage[]; onOpen: (a: OpenedImage) => void }) {
  const pane = usePaneWidth();
  const width = bubbleMax(pane);
  const { shown, more } = stripTiles(images.length);
  const tile = (width - STRIP.gap * (shown - 1)) / shown;
  return (
    <View style={[styles.strip, { width, height: STRIP.height }]}>
      {images.slice(0, shown).map((image, n) => (
        <StripTile
          key={image.attachmentId}
          chatKey={chatKey}
          image={image}
          width={tile}
          first={n === 0}
          last={n === shown - 1}
          more={n === shown - 1 ? more : 0}
          label={`Photo ${String(n + 1)} of ${String(images.length)}, ${image.name}`}
          onOpen={(shownRef) => onOpen({ chatKey, attachmentId: image.attachmentId, shown: shownRef, set: images })}
        />
      ))}
    </View>
  );
}

/** A picture's fade as it comes, the desktop's: 180 ms; with Reduce Motion it is there at once. */
const useFadeIn = (on: boolean): Animated.Value => {
  const v = useRef(new Animated.Value(on ? 1 : 0)).current;
  useEffect(() => {
    if (!on) return;
    let off = false;
    void AccessibilityInfo.isReduceMotionEnabled().then((reduce) => {
      if (off) return;
      if (reduce) v.setValue(1);
      else Animated.timing(v, { toValue: 1, duration: 180, useNativeDriver: true }).start();
    });
    return () => {
      off = true;
    };
  }, [on, v]);
  return v;
};

function StripTile({
  chatKey,
  image,
  width,
  first,
  last,
  more,
  label,
  onOpen,
}: {
  chatKey: Key;
  image: ViewerImage;
  width: number;
  first: boolean;
  last: boolean;
  more: number;
  label: string;
  onOpen: (shown: PreviewRef | undefined) => void;
}) {
  const t = useTheme();
  const { got: read, retry } = usePreview(chatKey, image.attachmentId);
  const got = read?.ok === true ? read.output : undefined;
  const [loaded, setLoaded] = useState(false);
  const opacity = useFadeIn(loaded);
  const outer = bubble.radius;
  const corners = {
    borderTopLeftRadius: first ? outer : STRIP.inner,
    borderBottomLeftRadius: first ? outer : STRIP.inner,
    borderTopRightRadius: last ? outer : STRIP.inner,
    borderBottomRightRadius: last ? outer : STRIP.inner,
  };
  const failed = read?.ok === false;
  return (
    <Pressable
      accessibilityRole="imagebutton"
      accessibilityLabel={more > 0 ? `${label}, and ${String(more)} more` : label}
      accessibilityHint={failed ? "Reads it again" : "Opens it full screen"}
      onPress={failed ? retry : () => onOpen(got)}
      style={({ pressed }) => [styles.tile, corners, { width, backgroundColor: t.fillQuiet }, pressed && styles.pressed]}
    >
      {got === undefined ? (
        failed ? (
          <Icon name="photos" size={18} color={t.secondary} />
        ) : (
          <SkeletonBlock width={width} height={STRIP.height} radius={0} />
        )
      ) : (
        <Animated.Image source={{ uri: uriOf(got) }} style={[StyleSheet.absoluteFill, { opacity }]} resizeMode="cover" onLoad={() => setLoaded(true)} accessibilityIgnoresInvertColors />
      )}
      {more > 0 ? (
        <View style={styles.more}>
          <Text style={[type.title3, styles.moreText]}>{`+${String(more)}`}</Text>
        </View>
      ) : null}
    </Pressable>
  );
}

/** Each kind's glyph, and the system color its tile takes: red for a PDF, green for a sheet, as Files tints them. */
export const GLYPHS: Readonly<Record<FileGlyph, { readonly icon: IconName; readonly tint: (t: Palette) => string }>> = {
  pdf: { icon: "pdf", tint: (t) => t.danger },
  doc: { icon: "fileDoc", tint: (t) => t.blue },
  sheet: { icon: "fileSheet", tint: (t) => t.success },
  slides: { icon: "fileSlides", tint: (t) => t.orange },
  zip: { icon: "fileZip", tint: (t) => t.indigo },
  text: { icon: "fileText", tint: (t) => t.muted },
  image: { icon: "fileImage", tint: (t) => t.blue },
  file: { icon: "file", tint: (t) => t.muted },
};

/**
 * Any other file: its kind's glyph on a tile of its color, its name, and its kind and size. Tapping reads it from the
 * hub and shows it in iOS's own previewer (a PDF, a sheet, a note, code), Share in its corner for Save to Files or
 * another app; one it can't show opens the share sheet. Nothing is read before the tap: a card costs no bytes.
 */
export function FileBubble({ chatKey, attachmentId, name, mime, bytes, mine }: { chatKey: Key; attachmentId: string; name: string; mime: string; bytes: number; mine: boolean }) {
  const t = useTheme();
  const session = useSession();
  // undefined: not read yet, or shared; "reading"; or why the hub couldn't give it (a tap reads it again).
  const [got, setGot] = useState<"reading" | HubError | undefined>(undefined);
  const failed = typeof got === "object" ? got : undefined;
  const pane = usePaneWidth();
  const ink = mine ? t.onAccentDeep : t.label;
  const fill = mine ? t.accentDeep : t.bubble;
  const glyph = GLYPHS[glyphOf(mime)];
  const meta = failed !== undefined ? `Couldn't be read: ${failed.message} Tap to try again.` : bytes > 0 ? `${kindOf(mime)}, ${fileSize(bytes)}` : kindOf(mime);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${kindOf(mime)}, ${name}${bytes > 0 ? `, ${fileSize(bytes)}` : ""}`}
      accessibilityHint={failed !== undefined ? "Reads it again" : "Opens it"}
      disabled={got === "reading"}
      onPress={() => {
        haptics.tap();
        setGot("reading");
        void session.attachment(chatKey, attachmentId).then((read) => {
          setGot(read.ok ? undefined : read.error);
          if (read.ok) void openFile(read.output).catch(() => undefined);
        });
      }}
      style={({ pressed }) => [styles.file, { backgroundColor: fill, width: Math.min(bubbleMax(pane), FILE_WIDTH) }, pressed && styles.pressed]}
    >
      <View style={[styles.fileIcon, { backgroundColor: mine ? "rgba(255,255,255,0.22)" : glyph.tint(t) }]}>
        <Icon name={glyph.icon} size={20} color="#FFFFFF" />
      </View>
      <View style={styles.fileText}>
        <Text style={[type.subhead, styles.strong, { color: ink }]} numberOfLines={1} ellipsizeMode="middle">
          {name}
        </Text>
        <Text style={[type.caption, { color: ink, opacity: 0.7 }]} numberOfLines={failed !== undefined ? 3 : 1}>
          {meta}
        </Text>
      </View>
      {/* No share glyph: a tap shows the file; Share is in the previewer's corner and the card's menu. */}
      {got === "reading" ? <ActivityIndicator size="small" color={ink} /> : null}
    </Pressable>
  );
}

/** A file card's width: one size for every file, as Messages draws them, within the bubble's widest. */
const FILE_WIDTH = 288;

/**
 * A picture full screen, on black: pinch or double-tap to zoom, Share and Done over it in glass. Opened from a strip, a
 * swipe pages through the strip's pictures, its place under the name ("2 of 4") and a lead's caption at the foot. Each
 * opens on its preview and turns sharp once the picture itself is read, as it shows; Share sends the picture itself.
 */
export function ImageViewer({ image: opened, onClose }: { image: OpenedImage | null; onClose: () => void }) {
  if (opened === null) return null;
  return (
    <Modal visible animationType="fade" presentationStyle="overFullScreen" transparent onRequestClose={onClose} statusBarTranslucent>
      <ViewerPages opened={opened} onClose={onClose} />
    </Modal>
  );
}

function ViewerPages({ opened, onClose }: { opened: OpenedImage; onClose: () => void }) {
  const screen = useWindowDimensions();
  const insets = useSafeAreaInsets();
  // Its buttons keep out of the iPhone Duo's side strip; the picture fills the screen under it.
  const strip = useStrip();
  const session = useSession();
  const [chrome, setChrome] = useState(true);
  const set = useMemo((): readonly ViewerImage[] => opened.set ?? [{ attachmentId: opened.attachmentId, name: opened.shown?.name ?? "Photo" }], [opened]);
  const start = Math.max(0, set.findIndex((i) => i.attachmentId === opened.attachmentId));
  const [at, setAt] = useState(start);
  const current = set[at] ?? set[0]!;
  const list = useRef<FlatList<ViewerImage>>(null);
  // Turned, the pages take the new width: the one showing stays.
  const atNow = useRef(at);
  atNow.current = at;
  useEffect(() => {
    list.current?.scrollToOffset({ offset: atNow.current * screen.width, animated: false });
  }, [screen.width]);
  const onPaged = (e: NativeSyntheticEvent<NativeScrollEvent>) => {
    const n = Math.round(e.nativeEvent.contentOffset.x / screen.width);
    if (n >= 0 && n < set.length) setAt(n);
  };
  const many = set.length > 1;
  return (
    <View style={styles.viewer} accessibilityViewIsModal onAccessibilityEscape={onClose}>
      <FlatList
        ref={list}
        data={set}
        horizontal
        pagingEnabled
        scrollEnabled={many}
        showsHorizontalScrollIndicator={false}
        initialScrollIndex={start}
        getItemLayout={(_, index) => ({ length: screen.width, offset: screen.width * index, index })}
        keyExtractor={(i) => i.attachmentId}
        windowSize={3}
        initialNumToRender={1}
        onMomentumScrollEnd={onPaged}
        renderItem={({ item, index }) => (
          <ViewerPage
            chatKey={opened.chatKey}
            image={item}
            shown={item.attachmentId === opened.attachmentId ? opened.shown : undefined}
            current={index === at}
            width={screen.width}
            height={screen.height}
            onTap={() => setChrome((c) => !c)}
          />
        )}
        extraData={`${String(at)}:${String(screen.width)}`}
      />
      {chrome ? (
        <View style={[styles.viewerBar, { top: insets.top + space.sm, left: space.lg + (strip?.left ?? 0), right: space.lg + (strip?.right ?? 0) }]}>
          <Glass interactive style={styles.viewerButton}>
            <Pressable accessibilityRole="button" accessibilityLabel="Done" onPress={onClose} style={styles.viewerHit}>
              <Icon name="close" size={17} color="#FFFFFF" weight="semibold" />
            </Pressable>
          </Glass>
          <View style={styles.viewerTitle}>
            <Text style={[type.headline, styles.viewerName]} numberOfLines={1}>
              {current.name}
            </Text>
            {many ? <Text style={[type.caption, styles.viewerCount]}>{`${String(at + 1)} of ${String(set.length)}`}</Text> : null}
          </View>
          <Glass interactive style={styles.viewerButton}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Share"
              onPress={() => {
                haptics.tap();
                void session
                  .attachment(opened.chatKey, current.attachmentId)
                  .then((read) => (read.ok ? shareFile(read.output) : undefined))
                  .catch(() => undefined);
              }}
              style={styles.viewerHit}
            >
              <Icon name="share" size={18} color="#FFFFFF" weight="semibold" />
            </Pressable>
          </Glass>
        </View>
      ) : null}
      {chrome && current.caption !== undefined && current.caption !== current.name ? (
        <View style={[styles.viewerCaption, { bottom: insets.bottom + space.lg, left: space.lg + (strip?.left ?? 0), right: space.lg + (strip?.right ?? 0) }]} pointerEvents="none">
          <Text style={[type.subhead, styles.viewerCaptionText]}>{current.caption}</Text>
        </View>
      ) : null}
    </View>
  );
}

/** One picture of the viewer's: its preview at once, the picture itself once it is the one showing. */
function ViewerPage({ chatKey, image, shown, current, width, height, onTap }: { chatKey: Key; image: ViewerImage; shown: PreviewRef | undefined; current: boolean; width: number; height: number; onTap: () => void }) {
  const session = useSession();
  const { got: read } = usePreview(chatKey, image.attachmentId);
  const preview = shown ?? (read?.ok === true ? read.output : undefined);
  const [full, setFull] = useState<AttachmentGetOutput | PreviewRef | null>(null);
  const wants = current && full === null && preview !== undefined;
  useEffect(() => {
    if (!wants) return;
    if (preview.preview !== true) return setFull(preview);
    let on = true;
    void session.attachment(chatKey, image.attachmentId).then((got) => {
      if (on && got.ok) setFull(got.output);
    });
    return () => {
      on = false;
    };
  }, [wants, preview, session, chatKey, image.attachmentId]);
  const showing = full ?? preview;
  return (
    <ScrollView
      style={{ width, height }}
      maximumZoomScale={4}
      minimumZoomScale={1}
      centerContent
      showsHorizontalScrollIndicator={false}
      showsVerticalScrollIndicator={false}
      contentContainerStyle={styles.zoom}
    >
      {showing === undefined ? (
        <ActivityIndicator color="#FFFFFF" />
      ) : (
        <Pressable onPress={onTap} accessible={false}>
          <Image source={{ uri: uriOf(showing) }} style={{ width, height }} resizeMode="contain" accessibilityLabel={image.caption ?? image.name} accessibilityIgnoresInvertColors />
        </Pressable>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  image: { borderRadius: bubble.radius, borderCurve: "continuous", overflow: "hidden" },
  pressed: { opacity: 0.8 },
  // A bubble's corners, side padding and widest (FileBubble); a file's icon sits 10 in.
  missingText: { flexShrink: 1 },
  missing: { flexDirection: "row", alignItems: "center", gap: space.sm, borderRadius: bubble.radius, borderCurve: "continuous", paddingHorizontal: bubble.padX, paddingVertical: bubble.padY },
  file: { flexDirection: "row", alignItems: "center", gap: space.md, borderRadius: bubble.radius, borderCurve: "continuous", paddingVertical: 10, paddingLeft: 10, paddingRight: bubble.padX },
  fileIcon: { width: 40, height: 40, borderRadius: 40 / 2, alignItems: "center", justifyContent: "center" },
  fileText: { flex: 1, gap: 1 },
  strong: { fontWeight: "600" },
  viewer: { flex: 1, backgroundColor: "#000000" },
  zoom: { flexGrow: 1, alignItems: "center", justifyContent: "center" },
  viewerBar: { position: "absolute", left: space.lg, right: space.lg, flexDirection: "row", alignItems: "center", gap: space.md },
  viewerButton: { width: 44, height: 44, borderRadius: 44 / 2 },
  viewerHit: { flex: 1, alignItems: "center", justifyContent: "center" },
  viewerTitle: { flex: 1, alignItems: "center" },
  viewerName: { color: "#FFFFFF", textAlign: "center" },
  viewerCount: { color: "rgba(255,255,255,0.7)", textAlign: "center", fontVariant: ["tabular-nums"] },
  viewerCaption: { position: "absolute", alignItems: "center" },
  viewerCaptionText: { color: "#FFFFFF", textAlign: "center", textShadowColor: "rgba(0,0,0,0.6)", textShadowRadius: 6 },
  strip: { flexDirection: "row", gap: STRIP.gap },
  tile: { height: STRIP.height, overflow: "hidden", alignItems: "center", justifyContent: "center", borderCurve: "continuous" },
  more: { position: "absolute", top: 0, right: 0, bottom: 0, left: 0, alignItems: "center", justifyContent: "center", backgroundColor: "rgba(0,0,0,0.5)" },
  moreText: { color: "#FFFFFF", fontVariant: ["tabular-nums"] },
});
