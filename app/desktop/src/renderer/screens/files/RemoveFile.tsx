// Remove, on a file sent in the chat (its row in the Artifacts tab, its own view): asks first, then attachment_remove
// takes it out of the bot with its earlier versions. artifacts.changed drops it from every open app.
import { Trash2 } from "lucide-react";
import { useState } from "react";
import type { ChatFile, ProjectRef } from "../../../shared/contracts";
import { useData } from "../../src/data/react";
import { Button, Dialog, Text } from "../../ui";
import { errorText, useHubCall, useRefetch } from "../settings/hub";

/** Whether the hub keeps a file's versions and lets a person remove one. */
export const useFileVersions = (): boolean => useData((st) => st.features.includes("file_versions"));

export function RemoveFile(props: { project: ProjectRef; file: Pick<ChatFile, "attachmentId" | "name" | "versions">; onRemoved?: () => void }) {
  const { project, file, onRemoved } = props;
  const call = useHubCall();
  const refetch = useRefetch();
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const remove = () => {
    setBusy(true);
    setError(undefined);
    call("attachment_remove", { projectRef: project, attachmentId: file.attachmentId }).then(
      () => {
        setBusy(false);
        setAsking(false);
        refetch(["artifacts_list"]);
        onRemoved?.();
      },
      (e: unknown) => {
        setBusy(false);
        setError(errorText(e));
      },
    );
  };
  const ask = () => {
    setError(undefined);
    setAsking(true);
  };
  return (
    <>
      <Button variant="quiet" size="sm" iconOnly icon={<Trash2 />} aria-label={`Remove ${file.name}`} title="Remove…" onClick={ask} />
      <Dialog
        open={asking}
        onOpenChange={setAsking}
        title={`Remove ${file.name}?`}
        description={`${(file.versions?.length ?? 1) > 1 ? "It goes with its earlier versions" : "It goes"}, for everyone in this bot, and can’t be brought back. A copy someone saved stays theirs.`}
        footer={
          <>
            <Button onClick={() => setAsking(false)}>Keep it</Button>
            <Button variant="danger" disabled={busy} onClick={remove}>
              {busy ? "Removing…" : "Remove"}
            </Button>
          </>
        }
      >
        {error === undefined ? null : (
          <div role="alert">
            <Text size="sm" tone="danger">
              {error}
            </Text>
          </div>
        )}
      </Dialog>
    </>
  );
}
