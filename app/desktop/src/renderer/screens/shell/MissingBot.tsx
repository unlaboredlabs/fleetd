// In a chat's place when an address without its workspace names a bot (botHub.ts): that it is still being looked for,
// once that takes a moment, and that none of your workspaces has it. Never another bot's chat.
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import type { HubView } from "../../src/data/hubs";
import { useHubs } from "../../src/data/react";
import { Button, EmptyState } from "../../ui";
import { follow, isUnread } from "./botHub";

/** Lists mostly load faster than this: nothing is said meanwhile. */
const QUIET_MS = 800;

/** The names of the workspaces still to answer, in words; "" when all have. */
const useUnread = (hubs: readonly HubView[]): string =>
  useSyncExternalStore(
    useCallback((onChange: () => void) => follow(hubs, onChange), [hubs]),
    () => new Intl.ListFormat("en", { type: "conjunction" }).format(hubs.filter(isUnread).map((h) => h.label)),
  );

/** `alone`: in a session's own window, which has no bots to go to. */
export function MissingBot({ looking, alone = false }: { looking: boolean; alone?: boolean }) {
  const unread = useUnread(useHubs());
  const [quiet, setQuiet] = useState(true);
  useEffect(() => {
    const t = setTimeout(() => setQuiet(false), QUIET_MS);
    return () => clearTimeout(t);
  }, []);
  if (looking && quiet) return <div aria-busy="true" />;
  const actions = alone ? undefined : <Button onClick={() => (window.location.hash = "#/")}>Go to your bots</Button>;
  if (!looking) {
    return (
      <div data-screen="chat.not-found" style={{ display: "contents" }}>
        <EmptyState title="This bot isn’t in any of your workspaces" actions={actions}>
          It may have been deleted, or the link is from a workspace you’re not in.
        </EmptyState>
      </div>
    );
  }
  return (
    <EmptyState title="Looking for this bot" actions={actions}>
      {`Waiting for ${unread} to answer.`}
    </EmptyState>
  );
}
