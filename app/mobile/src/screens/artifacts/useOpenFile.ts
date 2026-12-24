// A file sent in a chat, opened by its row: read from the hub, then shown in the phone's own previewer (shareFile.ts),
// or a line of why it couldn't be.
import { useCallback, useState } from "react";
import { Alert } from "react-native";
import type { ChatFile } from "../../desktop";
import { useSession } from "../../hubContext";
import { openFile } from "../../shareFile";
import { haptics } from "../../ui/haptics";

export const useOpenFile = (chatKey: string): { readonly busy: boolean; readonly open: (file: Pick<ChatFile, "attachmentId" | "name">) => void } => {
  const session = useSession();
  const [busy, setBusy] = useState(false);
  const open = useCallback(
    (file: Pick<ChatFile, "attachmentId" | "name">) => {
      haptics.tap();
      setBusy(true);
      void session
        .attachment(chatKey, file.attachmentId)
        .then((got) => (got.ok ? openFile(got.output) : Alert.alert(`Couldn't open ${file.name}`, got.error.message)))
        .catch((e: unknown) => Alert.alert(`Couldn't open ${file.name}`, e instanceof Error ? e.message : String(e)))
        .finally(() => setBusy(false));
    },
    [session, chatKey],
  );
  return { busy, open };
};
