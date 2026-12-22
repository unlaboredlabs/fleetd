// A build plugin for the renderer's index.html: the chunks the first screen draws, named up front. Each is loaded by
// import(), so without a hint the page finds them one at a time (entry → app → panel → panes), a round trip each on
// the web and a turn of the event loop each on the desktop. Named here, each chunk and its static imports come as a
// modulepreload (fetched and parsed with the entry, run only when imported) and their styles as a preload (the
// stylesheet the import adds then comes from the cache). With `fonts`, those fonts too (after the chunks), which the
// page's text waits for (font-display: block). `later` chunks come the same way at low priority, so on a connection
// with few requests at a time (HTTP/1.1) they wait behind what the first paint needs. With `bySession` (the web), what
// only a signed-in page draws first (the app) and what only a signed-out one does (the gate) each wait in a <template>,
// inert, for the page's first script (`boot`, src/web/first.ts) to add once it knows who is signed in. The web's check
// (scripts/web-check.ts) holds what each names to a budget.
import type { HtmlTagDescriptor, Plugin, Rollup } from "vite";

export interface PreloadChunks {
  /** Source files, from app/desktop, each the entry of a chunk of its own (a dynamic import's target). */
  readonly entries: readonly string[];
  /** The same, for what the screen draws after its first paint (a side panel): preloaded at low priority. */
  readonly later?: readonly string[];
  /** Preload the build's fonts whose file names match too. */
  readonly fonts?: RegExp;
  /** The web's page: the first load of each case, beyond what every page loads, and the script that picks one. */
  readonly bySession?: {
    /** Source file of an entry of its own (an input of the build), with no imports: the page's first script. */
    readonly boot: string;
    readonly signedIn: SessionSet;
    readonly signedOut: SessionSet;
  };
}

export interface SessionSet {
  readonly entries: readonly string[];
  readonly fonts?: RegExp;
}

// A static import can fold one of these into main.js and hide it from web-check's filename checks.
// Check the modules in the web's actual first chunks, including the ones shared with sign-in.
const AFTER_CHAT = [
  "chat/EventBody", "chat/Remembered", "chat/KeptWorktrees", "chat/SetupChanged", "chat/SkillSaved",
  "chat/RecentSteps", "chat/turnSteps",
  "live/AgentRows", "live/parts", "live/Steer", "live/steerModel",
  "shell/HubStatus", "shell/WorkspacePicker", "updates/hooks", "updates/model", "updates/flow", "start/model",
];

/** The ids of the <template>s, as src/web/first.ts finds them. */
export const SESSION_TEMPLATES = { signedIn: "fleetd-signed-in", signedOut: "fleetd-signed-out" } as const;

export const preloadChunks = ({ entries, later = [], fonts, bySession }: PreloadChunks): Plugin => {
  let base = "/";
  return {
    name: "fleetd-preload-chunks",
    apply: "build",
    configResolved(config) {
      base = config.base;
    },
    transformIndexHtml: {
      order: "post",
      handler(html, { bundle, path }) {
        // The app's own page only, not another input of the same build (the desktop's recorder page).
        if (bundle === undefined || path !== "/index.html") return html;
        const chunks = Object.values(bundle).filter((o): o is Rollup.OutputChunk => o.type === "chunk");
        // What the page already names (its entry and the entry's own imports) stays as Vite wrote it.
        const seen = new Set<string>([...Object.keys(bundle)].filter((f) => html.includes(`/${f}"`)));
        const find = (source: string) => {
          // By its path's end: electron-vite bundles its config elsewhere, so this file's own folder is no anchor.
          const chunk = chunks.find((c) => c.facadeModuleId?.endsWith(`/app/desktop/${source}`) === true);
          if (chunk === undefined)
            throw new Error(`fleetd-preload-chunks: ${source} is no chunk of its own (renamed, or no longer imported by import()?)`);
          return chunk;
        };
        /** Each source's chunk and its static imports, and their styles, that nothing before has named. */
        const closure = (sources: readonly string[], seen: Set<string>) => {
          const files: string[] = [];
          const css: string[] = [];
          const add = (chunk: Rollup.OutputChunk): void => {
            if (seen.has(chunk.fileName)) return;
            seen.add(chunk.fileName);
            files.push(chunk.fileName);
            for (const c of chunk.viteMetadata?.importedCss ?? []) {
              if (seen.has(c)) continue;
              seen.add(c);
              css.push(c);
            }
            for (const name of chunk.imports) {
              const next = bundle[name];
              if (next?.type === "chunk") add(next);
            }
          };
          for (const source of sources) add(find(source));
          return { files, css };
        };
        const link = (attrs: Record<string, string | boolean>): HtmlTagDescriptor => ({
          tag: "link",
          attrs,
          injectTo: "head",
        });
        const tags = (set: { files: string[]; css: string[] }, low: boolean, stylesheet = false) => {
          const priority = low ? { fetchpriority: "low" } : {};
          return [
            ...set.files.map((f) =>
              link({ rel: "modulepreload", ...priority, crossorigin: true, href: `${base}${f}` }),
            ),
            ...set.css.map((f) =>
              stylesheet
                ? link({ rel: "stylesheet", crossorigin: true, href: `${base}${f}` })
                : link({ rel: "preload", as: "style", ...priority, crossorigin: true, href: `${base}${f}` }),
            ),
          ];
        };
        const fontsOf = (match: RegExp | undefined) =>
          match === undefined ? [] : Object.keys(bundle).filter((f) => f.endsWith(".woff2") && match.test(f));
        const fontTags = (match: RegExp | undefined) =>
          fontsOf(match).map((f) =>
            link({ rel: "preload", as: "font", type: "font/woff2", crossorigin: true, href: `${base}${f}` }),
          );
        const first = closure(entries, seen);
        const after = closure(later, seen);
        // The fonts after the first chunks: the text waits on both, but the app's script on nothing else, and its start
        // (the hub's socket) is what the rest waits on.
        const always = [...tags(first, false), ...fontTags(fonts), ...tags(after, true)];
        if (bySession === undefined) return always;
        const inSet = closure(bySession.signedIn.entries, new Set(seen));
        const outSet = closure(bySession.signedOut.entries, new Set(seen));
        const initial = new Set([...seen, ...inSet.files, ...outSet.files]);
        for (const chunk of chunks) {
          if (!initial.has(chunk.fileName)) continue;
          for (const id of chunk.moduleIds) {
            const screen = id.replaceAll("\\", "/").split("/src/renderer/screens/")[1]?.replace(/\.tsx?$/u, "");
            if (screen !== undefined && AFTER_CHAT.includes(screen))
              throw new Error(`The web's first load includes ${screen} in ${chunk.fileName}. Keep it behind its later import.`);
          }
        }
        // Files both signed-in and signed-out always need (React, runtime, shared UI CSS) load immediately alongside
        // HTML and /web/session rather than waiting a round trip on the session check.
        const outFiles = new Set(outSet.files);
        const outCss = new Set(outSet.css);
        const shared = {
          files: inSet.files.filter((f) => outFiles.has(f)),
          css: inSet.css.filter((f) => outCss.has(f)),
        };
        const sharedFiles = new Set(shared.files);
        const sharedCss = new Set(shared.css);
        const only = (set: { files: string[]; css: string[] }) => ({
          files: set.files.filter((f) => !sharedFiles.has(f)),
          css: set.css.filter((f) => !sharedCss.has(f)),
        });
        // Session-specific CSS uses <link rel="stylesheet"> inside the inert <template>: untouched until first.ts
        // activates the matching template, then fetched and applied immediately without a sequential __vitePreload hop.
        const template = (id: string, set: { files: string[]; css: string[] }, setFonts: RegExp | undefined): HtmlTagDescriptor => ({
          tag: "template",
          attrs: { id },
          children: [...tags(only(set), false, true), ...fontTags(setFonts)],
          injectTo: "head",
        });
        const boot = find(bySession.boot);
        if (boot.imports.length > 0 || boot.dynamicImports.length > 0)
          throw new Error(`fleetd-preload-chunks: ${bySession.boot} imports ${[...boot.imports, ...boot.dynamicImports].join(", ")}: it runs alone, first`);
        return [
          // Preload the tiny boot script at high priority at the top of <head> so it arrives ahead of larger chunks and
          // immediately injects the session's <template> and opens the early WebSocket.
          { tag: "link", attrs: { rel: "modulepreload", fetchpriority: "high", crossorigin: true, href: `${base}${boot.fileName}` }, injectTo: "head-prepend" },
          ...tags(shared, false, true),
          ...always,
          template(SESSION_TEMPLATES.signedIn, inSet, bySession.signedIn.fonts),
          template(SESSION_TEMPLATES.signedOut, outSet, bySession.signedOut.fonts),
          // After the templates it adds; async, it runs as soon as it comes, not after the entry's imports.
          { tag: "script", attrs: { type: "module", async: true, crossorigin: true, src: `${base}${boot.fileName}` }, injectTo: "head" },
        ];
      },
    },
  };
};
