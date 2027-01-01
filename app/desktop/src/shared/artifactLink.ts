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

export const ARTIFACT_SAVE = "fleetdArtifactSave";
export const ARTIFACT_IMAGE = "fleetdArtifactImage";

/** The largest file a page may save. */
export const PAGE_FILE_MAX = 64_000_000;
export const PAGE_FILE_TOO_BIG = "It’s over 64 MB.";
export const PAGE_FILE_UNREADABLE = "The page made a file that can’t be read.";

/** The file a frame's message hands over with the page's `key`: the name the page gave it, and its bytes, as a Blob or a data: URL. */
export const saveOf = (data: unknown, key: string, kind: typeof ARTIFACT_SAVE | typeof ARTIFACT_IMAGE = ARTIFACT_SAVE): { readonly name: string; readonly file: Blob | string } | undefined => {
  if (typeof data !== "object" || data === null) return undefined;
  const { [kind]: saved, key: carried } = data as Record<string, unknown>;
  if (carried !== key || typeof saved !== "object" || saved === null) return undefined;
  const { name, file } = saved as Record<string, unknown>;
  if (typeof name !== "string" || !(typeof file === "string" || file instanceof Blob)) return undefined;
  return { name, file };
};

/** A null picture means the frame couldn't draw the decoded image at its original size. */
export const imageOf = (data: unknown, key: string): ReturnType<typeof saveOf> | null => {
  if (typeof data !== "object" || data === null) return undefined;
  const { [ARTIFACT_IMAGE]: image, key: carried } = data as Record<string, unknown>;
  return carried === key && image === null ? null : saveOf(data, key, ARTIFACT_IMAGE);
};

/** What a data: URL holds, as a browser reads it; undefined for one it can't. */
export const dataUrl = (url: string): { readonly mime: string; readonly bytes: Uint8Array<ArrayBuffer> } | undefined => {
  const comma = url.indexOf(",");
  if (comma < 0 || !/^data:/iu.test(url)) return undefined;
  const head = url.slice(5, comma);
  const body = url.slice(comma + 1).replace(/#.*$/su, "").replace(/%([0-9a-f]{2})/giu, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  try {
    const binary = /;\s*base64\s*$/iu.test(head) ? atob(body) : body;
    return { mime: (head.split(";")[0] ?? "").trim() || "text/plain", bytes: Uint8Array.from(binary, (c) => c.charCodeAt(0)) };
  } catch {
    return undefined;
  }
};
