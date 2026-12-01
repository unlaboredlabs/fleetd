// A chat's Artifacts (W367, D292), kept pure: a format's word, a row's and a file's hover, an artifact's line, a version's, the version a route
// opens, and the chat text's artifact links (`[Title](artifact:<name>)`, `artifact:<name>@<version>`, another bot's
// `artifact:<bot>/<name>`) as routes to the panel's tab.
import type { ArtifactFormat, ArtifactVersion, ChatFile } from "../../../shared/contracts";
import { ARTIFACT_TARGET, BARE_ARTIFACT } from "../../../shared/artifactTarget";
import { kindOf } from "../../../shared/files";
import { fmtBytes } from "../chat/attachments";
import { when } from "../live/when";

/** "Markdown", "HTML"; a format a newer hub adds, as it names it. */
export const formatWord = (f: ArtifactFormat): string => (f === "md" ? "Markdown" : f === "html" ? "HTML" : String(f).toUpperCase());

/** A row's line under its title: who published it, when, and which version, once there is more than one. */
export const metaLine = (v: ArtifactVersion, now: number): string =>
  [v.by, when(v.at, now), ...(v.version > 1 ? [`version ${String(v.version)}`] : [])].join(" · ");

/** A row's hover: its format, who published it, and which version, once there is more than one. */
export const rowDetail = (v: ArtifactVersion): string => [formatWord(v.format), v.by, ...(v.version > 1 ? [`version ${String(v.version)}`] : [])].join(" · ");

/** A file's hover: its kind and size. */
export const fileDetail = (f: ChatFile): string => [kindOf(f.mime), fmtBytes(f.bytes)].join(" · ");

/** A version in its picker: "Version 2 · Lead · 3h ago", the newest one so marked. */
export const versionLabel = (v: ArtifactVersion, newest: number, now: number): string =>
  `Version ${String(v.version)}${v.version === newest ? " (newest)" : ""} · ${v.by} · ${when(v.at, now)}`;

// Code (fences, spans) is left alone; a link whose target is an artifact becomes its route, and so does a bare
// reference (`artifact:<name>` in the words, not inside a link, a URL or a word), which keeps its words as code.
const CODE = /```[\s\S]*?(?:```|$)|`[^`\n]*`/.source;
const TITLED = `\\[([^\\]\\n]+)\\]\\(artifact:${ARTIFACT_TARGET}\\)`;
const LINKS = new RegExp(`${CODE}|${TITLED}|(${BARE_ARTIFACT})`, "gu");

/**
 * Markdown with its artifact links pointing at `href` (the artifact in the panel; another bot's, `artifact:<bot>/<name>`,
 * with its `bot`); code and other links stay, and so does a link `href` has no route for (undefined), read as its words.
 */
export const artifactLinks = (md: string, href: (name: string, version: number | undefined, bot?: string) => string | undefined): string =>
  md.includes("artifact:")
    ? md.replace(LINKS, (whole, ...m: Array<string | undefined>) => {
        const [title, tBot, tName, tVersion, bare, bBot, bName, bVersion] = m;
        // A bare one keeps its words in the code voice, as a machine token: its card under the words gives its title.
        const [words, bot, name, version] = bare !== undefined ? [`\`${bare}\``, bBot, bName, bVersion] : [title, tBot, tName, tVersion];
        if (words === undefined || name === undefined) return whole;
        const to = href(name, version === undefined ? undefined : Number(version), ...(bot === undefined ? [] : [bot]));
        return to === undefined ? whole : `[${words}](${to})`;
      })
    : md;

/** A report a message links, as the link names it: its words (a titled link's title), bot, name and version. */
export type LinkedArtifact = { readonly words: string; readonly bot?: string; readonly name: string; readonly version?: number };

/** The reports a message links, titled or bare, outside its code: each once, in the order first linked. */
export function linkedArtifacts(md: string): readonly LinkedArtifact[] {
  if (!md.includes("artifact:")) return [];
  const out: LinkedArtifact[] = [];
  const seen = new Set<string>();
  for (const m of md.matchAll(LINKS)) {
    const bare = m[5] !== undefined;
    const [words, bot, name, version] = bare ? [m[5], m[6], m[7], m[8]] : [m[1], m[2], m[3], m[4]];
    if (words === undefined || name === undefined) continue;
    const key = `${bot ?? ""}/${name}@${version ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ words, name, ...(bot === undefined ? {} : { bot }), ...(version === undefined ? {} : { version: Number(version) }) });
  }
  return out;
}
