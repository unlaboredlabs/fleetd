import { useState } from "react";
import { Alert } from "react-native";
import { useSession } from "../hubContext";
import { refOf, type Key } from "../projectKey";
import { Button } from "./Button";

export function DismissAsk({ chatKey, messageId, part, disabled, onDismiss }: {
  chatKey: Key;
  messageId: string;
  part: number;
  disabled?: boolean;
  onDismiss?: () => void;
}) {
  const session = useSession();
  const [busy, setBusy] = useState(false);
  return <Button label="Dismiss" kind="plain" size="small" busy={busy} disabled={disabled || busy} onPress={() => {
    setBusy(true);
    void session.call("chat_ask_dismiss", { projectRef: refOf(chatKey), messageId, part }).then((result) => {
      setBusy(false);
      if (result.ok) onDismiss?.();
      else Alert.alert("Couldn’t dismiss that question", result.error.message);
    });
  }} />;
}
