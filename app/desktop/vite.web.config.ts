// The web app's bundle (`pnpm build:web`): the desktop's renderer with the browser's shell (src/web) in place of the
// preload, as plain files for fleetd cloud to serve at its one address: out/web/index.html and out/web/assets/. Nothing
// of Electron's; nothing loaded from anywhere but the page's own origin. The desktop's own build is electron.vite.config.ts.
import { resolve } from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";
import { firstLoadChunks } from "./scripts/firstLoadChunks.ts";
import { pdfjsDecoders } from "./scripts/pdfjsDecoders.ts";
import { preloadChunks } from "./scripts/preloadChunks.ts";
import { cornerShape } from "./scripts/cornerShape.ts";
import { touchHover } from "./scripts/touchHover.ts";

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
const SIGNED_IN = { entries: ["src/web/start.ts", "src/renderer/src/main.tsx"] };
const SIGNED_OUT = { entries: ["src/web/Gate.tsx"], fonts: /Geist-(Medium|SemiBold)-basic-/u };
/** The page's first script: an input of its own, with no imports. */
const BOOT = "src/web/first.ts";
/**
 * Design-system modules whose only side effect is importing their own CSS module (not tokens.css / base.css in
 * UiProvider.tsx): ui/index.ts re-exports every primitive, so marking them side-effect-free lets Rolldown drop unused
 * primitives (and their Radix overlays, icons and CSS) from both the sign-in gate and the first chat.
 */
const PURE_UI_MODULE = /[\\/]src[\\/]renderer[\\/]ui[\\/](?!UiProvider\.tsx$).+\.tsx?$/u;
/**
 * The build's stamp in index.html, `<meta name="fleetd-build" content="<at>.<commit>">`, from FLEETD_WEB_BUILD (the
 * commit's time in seconds since the epoch, a dot, the commit): what an open page compares with the one the cloud
 * serves, to switch only to a newer one (src/web/build.ts). Set by the web bundle's workflow (web-bundle.yml) and by
 * fleetd cloud's build of its pin; a build without it (a local one) carries none.
 */
const buildStamp = (stamp: string | undefined): Plugin => ({
  name: "fleetd-build-stamp",
  transformIndexHtml: () => {
    if (stamp === undefined || stamp === "") return [];
    if (!/^\d{1,12}\.[0-9a-f]{40}$/u.test(stamp)) throw new Error(`FLEETD_WEB_BUILD is "${stamp}", not <seconds>.<40-hex commit>`);
    return [{ tag: "meta", attrs: { name: "fleetd-build", content: stamp }, injectTo: "head-prepend" }];
  },
});
const first = firstLoadChunks({ entry: "src/web/main.tsx", shell: "src/web/start.ts", app: "src/renderer/src/main.tsx" });

export default defineConfig({
  root: resolve(import.meta.dirname, "src/web"),
  // From the origin's root: the cloud answers index.html on any path, so a relative asset path would break on a deep one.
  base: "/",
  css: { postcss: { plugins: [cornerShape(), touchHover()] } },
  // Desktop sign-in and update indicators have no work on the web, nor have the desktop's own windows. Keep their
  // imports out of the sidebar and the app.
  resolve: { alias: { "./sidebarPlatform": resolve(import.meta.dirname, "src/web/sidebarPlatform.tsx"), "./ownWindow": resolve(import.meta.dirname, "src/web/ownWindow.ts") } },
  plugins: [react(), buildStamp(process.env["FLEETD_WEB_BUILD"]), first.plugin, pdfjsDecoders(), preloadChunks({ entries: [], fonts: /Geist-Regular-basic-/u, bySession: { boot: BOOT, signedIn: SIGNED_IN, signedOut: SIGNED_OUT } }),],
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
      treeshake: { moduleSideEffects: (id: string) => (PURE_UI_MODULE.test(id) ? false : undefined) },
      output: { codeSplitting: { groups: first.groups } },
    },
  },
});
