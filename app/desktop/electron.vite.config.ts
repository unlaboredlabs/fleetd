import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig } from "electron-vite";
import type { Plugin } from "vite";
import { pdfjsDecoders } from "./scripts/pdfjsDecoders.ts";
import { preloadChunks } from "./scripts/preloadChunks.ts";
import { cornerShape } from "./scripts/cornerShape.ts";

const CSP_DEV =
  "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self' ws://localhost:*; object-src 'none'; base-uri 'none'; form-action 'none'";

// The dev server needs the React Refresh inline preamble and the HMR socket; the built app keeps index.html's CSP.
const devCsp = (): Plugin => ({
  name: "fleetd-dev-csp",
  apply: "serve",
  transformIndexHtml: (html) => html.replace(/(http-equiv="Content-Security-Policy"\s+content=")[^"]*"/u, `$1${CSP_DEV}"`),
});

// The licences of what each bundle carries (Vite's build.license), written beside it and shipped with the app in
// Resources/licenses (electron-builder.yml), since bundling strips the packages' own LICENSE files.
const license = { fileName: "licenses.md" };

// The digest of the shell's native inputs the release passes (src/main/build.ts SHELL_INPUTS), checked here so that
// anything but 64 hex is inlined as "unknown", exactly as when none is passed: main's contract then can't tell them apart.
const shellInputs = process.env["MAIN_VITE_FLEETD_SHELL_INPUTS"] ?? "";

// Who signs fleetd's releases, the list fleetd's other programs carry: the AppImage installs only an update the
// signed rollout lists (src/main/update-signed.ts).
const releaseCerts = readFileSync(resolve(import.meta.dirname, "../../fleetd/src/update/release-certs.pem"), "utf8");

export default defineConfig({
  // zod and ws are bundled: loading zod's ESM build file by file took ~25 ms of startup, and ws's CommonJS files ~6 ms more.
  main: {
    build: {
      license,
      externalizeDeps: { exclude: ["zod", "ws"] },
      rollupOptions: {
        input: {
          index: resolve(import.meta.dirname, "src/main/index.ts"),
          personalComputerChild: resolve(import.meta.dirname, "src/main/personalComputerChild.ts"),
        },
      },
    },
    define: {
      "import.meta.env.MAIN_VITE_FLEETD_SHELL_INPUTS": JSON.stringify(/^[0-9a-f]{64}$/u.test(shellInputs) ? shellInputs : "unknown"),
      "import.meta.env.MAIN_VITE_FLEETD_RELEASE_CERTS": JSON.stringify(releaseCerts),
    },
  },
  // A sandboxed preload can't require anything but `electron`, so it is one self-contained CommonJS file.
  preload: {
    build: {
      license,
      externalizeDeps: false,
      rollupOptions: { output: { format: "cjs", entryFileNames: "[name].cjs" } },
    },
  },
  renderer: {
    css: { postcss: { plugins: [cornerShape()] } },
    // The chat's markdown parser, which its first rows render with: fetched and parsed beside the entry, not after the
    // first data render asks for it (the rows would mount blank and fill in only after React's suspense reveal). And the
    // two faces the first paint sets its text in (font-display: block holds it for them), which the page would otherwise
    // find only as it lays out; a face split by script loads its Latin half up front, never its "-more" one.
    plugins: [react(), devCsp(), pdfjsDecoders(), preloadChunks({ entries: ["src/renderer/ui/markdown/MarkdownBody.tsx"], fonts: /Geist-(Regular|SemiBold)-basic-/u })],
    // The FLEETD_RECORD encoder is a page of its own (src/main/instrument/record.ts); nothing else loads it.
    // Minified: a third of the code for the renderer to parse at launch.
    // Inline small marks (antigravity.svg is ~4.5 KB, past Vite's 4 KB default) so they load as data URLs like the others.
    build: { license, minify: true, assetsInlineLimit: 8192, rollupOptions: { input: { index: resolve(import.meta.dirname, "src/renderer/index.html"), recorder: resolve(import.meta.dirname, "src/renderer/demo/recorder.html") } } },
  },
});
