// A chat's Phone sheet, from its Info's Phone row while a Mac in the workspace lends its real iPhone to agents: as the
// desktop's Phone tab, each Mac's phone with how it stands, the setup left, who holds it (its live picture, a few a
// minute, opens its live view in Screen.tsx), who waits, I'm using it, Hand back and End (`phone_set`); then this
// chat's recent lends, each opening its replay. The Mac says who holds the phone with its heartbeat, with no event:
// the sheet reads it again every few seconds while it shows.
import type { NativeStackScreenProps } from "@react-navigation/native-stack";
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { AppState, Image, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { bubbleTime, listTime } from "../chatView";
import type { HubError, MachinePhone, MachineRolesEntry, PhoneAct, PhoneHolder } from "../desktop";
import { useHub, useSession, type RootParams } from "../hubContext";
import { connectionWords, isPhone, phoneMacs, phoneStatus } from "../phone";
import { endedSessions } from "../screen";
import { space, type, useTheme, type Palette } from "../theme";
import { haptics } from "../ui/haptics";
import { Icon } from "../ui/Icon";
import { ListRow, ListSection } from "../ui/List";
import { PRESSED_OPACITY } from "../ui/motion";
import { SHEET_GONE_MS } from "./manage/arrival";
import { errorWords, Problem, sheetOptions, useRead } from "./manage/parts";
import { useNow } from "./time";

/** How often the open sheet reads who holds the phone again. */
const EVERY_MS = 10_000;
/** The most recent lends the sheet lists. */
const RECENT_SHOWN = 8;

export function Phone({ navigation, route }: NativeStackScreenProps<RootParams, "Phone">) {
  const t = useTheme();
  const now = useNow();
  const { state, session } = useHub();
  const key = route.params.key;
  const roles = useRead(() => session.call("machine_roles", {}), [session]);
  const macs = roles.value?.ok === true ? phoneMacs(roles.value.output.machines) : undefined;
  const sessions = state.screens[key];
  const recent = endedSessions(sessions?.filter(isPhone)).slice(0, RECENT_SHOWN);

  useLayoutEffect(() => navigation.setOptions(sheetOptions(t, () => navigation.goBack(), undefined)), [navigation, t]);
  useEffect(() => {
    void session.readScreens(key);
  }, [session, key]);
  // Who holds it, again and again while the sheet shows and the app is in front; the holder's picture too.
  const reload = roles.reload;
  useEffect(() => {
    let timer: ReturnType<typeof setInterval> | undefined;
    let release: (() => void) | undefined;
    const front = () => {
      timer ??= setInterval(reload, EVERY_MS);
      release ??= session.holdThumbs();
    };
    const back = () => {
      clearInterval(timer);
      timer = undefined;
      release?.();
      release = undefined;
    };
    if (AppState.currentState === "active") front();
    const sub = AppState.addEventListener("change", (s) => (s === "active" ? front() : back()));
    return () => {
      sub.remove();
      back();
    };
  }, [session, reload]);

  // The sheet goes, then the live view comes (dismissing and presenting in one step crashes UIKit).
  const opened = useRef(false);
  const open = (sessionId: string) => {
    if (opened.current) return;
    opened.current = true;
    haptics.tap();
    navigation.goBack();
    setTimeout(() => navigation.navigate("Screen", { key, sessionId }), SHEET_GONE_MS);
  };
  // Only a lend of this chat's opens here: its screen is among the chat's.
  const watchable = (id: string | undefined) => (id !== undefined && sessions?.some((s) => s.sessionId === id) === true ? id : undefined);

  const failed = roles.value?.ok === false ? roles.value.error : undefined;
  return (
    <ScrollView contentInsetAdjustmentBehavior="automatic" style={{ backgroundColor: t.grouped }} contentContainerStyle={styles.list}>
      {failed !== undefined ? <Text style={[type.footnote, styles.none, { color: t.secondary }]}>{errorWords(failed)}</Text> : null}
      {macs !== undefined && macs.length === 0 ? (
        <Text style={[type.subhead, styles.none, { color: t.secondary }]}>No iPhone is turned on for agents. An admin turns it on on the Mac’s page in the desktop app.</Text>
      ) : null}
      {(macs ?? []).map((m) =>
        m.phone === undefined ? null : <MacPhone key={m.machineId} mac={m} phone={m.phone} now={now} watchable={watchable} onOpen={open} onDone={reload} />,
      )}
      {recent.length === 0 ? null : (
        <ListSection header="Recent uses" footer="Their recordings play in the desktop app, under Phone.">
          {recent.map((s) => (
            <ListRow key={s.sessionId} icon="phone" title={s.purpose} value={listTime(s.endedAt ?? s.startedAt, now)} onPress={() => open(s.sessionId)} />
          ))}
        </ListSection>
      )}
    </ScrollView>
  );
}

const toneOf = (t: Palette, tone: ReturnType<typeof phoneStatus>["tone"]): string => (tone === "success" ? t.success : tone === "warning" ? t.warning : tone === "danger" ? t.danger : t.tertiary);

/** One Mac's phone: how it stands, the setup left, who holds it, who waits, and what this person can do. */
function MacPhone({
  mac,
  phone,
  now,
  watchable,
  onOpen,
  onDone,
}: {
  mac: MachineRolesEntry;
  phone: MachinePhone;
  now: ReturnType<typeof useNow>;
  watchable: (id: string | undefined) => string | undefined;
  onOpen: (sessionId: string) => void;
  onDone: () => void;
}) {
  const t = useTheme();
  const session = useSession();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<HubError | null>(null);
  const status = phoneStatus(phone, mac.online);
  const words = [phone.model, phone.os === undefined ? undefined : `iOS ${phone.os}`, connectionWords(phone)].filter((w) => w !== undefined).join(" · ");
  const left = phone.checks.filter((c) => !c.ok);
  const holder = phone.holder;
  const mine = holder?.you === true;
  const waiting = phone.line.some((p) => p.you === true);
  // A person took the agent's lend over (I'm using it): Hand back gives it back to the agent.
  const taken = holder?.paused === true;

  const act = async (what: PhoneAct) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    const r = await session.call("phone_set", { machineId: mac.machineId, act: what });
    setBusy(false);
    if (!r.ok) {
      haptics.warning();
      return setError(r.error);
    }
    haptics.success();
    onDone();
  };

  return (
    <>
      <ListSection header={mac.name} {...(phone.problem === undefined ? {} : { footer: phone.problem })}>
        <ListRow icon="phone" title={phone.name ?? "No iPhone plugged in"} detail={words} value={status.word} valueDot={toneOf(t, status.tone)} />
        {holder === undefined ? null : <Holder holder={holder} now={now} sessionId={watchable(holder.sessionId)} onOpen={onOpen} />}
        {holder === undefined || mine ? null : <ListRow title="End the lend" detail="The next in line gets the iPhone." onPress={() => void act("end")} chevron={false} off={busy} />}
        {mine || taken || waiting ? (
          <ListRow title={mine || taken ? "Hand back" : "Leave the line"} onPress={() => void act("hand_back")} chevron={false} off={busy} />
        ) : (
          <ListRow title="I’m using it" detail="Agents wait until you hand it back." onPress={() => void act("use")} chevron={false} off={busy} />
        )}
      </ListSection>
      <Problem text={error === null ? undefined : errorWords(error)} />
      {phone.line.length === 0 ? null : (
        <ListSection header="Waiting">
          {phone.line.map((p, i) => (
            <ListRow key={`${String(i)}-${p.title}`} title={`${String(i + 1)}. ${p.you === true ? "You" : p.title}`} />
          ))}
        </ListSection>
      )}
      {left.length === 0 ? null : (
        <ListSection header="Setup left" footer="The Mac checks again within a minute of each change.">
          {left.map((c) => (
            <Step key={c.id} label={c.label} fix={c.fix ?? c.detail} />
          ))}
        </ListSection>
      )}
    </>
  );
}

/** A setup step left, its label whole (a step says what it is in a sentence), its fix under it. */
function Step({ label, fix }: { label: string; fix: string | undefined }) {
  const t = useTheme();
  return (
    <View style={styles.step} accessible>
      <Text style={[type.body, { color: t.label }]}>{label}</Text>
      {fix === undefined ? null : <Text style={[type.footnote, { color: t.secondary }]}>{fix}</Text>}
    </View>
  );
}

/** Who holds the phone and since when, with its live picture when it's this chat's lend: a tap opens it. */
function Holder({ holder, now, sessionId, onOpen }: { holder: PhoneHolder; now: ReturnType<typeof useNow>; sessionId: string | undefined; onOpen: (sessionId: string) => void }) {
  const t = useTheme();
  const thumb = useThumb(sessionId);
  const who = holder.you === true ? "You" : holder.title;
  const line = [holder.since === undefined ? undefined : `since ${bubbleTime(holder.since, now)}`, holder.app, holder.paused === true ? "a person has control" : undefined]
    .filter((w) => w !== undefined)
    .join(" · ");
  const body = (
    <View style={styles.holder}>
      {sessionId === undefined ? null : (
        <View style={[styles.picture, { backgroundColor: t.fillQuiet, borderColor: t.separator }]}>
          {thumb === undefined ? (
            <Icon name="phone" size={18} color={t.secondary} />
          ) : (
            <Image source={{ uri: `data:image/jpeg;base64,${thumb}` }} style={StyleSheet.absoluteFill} resizeMode="contain" accessibilityIgnoresInvertColors />
          )}
        </View>
      )}
      <View style={styles.grow}>
        <Text style={[type.footnote, { color: t.secondary }]}>{holder.person === true ? "In use by" : "Held by"}</Text>
        <Text style={[type.body, { color: t.label }]} numberOfLines={2}>
          {who}
        </Text>
        {line === "" ? null : <Text style={[type.footnote, { color: t.secondary }]}>{line}</Text>}
      </View>
      {sessionId === undefined ? null : <Icon name="chevron" size={14} color={t.tertiary} />}
    </View>
  );
  if (sessionId === undefined) return body;
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={`Held by ${who}. ${line}`} accessibilityHint="Opens the iPhone's live view" onPress={() => onOpen(sessionId)} style={({ pressed }) => pressed && styles.pressed}>
      {body}
    </Pressable>
  );
}

/** A screen's newest picture (base64 JPEG), once the hub sent one. */
function useThumb(sessionId: string | undefined): string | undefined {
  const session = useSession();
  return useSyncExternalStore(
    (change) => session.onThumbs(change),
    () => (sessionId === undefined ? undefined : session.thumbOf(sessionId)?.jpegB64),
  );
}

const styles = StyleSheet.create({
  list: { paddingBottom: space.xl },
  none: { textAlign: "center", marginTop: space.xl, marginHorizontal: space.xl },
  holder: { flexDirection: "row", alignItems: "center", gap: space.md, paddingHorizontal: space.lg, paddingVertical: space.md },
  picture: { width: 52, aspectRatio: 9 / 19.5, borderRadius: 8, borderCurve: "continuous", borderWidth: StyleSheet.hairlineWidth, overflow: "hidden", alignItems: "center", justifyContent: "center" },
  grow: { flex: 1 },
  step: { gap: 2, paddingHorizontal: space.lg, paddingVertical: 11 },
  pressed: { opacity: PRESSED_OPACITY },
});
