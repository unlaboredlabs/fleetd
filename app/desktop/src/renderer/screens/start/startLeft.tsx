// How many of Get started's steps are left, for the You menu's Finish setting up and Settings' Setup guide row on a
// fleetd cloud team: Get started's whole model (start/state) comes as a chunk of its own, the desktop's at once, the
// web's once the chat has shown. Until it comes, and until the team's state is read, the count is null.
import type { ReactNode } from "react";
import { preloadable, preloadWhenIdle } from "../../ui";
import { onWeb } from "../../src/web";

export const StartLeft = preloadable(() =>
  import("./state").then(({ useStartLeft }) => function StartLeft({ children }: { children: (left: number | null) => ReactNode }) {
    return children(useStartLeft());
  }),
);
if (onWeb()) preloadWhenIdle(StartLeft);
else StartLeft.preload().catch(() => undefined);
