// The web app's bundle (`pnpm build:web`): the desktop's renderer with the browser's shell (src/web) in place of the
// preload, as plain files for fleetd cloud to serve at its one address: out/web/index.html and out/web/assets/. Nothing
// of Electron's; nothing loaded from anywhere but the page's own origin. The desktop's own build is electron.vite.config.ts.
import { resolve } from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { firstLoadChunks } from "./scripts/firstLoadChunks.ts";
import { pdfjsDecoders } from "./scripts/pdfjsDecoders.ts";
import { preloadChunks } from "./scripts/preloadChunks.ts";

/**
 * What the first chat draws beyond the entry, a chunk loaded by import(): the app (once the session is read). And what
 * the gate draws (sign-in, invitations, no team), with the Medium and SemiBold faces its title and box wait on
 * (main.tsx's addLaterFonts("block")). index.html names each in a <template> that the page's first script (src/web/
 * first.ts) adds once it knows who is signed in (scripts/preloadChunks.ts), so the browser fetches the case's files in
 * one wave alongside the entry, and a phone showing Sign in doesn't download the app. The text's font (its Latin half)
 * comes for both. The side panel's code is asked for once the chat has shown (shell/panel.tsx), into a slot already at
 * its width; the markdown parser (the messages show their plain words until it comes: ui/markdown), Settings, Shiki and
 * the rest load then too (ui/lib/idle.ts).
 */
const SIGNED_IN = { entries: ["src/renderer/src/main.tsx"] };
const SIGNED_OUT = { entries: ["src/web/Gate.tsx"], fonts: /Geist-(Medium|SemiBold)-basic-/u };
/** The page's first script: an input of its own, with no imports. */
const BOOT = "src/web/first.ts";
/**
 * Primitives only later screens draw. ui/index.ts names every primitive, and a module with styles of its own counts as
 * having side effects, so each would come with the first load whether drawn or not; these come with what draws them.
 */
const LATER_PRIMITIVES = /[\\/]src[\\/]renderer[\\/]ui[\\/]primitives[\\/](Select|Tabs|Choice)\.tsx$/u;
const first = firstLoadChunks({ entry: "src/web/main.tsx", app: "src/renderer/src/main.tsx" });

export default defineConfig({
  root: resolve(import.meta.dirname, "src/web"),
  // From the origin's root: the cloud answers index.html on any path, so a relative asset path would break on a deep one.
  base: "/",
  plugins: [react(), first.plugin, pdfjsDecoders(), preloadChunks({ entries: [], fonts: /Geist-Regular-basic-/u, bySession: { boot: BOOT, signedIn: SIGNED_IN, signedOut: SIGNED_OUT } }),],
  build: {
    outDir: resolve(import.meta.dirname, "out/web"),
    emptyOutDir: true,
    minify: true,
    // Firefox, Safari and Chrome of the last two years: top-level await and the rest the renderer is written in.
    target: ["chrome120", "firefox121", "safari17"],
    // libsodium's WebAssembly is inlined in its own chunk, loaded on the first secret only.
    chunkSizeWarningLimit: 4096,
    // Every browser of `target` follows <link rel="modulepreload"> itself.
    modulePreload: { polyfill: false },
    // The app and the first chat's icons as a file each (scripts/firstLoadChunks.ts).
    rolldownOptions: {
      input: { index: resolve(import.meta.dirname, "src/web/index.html"), first: resolve(import.meta.dirname, BOOT) },
      treeshake: { moduleSideEffects: (id: string) => (LATER_PRIMITIVES.test(id) ? false : undefined) },
      output: { codeSplitting: { groups: first.groups } },
    },
  },
});
