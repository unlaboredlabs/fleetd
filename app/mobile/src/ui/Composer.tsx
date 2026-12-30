// The composer, as iOS 26's Messages draws it: floating over the thread in Liquid Glass, an attach button
// (photos, the camera, files; iOS's own menu on iOS 26, MenuButton) beside a glass field that grows with the text, and a round send button inside it that
// shows once there is something to send. Picked files upload at once (upload.ts), each a thumbnail with its progress;
// a reply shows what it quotes above the field. Return makes a new line; the button sends. While the lead works and
// nothing is written, the button is Stop, as ChatGPT's and the desktop's. What's in it is the chat's draft
// (draftsStore.ts): it stays when you leave the chat, and when the app starts again.
import * as DocumentPicker from "expo-document-picker";
import { File } from "expo-file-system";
import * as ImagePicker from "expo-image-picker";
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentRef } from "react";
import { Alert, Image, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View, type LayoutChangeEvent } from "react-native";
import Animated, { useAnimatedStyle, useSharedValue, withTiming } from "react-native-reanimated";
import type { AttachmentRef } from "../desktop";
import { emptyDraft, expired, sendSlot, settled, STOP_AFTER_SEND_MS, type DraftFile, type DraftReply, type FileDone } from "../drafts";
import { changeDraftQuiet, useDraft } from "../draftsStore";
import { androidPickerInput, chipCaret, chipRuns, chipText, editChips, shiftSpans, type DraftChip } from "../modelChips";
import {
  adjustMentions,
  caretAfterEdit,
  groupMentionOptions,
  insertMention,
  mentionKey,
  mentionTrigger,
  removeMention,
  uniqueMentions,
  type DraftMention,
  type MentionOption,
} from "../mentions";
import { typed as noteTyped } from "../shimmer";
import type { Key } from "../store";
import { shape, space, type, useTheme } from "../theme";
import { fitPhoto, jpegName, libraryPick, refits } from "../photo";
import { manipulator } from "../photoNative";
import { mimeOf, pickedName, refusal, type Uploaded } from "../upload";
import { Avatar } from "./Avatar";
import { DrawerBlock } from "./drawerGesture";
import { Glass, GlassGroup } from "./Glass";
import { haptics } from "./haptics";
import { afterMenu } from "./HoldMenu";
import { Icon } from "./Icon";
import { MentionPicker } from "./MentionPicker";
import { MenuButton } from "./MenuButton";
import { NativeInput, useModelPicker } from "./ModelPicker";
import { grows, quick, useReduceMotion } from "./motion";

export type Upload = (bytes: Uint8Array, name: string, mime: NonNullable<ReturnType<typeof mimeOf>>, progress: (done: number) => void) => Promise<Uploaded>;

/** A message's files while some still upload: how many, and all of them once up (undefined: one failed; "left": so did the sign-in). */
export interface PendingFiles {
  readonly count: number;
  readonly files: Promise<readonly AttachmentRef[] | "left" | undefined>;
}

interface Picked {
  readonly uri: string;
  readonly name: string;
  readonly type: string | undefined;
  readonly image: boolean;
  /** A photo's size as the picker says it, upright: photo.ts shrinks one larger than it sends. */
  readonly width?: number;
  readonly height?: number;
}

let nextId = Date.now();

/** Each picked file's upload as it settles, by its id: a message sent before it is up waits on it. */
const uploads = new Map<number, Promise<FileDone>>();

export const Composer = memo(function Composer({
  chatKey,
  onSend,
  upload,
  ended,
  bottomInset,
  onStop,
  onHeight,
  mentionables = [],
  placeholder = "Message",
  fillInput = false,
}: {
  /** The chat whose draft this is: what's written, picked and quoted, kept here so typing draws only the composer. */
  chatKey: Key;
  /**
   * The words, the files the workspace has, the bubble they reply to, and chosen structured `@` mentions. Sent while
   * a file still uploads, `pending` says how many files it has and gives them all once up (`files` is then those up so
   * far), or undefined when one failed: the message is back in the box then, unless the sign-in `ended`, as the box may next be another
   * member's. Return false to keep the draft if the question closed while typing.
   */
  onSend: (
    text: string,
    files: readonly AttachmentRef[],
    reply: DraftReply | undefined,
    pending?: PendingFiles,
    mentions?: readonly DraftMention[],
    chips?: readonly DraftChip[],
  ) => void | false;
  upload: Upload;
  ended: () => boolean;
  bottomInset: number;
  /** While the lead works: Stop in the send button's place, until something is written. */
  onStop?: (() => void) | undefined;
  /** The composer's height, for the thread to keep its last bubble clear of it. */
  onHeight?: (height: number) => void;
  /** Bots and teammates who can be mentioned with `@` in this chat. */
  mentionables?: readonly MentionOption[] | undefined;
  placeholder?: string;
  /** Android can measure the editable area at the width of a short placeholder such as Reply. */
  fillInput?: boolean;
}) {
  const t = useTheme();
  const reduce = useReduceMotion();
  const [draft, onDraft] = useDraft(chatKey);
  const { files, reply } = draft;
  const mentions = draft.mentions ?? [];
  const modelChips = draft.chips ?? [];
  // Uncontrolled prose fast path: live text and caret live in refs during plain typing so each character causes zero
  // React re-renders; React updates only on empty<->non-empty send transitions, `@` mentions, or external draft changes.
  const textRef = useRef(draft.text);
  const caretRef = useRef(draft.text.length);
  const selectionStart = useRef<number | undefined>(undefined);
  const lastDraftText = useRef(draft.text);
  const lastChatKey = useRef(chatKey);
  const [hasText, setHasText] = useState(() => draft.text.trim() !== "");
  const [mentionState, setMentionState] = useState<{ readonly text: string; readonly caret: number } | null>(() =>
    draft.text.includes("@") || mentions.length > 0 ? { text: draft.text, caret: draft.text.length } : null,
  );
  const [dismissedAt, setDismissedAt] = useState<number | null>(null);
  const input = useRef<ComponentRef<typeof TextInput>>(null);
  const typed = useRef<string | undefined>(undefined);
  // The last send, while Stop still waits to take its place (sendSlot).
  const [justSent, setJustSent] = useState(0);
  useEffect(() => {
    if (justSent === 0) return;
    const timer = setTimeout(() => setJustSent(0), STOP_AFTER_SEND_MS);
    return () => clearTimeout(timer);
  }, [justSent]);
  const [androidKeys] = useState(androidPickerInput);
  const [correction, setCorrection] = useState<string>();
  useLayoutEffect(() => { if (correction !== undefined) setCorrection(undefined); }, [correction]);

  const write = (text: string, caret: number, spans: readonly DraftMention[], models: readonly DraftChip[], native = true) => {
    textRef.current = lastDraftText.current = text;
    caretRef.current = caret;
    selectionStart.current = undefined;
    setHasText(text.trim() !== "");
    setMentionState(text.includes("@") ? { text, caret } : null);
    onDraft(({ mentions: _, chips: _chips, ...rest }) => ({
      ...rest, text,
      ...(spans.length ? { mentions: spans } : {}),
      ...(models.length ? { chips: models } : {}),
    }));
    if (!native) return;
    const display = chipText(text, models, true);
    input.current?.setNativeProps({ text: display });
    if (!models.length) setCorrection(display);
    requestAnimationFrame(() => {
      if (textRef.current === text) input.current?.setSelection(caret, caret);
    });
  };

  const picker = useModelPicker((start, end, choice) => {
    const before = textRef.current;
    const token = choice.text;
    const text = before.slice(0, start) + token + before.slice(end);
    const caret = start + token.length;
    const models = editChips(before, text, modelChips, caretRef.current).chips;
    models.push({ ...choice.pick, start, end: caret });
    models.sort((left, right) => left.start - right.start);
    write(text, caret, adjustMentions(before, text, mentions), models);
  });

  useEffect(() => {
    if (lastChatKey.current !== chatKey || lastDraftText.current !== draft.text) {
      if (lastChatKey.current !== chatKey || textRef.current !== draft.text) picker.close();
      lastChatKey.current = chatKey;
      lastDraftText.current = draft.text;
      if (textRef.current !== draft.text) {
        textRef.current = draft.text;
        caretRef.current = draft.text.length;
        selectionStart.current = undefined;
        if (draft.text === "") input.current?.clear();
        else input.current?.setNativeProps({ text: chipText(draft.text, modelChips, true) });
        setHasText(draft.text.trim() !== "");
        setMentionState(draft.text.includes("@") || (draft.mentions?.length ?? 0) > 0 ? { text: draft.text, caret: draft.text.length } : null);
      }
    }
  }, [chatKey, draft.text, draft.mentions]);

  const onPickerKey = (key: string) => {
    if (Platform.OS === "android" && key === "/") androidKeys.slash();
    else picker.press(key);
  };

  const setText = (next: string) => {
    noteTyped();
    const prev = textRef.current;
    const key = typed.current;
    typed.current = undefined;
    const filter = (before: string, caret: number) => {
      if (Platform.OS === "android") androidKeys.edit(before, next, caret, picker.edit);
      else picker.edit(key, next, caret);
    };
    if (modelChips.length) {
      const before = chipText(prev, modelChips, true);
      const edit = editChips(before, next, modelChips, caretRef.current, selectionStart.current);
      const text = chipText(edit.text, edit.chips, false);
      if (edit.text !== next) picker.close();
      else if (modelChips.length < 32) filter(before, edit.caret);
      write(text, edit.caret, adjustMentions(prev, text, mentions), edit.chips, edit.text !== next);
      return;
    }
    const nextCaret = caretAfterEdit(prev, next, caretRef.current);
    filter(prev, nextCaret);
    textRef.current = next;
    caretRef.current = nextCaret;
    const nonEmpty = next.trim() !== "";
    if (nonEmpty !== hasText) setHasText(nonEmpty);
    const trackMentions = next.includes("@") || mentions.length > 0;
    if (trackMentions) {
      write(next, nextCaret, adjustMentions(prev, next, mentions), [], false);
    } else {
      if (mentionState !== null) setMentionState(null);
      changeDraftQuiet(chatKey, (d) => ({ ...d, text: next }));
    }
  };
  const setFiles = (change: (now: readonly DraftFile[]) => readonly DraftFile[]) => onDraft((d) => ({ ...d, files: change(d.files) }));
  const slot = sendSlot({ ...draft, text: hasText ? "x" : "" }, onStop !== undefined, justSent > 0);
  const ready = slot === "send";
  const stop = slot === "stop";

  const trigger = useMemo(
    () => (mentionState === null ? null : mentionTrigger(mentionState.text, mentionState.caret, mentions)),
    [mentionState, mentions],
  );
  useEffect(() => {
    if (dismissedAt !== null && trigger?.start !== dismissedAt) setDismissedAt(null);
  }, [dismissedAt, trigger?.start]);
  const mentionGroups = useMemo(
    () => (trigger === null || trigger.start === dismissedAt || mentionables.length === 0 ? null : groupMentionOptions(trigger.query, mentionables)),
    [trigger, dismissedAt, mentionables],
  );
  const pickerOpen = mentionGroups !== null && mentionGroups.all.length > 0;
  const chips = useMemo(() => uniqueMentions(mentions), [mentions]);
  const optionByKey = useMemo(() => new Map(mentionables.map((o) => [o.key, o])), [mentionables]);

  const pickMention = (option: MentionOption) => {
    if (trigger === null) return;
    const next = insertMention(textRef.current, trigger, option, mentions);
    setDismissedAt(null);
    write(next.text, next.caret, next.mentions, editChips(textRef.current, next.text, modelChips, caretRef.current).chips);
    requestAnimationFrame(() => input.current?.focus());
  };

  const dropMention = (key: string) => {
    haptics.tap();
    let models = modelChips;
    const next = removeMention(textRef.current, mentions, key, (before, after) => {
      models = editChips(before, after, models, 0).chips;
    });
    const nextCaret = Math.min(caretRef.current, next.text.length);
    write(next.text, nextCaret, next.mentions, models);
  };

  // The send button shows as the first letter is typed, on the snap curve; no bounce.
  const shown = useSharedValue(0);
  useEffect(() => {
    shown.value = withTiming(ready || stop ? 1 : 0, { ...quick, duration: reduce ? 0 : quick.duration });
  }, [ready, stop, reduce, shown]);
  const sendStyle = useAnimatedStyle(() => ({ opacity: shown.value, transform: [{ scale: 0.6 + 0.4 * shown.value }] }));

  // A quote or mention chip row comes in the same frame as the thread makes room for it: as it comes or goes, the
  // height is read as it's laid out, not frames later from onLayout, which the menu still going away holds up.
  const bar = useRef<ComponentRef<typeof View>>(null);
  const quoting = reply !== undefined;
  const hasChips = chips.length > 0;
  useLayoutEffect(() => {
    const height = bar.current?.getBoundingClientRect().height;
    if (height !== undefined && height > 0) onHeight?.(height);
  }, [quoting, hasChips]);

  // A reply picked now brings the keyboard up, once its menu has gone; one the draft held when the chat opened doesn't.
  const replyAtOpen = useRef(reply);
  useEffect(() => {
    if (reply !== undefined && reply !== replyAtOpen.current) afterMenu(() => input.current?.focus());
  }, [reply]);

  const send = () => {
    if (!ready) return;
    const liveText = textRef.current;
    // An upload the hub has deleted since (a draft left overnight) asks to be attached again, as one it refused.
    const fresh = expired({ ...draft, text: liveText }, Date.now());
    if (fresh !== draft && fresh.files !== draft.files) onDraft((d) => expired({ ...d, text: liveText }, Date.now()));
    const go = () => {
      haptics.tap();
      const sent = fresh.files.filter((f) => f.error === undefined);
      const sentMentions = uniqueMentions(fresh.mentions ?? []);
      // A file still going up doesn't hold the message: it shows as sending and goes once all are up.
      const up = sent.flatMap((f) => (f.ref === undefined ? [] : [f.ref]));
      const pending = up.length < sent.length ? { count: sent.length, files: whenUp(liveText, sent, fresh.reply, fresh.mentions, fresh.chips) } : undefined;
      if (onSend(liveText, up, fresh.reply, pending, sentMentions, fresh.chips) === false) return;
      setJustSent((n) => n + 1);
      picker.close();
      textRef.current = "";
      caretRef.current = 0;
      lastDraftText.current = "";
      input.current?.clear();
      setHasText(false);
      setMentionState(null);
      setDismissedAt(null);
      onDraft(() => emptyDraft);
    };
    // A file the hub didn't take never goes quietly: the message waits for a yes.
    const failed = fresh.files.filter((f) => f.error !== undefined);
    if (failed.length === 0) return go();
    haptics.warning();
    const title = failed.length === 1 ? `${failed[0]?.name ?? "A file"} wasn't attached` : `${String(failed.length)} files weren't attached`;
    const why = failed.map((f) => f.error).join("\n");
    // Nothing left to send without them: the draft stays as it is, to attach them again.
    if (sendSlot(fresh, false) !== "send") return Alert.alert(title, why);
    Alert.alert(title, `${why}\n\nSend the message without ${failed.length === 1 ? "it" : "them"}?`, [
      { text: "Cancel", style: "cancel" },
      { text: "Send", onPress: go },
    ]);
  };

  // The files of a message sent while some uploaded, once each settles; one that failed puts the message back in the
  // box, after what's been written there since, with that file marked, and says so.
  const whenUp = async (
    words: string,
    sent: readonly DraftFile[],
    to: DraftReply | undefined,
    sentMentions: readonly DraftMention[] | undefined,
    sentChips: readonly DraftChip[] | undefined,
  ): Promise<readonly AttachmentRef[] | "left" | undefined> => {
    const done = await Promise.all(sent.map((f) => (f.ref !== undefined ? ({ name: f.name, ref: f.ref, uploadedAt: f.uploadedAt ?? Date.now() } satisfies FileDone) : (uploads.get(f.id) ?? Promise.resolve<FileDone>({ name: f.name, error: `${f.name} didn't upload.` })))));
    const r = settled(sent, done);
    if (r.ok) return r.refs;
    if (ended()) return "left";
    onDraft((d) => {
      const mergedText = d.text.trim() === "" ? words : `${words}\n${d.text}`;
      const restored = [...(sentMentions ?? []), ...shiftSpans(d.mentions ?? [], words.length + 1)];
      const models = [...(sentChips ?? []), ...shiftSpans(d.chips ?? [], words.length + 1)];
      return {
        text: mergedText,
        files: [...r.files, ...d.files],
        reply: d.reply ?? to,
        ...(restored.length > 0 ? { mentions: restored } : {}),
        ...(models.length > 0 ? { chips: models } : {}),
      };
    });
    haptics.warning();
    Alert.alert("Message not sent", `${r.why}\n\nIt's back in the box: remove the file or attach it again, then send.`);
    return undefined;
  };

  const set = (id: number, change: Partial<DraftFile>) => setFiles((now) => now.map((f) => (f.id === id ? { ...f, ...change } : f)));
  const attach = (picked: readonly Picked[]) => {
    for (const p of picked) {
      const id = ++nextId;
      setFiles((now) => [...now, { id, name: p.name, image: p.image ? p.uri : undefined, progress: 0 }]);
      const up = (async (): Promise<FileDone> => {
        let name = p.name;
        try {
          // A photo goes up shrunk, upright, as a JPEG and without its EXIF (photo.ts), a library HEIC too; a PNG or a
          // file as it is.
          const uri = p.width !== undefined && refits(p.name) ? await fitPhoto(p, manipulator()) : p.uri;
          name = uri === p.uri ? p.name : jpegName(p.name);
          if (name !== p.name) set(id, { name });
          const mime = mimeOf(name, uri === p.uri ? p.type : "image/jpeg");
          const bytes = await new File(uri).bytes();
          const why = refusal(name, mime, bytes.length);
          if (why !== undefined || mime === undefined) return { name, error: why ?? `${name} can't be sent.` };
          const r = await upload(bytes, name, mime, (done) => set(id, { progress: done }));
          if (!r.ok) haptics.warning();
          return r.ok ? { name, ref: r.ref, uploadedAt: Date.now() } : { name, error: r.message };
        } catch {
          return { name, error: `${p.name} couldn't be read.` };
        }
      })().then((d) => {
        set(id, "ref" in d ? { ref: d.ref, progress: 1, uploadedAt: d.uploadedAt } : { error: d.error });
        return d;
      });
      uploads.set(id, up);
      // Kept a minute past settling, for a send pressed before the box has redrawn with it.
      void up.finally(() => setTimeout(() => uploads.delete(id), 60_000));
    }
  };

  // Typed by its name, which pickedName makes match what the picker wrote: a library HEIC comes back as a JPEG.
  const photo = (a: ImagePicker.ImagePickerAsset): Picked => ({ uri: a.uri, name: pickedName(a.fileName, a.uri, `photo-${String(++nextId)}.jpg`), type: undefined, image: true, width: a.width, height: a.height });
  const pickPhotos = async () => {
    // The photos' own files, copied as they are; fitPhoto makes each a JPEG the workspace takes (photo.ts).
    const { Current: current, Compatible: compatible } = ImagePicker.UIImagePickerPreferredAssetRepresentationMode;
    const r = await ImagePicker.launchImageLibraryAsync(libraryPick(manipulator() !== null, { current, compatible }));
    if (!r.canceled) attach(r.assets.map(photo));
  };
  const takePhoto = async () => {
    const allowed = await ImagePicker.requestCameraPermissionsAsync();
    if (!allowed.granted) return Alert.alert("fleetd can't use the camera", "Allow it in Settings › fleetd › Camera.");
    try {
      const r = await ImagePicker.launchCameraAsync({ quality: 0.85 });
      if (!r.canceled) attach(r.assets.map(photo));
    } catch {
      Alert.alert("No camera", "This device has no camera to take a photo with.");
    }
  };
  const pickFiles = async () => {
    const r = await DocumentPicker.getDocumentAsync({ multiple: true, copyToCacheDirectory: true });
    if (!r.canceled) attach(r.assets.map((a) => ({ uri: a.uri, name: a.name, type: a.mimeType, image: a.mimeType?.startsWith("image/") === true })));
  };

  const outlined = Platform.OS === "ios" && NativeInput !== null;
  const styled = !outlined && modelChips.length > 0;
  const display = chipText(draft.text, modelChips, true);
  const field = (
    <TextInput
      ref={input}
      style={[type.body, styles.input, { color: t.label }]}
      selectionColor={t.accent}
      defaultValue={styled ? undefined : display}
      value={styled ? undefined : modelChips.length ? display : correction}
      onChangeText={setText}
      onKeyPress={({ nativeEvent: { key } }) => {
        typed.current = key;
        if ((!NativeInput || Platform.OS === "android") && key !== "Enter") onPickerKey(key);
      }}
      onBlur={picker.close}
      submitBehavior={picker.open ? "submit" : "newline"}
      onSubmitEditing={() => picker.press("Enter")}
      onSelectionChange={({ nativeEvent: { selection: { start, end } } }) => {
        selectionStart.current = start === end ? undefined : start;
        if (start !== end) picker.close();
        else picker.selection(end);
        const inside = start === end && modelChips.find((chip) => chip.start < end && end < chip.end);
        if (inside) {
          const edge = chipCaret(inside, caretRef.current, end);
          caretRef.current = edge;
          input.current?.setSelection(edge, edge);
          return;
        }
        caretRef.current = end;
        if (textRef.current.includes("@")) {
          setMentionState((prev) => (prev?.text === textRef.current && prev.caret === end ? prev : { text: textRef.current, caret: end }));
        }
      }}
      placeholder={placeholder}
      placeholderTextColor={t.secondary}
      multiline
      {...(Platform.OS === "web" ? { rows: 1 } : {})}
      accessibilityLabel="Message"
      keyboardAppearance={t.dark ? "dark" : "light"}
    >
      {styled ? chipRuns(display, modelChips).map((run, index) => (
        <Text key={index} style={run.chip ? { backgroundColor: t.accentSoft, color: t.accent, fontWeight: "600" } : { color: t.label }}>{run.text}</Text>
      )) : null}
    </TextInput>
  );

  return (
    <DrawerBlock active>
      <View pointerEvents="box-none">
      {picker.open ? <View style={styles.pickerWrap}>{picker.picker}</View> : pickerOpen ? (
        <View style={styles.pickerWrap}>
          <MentionPicker groups={mentionGroups} onPick={pickMention} />
        </View>
      ) : null}
      <View ref={bar} style={[styles.bar, { paddingBottom: Math.max(bottomInset, space.sm) }]} onLayout={(e: LayoutChangeEvent) => onHeight?.(e.nativeEvent.layout.height)}>
        {reply === undefined ? null : (
          <Glass style={styles.reply}>
            <View style={[styles.replyRule, { backgroundColor: t.accent }]} />
            <View style={styles.grow}>
              <Text style={[type.footnote, styles.strong, { color: t.accent }]} numberOfLines={1}>
                Reply to {reply.who}
              </Text>
              <Text style={[type.footnote, { color: t.secondary }]} numberOfLines={1}>
                {reply.quote}
              </Text>
            </View>
            <Pressable accessibilityRole="button" accessibilityLabel="Cancel reply" hitSlop={10} onPress={() => onDraft((d) => ({ ...d, reply: undefined }))}>
              <Icon name="close" size={14} color={t.secondary} weight="semibold" />
            </Pressable>
          </Glass>
        )}
        <GlassGroup style={styles.row} spacing={10}>
          <MenuButton
            icon="plus"
            label="Attach"
            hint="Photos, the camera or a file"
            size={44}
            items={[
              { label: "Photos", icon: "photos", presents: true, onPress: () => void pickPhotos() },
              { label: "Camera", icon: "takePhoto", presents: true, onPress: () => void takePhoto() },
              { label: "File", icon: "file", presents: true, onPress: () => void pickFiles() },
            ]}
          />
          <Animated.View {...grows(reduce)} style={styles.grow}>
            <Glass style={styles.field}>
              {files.length === 0 ? null : (
                // Not iOS's status-bar tap: the chat's StatusBarTap takes it, and two that would make it do nothing.
                <ScrollView horizontal scrollsToTop={false} showsHorizontalScrollIndicator={false} contentContainerStyle={styles.tray} keyboardShouldPersistTaps="handled">
                  {files.map((f) => (
                    <Thumb key={f.id} file={f} onRemove={() => setFiles((now) => now.filter((x) => x.id !== f.id))} />
                  ))}
                </ScrollView>
              )}
              {chips.length === 0 ? null : (
                <ScrollView horizontal scrollsToTop={false} showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chipTray} keyboardShouldPersistTaps="handled">
                  {chips.map((m) => {
                    const key = mentionKey(m);
                    return <MentionChip key={key} mention={m} option={optionByKey.get(key)} onRemove={() => dropMention(key)} />;
                  })}
                </ScrollView>
              )}
              <View style={styles.inputRow}>
                {NativeInput ? (
                  <NativeInput style={styles.grow} {...(outlined ? { ranges: modelChips, accent: t.accent } : {})} picking={picker.open} onPickerKey={(event) => onPickerKey(event.nativeEvent.key)}>
                    {fillInput && Platform.OS === "android" ? <View collapsable={false}>{field}</View> : field}
                  </NativeInput>
                ) : <View style={styles.grow}>{field}</View>}
                <Animated.View style={[styles.sendSlot, sendStyle]} pointerEvents={ready || stop || justSent > 0 ? "auto" : "none"}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={stop ? "Stop" : "Send"}
                    {...(stop ? { accessibilityHint: "Stops what the bot is doing now" } : {})}
                    accessibilityElementsHidden={!ready && !stop}
                    importantForAccessibility={ready || stop ? "yes" : "no-hide-descendants"}
                    disabled={!ready && !stop}
                    onPress={stop ? onStop : send}
                    hitSlop={8}
                    style={({ pressed }) => [styles.send, { backgroundColor: stop ? t.label : t.accentFill }, pressed && styles.pressed]}
                  >
                    {stop ? <View style={[styles.stopMark, { backgroundColor: t.bg }]} /> : <Icon name="send" size={16} color={t.onAccent} weight="bold" />}
                  </Pressable>
                </Animated.View>
              </View>
            </Glass>
          </Animated.View>
        </GlassGroup>
      </View>
    </View>
    </DrawerBlock>
  );
});

/** A chosen `@` mention in the composer: its bot or person icon, `@Name`, and a tap to remove it. */
function MentionChip({ mention, option, onRemove }: { mention: DraftMention; option: MentionOption | undefined; onRemove: () => void }) {
  const t = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Remove mention @${mention.label}`}
      hitSlop={6}
      onPress={onRemove}
      style={({ pressed }) => [styles.mentionChip, { backgroundColor: t.fillQuiet, borderColor: t.separator }, pressed && styles.pressed]}
    >
      {mention.kind === "bot" ? (
        <Avatar
          name={mention.label}
          size={18}
          picture={{
            machineId: mention.machineId,
            projectId: mention.projectId,
            avatar: option?.kind === "bot" ? option.avatar : undefined,
            avatarColor: option?.kind === "bot" ? option.avatarColor : undefined,
            avatarShape: option?.kind === "bot" ? option.avatarShape : undefined,
          }}
        />
      ) : (
        <Avatar person name={mention.label} size={18} picture={{ personId: mention.personId, avatar: option?.kind === "person" ? option.avatar : undefined }} />
      )}
      <Text style={[type.footnote, styles.strong, { color: t.label }]} numberOfLines={1} maxFontSizeMultiplier={1.3}>
        {`@${mention.label}`}
      </Text>
      <Icon name="close" size={10} color={t.secondary} weight="bold" />
    </Pressable>
  );
}

/** A picked file in the tray: its picture or its name, a bar while it uploads, red when the hub didn't take it. */
function Thumb({ file, onRemove }: { file: DraftFile; onRemove: () => void }) {
  const t = useTheme();
  const busy = file.ref === undefined && file.error === undefined;
  const label = file.error ?? (busy ? `${file.name}, uploading, ${String(Math.round(file.progress * 100))} percent` : file.name);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityHint="Removes it"
      onPress={() => {
        if (file.error !== undefined) Alert.alert("Not attached", file.error);
        onRemove();
      }}
      style={[styles.thumb, { backgroundColor: t.fillQuiet }, file.image === undefined && styles.fileThumb]}
    >
      {file.image === undefined ? (
        <>
          <Icon name={file.name.toLowerCase().endsWith(".pdf") ? "pdf" : "file"} size={20} color={t.secondary} />
          <Text style={[type.caption, styles.grow, { color: t.label }]} numberOfLines={2}>
            {file.name}
          </Text>
        </>
      ) : (
        <Image source={{ uri: file.image }} style={StyleSheet.absoluteFill} />
      )}
      {busy ? (
        <View style={[styles.progressTrack, { backgroundColor: "rgba(0,0,0,0.25)" }]}>
          <View style={[styles.progress, { width: `${String(Math.max(6, Math.round(file.progress * 100)))}%`, backgroundColor: t.accentFill }]} />
        </View>
      ) : null}
      {file.error === undefined ? null : (
        <View style={[StyleSheet.absoluteFill, styles.failed, { backgroundColor: "rgba(0,0,0,0.45)" }]}>
          <Icon name="error" size={22} color="#FFFFFF" />
        </View>
      )}
      <View style={styles.remove}>
        <Icon name="close" size={9} color="#FFFFFF" weight="bold" />
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  pickerWrap: { paddingHorizontal: space.md, paddingBottom: space.xs },
  bar: { paddingHorizontal: space.md, paddingTop: space.sm, gap: space.sm },
  row: { flexDirection: "row", alignItems: "flex-end", gap: space.sm },
  grow: { flex: 1 },
  field: { borderRadius: 44 / 2, borderCurve: "continuous", minHeight: 44, justifyContent: "center" },
  chipTray: { flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: space.md, paddingTop: space.sm },
  mentionChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingLeft: 4,
    paddingRight: 8,
    paddingVertical: 3,
    borderRadius: shape.mark,
    borderCurve: "continuous",
    borderWidth: StyleSheet.hairlineWidth,
  },
  inputRow: { flexDirection: "row", alignItems: "flex-end", paddingLeft: space.lg, paddingRight: 6 },
  input: { maxHeight: 140, paddingTop: 11, paddingBottom: 11, paddingHorizontal: 3, marginLeft: -3, marginRight: space.xs - 3 },
  sendSlot: { marginBottom: 6 },
  send: { width: 32, height: 32, borderRadius: 32 / 2, alignItems: "center", justifyContent: "center" },
  stopMark: { width: 11, height: 11, borderRadius: shape.bar },
  pressed: { opacity: 0.6 },
  strong: { fontWeight: "600" },
  reply: { flexDirection: "row", alignItems: "center", gap: space.md, borderRadius: shape.card, borderCurve: "continuous", paddingVertical: space.sm, paddingLeft: space.md, paddingRight: space.lg },
  replyRule: { width: 3, alignSelf: "stretch", borderRadius: shape.bar },
  tray: { gap: space.sm, paddingHorizontal: space.sm, paddingTop: space.sm },
  thumb: { width: 64, height: 64, borderRadius: shape.block, borderCurve: "continuous", overflow: "hidden" },
  fileThumb: { width: 132, flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: space.sm },
  progressTrack: { position: "absolute", left: 6, right: 6, bottom: 6, height: 4, borderRadius: shape.bar, overflow: "hidden" },
  progress: { height: 4, borderRadius: shape.bar },
  failed: { alignItems: "center", justifyContent: "center" },
  remove: { position: "absolute", top: 4, right: 4, width: 18, height: 18, borderRadius: 18 / 2, backgroundColor: "rgba(0,0,0,0.55)", alignItems: "center", justifyContent: "center" },
});
