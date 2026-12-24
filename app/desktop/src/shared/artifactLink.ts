// What an HTML artifact's frame tells the app's page. The message a link click inside an HTML artifact's frame posts to the app's page (main/artifactFrames.ts puts the
// script that sends it; renderer/screens/artifacts/HtmlFrame.tsx opens the link): `{ [ARTIFACT_LINK]: href }`.
// And `{ [ARTIFACT_ENTERED]: true }` once the person entered something in it (a form filled in), which no reload keeps.
export const ARTIFACT_LINK = "fleetdArtifactLink";

/** The link a frame's message names when it carries the page's `key`, or undefined for any other message. */
export const linkOf = (data: unknown, key: string): string | undefined => {
  if (typeof data !== "object" || data === null) return undefined;
  const { [ARTIFACT_LINK]: href, key: carried } = data as Record<string, unknown>;
  return typeof href === "string" && carried === key ? href : undefined;
};

export const ARTIFACT_ENTERED = "fleetdArtifactEntered";

/** Whether a frame's message, with the page's `key`, says the person entered something in it. */
export const enteredIn = (data: unknown, key: string): boolean =>
  typeof data === "object" && data !== null && (data as Record<string, unknown>)[ARTIFACT_ENTERED] === true && (data as Record<string, unknown>)["key"] === key;
