import { linkedRepo, pastedRepo, HOSTS } from "../../../shared/gitHost.ts";
// Keep the existing "github" source kind for remote repos. The repo name identifies the host.

export { shortRemote } from "../../../shared/gitHost.ts";

export const githubRepo = (text: string): string | null => pastedRepo(text) ?? null;

export type AddSource = { readonly kind: "path"; readonly path: string } | { readonly kind: "github"; readonly repo: string };

/** A path when it looks like one (`/`, `~`, `.`), else a remote repository, else neither. */
export const addSource = (text: string): AddSource | null => {
  const t = text.trim();
  if (t === "") return null;
  if (t.startsWith("/") || t.startsWith("~") || t.startsWith(".")) return { kind: "path", path: t };
  const repo = githubRepo(t);
  return repo === null ? null : { kind: "github", repo };
};

/** A folder's path typed where the team has no machine of its own to hold it. */
export const NO_FOLDERS = "Add a repo by owner/repo or its URL: a folder's path needs a machine of your own.";

/**
 * A URL fleetd can't clone, with what to do instead (`ours`: the team has no machine of its own to clone it on).
 * Null: it isn't a URL, or the host is supported.
 */
export const otherHost = (text: string, ours = false): string | null => {
  const t = text.trim();
  const prefix = ["https://", "http://", "ssh://", "git@"].find((p) => t.startsWith(p));
  if (prefix === undefined || pastedRepo(t) !== undefined) return null;
  const host = (t.slice(prefix.length).split(/[/:]/u)[0] ?? "").replace(/^git@/u, "").toLowerCase();
  if (host === HOSTS.github.key || host === `www.${HOSTS.github.key}`) return null;
  const clones = `fleetd clones from ${Object.values(HOSTS).map((h) => h.name).join(", ")}.`;
  if (ours) return clones;
  return `${clones} For a repo on ${host}, clone it yourself on a computer that runs agents, then type the folder's path here.`;
};

/** The repo address in dropped text or a link file (.webloc, .url, .desktop). */
export const linkUrl = (content: string): string | null => {
  for (const word of content.split(/[\s<>"'=]+/u)) {
    if (linkedRepo(word) !== undefined) return word;
  }
  return null;
};

/** `/home/me/src/x` and `/Users/me/src/x` read as `~/src/x`: home folders differ per machine, the rest tells repos apart. */
export const tilde = (path: string): string => {
  for (const base of ["/home/", "/Users/"]) {
    if (path.startsWith(base)) {
      const rest = path.slice(base.length);
      const slash = rest.indexOf("/");
      return slash < 0 ? "~" : `~/${rest.slice(slash + 1)}`;
    }
  }
  return path;
};

/** The last segment of a path or "owner/repo". */
export const baseName = (path: string): string => path.replace(/\/+$/u, "").split("/").pop() ?? path;

/** The machine id `fleetd init` derives from a host name (cli/setup/machine.rs machine_id_from_host). */
export const machineIdFromHost = (host: string): string => {
  const h = host.split("@").pop() ?? host;
  const label = (h.split(".")[0] ?? h).toLowerCase();
  let id = "";
  let replacing = false;
  for (const c of label) {
    if (/[a-z0-9-]/u.test(c)) {
      id += c;
      replacing = false;
    } else if (!replacing) {
      id += "-";
      replacing = true;
    }
  }
  return id.replace(/^-+|-+$/gu, "").slice(0, 32);
};

/** A copy without `keys`: optional fields are left out, never set to undefined (exactOptionalPropertyTypes). */
export const omit = <T extends object, K extends keyof T>(o: T, ...keys: ReadonlyArray<K>): Omit<T, K> =>
  Object.fromEntries(Object.entries(o).filter(([k]) => !(keys as ReadonlyArray<PropertyKey>).includes(k))) as Omit<T, K>;
