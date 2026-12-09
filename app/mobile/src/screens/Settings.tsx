// Settings, behind the person's avatar on Chats: only what a person needs on the go, in the desktop Settings' document
// look (List.tsx plain sections: hairlines on the page's own ground). Top to bottom:
// - Account: the person (their picture or initials, which a tap offers to give or take away a photo; their name, changed
//   in place; their role), the paired workspace with a dot for how its link is (its words to VoiceOver, and beside it
//   while it isn't live), Pair Again once it refused this phone, and Disconnect where it does something the account's
//   Sign Out doesn't (team.ts disconnectShown); then the workspaces this phone keeps and the fleetd account (Cloud.tsx).
// - Notifications: the desktop's three switches for this phone (notifySwitches.ts), where the workspace keeps them, and
//   Send a test; until iOS allows them, the one row that asks, or opens iOS Settings once refused there.
// - Appearance: System, Light or Dark (appearance.ts).
// - The Vault on a workspace that has one, the Agent connector on a fleetd cloud team (AgentConnector.tsx).
// - Update fleetd, for an admin while an update waits, runs or just ended (UpdateFleetd.tsx), the workspace's version in it.
// - A foot line: this app's version (a newer build waiting, in blue: TestFlight, appBuild.ts) and About (fleetd.sh's
//   Privacy Policy, Terms of Service and Support, App Store 5.1.1(i), and the Open Source Licences).
// Everything else (connections, machines, providers, usage, memory, share links, a restart, workspace setup) is the
// desktop's and the web's; Devices is a new sign-in notification's, and Billing and the providers' pages the chats list's
// first run's.
import { useFocusEffect, useNavigation, type NavigationProp } from "@react-navigation/native";
import * as Notifications from "expo-notifications";
import { useCallback, useEffect, useState } from "react";
import { ActionSheetIOS, Alert, AppState, Linking, Platform, Pressable, ScrollView, StyleSheet, Switch, Text, TextInput, useWindowDimensions, View } from "react-native";
import { LOOKS, setLook, useLook } from "../appearance";
import { newBuildWords } from "../appBuild";
import { openNewBuild, useNewBuild } from "../appBuildDevice";
import { linkTone, linkWords as statusOf } from "../chatsBar";
import type { HubRole } from "../desktop";
import { DEVICE } from "../device";
import { pairAgainTitle } from "../hub/pairLink";
import { useHub, type RootParams, type SettingsParams } from "../hubContext";
import { atRest, MY_NAME_MAX, NameField, shownName, type NameEdit } from "../myName";
import { askNotifications, sendTest } from "../notifications";
import { keptByWorkspace, SWITCHES } from "../notifySwitches";
import { setSwitch, useSwitches } from "../notifySwitchesStore";
import { disconnectShown } from "../team";
import { space, type, useTheme } from "../theme";
import { Avatar } from "../ui/Avatar";
import { haptics } from "../ui/haptics";
import { ListRow, ListSection } from "../ui/List";
import { loadPushDevice } from "../vault";
import { cloud, CloudSettings } from "./Cloud";
import { appVersion } from "./Licences";
import { removeMyPicture, setMyName } from "./manage/api";
import { errorWords } from "./manage/parts";
import { fromLibrary } from "./manage/pick";
import { UpdateFleetd } from "./UpdateFleetd";
import { vaultShown } from "./vault/model";

/** A role as the person reads it; one a newer hub has that this app doesn't know reads as a member's. */
const roleWord = (role: HubRole): string => (role === "owner" ? "Owner" : role === "admin" ? "Admin" : "Member");

/** Where iOS stands on notifications for this app: allowed, not asked yet, or turned off in iOS Settings. */
type Allowed = "on" | "ask" | "off";

export function Settings() {
  const t = useTheme();
  const { paired, state, session, account, disconnect, forget } = useHub();
  const navigation = useNavigation<NavigationProp<SettingsParams & RootParams>>();
  const [allowed, setAllowed] = useState<Allowed | undefined>(undefined);
  // Whether the workspace keeps this phone's switches: it lists this phone with them (push_devices_list). An older one,
  // or a phone not registered there yet, shows none.
  const [kept, setKept] = useState(false);
  // Read again each time it shows, and each time the app comes back to the front on it: the person may have changed it
  // in iOS Settings meanwhile (Off opens it, and coming back leaves this screen as it was).
  const read = useCallback(() => {
    void Notifications.getPermissionsAsync()
      .then((p) => setAllowed(p.granted ? "on" : p.canAskAgain ? "ask" : "off"))
      .catch(() => setAllowed(undefined));
    void Promise.all([session.call("push_devices_list", {}), loadPushDevice()])
      .then(([r, mine]) => setKept(r.ok && keptByWorkspace(r.output.devices.filter((d) => d.deviceId === mine))))
      .catch(() => setKept(false));
  }, [session]);
  useFocusEffect(
    useCallback(() => {
      read();
      const sub = AppState.addEventListener("change", (s) => {
        if (s === "active") read();
      });
      return () => sub.remove();
    }, [read]),
  );
  // Never asked: asks here (its new token registers the phone with the workspace); else iOS Settings is where it changes.
  const onAllow = () => {
    if (allowed !== "ask") return void Linking.openSettings();
    void askNotifications()
      .then((yes) => {
        if (yes) session.registerPush();
      })
      .catch(() => undefined)
      .then(read);
  };
  const switches = useSwitches();
  // Kept on the phone at once, then sent with its registration: the workspace holds back what's off from then on.
  const onSwitch = (key: (typeof SWITCHES)[number]["key"], on: boolean) => {
    haptics.select();
    setSwitch(key, on);
    session.registerPush();
  };
  const onTest = () => {
    haptics.tap();
    void sendTest().catch(() => Alert.alert("Couldn't send a test", "Check that notifications are on for fleetd in iOS Settings."));
  };
  const look = useLook();
  const hub = state.hub;

  // The person, once the workspace says who they are; one before people says no one, and its own name stands in.
  const me = state.me;
  const name = state.meName ?? paired.hubName;
  const role = state.meRole === undefined ? undefined : roleWord(state.meRole);
  const choosePhoto = () =>
    void fromLibrary().then((got) => {
      if (got !== null) navigation.navigate("Photo", got);
    });
  const removePhoto = () =>
    void removeMyPicture(session).then((r) => {
      if (!r.ok) return Alert.alert("Couldn't remove the photo", errorWords(r.error));
      haptics.success();
    });
  // Choose Photo, then Move and Scale; Remove Photo once there is one.
  const onMe = () => {
    haptics.select();
    const has = state.meAvatar !== undefined;
    if (Platform.OS === "ios") {
      const options = has ? ["Choose Photo", "Remove Photo", "Cancel"] : ["Choose Photo", "Cancel"];
      ActionSheetIOS.showActionSheetWithOptions({ options, cancelButtonIndex: options.length - 1, ...(has ? { destructiveButtonIndex: 1 } : {}) }, (i) => {
        if (i === 0) choosePhoto();
        else if (has && i === 1) removePhoto();
      });
    } else {
      Alert.alert("Your photo", undefined, [{ text: "Choose Photo", onPress: choosePhoto }, ...(has ? [{ text: "Remove Photo", style: "destructive" as const, onPress: removePhoto }] : []), { text: "Cancel", style: "cancel" }]);
    }
  };
  // This build takes no more updates: the foot line says a newer one waits, and opens TestFlight (appBuild.ts).
  const newBuild = useNewBuild();
  const buildLine = newBuild.newest === undefined ? undefined : newBuildWords(newBuild.store);
  // A fleetd cloud workspace updates itself: no version of its own to read.
  const version = hub.phase === "live" && paired.cloud !== true ? hub.version : undefined;
  // At the accessibility text sizes the photo goes above the name and role, which get the row's whole width.
  const big = useWindowDimensions().fontScale >= 1.35;
  const picture = <Avatar person name={name} size={52} picture={me === undefined ? undefined : { personId: me, avatar: state.meAvatar }} />;
  const tone = linkTone(hub.phase);

  return (
    <ScrollView contentInsetAdjustmentBehavior="automatic" style={{ backgroundColor: t.bg }} contentContainerStyle={{ paddingBottom: space.xxl }}>
      <ListSection header="Account" plain>
        <View style={[styles.me, big && styles.meStacked]}>
          {me === undefined || state.meName === undefined ? (
            <>
              {picture}
              <View style={[styles.meText, big && styles.meTextStacked]} accessible accessibilityLabel={name}>
                <Text style={[styles.name, { color: t.label }]} numberOfLines={1}>
                  {name}
                </Text>
              </View>
            </>
          ) : (
            <>
              <Pressable accessibilityRole="button" accessibilityLabel="Your photo" accessibilityHint="Chooses or removes your photo." hitSlop={8} onPress={onMe} style={({ pressed }) => pressed && styles.pressed}>
                {picture}
              </Pressable>
              <MyName saved={state.meName} role={role} big={big} />
            </>
          )}
        </View>
        <ListRow
          title={paired.hubName}
          titleDot={{ color: { live: t.success, busy: t.warning, down: t.tertiary }[tone], label: statusOf(hub.phase) }}
          {...(tone === "live" ? {} : { value: statusOf(hub.phase) })}
        />
        {/* Refused (revoked on the workspace): its alert's Not Now leaves the way back here, as its Pair Again does. */}
        {hub.phase === "refused" ? <ListRow title={pairAgainTitle(DEVICE)} onPress={() => forget()} chevron={false} /> : null}
        {disconnectShown(paired, cloud !== null && account !== null) ? <ListRow title="Disconnect" destructive onPress={disconnect} chevron={false} /> : null}
      </ListSection>
      <CloudSettings plain />
      <ListSection header="Notifications" plain>
        {allowed === undefined ? null : allowed !== "on" ? (
          <ListRow title={allowed === "ask" ? "Turn On Notifications" : "Notifications"} {...(allowed === "off" ? { value: "Off" } : {})} onPress={onAllow} />
        ) : kept ? (
          SWITCHES.map((s) => <ListRow key={s.key} title={s.title} accessory={<Switch value={switches[s.key]} onValueChange={(on) => onSwitch(s.key, on)} trackColor={{ true: t.accentFill }} thumbColor={switches[s.key] ? t.onAccent : undefined} ios_backgroundColor={t.fill} accessibilityLabel={s.title} />} />)
        ) : (
          <ListRow title="Notifications" value="On" onPress={onAllow} />
        )}
        {allowed === "on" ? <ListRow title="Send a Test" onPress={onTest} chevron={false} /> : null}
      </ListSection>
      <ListSection header="Appearance" plain>
        {LOOKS.map((l) => (
          <ListRow
            key={l.value}
            title={l.label}
            checked={look === l.value}
            onPress={() => {
              haptics.select();
              setLook(l.value);
            }}
            chevron={false}
          />
        ))}
      </ListSection>
      {vaultShown(hub) || paired.cloud === true ? (
        <ListSection plain>
          {vaultShown(hub) ? <ListRow title="Vault" onPress={() => navigation.navigate("Vault")} /> : null}
          {paired.cloud === true ? <ListRow title="Agent connector" onPress={() => navigation.navigate("AgentConnector")} /> : null}
        </ListSection>
      ) : null}
      <UpdateFleetd version={version} />
      <View style={styles.foot}>
        {buildLine === undefined ? null : (
          <Text
            style={[type.footnote, { color: t.link }]}
            accessibilityRole="link"
            onPress={() => {
              haptics.select();
              void openNewBuild(newBuild.store);
            }}
          >
            {buildLine.line}
          </Text>
        )}
        <Text style={[type.footnote, { color: t.secondary }]}>
          <Text selectable>fleetd {appVersion()}</Text>
          {"  ·  "}
          <Text style={{ color: t.link }} accessibilityRole="link" onPress={() => navigation.navigate("About")} suppressHighlighting={false}>
            About
          </Text>
        </Text>
      </View>
    </ScrollView>
  );
}

/**
 * The person's name, changed in place as a contact's is: Done or leaving the field saves it (person_name_set). The
 * workspace's cleaned name shows once kept; what it refuses (an empty name) shows under the field in its words, in the
 * role's place, with what was typed kept. The workspace's people.changed brings the name back as every open app has it.
 * Back with the keyboard still up takes the screen away before the field hears it was left, so going away saves what was
 * typed too; with no field left to say why the workspace refused that, an alert does.
 */
function MyName({ saved, role, big }: { saved: string; role: string | undefined; big: boolean }) {
  const t = useTheme();
  const { session } = useHub();
  const [edit, setEdit] = useState<NameEdit>(atRest);
  // One for the field's life: the session never changes while paired.
  const [field] = useState(
    () =>
      new NameField(saved, {
        save: async (name) => {
          const r = await setMyName(session, name);
          if (r.ok) haptics.success();
          else haptics.warning();
          return r.ok ? { ok: true, name: r.value } : { ok: false, error: errorWords(r.error) };
        },
        show: setEdit,
        lost: (error) => Alert.alert("Couldn't change your name", error),
      }),
  );
  // The workspace's name changed (ours kept, or a change made on another device): the field shows it.
  useEffect(() => field.named(saved), [field, saved]);
  useEffect(() => () => field.gone(), [field]);
  return (
    <View style={[styles.meText, big && styles.meTextStacked]}>
      <TextInput
        value={shownName(edit, saved)}
        onChangeText={(text) => field.typed(text)}
        onBlur={() => field.left()}
        editable={!edit.busy}
        maxLength={MY_NAME_MAX}
        placeholder={saved}
        placeholderTextColor={t.tertiary}
        selectionColor={t.accent}
        autoCapitalize="words"
        autoCorrect={false}
        returnKeyType="done"
        clearButtonMode="while-editing"
        accessibilityLabel="Your name"
        accessibilityHint="Changes what your teammates and the leads call you."
        style={[styles.nameField, { color: t.label }]}
      />
      {edit.error !== null ? (
        <Text style={[type.subhead, { color: t.danger }]} accessibilityRole="alert">
          {edit.error}
        </Text>
      ) : role === undefined ? null : (
        <Text style={[type.subhead, { color: t.secondary }]} numberOfLines={big ? 4 : 2}>
          {role}
        </Text>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  me: { flexDirection: "row", alignItems: "center", gap: 14, paddingVertical: space.md },
  meStacked: { flexDirection: "column", alignItems: "flex-start" },
  meText: { flex: 1, gap: 2 },
  meTextStacked: { flex: 0, alignSelf: "stretch" },
  name: { fontSize: 20, lineHeight: 25, fontWeight: "600", letterSpacing: -0.2 },
  // The name as a field: no line height, which iOS would set a field's text low by, and no fixed height, which cut the
  // name off at the larger text sizes: a one-line field is as tall as its text.
  nameField: { fontSize: 20, fontWeight: "600", letterSpacing: -0.2, padding: 0 },
  pressed: { opacity: 0.6 },
  foot: { marginHorizontal: space.lg, marginTop: space.xl, gap: space.sm },
});
