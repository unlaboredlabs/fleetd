// Settings, behind the person's avatar on Chats: only what a person needs on the go, in the desktop Settings' document
// look (List.tsx plain sections). Top to bottom:
// - Account: the person (their picture or initials, which a tap offers to give or take away a photo; their name, changed
//   in place; their role; the workspace shown and its connection, as words), Pair Again once it refused this phone, and Disconnect where it does something the account's
//   Sign Out doesn't (team.ts disconnectShown); then the workspaces this phone keeps and the fleetd account (Cloud.tsx).
// - Notifications: the desktop's three switches for this phone (notifySwitches.ts), where the workspace keeps them, and
//   Send a test; until iOS allows them, the one row that asks, or opens iOS Settings once refused there.
// - Appearance: System, Light or Dark (appearance.ts).
// - The Vault on a workspace that has one, the Agent connector on a fleetd cloud team (AgentConnector.tsx).
// - Share usage and errors, on a fleetd cloud team, in a build that shares any (metricsDevice.ts): the desktop's switch.
// - Experimental: what is being tried out, each off until the person switches it on, for all their devices: the Inbox.
// - GitCafe and Origin on a self-hosted workspace that has an app there: their state, changed on the desktop app only.
// - Flags and variables: what the coding tools start with beside fleetd's own, once one has any (toolOptions.ts); read only.
// - Update fleetd, for an admin while an update waits, runs or just ended (UpdateFleetd.tsx), the workspace's version in it.
// - A foot line: this app's version (a newer build waiting, in blue: TestFlight, appBuild.ts) and About (fleetd.sh's
//   Privacy Policy, Terms of Service and Support, App Store 5.1.1(i), and the Open Source Licences).
import * as Application from "expo-application";
import Constants from "expo-constants";
import { useFocusEffect, useNavigation, type NavigationProp } from "@react-navigation/native";
import * as Notifications from "expo-notifications";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { ActionSheetIOS, Alert, AppState, Linking, Platform, Pressable, ScrollView, StyleSheet, Switch, Text, TextInput, useWindowDimensions, View } from "react-native";
import { LOOKS, setLook, useLook } from "../appearance";
import { newBuildWords } from "../appBuild";
import { openNewBuild, useNewBuild } from "../appBuildDevice";
import { linkTone, linkWords as statusOf } from "../chatsBar";
import { cardOf, hostName, SHARE_USAGE, type HubRole } from "../desktop";
import { DEVICE } from "../device";
import { pairAgainTitle } from "../hub/pairLink";
import { shallowEqual, useHubMeta, useHubSelect, useSession, type RootParams, type SettingsParams } from "../hubContext";
import { setShareUsage, useShareUsage } from "../metricsDevice";
import { atRest, MY_NAME_MAX, NameField, shownName, type NameEdit } from "../myName";
import { askNotifications, sendTest } from "../notifications";
import { oursOnly } from "../machines";
import { keptByWorkspace, switchesFor, type SwitchKey } from "../notifySwitches";
import { setSwitch, useSwitches } from "../notifySwitchesStore";
import { disconnectShown } from "../team";
import { toolOptionRows } from "../toolOptions";
import { space, type, useTheme } from "../theme";
import { Avatar } from "../ui/Avatar";
import { haptics } from "../ui/haptics";
import { ListRow, ListSection } from "../ui/List";
import { loadPushDevice } from "../vault";
import { cloud, CloudSettings } from "./Cloud";
import { hostApps, removeMyPicture, setMyName } from "./manage/api";
import { errorWords, useRead } from "./manage/parts";
import { fromLibrary } from "./manage/pick";
import { UpdateFleetd } from "./UpdateFleetd";
import { vaultShown } from "./vault/model";

/** Local copy of Licences.appVersion so Settings doesn't eagerly import Licences.tsx + notices.json. */
const appVersion = (): string | undefined => {
  const version = Application.nativeApplicationVersion ?? Constants.expoConfig?.version;
  const build = Application.nativeBuildVersion;
  return version === undefined || build === null || build === "" ? version : `${version} (${build})`;
};

/** A role as the person reads it; one a newer hub has that this app doesn't know reads as a member's. */
const roleWord = (role: HubRole): string => (role === "owner" ? "Owner" : role === "admin" ? "Admin" : "Member");

/** Where iOS stands on notifications for this app: allowed, not asked yet, or turned off in iOS Settings. */
type Allowed = "on" | "ask" | "off";

export function Settings() {
  const t = useTheme();
  const { paired, session, account, disconnect, forget } = useHubMeta();
  // Narrow subscription: Settings ignores chat messages, orders, requests, latest, and unrelated project activity ticks.
  const slice = useHubSelect(
    (s) => {
      let hasSimpleBots = false;
      const ps = s.projects;
      if (ps !== undefined) {
        for (const k in ps) {
          if (ps[k]?.simpleMode !== undefined) {
            hasSimpleBots = true;
            break;
          }
        }
      }
      return {
        hub: s.hub,
        me: s.me,
        meName: s.meName,
        meAvatar: s.meAvatar,
        meRole: s.meRole,
        admin: s.admin,
        hasSimpleBots,
      };
    },
    shallowEqual,
  );
  const hub = slice?.hub ?? session.state.hub;
  const me = slice?.me;
  const meName = slice?.meName;
  const meAvatar = slice?.meAvatar;
  const meRole = slice?.meRole;
  const admin = slice?.admin;
  const hasSimpleBots = slice?.hasSimpleBots === true;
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
  // What waits for the person, one button in each chat (../inbox.ts): theirs on every device, off until they switch it on.
  const inbox = useHubSelect((s) => s.inbox);
  const onInbox = (on: boolean) => {
    haptics.select();
    void session.inbox.switchTo(on, session.openKey).then((problem) => {
      if (problem !== undefined) Alert.alert(on ? "Inbox wasn't switched on" : "Inbox wasn't switched off", problem);
    });
  };
  const ours = useHubSelect((s) => oursOnly(s.machines)) === true;
  // Kept on the phone at once, then sent with its registration: the workspace holds back what's off from then on.
  const onSwitch = (key: SwitchKey, on: boolean) => {
    haptics.select();
    setSwitch(key, on);
    session.registerPush();
  };
  const onTest = () => {
    haptics.tap();
    void sendTest().catch(() => Alert.alert("Couldn't send a test", "Check that notifications are on for fleetd in iOS Settings."));
  };
  const look = useLook();
  const share = useShareUsage();

  // The person, once the workspace says who they are; one before people says no one, and its own name stands in.
  const name = meName ?? paired.hubName;
  const role = meRole === undefined ? undefined : roleWord(meRole);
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
    const has = meAvatar !== undefined;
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
  const picture = <Avatar person name={name} size={52} picture={me === undefined ? undefined : { personId: me, avatar: meAvatar }} />;
  const where = (
    <Text style={[type.subhead, { color: linkTone(hub.phase) === "down" ? t.danger : t.secondary }]} numberOfLines={big ? 4 : 2}>
      {`${paired.hubName} · ${statusOf(hub.phase)}`}
    </Text>
  );

  return (
    <ScrollView contentInsetAdjustmentBehavior="automatic" style={{ backgroundColor: t.bg }} contentContainerStyle={{ paddingBottom: space.xxl }}>
      <ListSection header="Account" plain>
        <View style={[styles.me, big && styles.meStacked]}>
          {me === undefined || meName === undefined ? (
            <>
              {picture}
              <View style={[styles.meText, big && styles.meTextStacked]} >
                <Text style={[styles.name, { color: t.label }]} numberOfLines={1}>
                  {name}
                </Text>
                {where}
              </View>
            </>
          ) : (
            <>
              <Pressable accessibilityRole="button" accessibilityLabel="Your photo" accessibilityHint="Chooses or removes your photo." hitSlop={8} onPress={onMe} style={({ pressed }) => pressed && styles.pressed}>
                {picture}
              </Pressable>
              <MyName saved={meName} role={role} big={big} where={where} />
            </>
          )}
        </View>
        {/* Refused (revoked on the workspace): its alert's Not Now leaves the way back here, as its Pair Again does. A
            workspace of the account signed in here has Sign In Again under fleetd account instead. */}
        {hub.phase === "refused" && !(paired.cloud === true && cloud !== null && account !== null) ? <ListRow title={pairAgainTitle(DEVICE)} onPress={() => forget()} chevron={false} /> : null}
        {disconnectShown(paired, cloud !== null && account !== null) ? <ListRow title="Disconnect" destructive onPress={disconnect} chevron={false} /> : null}
      </ListSection>
      <CloudSettings plain />
      {hasSimpleBots ? (
        <ListSection plain>
          <ListRow title="Bots" onPress={() => navigation.navigate("Bots")} />
        </ListSection>
      ) : null}
      <ListSection header="Notifications" plain>
        {allowed === undefined ? null : allowed !== "on" ? (
          <ListRow title={allowed === "ask" ? "Turn On Notifications" : "Notifications"} {...(allowed === "off" ? { value: "Off" } : {})} onPress={onAllow} />
        ) : kept ? (
          switchesFor(ours).map((s) => <ListRow key={s.key} title={s.title} accessory={<Switch value={switches[s.key]} onValueChange={(on) => onSwitch(s.key, on)} trackColor={{ true: t.accentFill }} thumbColor={switches[s.key] ? t.onAccent : undefined} ios_backgroundColor={t.fill} accessibilityLabel={s.title} />} />)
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
      {vaultShown(hub) || paired.cloud === true || admin === true ? (
        <ListSection plain>
          {admin === true ? <ListRow title="Connect a model" onPress={() => navigation.navigate("ConnectModel")} /> : null}
          {vaultShown(hub) ? <ListRow title="Vault" onPress={() => navigation.navigate("Vault")} /> : null}
          {paired.cloud === true ? <ListRow title="Agent connector" onPress={() => navigation.navigate("AgentConnector")} /> : null}
        </ListSection>
      ) : null}
      {share === undefined ? null : (
        <ListSection plain>
          <ListRow
            title={SHARE_USAGE.title}
            detail={SHARE_USAGE.line}
            accessory={<Switch value={share} onValueChange={(on) => { haptics.select(); setShareUsage(on); }} trackColor={{ true: t.accentFill }} thumbColor={share ? t.onAccent : undefined} ios_backgroundColor={t.fill} accessibilityLabel={SHARE_USAGE.title} />}
          />
        </ListSection>
      )}
      {inbox?.offered !== true ? null : (
        <ListSection header="Experimental" plain>
          <ListRow
            title="Inbox"
            accessory={<Switch value={inbox.on} onValueChange={onInbox} trackColor={{ true: t.accentFill }} thumbColor={inbox.on ? t.onAccent : undefined} ios_backgroundColor={t.fill} accessibilityLabel="Inbox" />}
          />
        </ListSection>
      )}
      {paired.cloud === true ? null : <GitHosts />}
      <ToolOptions />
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
          {"    "}
          <Text style={{ color: t.link }} accessibilityRole="link" onPress={() => navigation.navigate("About")} suppressHighlighting={false}>
            About
          </Text>
        </Text>
      </View>
    </ScrollView>
  );
}

/** Where the workspace stands with GitCafe and Origin, once it has an app there. Setting up takes a key's file and the host's own pages. */
function GitHosts() {
  const session = useSession();
  const apps = useRead(() => hostApps(session), [session]).value ?? [];
  if (apps.length === 0) return null;
  return (
    <ListSection header="Code hosts" plain footer="Set up, test or disconnect them in fleetd's desktop app.">
      {apps.map((app) => {
        const card = cardOf(app.host, app);
        return <ListRow key={app.host} title={hostName(app.host)} detail={card.line} issue={card.needs === undefined ? undefined : "warning"} />;
      })}
    </ListSection>
  );
}

/** The coding tools with flags or variables of the workspace's own, and what one started without. A workspace without such a call has none. */
function ToolOptions() {
  const session = useSession();
  const read = useRead(() => session.call("tool_options_get", {}), [session]).value;
  const rows = read?.ok === true ? toolOptionRows(read.output.tools) : [];
  if (rows.length === 0) return null;
  return (
    <ListSection header="Flags and variables" plain footer="Owners and admins change them in fleetd's desktop or web app.">
      {rows.map((r) => (
        <ListRow key={r.tool} title={r.name} detail={r.detail} issue={r.left ? "warning" : undefined} />
      ))}
    </ListSection>
  );
}

/**
 * The person's name, changed in place as a contact's is: Done or leaving the field saves it (person_name_set). The
 * workspace's cleaned name shows once kept; what it refuses (an empty name) shows under the field in its words, in the
 * role's place, with what was typed kept. The workspace's people.changed brings the name back as every open app has it.
 * Back with the keyboard still up takes the screen away before the field hears it was left, so going away saves what was
 * typed too; with no field left to say why the workspace refused that, an alert does.
 */
function MyName({ saved, role, big, where }: { saved: string; role: string | undefined; big: boolean; where: ReactNode }) {
  const t = useTheme();
  const session = useSession();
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
      {where}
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
