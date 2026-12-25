// Settings › About: the app's version and its update over the air, fleetd.sh's Privacy Policy, Terms of Service and
// Support in Safari (App Store 5.1.1(i)), then what the app is built from (notices.json, scripts/notices.ts), as iOS's
// own Legal pages list it. Each package by name, its version and licence; a tap shows its licence text whole (Licence).
// The native libraries React Native builds in carry no text here: a tap opens their source, where theirs is.
import * as Application from "expo-application";
import Constants from "expo-constants";
import * as Updates from "expo-updates";
import { useCallback, useMemo } from "react";
import { Linking, ScrollView, SectionList, StyleSheet, Text, View, type SectionListData, type SectionListRenderItemInfo } from "react-native";
import { inAppPage, LEGAL_PAGES } from "../accountDelete";
import { flowed, licenceTexts } from "../licences";
import type { SettingsProps } from "../hubContext";
import notices from "../notices.json";
import { shape, space, type, useTheme } from "../theme";
import { Icon } from "../ui/Icon";
import { groupRowStyle, ListRow, listStyles, Plain } from "../ui/List";

/** The build, as TestFlight and the App Store name it, "0.9.214 (214)": from its own Info.plist, never the
 * JavaScript's config, which an update over the air brings from where it was made. */
export const appVersion = (): string | undefined => {
  const version = Application.nativeApplicationVersion ?? Constants.expoConfig?.version;
  const build = Application.nativeBuildVersion;
  return version === undefined || build === null || build === "" ? version : `${version} (${build})`;
};

/** About's words for fleetd.sh's pages, in iOS's title case. */
const LEGAL_TITLES = { privacy: "Privacy Policy", terms: "Terms of Service", support: "Support" } as const;

/** What the running JavaScript is: the build's own, or an update over the air, when it was made and its id's start
 * (which the phone's error reports name). */
const updateWords = (): string => {
  if (!Updates.isEnabled) return "Off";
  if (Updates.isEmbeddedLaunch || Updates.createdAt === null) return "Built in";
  const made = Updates.createdAt.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
  return Updates.updateId === null ? made : `${made}, ${Updates.updateId.slice(0, 8)}`;
};

type AboutItem =
  | { readonly key: string; readonly kind: "value"; readonly title: string; readonly value: string | undefined }
  | { readonly key: string; readonly kind: "link"; readonly title: string; readonly detail?: string | undefined; readonly url: string }
  | { readonly key: string; readonly kind: "pkg"; readonly name: string; readonly detail: string };

interface AboutSection {
  readonly key: string;
  readonly header?: string | undefined;
  readonly footer?: string | undefined;
  readonly grouped: boolean;
  readonly data: readonly AboutItem[];
}

export function About({ navigation }: SettingsProps<"About">) {
  const t = useTheme();
  const aboutSections = useMemo<readonly AboutSection[]>(
    () => [
      {
        key: "app",
        grouped: false,
        data: [
          { key: "ver", kind: "value", title: "App version", value: appVersion() },
          { key: "upd", kind: "value", title: "App update", value: updateWords() },
        ],
      },
      {
        key: "legal",
        grouped: false,
        data: LEGAL_PAGES.map((page) => ({ key: page.id, kind: "link", title: LEGAL_TITLES[page.id], url: inAppPage(page.url) })),
      },
      {
        key: "packages",
        header: "Open Source Licences",
        footer: "fleetd itself is under the MIT licence. Gmail, Google Calendar and Google Drive are trademarks of Google LLC.",
        grouped: notices.packages.length > 1,
        data: notices.packages.map((p) => ({ key: p.name, kind: "pkg", name: p.name, detail: `${p.version}, ${p.license || "Licence not stated"}` })),
      },
      {
        key: "native",
        header: "Built into React Native",
        grouped: notices.native.length > 1,
        data: notices.native.map((l) => ({ key: l.name, kind: "link", title: l.name, detail: l.license, url: l.url })),
      },
    ],
    [],
  );

  const renderSectionHeader = useCallback(
    ({ section }: { section: SectionListData<AboutItem, AboutSection> }) =>
      section.header === undefined ? (
        <View style={listStyles.sectionSpacer} />
      ) : (
        <Text style={[type.headline, listStyles.sectionHeader, { color: t.label }]} accessibilityRole="header">
          {section.header}
        </Text>
      ),
    [t.label],
  );

  const renderSectionFooter = useCallback(
    ({ section }: { section: SectionListData<AboutItem, AboutSection> }) =>
      section.footer === undefined ? null : <Text style={[type.footnote, listStyles.sectionFooter, { color: t.secondary }]}>{section.footer}</Text>,
    [t.secondary],
  );

  const renderItem = useCallback(
    ({ item, index, section }: SectionListRenderItemInfo<AboutItem, AboutSection>) => {
      const row =
        item.kind === "value" ? (
          <ListRow title={item.title} value={item.value} selectable />
        ) : item.kind === "link" ? (
          <ListRow
            title={item.title}
            detail={item.detail}
            onPress={() => void Linking.openURL(item.url)}
            accessory={<Icon name="external" size={14} color={t.tertiary} />}
            chevron={false}
          />
        ) : (
          <ListRow title={item.name} detail={item.detail} onPress={() => navigation.navigate("Licence", { name: item.name })} />
        );
      return (
        <Plain.Provider value={!section.grouped}>
          <View style={section.grouped ? groupRowStyle(index, section.data.length, t.cell) : listStyles.plainWrap}>{row}</View>
        </Plain.Provider>
      );
    },
    [t.cell, t.tertiary, navigation],
  );

  return (
    <SectionList<AboutItem, AboutSection>
      style={{ backgroundColor: t.grouped }}
      sections={aboutSections}
      keyExtractor={aboutKey}
      stickySectionHeadersEnabled={false}
      initialNumToRender={16}
      maxToRenderPerBatch={12}
      windowSize={5}
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={{ paddingBottom: space.xxl }}
      renderSectionHeader={renderSectionHeader}
      renderSectionFooter={renderSectionFooter}
      renderItem={renderItem}
    />
  );
}

const aboutKey = (item: AboutItem): string => item.key;

/** One package's licence text, as it ships it. */
export function Licence({ route }: SettingsProps<"Licence">) {
  const t = useTheme();
  const p = notices.packages.find((x) => x.name === route.params.name);
  const texts = useMemo(() => licenceTexts(notices.texts), []);
  const text = p === undefined ? undefined : texts[p.text];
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
