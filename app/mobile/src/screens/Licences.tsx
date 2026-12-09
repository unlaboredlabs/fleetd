// Settings › About: the app's version and its update over the air, fleetd.sh's Privacy Policy, Terms of Service and
// Support in Safari (App Store 5.1.1(i)), then what the app is built from (notices.json, scripts/notices.ts), as iOS's
// own Legal pages list it. Each package by name, its version and licence; a tap shows its licence text whole (Licence).
// The native libraries React Native builds in carry no text here: a tap opens their source, where theirs is.
import * as Application from "expo-application";
import Constants from "expo-constants";
import * as Updates from "expo-updates";
import { Linking, ScrollView, StyleSheet, Text, View } from "react-native";
import { inAppPage, LEGAL_PAGES } from "../accountDelete";
import { flowed } from "../licences";
import type { SettingsProps } from "../hubContext";
import notices from "../notices.json";
import { shape, space, type, useTheme } from "../theme";
import { Icon } from "../ui/Icon";
import { ListRow, ListSection } from "../ui/List";

/** About's words for fleetd.sh's pages, in iOS's title case. */
const LEGAL_TITLES = { privacy: "Privacy Policy", terms: "Terms of Service", support: "Support" } as const;

/** What the running JavaScript is: the build's own, or an update over the air, when it was made and its id's start
 * (which the phone's error reports name). */
const updateWords = (): string => {
  if (!Updates.isEnabled) return "Off";
  if (Updates.isEmbeddedLaunch || Updates.createdAt === null) return "Built in";
  const made = Updates.createdAt.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
  return Updates.updateId === null ? made : `${made} · ${Updates.updateId.slice(0, 8)}`;
};

/** The build, as TestFlight and the App Store name it, "0.9.214 (214)": from its own Info.plist, never the
 * JavaScript's config, which an update over the air brings from where it was made. */
export const appVersion = (): string | undefined => {
  const version = Application.nativeApplicationVersion ?? Constants.expoConfig?.version;
  const build = Application.nativeBuildVersion;
  return version === undefined || build === null || build === "" ? version : `${version} (${build})`;
};

export function About({ navigation }: SettingsProps<"About">) {
  const t = useTheme();
  return (
    <ScrollView style={{ backgroundColor: t.grouped }} contentInsetAdjustmentBehavior="automatic" contentContainerStyle={{ paddingBottom: space.xxl }}>
      <ListSection>
        <ListRow title="App version" value={appVersion()} selectable />
        <ListRow title="App update" value={updateWords()} selectable />
      </ListSection>
      <ListSection>
        {LEGAL_PAGES.map((page) => (
          <ListRow
            key={page.id}
            title={LEGAL_TITLES[page.id]}
            onPress={() => void Linking.openURL(inAppPage(page.url))}
            accessory={<Icon name="external" size={14} color={t.tertiary} />}
            chevron={false}
          />
        ))}
      </ListSection>
      <ListSection header="Open Source Licences" footer="fleetd itself is under the MIT licence.">
        {notices.packages.map((p) => (
          <ListRow key={p.name} title={p.name} detail={`${p.version} · ${p.license || "Licence not stated"}`} onPress={() => navigation.navigate("Licence", { name: p.name })} />
        ))}
      </ListSection>
      <ListSection header="Built into React Native">
        {notices.native.map((l) => (
          <ListRow
            key={l.name}
            title={l.name}
            detail={l.license}
            onPress={() => void Linking.openURL(l.url)}
            accessory={<Icon name="external" size={14} color={t.tertiary} />}
            chevron={false}
          />
        ))}
      </ListSection>
    </ScrollView>
  );
}

/** One package's licence text, as it ships it. */
export function Licence({ route }: SettingsProps<"Licence">) {
  const t = useTheme();
  const p = notices.packages.find((x) => x.name === route.params.name);
  const text = p === undefined ? undefined : notices.texts[p.text];
  const shown = text === undefined ? undefined : flowed(text);
  return (
    <ScrollView style={{ backgroundColor: t.grouped }} contentInsetAdjustmentBehavior="automatic" contentContainerStyle={styles.page}>
      <View style={[styles.card, { backgroundColor: t.cell }]}>
        <Text style={[type.footnote, { color: t.label }]} selectable>
          {shown ?? `${route.params.name} ships no licence text of its own. It is under the ${p?.license || "licence its authors state"}.`}
        </Text>
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  page: { padding: space.lg, paddingBottom: space.xxl },
  card: { borderRadius: shape.group, borderCurve: "continuous", padding: space.lg },
});
