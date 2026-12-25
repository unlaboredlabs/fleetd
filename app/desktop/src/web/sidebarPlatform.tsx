// The browser's app updates on reload (shell.ts), and its cloud workspaces update themselves.
// The workspace menu still shows each hub's status when opened, including a recent restart.
import { Suspense } from "react";
import type { HubLines as HubLinesView } from "../renderer/screens/shell/HubStatus";
import type { MenuLine } from "../renderer/screens/shell/youMenu";
import { preloadable, preloadWhenIdle, retryChunk } from "../renderer/ui";

export const useAppLine = (): MenuLine | null => null;
export const useHubUpdate = (): string | null => null;
export const AppItem = () => null;
// The account's workspace picker runs before the app loads (shell.ts).
export const WorkspacePicker = () => null;

const Lines = preloadable(() =>
  import("../renderer/screens/shell/HubStatus").then((m) => m.HubLines, retryChunk<typeof HubLinesView>("HubStatus", "HubLines")),
);
preloadWhenIdle(Lines);

export function HubLines(props: { of?: string | undefined }) {
  return (
    <Suspense fallback={null}>
      <Lines {...props} />
    </Suspense>
  );
}
