// Merge, for a change that waits only for the person looking at it (`can` includes "merge", or `queue.canMerge` on
// older servers): one press has the merge train merge it for them (`pr_merge`), with every check it makes. The button
// is the same on the change's page and on its card in the chat.
import { useCallback, useState } from "react";
import type { PrRow } from "../../../shared/contracts";
import { changeLabel } from "../../../shared/gitHost";
import { Button, toast } from "../../ui";
import { errorText, useHubCall, useLive, useRefetch } from "../settings/hub";

export function MergeButton({ pr, canMerge }: { pr: Pick<PrRow, "repo" | "number" | "state" | "queue">; canMerge?: boolean | undefined }) {
  const { repo, number } = pr;
  const live = useLive();
  const hubCall = useHubCall();
  const refetch = useRefetch();
  const [pressed, setPressed] = useState(false);
  const label = changeLabel(number);
  const merge = useCallback(() => {
    setPressed(true);
    // Read again either way: a refusal means it changed since this was drawn.
    const reread = () => refetch(["pr_get", "pr_list"]);
    hubCall("pr_merge", { repo, number }).then(reread, (e: unknown) => {
      setPressed(false);
      reread();
      toast({ title: `Couldn’t merge ${label}`, description: errorText(e), tone: "danger" });
    });
  }, [hubCall, refetch, repo, number, label]);
  const allowed = canMerge !== undefined ? canMerge : pr.state === "open" && pr.queue?.canMerge === true;
  if (!allowed) return null;
  return (
    <Button variant="primary" data-merge="" disabled={!live || pressed} aria-busy={pressed || undefined} onClick={merge}>
      {pressed ? "Merging…" : "Merge"}
    </Button>
  );
}
