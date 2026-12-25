// Merge, for a pull request that waits only for the person looking at it (`queue.canMerge`): one press has the merge
// train merge it for them (`pr_merge`), with every check it makes. The button is the same on the PR's page and on its
// card in the chat. Pressed, it says so until the workspace's own word replaces it; a refusal says why.
import { useCallback, useState } from "react";
import type { PrRow } from "../../../shared/contracts";
import { Button, toast } from "../../ui";
import { errorText, useHubCall, useLive, useRefetch } from "../settings/hub";

export function MergeButton({ pr }: { pr: Pick<PrRow, "repo" | "number" | "state" | "queue"> }) {
  const { repo, number } = pr;
  const live = useLive();
  const hubCall = useHubCall();
  const refetch = useRefetch();
  const [pressed, setPressed] = useState(false);
  const merge = useCallback(() => {
    setPressed(true);
    // Read again either way: a refusal means it changed since this was drawn.
    const reread = () => refetch(["pr_get", "pr_list"]);
    hubCall("pr_merge", { repo, number }).then(reread, (e: unknown) => {
      setPressed(false);
      reread();
      toast({ title: `Couldn’t merge #${String(number)}`, description: errorText(e), tone: "danger" });
    });
  }, [hubCall, refetch, repo, number]);
  if (pr.state !== "open" || pr.queue?.canMerge !== true) return null;
  return (
    <Button variant="primary" data-merge="" disabled={!live || pressed} aria-busy={pressed || undefined} onClick={merge}>
      {pressed ? "Merging…" : "Merge"}
    </Button>
  );
}
