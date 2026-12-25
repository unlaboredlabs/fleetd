// An HTML artifact in a WebView fenced as model.ts says: the page with the CSP and its first script ahead of it, its
// scripts on (off on Android: stillPage), no storage, cookies or files, nothing loaded past the page itself, and on iOS every connection sent to a
// proxy that goes nowhere (incognito's data store, patches/). Nothing is injected; the messages taken from it carry
// the key only the first script holds: a person's tap on a link, which opens in the browser as a Markdown link does, and
// a file they save in the page, which goes where a report does (shareFile.ts: iOS's share sheet, a folder on Android). White behind it unless the page paints its own, as a browser would.
import { getRandomBytes } from "expo-crypto";
import { useMemo } from "react";
import { Alert, Linking, Platform, StyleSheet } from "react-native";
import { WebView } from "react-native-webview";
import { sharePage } from "../../shareFile";
import { artifactPage, FENCE, linkOf, loadsOnly, savedIn, stillPage } from "./model";

/** Android has no proxy to nowhere, so there the page stands still, in stillPage's own frame. */
const STILL = Platform.OS === "android";

export function ArtifactFrame({ html, title }: { html: string; title: string }) {
  const key = useMemo(() => Array.from(getRandomBytes(16), (b) => b.toString(16).padStart(2, "0")).join(""), []);
  const page = useMemo(() => (STILL ? stillPage(html, key) : artifactPage(html, key)), [html, key]);
  return (
    <WebView
      {...FENCE}
      source={{ html: page, baseUrl: "about:blank" }}
      onShouldStartLoadWithRequest={(request) => loadsOnly(request.url, STILL)}
      onMessage={(e) => {
        const href = linkOf(e.nativeEvent.data, key);
        if (href !== undefined) void Linking.openURL(href);
        const made = savedIn(e.nativeEvent.data, key);
        if (made === undefined) return;
        const failed = (why: string | undefined) => Alert.alert(`${made.name} wasn't saved`, why);
        if ("problem" in made) failed(made.problem);
        else sharePage(made).catch((why: unknown) => failed(why instanceof Error ? why.message : undefined));
      }}
      accessibilityLabel={title}
      style={styles.page}
      containerStyle={styles.page}
    />
  );
}

const styles = StyleSheet.create({
  page: { flex: 1, backgroundColor: "#FFFFFF" },
});
