// Settings, behind the person's avatar on Chats: only what a person needs on the go, titles and controls. The person on
// top (their picture or initials, which a tap offers to give or take away a photo; their name, changed in place; their
// role on the hub); the workspace (how the link is and its version), the workspaces this phone keeps and the fleetd
// account (Cloud.tsx), for an admin Restart Workspace (in the workspace's section) and Update fleetd, the Vault on a hub that has one, this phone's
// notifications and app version, About (fleetd.sh's Privacy Policy, Terms of Service and Support, App Store 5.1.1(i), and
// the Open Source Licences), the Agent connector on a fleetd cloud team (AgentConnector.tsx), and Disconnect where it
// does something the account's Sign Out doesn't (team.ts disconnectShown). Everything else (other connections, machines, providers, usage, memory, share links, workspace setup) is
// the desktop's and the web's; Devices is a new sign-in notification's, and Billing and the providers' pages the chats
// list's first run's.
import { useFocusEffect, useNavigation, type NavigationProp } from "@react-navigation/native";
import * as Notifications from "expo-notifications";
import { useCallback, useEffect, useState } from "react";
import { ActionSheetIOS, Alert, AppState, Linking, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, useWindowDimensions, View } from "react-native";
import { newBuildWords } from "../appBuild";
import { openNewBuild, useNewBuild } from "../appBuildDevice";
import { linkTone, linkWords as statusOf } from "../chatsBar";
import type { HubRole } from "../desktop";
import { useHub, type RootParams, type SettingsParams } from "../hubContext";
import { atRest, MY_NAME_MAX, NameField, shownName, type NameEdit } from "../myName";
import { askNotifications } from "../notifications";
import { shape, space, type, useTheme } from "../theme";
import { Avatar } from "../ui/Avatar";
import { Icon } from "../ui/Icon";
import { haptics } from "../ui/haptics";
import { ListRow, ListSection } from "../ui/List";
import { shortVersion } from "../updates";
import { removeMyPicture, setMyName } from "./manage/api";
import { errorWords } from "./manage/parts";
import { fromLibrary } from "./manage/pick";
import { appVersion } from "./Licences";
import { cloud, CloudSettings } from "./Cloud";
import { useRestartRow } from "./RestartHub";
import { merelyCurrent, UpdateFleetd, useUpdateStatus } from "./UpdateFleetd";
import { vaultShown } from "./vault/model";
import { disconnectShown } from "../team";
import { DEVICE } from "../device";
import { pairAgainTitle } from "../hub/pairLink";

/** A role as the person reads it; one a newer hub has that this app doesn't know reads as a member's. */
const roleWord = (role: HubRole): string => (role === "owner" ? "Owner" : role === "admin" ? "Admin" : "Member");

export function Settings() {
  const t = useTheme();
  const { paired, state, session, account, disconnect, forget } = useHub();
  const navigation = useNavigation<NavigationProp<SettingsParams & RootParams>>();
  const [notifications, setNotifications] = useState<string | undefined>(undefined);
  // Read again each time it shows, and each time the app comes back to the front on it: the person may have changed it
  // in iOS Settings meanwhile (Off opens it, and coming back leaves this screen as it was).
  const read = useCallback(() => {
    void Notifications.getPermissionsAsync()
      .then((p) => setNotifications(p.granted ? "On" : p.canAskAgain ? "Not asked yet" : "Off"))
      .catch(() => setNotifications(undefined));
  }, []);
  useFocusEffect(
    useCallback(() => {
      read();
      const sub = AppState.addEventListener("change", (s) => {
        if (s === "active") read();
      });
      return () => sub.remove();
    }, [read]),
  );
  // Never asked: asks here (its new token registers the phone with the hub); else iOS Settings is where it changes.
  const onNotifications = () => {
    if (notifications !== "Not asked yet") return void Linking.openSettings();
    void askNotifications()
      .then((allowed) => {
        if (allowed) session.registerPush();
      })
      .catch(() => undefined)
      .then(read);
  };
  const hub = state.hub;
  // A tap shows the hub's whole version, as iOS's About shows its build.
  const [wholeVersion, setWholeVersion] = useState(false);

  // The person, once the hub says who they are; a hub before people says no one, and its own name stands in.
  const me = state.me;
  const name = state.meName ?? paired.hubName;
  const role = state.meRole === undefined ? undefined : `${roleWord(state.meRole)} · ${paired.hubName}`;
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
  // This build takes no more updates: App version says a newer one waits, and opens TestFlight (appBuild.ts).
  const newBuild = useNewBuild();
  const buildLine = newBuild.newest === undefined ? undefined : newBuildWords(newBuild.store);
  const versionShown = hub.phase === "live" && hub.version !== undefined && paired.cloud !== true;
  // Up to date with nothing more to say: the Version row says so, rather than a section holding one row.
  const current = merelyCurrent(useUpdateStatus());
  const restart = useRestartRow();
  // At the accessibility text sizes the photo goes above the name and role, which get the card's whole width.
  const big = useWindowDimensions().fontScale >= 1.35;
  const picture = <Avatar person name={name} size={58} picture={me === undefined ? undefined : { personId: me, avatar: state.meAvatar }} />;

  return (
    <ScrollView contentInsetAdjustmentBehavior="automatic" contentContainerStyle={{ paddingBottom: space.xxl }}>
      <View style={[styles.card, styles.me, big && styles.meStacked, { backgroundColor: t.cell }]}>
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
      {/* A workspace either way; a fleetd cloud one updates itself: no version of its own to read. */}
      <ListSection header="Workspace">
        <ListRow title="Status" value={statusOf(hub.phase)} valueDot={{ live: t.success, busy: t.warning, down: t.tertiary }[linkTone(hub.phase)]} />
        {/* Refused (revoked on the workspace): its alert's Not Now leaves the way back here, as its Pair Again does. */}
        {hub.phase === "refused" ? <ListRow title={pairAgainTitle(DEVICE)} onPress={() => forget()} chevron={false} /> : null}
        {versionShown && hub.version !== undefined ? (
          <ListRow
            title="Version"
            {...(wholeVersion ? { detail: hub.version } : { value: current ? `${shortVersion(hub.version)} · Up to date` : shortVersion(hub.version) })}
            onPress={() => {
              haptics.select();
              setWholeVersion((w) => !w);
            }}
            chevron={false}
          />
        ) : null}
        {restart}
      </ListSection>
      <CloudSettings />
      <UpdateFleetd inVersion={versionShown} />
      {paired.cloud === true ? (
        <ListSection>
          <ListRow title="Agent connector" onPress={() => navigation.navigate("AgentConnector")} />
        </ListSection>
      ) : null}
      {vaultShown(hub) ? (
        <ListSection>
          <ListRow title="Vault" onPress={() => navigation.navigate("Vault")} />
        </ListSection>
      ) : null}
      <ListSection header={`This ${DEVICE}`}>
        <ListRow title="Notifications" value={notifications} onPress={onNotifications} />
        {buildLine === undefined ? null : (
          <ListRow
            title="App version"
            value={appVersion()}
            detail={buildLine.line}
            detailColor={t.link}
            onPress={() => {
              haptics.select();
              void openNewBuild(newBuild.store);
            }}
            accessory={<Icon name="newBuild" size={17} color={t.link} />}
            chevron={false}
          />
        )}
        <ListRow title="About" {...(buildLine === undefined ? { value: appVersion() } : {})} onPress={() => navigation.navigate("About")} />
      </ListSection>
      {disconnectShown(paired, cloud !== null && account !== null) ? (
        <ListSection>
          <ListRow title={`Disconnect from ${paired.hubName}`} destructive onPress={disconnect} chevron={false} />
        </ListSection>
      ) : null}
    </ScrollView>
  );
}

/**
 * The person's name, changed in place as a contact's is: Done or leaving the field saves it (person_name_set). The hub's
 * cleaned name shows once kept; what it refuses (an empty name) shows under the field in its words, in the role's place,
 * with what was typed kept. The hub's people.changed brings the name back as every open app has it. Back with the
 * keyboard still up takes the screen away before the field hears it was left, so going away saves what was typed too;
 * with no field left to say why the hub refused that, an alert does.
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
  // The hub's name changed (ours kept, or a change made on another device): the field shows it.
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
  card: { marginHorizontal: space.lg, marginTop: space.sm, borderRadius: shape.group, borderCurve: "continuous", overflow: "hidden" },
  me: { flexDirection: "row", alignItems: "center", gap: 14, paddingHorizontal: space.lg, paddingVertical: 14 },
  meStacked: { flexDirection: "column", alignItems: "flex-start" },
  meText: { flex: 1, gap: 2 },
  meTextStacked: { flex: 0, alignSelf: "stretch" },
  name: { fontSize: 20, lineHeight: 25, fontWeight: "600", letterSpacing: -0.2 },
  // The name as a field: no line height, which iOS would set a field's text low by, and no fixed height, which cut the
  // name off at the larger text sizes: a one-line field is as tall as its text.
  nameField: { fontSize: 20, fontWeight: "600", letterSpacing: -0.2, padding: 0 },
  pressed: { opacity: 0.6 },
});
