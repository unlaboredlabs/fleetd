// An artifact link's target, as the hub's artifact_read, the desktop chat and the phone read it: `artifact:<name>`, one
// version as `artifact:<name>@<version>`, and another bot's of the same workspace as `artifact:<bot>/<name>[@<version>]`,
// where <bot> is the bot's id or its title as lowercase hyphen-words (`unlabored-labs`, botSlug).

/** A bot's name in a link: its title, lowercased, each run of anything but letters and digits one hyphen, at most 40. */
export function botSlug(title: string): string {
  let out = "";
  for (const c of title.trim().toLowerCase()) {
    if (/^[a-z0-9]$/.test(c)) out += c;
    else if (out !== "" && !out.endsWith("-")) out += "-";
    if (out.length >= 40) break;
  }
  return out.replace(/-+$/, "");
}

/** The link's target in a pattern, without `artifact:`: its bot (group 1), name (2) and version (3). */
export const ARTIFACT_TARGET = String.raw`(?:([A-Za-z0-9][A-Za-z0-9_.-]{0,63})\/)?([a-z0-9]+(?:-[a-z0-9]+)*)(?:@([1-9]\d{0,8}))?`;

/**
 * A bare reference in a message's words (`artifact:<name>`, not inside a link, a URL or a word), which the chat links as
 * a titled one: its bot (group 1), name (2) and version (3).
 */
export const BARE_ARTIFACT = String.raw`(?<![\w/:.(<\[-])artifact:` + ARTIFACT_TARGET + String.raw`(?![\w/@-])`;

export type ArtifactTarget = { bot?: string; name: string; version?: number };

const WHOLE = new RegExp(`^artifact:${ARTIFACT_TARGET}$`, "u");

/** `artifact:[<bot>/]<name>[@<version>]`'s parts; undefined for any other link. */
export function artifactTarget(url: string): ArtifactTarget | undefined {
  const m = WHOLE.exec(url);
  if (m === null) return undefined;
  return { ...(m[1] !== undefined ? { bot: m[1] } : {}), name: m[2] ?? "", ...(m[3] !== undefined ? { version: Number(m[3]) } : {}) };
}

/** The one bot `bot` names among `bots`: by its id, else by its title's link name; undefined for none or two. */
export function botNamed<B extends { projectId: string; title: string }>(bot: string, bots: readonly B[]): B | undefined {
  const byId = bots.filter((b) => b.projectId === bot);
  const found = byId.length > 0 ? byId : bots.filter((b) => botSlug(b.title) === bot.toLowerCase());
  return found.length === 1 ? found[0] : undefined;
}
