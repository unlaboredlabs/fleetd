// One vault item, as iOS's Passwords opens one: its tile, label and line on top; then its fields, each hidden until
// the person asks. Tapping a hidden field asks for Face ID (or the passcode), then shows every field of the item for 30
// seconds; tapping a shown one copies it to a clipboard that stays on this phone and empties itself after a minute. A
// login's verification code shows as the code its setup key makes now, with the seconds it has left, never the key.
// Leaving the screen, or the app going to the background, hides them at once: a value lives in this screen's state
// only while it's on screen, and is never logged. A plain variable shows as it is, its value in the list's metadata.
// Then the sites it fills on, its last 20 uses (vault_get's activity), and Delete. Only its creator or an admin may
// show, change or delete it: for anyone else the fields stay hidden and Delete is off, each with a line saying why.
import { useFocusEffect } from "@react-navigation/native";
import * as Clipboard from "expo-clipboard";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { VaultItemSummary } from "./types";
import { ActivityIndicator, AppState, Linking, Platform, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { listTime } from "../../chatView";
import { shallowEqual, useHubSelect, useSession } from "../../hubContext";
import { mono, space, type, useTheme } from "../../theme";
import { haptics } from "../../ui/haptics";
import { Icon } from "../../ui/Icon";
import { ListRow, ListSection } from "../../ui/List";
import { useNow } from "../time";
import { CheckRow, confirmDestructive, errorWords, Problem, Symbol, useRead } from "../manage/parts";
import { isArchived } from "../../desktop";
import { deleteItem, readItem, reveal, setUsedBy, vaultErrorWords, vaultHub } from "./api";
import {
  auditLine,
  KIND_WORDS,
  CLIPBOARD_MS,
  copyText,
  isSecretEnv,
  offWhy,
  presentFields,
  REVEAL_MS,
  givenTo,
  hasReach,
  rowLine,
  sealedFields,
  shareable,
  sharedFrom,
  shownFields,
  sitesMeta,
  titleOf,
  usedByAfter,
  usedByOf,
  uses,
  type FieldSpec,
} from "./model";
import { KindTile, useVaultChanged, useVaultNav, useVaultRoute } from "./parts";
import { groupCode, totpNow } from "./totp";
import { unlock } from "./unlock";

const DOTS = "••••••••";

export function VaultItem() {
  const t = useTheme();
  const now = useNow();
  const navigation = useVaultNav();
  const { itemId, item: passed, key, notUsed } = useVaultRoute<"VaultItem">().params;
  const session = useSession();
  const slice = useHubSelect((s) => ({ live: s.hub.phase === "live", projects: s.projects }), shallowEqual);
  const projects = slice?.projects;
  const hub = useMemo(() => vaultHub(session), [session]);
  const read = useRead(() => readItem(hub, itemId), [hub, itemId]);
  useVaultChanged(session, read.reload);
  const got = read.value?.ok === true ? read.value.value : undefined;
  const item = got?.item ?? passed;
  const live = slice?.live ?? false;

  // The values on screen, and when they go. Nothing else holds them.
  const [shown, setShown] = useState<Record<string, string> | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const hide = useCallback(() => {
    clearTimeout(timer.current);
    setShown(null);
  }, []);
  useFocusEffect(useCallback(() => hide, [hide]));
  useEffect(() => {
    const sub = AppState.addEventListener("change", (s) => {
      if (s !== "active") hide();
    });
    return () => {
      sub.remove();
      clearTimeout(timer.current);
    };
  }, [hide]);

  const plain = item !== undefined && item.kind === "env" && !isSecretEnv(item);
  const fields = item === undefined ? [] : presentFields(item);

  /** Opens the item's fields, after Face ID. */
  const open = async (why: string): Promise<Record<string, string> | null> => {
    if (item === undefined || busy) return null;
    const ok = await unlock(why);
    if (!ok.ok) {
      if (ok.why !== undefined) setProblem(ok.why);
      return null;
    }
    setBusy(true);
    setProblem(undefined);
    const r = await reveal(hub, item.itemId, sealedFields(item.kind));
    setBusy(false);
    if (!r.ok) {
      setProblem(`Couldn't show it: ${vaultErrorWords(r.error) ?? errorWords(r.error)}`);
      return null;
    }
    const values = shownFields(item.kind, r.value);
    clearTimeout(timer.current);
    setShown(values);
    timer.current = setTimeout(hide, REVEAL_MS);
    return values;
  };

  // A plain variable's value comes with the list: there's nothing to guard.
  const values = plain && item?.value !== undefined ? { value: item.value } : shown;
  const seed = shown?.totp;

  const copy = async (f: FieldSpec) => {
    // A shown value was unlocked a moment ago; a hidden one asks first.
    const raw = (values ?? (await open(`Copy ${f.label.toLowerCase()}`)))?.[f.key];
    // A verification code copies as the code it makes this second.
    const value = f.key === "totp" && raw !== undefined ? totpNow(raw, Date.now())?.code : raw === undefined ? undefined : copyText(f.key, raw);
    if (value === undefined || value === "") return;
    await Clipboard.setStringAsync(value, { ios: { localOnly: true, expiresAt: new Date(Date.now() + CLIPBOARD_MS) }, android: { isSensitive: true } });
    haptics.success();
    setCopied(f.key);
    setTimeout(() => setCopied((c) => (c === f.key ? null : c)), 1500);
  };

  const onField = (f: FieldSpec) => {
    if (item?.canReveal !== true) return;
    haptics.tap();
    if (values === null) void open(`Show ${titleOf(item)}`);
    else void copy(f);
  };

  const remove = () => {
    if (item === undefined) return;
    confirmDestructive({
      title: `Delete ${titleOf(item)}?`,
      message: item.kind === "env" ? "Agents stop getting it from their next start. It stays in the trash for 30 days." : "Agents can't use it any more. It stays in the trash for 30 days.",
      button: "Delete",
      onConfirm: () =>
        void deleteItem(hub, item.itemId).then((r) => {
          if (!r.ok) return setProblem(`Couldn't delete it: ${vaultErrorWords(r.error) ?? errorWords(r.error)}`);
          haptics.success();
          navigation.goBack();
        }),
    });
  };

  const edit = () => {
    if (item === undefined) return;
    hide();
    navigation.navigate("VaultEdit", { kind: item.kind, item, ...(key === undefined ? {} : { key }) });
  };
  // A variable another bot shares with this bot's Vault is changed in that bot's.
  const from = item === undefined ? undefined : sharedFrom(key, item);
  const canEdit = item?.canEdit === true && live && from === undefined;
  useLayoutEffect(() => {
    navigation.setOptions({
      title: "",
      ...(Platform.OS === "ios"
        ? { unstable_headerRightItems: () => (canEdit ? [{ type: "button", label: "Edit", onPress: () => setTimeout(edit, 0) }] : []) }
        : {
            headerRight: () =>
              canEdit ? (
                <Pressable accessibilityRole="button" hitSlop={12} onPress={edit}>
                  <Text style={[type.body, { color: t.accent }]}>Edit</Text>
                </Pressable>
              ) : null,
          }),
    });
    // `edit` reads the item.
  }, [navigation, t.accent, canEdit, item]);

  if (item === undefined) {
    return (
      <ScrollView style={{ backgroundColor: t.grouped }} contentInsetAdjustmentBehavior="automatic">
        {read.value === undefined ? <ActivityIndicator style={styles.loading} color={t.secondary} /> : <Problem text={read.value.ok ? undefined : errorWords(read.value.error)} />}
      </ScrollView>
    );
  }

  const sites = sitesMeta(item);
  const projectName = (machineId: string, projectId: string) => projects?.[`${machineId}/${projectId}`]?.title;
  const off = offWhy(item);
  const footer =
    off.show ??
    (plain
      ? "A plain variable: not a secret, so it shows as it is."
      : values === null
        ? "Tap a field to see it, after Face ID. Tap it again to copy it."
        : "Shown for 30 seconds. A copied value stays on this phone and clears after a minute.");

  return (
    <ScrollView style={{ backgroundColor: t.grouped }} contentInsetAdjustmentBehavior="automatic" contentContainerStyle={{ paddingBottom: space.xxl }}>
      <View style={styles.head}>
        <KindTile kind={item.kind} size={64} />
        <Text style={[type.title2, styles.center, { color: t.label }]} numberOfLines={2} selectable={item.kind === "env"}>
          {titleOf(item)}
        </Text>
        <Text style={[type.subhead, styles.center, { color: t.secondary }]}>{`${rowLine(item)}, Changed ${listTime(new Date(item.updatedMs).toISOString(), now)}`}</Text>
      </View>

      <ListSection footer={footer}>
        {fields.map((f) =>
          f.key === "totp" && seed !== undefined ? (
            <TotpFieldRow
              key={f.key}
              field={f}
              seed={seed}
              shown={values !== null}
              copied={copied === f.key}
              busy={busy}
              {...(item.canReveal && live ? { onPress: () => onField(f) } : {})}
            />
          ) : (
            <FieldRow
              key={f.key}
              field={f}
              value={values?.[f.key]}
              shown={values !== null}
              copied={copied === f.key}
              busy={busy}
              {...(item.canReveal && live ? { onPress: () => onField(f) } : {})}
            />
          ),
        )}
      </ListSection>
      <Problem text={problem} />

      {sites.length === 0 ? null : (
        <ListSection header={item.kind === "login" ? "Websites" : "Fills on"} {...(item.kind === "login" ? { footer: "Agents fill it in only on these sites and their subdomains." } : {})}>
          {sites.map((s) => (
            <ListRow key={s} title={s} onPress={() => void Linking.openURL(`https://${s}`)} accessory={<Icon name="external" size={14} color={t.tertiary} />} chevron={false} />
          ))}
        </ListSection>
      )}

      {from !== undefined ? (
        <ListSection header="Used By" footer={[notUsed, `Change it in ${projectName(from.machineId, from.projectId) ?? "that bot"}'s Vault.`].filter(Boolean).join(" ")}>
          <ListRow title={`Shared by ${projectName(from.machineId, from.projectId) ?? from.projectId}`} />
        </ListSection>
      ) : shareable(item) ? (
        <UsedBySection item={item} live={live} notUsed={notUsed} onSaved={read.reload} onProblem={setProblem} />
      ) : null}

      {hasReach(item) ? (
        <ListSection header="Given To" {...(item.canEdit && from === undefined ? { footer: "Change it with Edit." } : {})}>
          <ListRow title={givenTo(item)} />
        </ListSection>
      ) : null}

      {got === undefined ? null : (
        <ListSection header="Activity" {...(got.activity.length === 0 ? {} : { footer: "Every use is logged, never a value." })}>
          {got.activity.length === 0 ? (
            <ListRow title="Not used yet" />
          ) : (
            got.activity.map((e) => {
              const line = auditLine(e, projectName);
              return <ListRow key={String(e.n)} title={line.title} detail={line.detail} value={listTime(new Date(e.atMs).toISOString(), now)} />;
            })
          )}
        </ListSection>
      )}

      {item.deletedMs !== undefined || from !== undefined ? null : (
        <ListSection {...(off.change === undefined ? {} : { footer: off.change })}>
          <ListRow title={`Delete ${KIND_WORDS[item.kind].one}`} destructive={item.canEdit} chevron={false} {...(item.canEdit && live ? { onPress: remove } : {})} />
        </ListSection>
      )}
    </ScrollView>
  );
}

/**
 * Used by: which bots' agents get a bot's own variable, as iOS's selection lists pick: This bot, All bots, or each other
 * bot ticked. A tap saves at once (vault_save's usedBy); their agents get it at their next turn. Nobody sees the value.
 */
function UsedBySection({
  item,
  live,
  notUsed,
  onSaved,
  onProblem,
}: {
  item: VaultItemSummary;
  live: boolean;
  notUsed: string | undefined;
  onSaved: () => void;
  onProblem: (why: string | undefined) => void;
}) {
  const session = useSession();
  const projects = useHubSelect((s) => s.projects);
  const hub = useMemo(() => vaultHub(session), [session]);
  const [now, setNow] = useState(() => usedByOf(item));
  useEffect(() => setNow(usedByOf(item)), [item]);
  const others = useMemo(
    () => Object.values(projects ?? {}).filter((p) => !(p.machineId === item.machineId && p.projectId === item.projectId) && !isArchived(p)),
    [projects, item.machineId, item.projectId],
  );
  const editable = item.canEdit && live;
  const pick = (p: Parameters<typeof usedByAfter>[1]) => {
    haptics.tap();
    const next = usedByAfter(now, p);
    const was = now;
    setNow(next === "all" ? "all" : next.length === 0 ? "bot" : next);
    onProblem(undefined);
    void setUsedBy(hub, item.itemId, next).then((r) => {
      if (r.ok) return onSaved();
      setNow(was);
      onProblem(`Couldn't change who uses it: ${vaultErrorWords(r.error) ?? errorWords(r.error)}`);
    });
  };
  return (
    <ListSection header="Used By" footer={notUsed ?? (editable ? "Their agents get it at their next turn. Nobody sees the value." : "Only people who can operate this bot can change who uses it.")}>
      <CheckRow title="This bot" checked={now === "bot"} disabled={!editable} onPress={() => pick("bot")} />
      <CheckRow title="All bots" checked={now === "all"} disabled={!editable} onPress={() => pick("all")} />
      {others.map((p) => (
        <CheckRow key={`${p.machineId}/${p.projectId}`} title={p.title} checked={uses(now, p)} disabled={!editable || now === "all"} onPress={() => pick(p)} />
      ))}
    </ListSection>
  );
}

/** Isolates the 1-second TOTP countdown timer to this single row so the rest of VaultItem stays idle. */
const TotpFieldRow = memo(function TotpFieldRow({
  field,
  seed,
  shown,
  copied,
  busy,
  onPress,
}: {
  field: FieldSpec;
  seed: string;
  shown: boolean;
  copied: boolean;
  busy: boolean;
  onPress?: () => void;
}) {
  const [tickMs, setTick] = useState(() => Date.now());
  useEffect(() => {
    setTick(Date.now());
    const every = setInterval(() => setTick(Date.now()), 1000);
    return () => clearInterval(every);
  }, [seed]);
  const code = totpNow(seed, tickMs);
  return (
    <FieldRow
      field={field}
      value={code === undefined ? undefined : groupCode(code.code)}
      note={code === undefined ? "Its setup key makes no codes. Edit it to add the site's." : `${String(code.left)} s`}
      shown={shown}
      copied={copied}
      busy={busy}
      {...(onPress === undefined ? {} : { onPress })}
    />
  );
});

/** A field as iOS's Passwords shows one: its name small above, its value (or dots) below, and Copy's mark once shown. */
function FieldRow({
  field,
  value,
  note,
  shown,
  copied,
  busy,
  onPress,
}: {
  field: FieldSpec;
  value: string | undefined;
  /** A quiet word at its end (a code's seconds left), or under it when there's no value (why there's no code). */
  note?: string;
  shown: boolean;
  copied: boolean;
  busy: boolean;
  onPress?: () => void;
}) {
  const t = useTheme();
  const secret = field.masked || field.key === "number";
  const text = copied ? "Copied" : shown ? (value === undefined || value === "" ? "—" : value) : field.masked ? DOTS : "Hidden";
  const quiet = copied || !shown || value === undefined || value === "";
  const face = (pressed: boolean) => (
    <View style={[styles.field, pressed && { backgroundColor: t.fillQuiet }]}>
      <View style={styles.grow}>
        <Text style={[type.footnote, { color: t.secondary }]}>{field.label}</Text>
        <Text
          style={[type.body, shown && secret && !copied ? { fontFamily: mono } : null, { color: copied ? t.success : quiet ? t.tertiary : t.label }]}
          numberOfLines={field.key === "notes" || field.key === "value" ? 6 : 1}
          accessibilityLabel={shown ? undefined : `${field.label}, hidden`}
        >
          {text}
        </Text>
        {note !== undefined && quiet && !copied ? <Text style={[type.footnote, { color: t.secondary }]}>{note}</Text> : null}
      </View>
      {note !== undefined && !quiet ? <Text style={[type.subhead, { color: t.secondary, fontVariant: ["tabular-nums"] }]}>{note}</Text> : null}
      {busy && !shown ? <ActivityIndicator color={t.secondary} /> : shown && value !== undefined && value !== "" ? <Symbol ios="doc.on.doc" android="content_copy" size={17} color={t.tertiary} /> : null}
    </View>
  );
  if (onPress === undefined) return face(false);
  return (
    <Pressable accessibilityRole="button" accessibilityHint={shown ? "Copies it." : "Shows it, after Face ID."} onPress={onPress}>
      {({ pressed }) => face(pressed)}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  loading: { marginTop: 64 },
  head: { alignItems: "center", gap: 6, paddingHorizontal: space.xl, paddingTop: space.lg },
  center: { textAlign: "center" },
  field: { flexDirection: "row", alignItems: "center", gap: space.md, paddingHorizontal: space.lg, paddingVertical: 10, minHeight: 60 },
  grow: { flex: 1, gap: 2 },
});
