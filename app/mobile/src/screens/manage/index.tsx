// Making and managing bots from the phone: their screens in the root stack (New Bot as a sheet; New Screen, a
// screen of your own, as one too; a project's screen, Rename, its Computer, Approvals, Payments,
// Skills, the chat's Artifacts and one artifact, its agents' DMs and one DM, its Vault (screens/vault), pushed over its chat, in a stack of their own, its icon as a
// sheet, and Move and Scale for its picture over everything), and the two ways in: the Chats list's + and a chat's
// bar. App.tsx adds these to its
// navigators.
import { useNavigation } from "@react-navigation/native";
import { createNativeStackNavigator, type NativeStackHeaderItemButton, type NativeStackNavigationOptions } from "@react-navigation/native-stack";
import { Platform, Pressable } from "react-native";
import type { ChatInfoParams, RootParams } from "../../hubContext";
import { useTheme, type Palette } from "../../theme";
import { haptics } from "../../ui/haptics";
import { Symbol } from "./parts";
import { ownRoom, sheetRoom, stripRoom, useStripBars } from "../../ui/StripRoom";

type RootStack = ReturnType<typeof createNativeStackNavigator<RootParams>>;

export const sheet = (t: Palette, title: string): NativeStackNavigationOptions => ({
  title,
  presentation: "modal",
  headerTintColor: t.label,
  headerTitleStyle: { color: t.label },
  headerShadowVisible: false,
  // The bar on the page's own ground, on iOS too: left to iOS, an opaque bar takes the system's white, a white band
  // over the grey page (seen on the agents' Mac's simulator). A bar with no ground would lay every page out under it,
  // and a page's spinner, error or web view isn't in a scroll view that keeps clear of it. Its glyphs in the label's ink.
  headerStyle: { backgroundColor: t.grouped },
  // The large title's too, which iOS draws from the scroll edge's look while the title is expanded.
  headerLargeStyle: { backgroundColor: t.grouped },
  contentStyle: { backgroundColor: t.grouped },
});

/** A page pushed in a stack of grouped pages: a small title on the page's own ground. */
export const pushed = (t: Palette, title: string): NativeStackNavigationOptions => ({
  title,
  headerBackButtonDisplayMode: "minimal",
  headerTintColor: t.label,
  headerTitleStyle: { color: t.label },
  headerShadowVisible: false,
  // The bar as a sheet's.
  headerStyle: { backgroundColor: t.grouped },
  headerLargeStyle: { backgroundColor: t.grouped },
  contentStyle: { backgroundColor: t.grouped },
});

/** The root stack's screens for these (loaded lazily so cold start evaluates none of them). */
export const manageScreens = (Stack: RootStack, t: Palette) => (
  <Stack.Group>
    <Stack.Screen name="NewProject" getComponent={() => (require("./NewProject") as typeof import("./NewProject")).NewProject} layout={sheetRoom} options={sheet(t, "New Bot")} />
    <Stack.Screen name="NewScreen" getComponent={() => (require("./NewScreen") as typeof import("./NewScreen")).NewScreen} layout={sheetRoom} options={sheet(t, "New Screen")} />
    <Stack.Screen name="ChatInfo" component={ChatInfo} layout={ownRoom} options={{ headerShown: false }} />
    <Stack.Screen name="Icon" getComponent={() => (require("./IconPicker") as typeof import("./IconPicker")).IconPicker} layout={sheetRoom} options={sheet(t, "Icon")} />
    <Stack.Screen name="Photo" getComponent={() => (require("./Photo") as typeof import("./Photo")).Photo} options={{ presentation: "fullScreenModal", animation: "fade", headerShown: false, gestureEnabled: false, contentStyle: { backgroundColor: "#000000" } }} />
  </Stack.Group>
);

/** The Chats list's + on iOS: New Bot, a round glass button in the bar. */
export const newChatItem = (open: () => void): NativeStackHeaderItemButton => ({
  type: "button",
  label: "New Bot",
  icon: { type: "sfSymbol", name: "plus" },
  accessibilityLabel: "New Bot",
  onPress: () => {
    haptics.tap();
    open();
  },
});

/** The Chats list's + elsewhere: New Bot. */
export const newChatOptions = (t: Palette, open: () => void): NativeStackNavigationOptions => {
  if (Platform.OS === "ios") return { unstable_headerRightItems: () => [newChatItem(open)] };
  return {
    headerRight: () => (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="New Bot"
        hitSlop={12}
        onPress={() => {
          haptics.tap();
          open();
        }}
      >
        <Symbol ios="plus" android="add" size={24} color={t.accent} />
      </Pressable>
    ),
  };
};

const InfoStack = createNativeStackNavigator<ChatInfoParams>();

/**
 * A project's screen, Rename, Watching, Who merges, Approvals, Payments, Memory and Skills (a skill's editor a sheet),
 * pushed over its chat as one screen of the root stack, with a bar of their own that slides in and out with them. The root stack's bar stays
 * hidden over the chat and these, as over the chats list: one it shows and hides again on the way back stood over the
 * screen sliding in, then slid off late (Chat's chatOptions). Info, first in this stack, has a back button of its own
 * to the chat, as has a report opened from the list's search, first in it.
 */
function ChatInfo() {
  const t = useTheme();
  const root = useNavigation();
  const stripBars = useStripBars(t.grouped);
  return (
    <InfoStack.Navigator screenLayout={stripRoom} screenOptions={stripBars}>
      {/* Info is a document (List.tsx plain sections): its bar and page on the page's own ground, not the grouped one. */}
      <InfoStack.Screen name="Info" getComponent={() => (require("./Info") as typeof import("./Info")).Info} options={{ ...pushed(t, "Info"), ...backTo(t, () => root.goBack()), headerStyle: { backgroundColor: t.bg }, headerLargeStyle: { backgroundColor: t.bg }, contentStyle: { backgroundColor: t.bg } }} />
      <InfoStack.Screen name="Rename" getComponent={() => (require("./Rename") as typeof import("./Rename")).Rename} options={pushed(t, "Name")} />
      <InfoStack.Screen name="Watching" getComponent={() => (require("./Watching") as typeof import("./Watching")).Watching} options={pushed(t, "Watching")} />
      <InfoStack.Screen name="Watcher" getComponent={() => (require("./Watching") as typeof import("./Watching")).Watcher} options={pushed(t, "")} />
      <InfoStack.Screen name="Approvals" getComponent={() => (require("./Approvals") as typeof import("./Approvals")).Approvals} options={pushed(t, "Approvals")} />
      <InfoStack.Screen name="WhoMerges" getComponent={() => (require("./WhoMerges") as typeof import("./WhoMerges")).WhoMerges} options={pushed(t, "Who Merges")} />
      <InfoStack.Screen name="Memory" getComponent={() => (require("./BotMemory") as typeof import("./BotMemory")).BotMemory} options={({ route }) => pushed(t, route.params.topic ?? route.params.page ?? "Memory")} />
      <InfoStack.Screen name="ReviewNotes" getComponent={() => (require("../pr/Council") as typeof import("../pr/Council")).ReviewNotes} options={pushed(t, "Review Notes")} />
      <InfoStack.Screen name="ApprovalDetails" getComponent={() => (require("../ApprovalCard") as typeof import("../ApprovalCard")).ApprovalDetails} options={{ ...pushed(t, "Approval"), ...backTo(t, () => root.goBack()) }} />
      <InfoStack.Screen name="TurnSteps" getComponent={() => (require("../WakeRow") as typeof import("../WakeRow")).TurnSteps} options={{ ...pushed(t, "Recent Steps"), ...backTo(t, () => root.goBack()) }} />
      <InfoStack.Screen name="ApprovedLog" getComponent={() => (require("./ApprovedLog") as typeof import("./ApprovedLog")).ApprovedLog} options={pushed(t, "Ran Without Asking")} />
      <InfoStack.Screen name="Payments" getComponent={() => (require("./Payments") as typeof import("./Payments")).Payments} options={pushed(t, "Payments")} />
      <InfoStack.Screen name="Skills" getComponent={() => (require("./Skills") as typeof import("./Skills")).Skills} options={pushed(t, "Skills")} />
      <InfoStack.Screen name="Skill" getComponent={() => (require("./Skill") as typeof import("./Skill")).Skill} options={pushed(t, "")} />
      <InfoStack.Screen name="SkillEdit" getComponent={() => (require("./SkillEdit") as typeof import("./SkillEdit")).SkillEdit} layout={sheetRoom} options={({ route }) => sheet(t, route.params.name)} />
      <InfoStack.Screen name="SkillHistory" getComponent={() => (require("./SkillHistory") as typeof import("./SkillHistory")).SkillHistory} options={pushed(t, "History")} />
      <InfoStack.Screen name="SkillVersion" getComponent={() => (require("./SkillVersion") as typeof import("./SkillVersion")).SkillVersion} options={({ route }) => pushed(t, `Version ${String(route.params.version)}`)} />
      <InfoStack.Screen name="Artifacts" getComponent={() => (require("../artifacts/Artifacts") as typeof import("../artifacts/Artifacts")).Artifacts} options={pushed(t, "Artifacts")} />
      <InfoStack.Screen name="Artifact" getComponent={() => (require("../artifacts/Artifact") as typeof import("../artifacts/Artifact")).Artifact} options={({ navigation, route }) => ({ ...pushed(t, ""), ...(navigation.getState().routes[0]?.key === route.key ? backTo(t, () => root.goBack()) : {}), headerStyle: { backgroundColor: t.bg }, contentStyle: { backgroundColor: t.bg } })} />
      <InfoStack.Screen name="ArtifactVersions" getComponent={() => (require("../artifacts/ArtifactVersions") as typeof import("../artifacts/ArtifactVersions")).ArtifactVersions} options={pushed(t, "Versions")} />
      <InfoStack.Screen name="Dms" getComponent={() => (require("../dms/Dms") as typeof import("../dms/Dms")).Dms} options={pushed(t, "DMs Between Agents")} />
      <InfoStack.Screen name="Dm" getComponent={() => (require("../dms/Dm") as typeof import("../dms/Dm")).Dm} options={pushed(t, "DM")} />
      <InfoStack.Screen name="AgentGroup" getComponent={() => (require("./Info") as typeof import("./Info")).AgentGroup} options={({ route }) => pushed(t, route.params.group)} />
      <InfoStack.Screen name="Agent" getComponent={() => (require("../agent/Agent") as typeof import("../agent/Agent")).Agent} options={pushed(t, "Agent")} />
      <InfoStack.Screen name="AgentStep" getComponent={() => (require("../agent/Agent") as typeof import("../agent/Agent")).AgentStep} options={pushed(t, "Step")} />
      <InfoStack.Screen name="Pr" getComponent={() => (require("../pr/Pr") as typeof import("../pr/Pr")).Pr} options={{ ...pushed(t, ""), headerStyle: { backgroundColor: t.bg }, headerLargeStyle: { backgroundColor: t.bg }, contentStyle: { backgroundColor: t.bg } }} />
      <InfoStack.Screen name="Computer" getComponent={() => (require("./Computer") as typeof import("./Computer")).Computer} options={pushed(t, "Computer")} />
      <InfoStack.Screen name="ComputerLog" getComponent={() => (require("./Computer") as typeof import("./Computer")).ComputerLog} options={pushed(t, "Log")} />
      <InfoStack.Screen name="Vault" getComponent={() => (require("../vault/Vault") as typeof import("../vault/Vault")).Vault} options={pushed(t, "Vault")} />
      <InfoStack.Screen name="VaultItem" getComponent={() => (require("../vault/VaultItem") as typeof import("../vault/VaultItem")).VaultItem} options={pushed(t, "")} />
      <InfoStack.Screen name="VaultEdit" getComponent={() => (require("../vault/VaultEdit") as typeof import("../vault/VaultEdit")).VaultEdit} layout={sheetRoom} options={sheet(t, "")} />
      <InfoStack.Screen name="VaultImport" getComponent={() => (require("../vault/VaultImport") as typeof import("../vault/VaultImport")).VaultImport} layout={sheetRoom} options={sheet(t, "Import from 1Password")} />
      <InfoStack.Screen name="VaultMove" getComponent={() => (require("../vault/VaultMove") as typeof import("../vault/VaultMove")).VaultMove} layout={sheetRoom} options={sheet(t, "")} />
    </InfoStack.Navigator>
  );
}

/** The back button of a stack's first screen, which leaves the stack, as the system's own. */
export const backTo = (t: Palette, onPress: () => void): NativeStackNavigationOptions =>
  Platform.OS === "ios"
    ? { unstable_headerLeftItems: () => [{ type: "button", label: "Back", icon: { type: "sfSymbol", name: "chevron.left" }, accessibilityLabel: "Back", onPress }] }
    : {
        headerLeft: () => (
          <Pressable accessibilityRole="button" accessibilityLabel="Back" hitSlop={12} onPress={onPress}>
            <Symbol ios="chevron.left" android="arrow_back" size={24} color={t.accent} />
          </Pressable>
        ),
      };

/** A chat's ⓘ on Android, which opens its project's screen. On iOS the chat's own bar has it (Chat's ChatBar). */
export const infoOptions = (t: Palette, onPress: () => void): NativeStackNavigationOptions =>
  Platform.OS === "ios"
    ? {}
    : {
        headerRight: () => (
          <Pressable accessibilityRole="button" accessibilityLabel="Info" hitSlop={12} onPress={onPress}>
            <Symbol ios="info.circle" android="info" size={24} color={t.accent} />
          </Pressable>
        ),
      };
