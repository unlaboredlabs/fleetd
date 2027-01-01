// A build plugin and the chunk groups it feeds, for the web's first load (vite.web.config.ts): what the first chat
// draws comes as a few files, not one per shared module.
//
// - `main`: the app (a chunk loaded by import(), named in index.html) with every module only it and what loads after
//   it import. Left to Rolldown, a module the app shares with a screen loaded later (Settings, a sheet) is a chunk of
//   its own, since Rolldown can't tell that screen loads only once the app has run: a dozen files of a few hundred
//   bytes each in the first load. A module that can load before the app (the entry's, or one a chunk the entry imports
//   by import() reaches: the gate, Shiki, the side panel) stays out of it, so the gate never runs the app's modules.
// - `icons`: the icons the first chat's modules import, in one file (each would be ~200 bytes of its own).
// - `icons-later`: every other icon, in one file too, with the first later screen that draws one: left to Rolldown, an
//   icon two later screens share was a file of its own, 17 requests of ~200 bytes once the chat had shown.
// - `overlays`: Radix's tooltip, dropdown menu and popover, whose closed triggers the first chat draws, with the
//   libraries they import, in one file. The overlays loaded on use (a dialog, a toast, a right-click menu) share them
//   with it: left to Rolldown, each set of chunks sharing some of them was a file of its own, six in the first load.
// - `page`: the page's modules that a chunk loaded later imports too (sessions, routes, clipboard, the overlays' styles),
//   in one file: left to Rolldown, each was a file of a few hundred bytes in both first loads. Only those whose every
//   import is in it too, or in a group above: the entry's chunk imports it, so it runs first, and one that imported
//   the entry's chunk back would find its bindings not yet set, a blank page (web-check opens it to be sure). Not all
//   the page's modules: through a package's index (radix-ui's) a group would take modules nothing uses.
import type { Plugin } from "vite";

/** Every icon of lucide-react's index, by each name it exports: `ChevronRight` → its module's path's end. */
const iconFiles = (index: string): Map<string, string> => {
  const files = new Map<string, string>();
  for (const m of index.matchAll(/export\s*\{([^}]*)\}\s*from\s*["']\.\/icons\/([\w-]+\.mjs)["']/gu))
    for (const name of (m[1] ?? "").split(",")) {
      const as = /as\s+(\w+)/u.exec(name)?.[1];
      if (as !== undefined) files.set(as, `/icons/${m[2] ?? ""}`);
    }
  return files;
};

/** The names a module's code imports from lucide-react, or null when it takes them all (a namespace or import()). */
const iconNames = (code: string): string[] | null => {
  if (/import\s*\*\s*as\s+\w+\s+from\s*["']lucide-react["']|import\(\s*["']lucide-react["']\s*\)/u.test(code)) return null;
  const names: string[] = [];
  for (const m of code.matchAll(/import\s*(?:type\s*)?\{([^}]*)\}\s*from\s*["']lucide-react["']/gu))
    for (const part of (m[1] ?? "").split(",")) {
      const name = part.trim();
      if (name === "" || name.startsWith("type ")) continue;
      names.push(name.split(/\s+as\s+/u)[0] ?? name);
    }
  return names;
};

/** Radix's overlays the first chat draws closed, whose triggers it renders, and the libraries Radix's overlays use. */
const DRAWN_CLOSED = /[\\/]node_modules[\\/]@radix-ui[\\/]react-(tooltip|dropdown-menu|popover)[\\/]dist[\\/]index\.mjs$/u;
const OVERLAYS = /[\\/]node_modules[\\/](@radix-ui|@floating-ui|react-remove-scroll|react-remove-scroll-bar|aria-hidden|use-sidecar|use-callback-ref|react-style-singleton|get-nonce|tslib)[\\/]/u;

export interface FirstLoadChunks {
  /** The page's entry, from app/desktop. */
  readonly entry: string;
  /** The signed-in web shell chunk, from app/desktop: loaded before `app` to define `window.fleetd`, never by the gate. */
  readonly shell?: string;
  /** The signed-in app chunk, from app/desktop: loaded by import() once signed in and `window.fleetd` is ready. */
  readonly app: string;
}

/**
 * What ui/index.ts re-exports and the first chat doesn't draw: code blocks with their highlighter (they come with the
 * markdown parser), and primitives that, as radix-ui's barrel, reach unused Radix packages (overlays handles used ones).
 */
const SKIP_IN_APP = /[\\/](?:src[\\/]renderer[\\/]ui[\\/](?:primitives[\\/](?:Select|Tabs|Choice|Segmented)\.tsx|markdown[\\/](?:Code\.tsx|highlighter\.ts))|node_modules[\\/]radix-ui[\\/].+)$/u;

export const firstLoadChunks = ({ entry, shell, app }: FirstLoadChunks) => {
  const inShared = new Set<string>();
  const inShell = new Set<string>();
  const inApp = new Set<string>();
  const overlays = new Set<string>();
  const pageGroup = new Set<string>();
  const firstIcons = new Set<string>();
  let allIcons = false;
  const icon = (id: string) => {
    const path = id.replace(/\\/gu, "/");
    return /lucide-react\/dist\/esm\/icons\//u.test(path) ? path.slice(path.lastIndexOf("/icons/")) : null;
  };
  /** lucide-react's own small helpers (createLucideIcon, defaultAttributes): kept with `icons`, never in `main`, without pulling React into `icons`. */
  const iconHelper = (id: string) => /[\\/]node_modules[\\/]lucide-react[\\/]/u.test(id) && icon(id) === null;
  const plugin: Plugin = {
    name: "fleetd-first-load-chunks",
    apply: "build",
    buildEnd(error) {
      if (error !== undefined) return;
      const ids = [...this.getModuleIds()];
      const at = (source: string) => {
        // By its path's end, as preloadChunks finds its entries.
        const id = ids.find((i) => i.endsWith(`/app/desktop/${source}`));
        if (id === undefined) throw new Error(`fleetd-first-load-chunks: ${source} isn't in the build`);
        return id;
      };
      const statics = (roots: Iterable<string>, skip?: (id: string) => boolean) => {
        const seen = new Set(roots);
        const queue = [...seen];
        for (let id = queue.pop(); id !== undefined; id = queue.pop())
          for (const next of this.getModuleInfo(id)?.importedIds ?? [])
            if (!seen.has(next) && skip?.(next) !== true) {
              seen.add(next);
              queue.push(next);
            }
        return seen;
      };
      const appId = at(app);
      const shellId = shell === undefined ? null : at(shell);
      const page = statics([at(entry)]);
      // What can load before the app: whatever the page's own modules import by import(), except the signed-in shell and app.
      const early = new Set<string>();
      for (const id of page)
        for (const next of this.getModuleInfo(id)?.dynamicallyImportedIds ?? [])
          if (next !== appId && next !== shellId) early.add(next);
      const before = statics(early);
      // Shell modules stay separate from `main`: `start.ts` must evaluate and define `window.fleetd` before `main` runs.
      const shellModules = shellId === null ? new Set<string>() : statics([shellId], (next) => SKIP_IN_APP.test(next));
      const appModules = statics([appId], (next) => SKIP_IN_APP.test(next));
      // Modules shared by both the sign-in gate (`before`) and signed-in boot (`shell`/`app`) — React, ThemeProvider,
      // Button, shared runtime helpers — go into one `react` chunk so neither path splits them into 4-5 tiny files.
      inShared.clear();
      for (const id of before)
        if (!early.has(id) && !page.has(id) && (shellModules.has(id) || appModules.has(id))) inShared.add(id);
      inShell.clear();
      for (const id of shellModules) if (id !== shellId && !page.has(id) && !before.has(id)) inShell.add(id);
      inApp.clear();
      // The app's own module stays the chunk the page imports: captured in a group, Rolldown names its exports in the
      // group's chunk and leaves the import() a chunk that exports them undefined (1.2.14).
      for (const id of appModules)
        if (id !== appId && !page.has(id) && !before.has(id) && !shellModules.has(id)) inApp.add(id);
      // From the packages themselves: through radix-ui's index every Radix package is reachable, used or not.
      overlays.clear();
      for (const id of statics(ids.filter((i) => DRAWN_CLOSED.test(i)))) if (OVERLAYS.test(id)) overlays.add(id);
      for (const id of overlays) inShared.delete(id);
      pageGroup.clear();
      const entryId = at(entry);
      for (const id of page)
        if (id !== entryId && (this.getModuleInfo(id)?.importers ?? []).some((by) => !page.has(by))) pageGroup.add(id);
      // Closed: only those whose every import is in it, or in a group of its own above (icons, overlays).
      const elsewhere = (id: string) => overlays.has(id) || icon(id) !== null;
      for (let dropped = true; dropped; ) {
        dropped = false;
        for (const id of pageGroup)
          if ((this.getModuleInfo(id)?.importedIds ?? []).some((next) => !pageGroup.has(next) && !elsewhere(next))) {
            pageGroup.delete(id);
            dropped = true;
          }
      }

      firstIcons.clear();
      allIcons = false;
      const index = ids.find((i) => /lucide-react[\\/]dist[\\/]esm[\\/]lucide-react\.mjs$/u.test(i));
      const files = iconFiles(index === undefined ? "" : (this.getModuleInfo(index)?.code ?? ""));
      for (const id of [...page, ...shellModules, ...inApp]) {
        if (id.includes("node_modules")) continue;
        const names = iconNames(this.getModuleInfo(id)?.code ?? "");
        if (names === null) allIcons = true;
        for (const name of names ?? []) {
          const file = files.get(name);
          if (file !== undefined) firstIcons.add(file);
        }
      }
    },
  };
  const groups = [
    {
      name: "icons",
      test: (id: string) => {
        if (iconHelper(id)) return true;
        const file = icon(id);
        return file !== null && (allIcons || firstIcons.has(file));
      },
      includeDependenciesRecursively: false,
    },
    { name: "icons-later", test: (id: string) => icon(id) !== null, includeDependenciesRecursively: false },
    { name: "overlays", test: (id: string) => overlays.has(id), includeDependenciesRecursively: false },
    // Only the modules found above: Rolldown's default would add their imports too, the page's own among them.
    { name: "react", test: (id: string) => inShared.has(id), includeDependenciesRecursively: false },
    { name: "shell", test: (id: string) => inShell.has(id), includeDependenciesRecursively: false },
    { name: "main", test: (id: string) => inApp.has(id), includeDependenciesRecursively: false },
    { name: "page", test: (id: string) => pageGroup.has(id), includeDependenciesRecursively: false },
  ];
  return { plugin, groups };
};
