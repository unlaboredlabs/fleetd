// What an HTML artifact's frame tells the app's page. The message a link click inside an HTML artifact's frame posts to the app's page (main/artifactFrames.ts puts the
// script that sends it; renderer/screens/artifacts/HtmlFrame.tsx opens the link): `{ [ARTIFACT_LINK]: href }`.
// And `{ [ARTIFACT_USED]: "read" | "entered" }` as the person uses it: the app's window sees none of a frame's input, and
// what they entered (a form filled in) no reload keeps.
export const ARTIFACT_LINK = "fleetdArtifactLink";

/** The link a frame's message names when it carries the page's `key`, or undefined for any other message. */
export const linkOf = (data: unknown, key: string): string | undefined => {
  if (typeof data !== "object" || data === null) return undefined;
  const { [ARTIFACT_LINK]: href, key: carried } = data as Record<string, unknown>;
  return typeof href === "string" && carried === key ? href : undefined;
};

export const ARTIFACT_USED = "fleetdArtifactUsed";

/** What a frame's message, with the page's `key`, says the person did in it: read it, or entered something. */
export const usedIn = (data: unknown, key: string): "read" | "entered" | undefined => {
  if (typeof data !== "object" || data === null) return undefined;
  const { [ARTIFACT_USED]: used, key: carried } = data as Record<string, unknown>;
  return carried === key && (used === "read" || used === "entered") ? used : undefined;
};
