// GitHub's trip back to a screen that doesn't show how it ended, a bot's chat say. Loaded only for a trip that came back.
import { toast } from "../../ui/primitives/Toast";
import { GITHUB_TABS, readReturn } from "../start/kept";
import { REQUESTED } from "./words";

/** Says how a trip ended short. One that worked shows on its screen by itself; Get started and Settings show their own. */
export const tellGithubReturn = (): void => {
  const back = readReturn();
  if (back === null || back.to.id === "start" || (back.to.id === "settings" && GITHUB_TABS.has(back.to.tab))) return;
  const why = back.said.at === "failed" ? back.said.why : back.said.at === "requested" ? REQUESTED : null;
  if (why !== null) toast({ title: "GitHub isn’t connected yet", description: why, key: "github" });
};
