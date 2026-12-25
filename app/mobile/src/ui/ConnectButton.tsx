import * as WebBrowser from "expo-web-browser";
import { useState } from "react";
import { Alert, StyleSheet, Text } from "react-native";
import { connectService, githubLine } from "../connectService";
import { adminNames, type Connect, type ConnectAsk, CONNECT_STEP, CONNECTS } from "../desktop";
import { useHubSelect, useSession } from "../hubContext";
import { useRead } from "../screens/manage/parts";
import { type, useTheme } from "../theme";
import { Button } from "./Button";

const agree = (title: string, text: string) =>
  new Promise<boolean>((resolve) => {
    Alert.alert(
      title,
      text,
      [
        { text: "Cancel", style: "cancel", onPress: () => resolve(false) },
        { text: "Composio's terms", onPress: () => (resolve(false), void WebBrowser.openBrowserAsync(CONNECT_STEP.termsUrl).catch(() => undefined)) },
        { text: "Continue", isPreferred: true, onPress: () => resolve(true) },
      ],
      { onDismiss: () => resolve(false) },
    );
  });

/** What connects the service a bot asks for (connectService.ts): its button, or for GitHub the one line that says where or who. */
export function ConnectButton({ ask, disabled = false }: { ask: ConnectAsk; disabled?: boolean }) {
  return ask.connect === "github" ? <GithubLine repo={ask.repo} /> : <ServiceButton service={ask.connect} disabled={disabled} />;
}

function GithubLine({ repo }: { repo: string | undefined }) {
  const session = useSession();
  const t = useTheme();
  const admin = useHubSelect((s) => s.admin);
  const cloud = useHubSelect((s) => s.leftOut.length > 0) === true;
  const people = useRead(() => (admin === false ? session.call("people_list", {}) : Promise.resolve(undefined)), [session, admin]).value;
  if (admin === undefined || (admin === false && people === undefined)) return null;
  const admins = people?.ok === true ? adminNames(people.output.people) : [];
  return <Text style={[type.footnote, styles.line, { color: t.secondary }]}>{githubLine({ repo, admin, admins, cloud })}</Text>;
}

function ServiceButton({ service, disabled }: { service: Exclude<Connect, "github">; disabled: boolean }) {
  const session = useSession();
  const [busy, setBusy] = useState(false);
  const { label } = CONNECTS[service];
  const connect = async () => {
    setBusy(true);
    const hub = session.state.hub.phase === "unpaired" ? "" : session.state.hub.hub;
    const why = await connectService({ call: (tool, input) => session.call(tool, input), hub, agree, browse: (url, back) => WebBrowser.openAuthSessionAsync(url, back) }, service).catch(() => "The sign-in page didn't open. Try again in a moment.");
    setBusy(false);
    if (why !== undefined) Alert.alert(`${label} isn't connected`, why);
  };
  return <Button label={`Connect ${label}`} size="small" busy={busy} disabled={disabled} onPress={() => void connect()} />;
}

const styles = StyleSheet.create({ line: { flexBasis: "100%" } });
