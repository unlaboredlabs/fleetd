import * as WebBrowser from "expo-web-browser";
import { useState } from "react";
import { Alert } from "react-native";
import { connectService } from "../connectService";
import { type Connect, CONNECT_STEP, CONNECTS } from "../desktop";
import { useSession } from "../hubContext";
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

/** The Connect button of a bot's ask (connectService.ts). */
export function ConnectButton({ service, disabled = false }: { service: Connect; disabled?: boolean }) {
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
