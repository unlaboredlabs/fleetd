// What of the folders beside the working one (`ALSO` in ./files.ts) goes along. The place that has them goes by this, and
// so does whoever brings a bot's home there from elsewhere.
import { HOME, TMP } from "./files.ts";

export type Most = { bytes: number; things: number };
/** A folder of which only some is passed on. */
export type Part = {
  path: string;
  /** Its bit in `meta.also`. */
  bit: number;
  /** What of it is never passed on. */
  not: RegExp;
  /** The one thing that `path` in it is of, which goes as a whole or not at all. */
  thing(path: string): string;
  /** Things that take less than this on a disk go before all others. */
  small: number;
  /** What goes at most of all those things that have this same limit. */
  most(thing: string): Most;
};
/** It goes along with every command, and every byte of it is kept in the record. */
export const PART_MOST: Most = { bytes: 128 << 20, things: 10_000 };
/** The bot's other repositories, which it works in as in its own: a whole clone of each, with what is built there. */
export const CHECKOUTS_MOST: Most = { bytes: 4 * 2 ** 30, things: 200_000 };

const below = (folder: string, ...names: string[]): RegExp => new RegExp(`^${folder}/(${names.join("|")})`);
export const PARTS: Part[] = [
  {
    path: TMP,
    bit: 1,
    // fleetd's own, what programs fetch again by themselves, and the profiles and logs of those that run.
    not: below(TMP, "\\.fleetd-", "\\.X", "\\.org\\.chromium", "org\\.chromium", "cc-", "bunx-", "node-compile-cache$", "v8-compile-cache-", "agent-browser-", "playwright", "puppeteer", "claude-[^/]*-cwd$", "claude-[^/]*/[^/]*/[^/]*/tasks$"),
    thing: (path) => path.split("/", 3).join("/"),
    small: 0,
    most: () => PART_MOST,
  },
  {
    path: HOME,
    bit: 2,
    not: below(
      HOME,
      // fleetd's own and the coding programs': their sign-ins, settings and conversations are put there anew, each time.
      "\\.fleetd",
      "(src|bots)/\\.fleetd-",
      "\\.claude",
      "\\.codex$",
      "\\.gemini$",
      "\\.antigravity",
      "\\.grok$",
      "\\.opencode$",
      "\\.config/(opencode|claude|anthropic)$",
      "\\.local/(share|state)/(opencode|claude)$",
      "\\.local/bin/(opencode|claude|codex|agy|grok)$",
      // Taken from a computer each time it sleeps, too.
      "\\.git-credentials$",
      "\\.config/gh/hosts\\.yml$",
      // Git's lock on its settings, there for the moment it writes them.
      "\\.gitconfig\\.lock$",
      // What programs fetch again by themselves.
      "\\.cache$",
      "\\.npm$",
      "\\.yarn$",
      "\\.pnpm-store$",
      "\\.local/share/pnpm/store$",
      "\\.bun/install/cache$",
      "\\.cargo/(registry|git)$",
      "\\.gradle/caches$",
      "\\.m2/repository$",
      "go/pkg$",
      // The profiles and sockets of what runs with a screen.
      "\\.config/(google-chrome|chromium)",
      "\\.mozilla$",
      "\\.agent-browser$",
      "\\.local/share/Trash$",
      "\\.X",
      "\\.ICEauthority$",
      "\\.dbus$",
    ),
    // Programs keep theirs a step or two down. A checkout beside the bot's is one down too, and `tmp` was its temporary folder.
    thing(path) {
      const names = path.slice(HOME.length + 1).split("/");
      const deep = names[0] === ".local" ? 3 : names[0]!.startsWith(".") || ["src", "bots", "tmp"].includes(names[0]!) ? 2 : 1;
      return `${HOME}/${names.slice(0, deep).join("/")}`;
    },
    // Sign-ins and settings.
    small: 1 << 20,
    most: (thing) => (thing.startsWith(`${HOME}/src/`) ? CHECKOUTS_MOST : PART_MOST),
  },
];
