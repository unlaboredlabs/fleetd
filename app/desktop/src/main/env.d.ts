interface ImportMetaEnv {
  /** True only under `electron-vite dev`; Vite inlines it. */
  readonly DEV: boolean;
  /**
   * "1" only in the unpublished CI test build (`MAIN_VITE_FLEETD_TEST_BUILD=1 pnpm build`); electron-vite inlines it
   * at build time, so a release build has no way to turn it on.
   */
  readonly MAIN_VITE_FLEETD_TEST_BUILD?: string;
  /** "1" only in the hot-update lab's own test build (`pnpm build:hot-lab`); inlined at build time (build.ts). */
  readonly MAIN_VITE_FLEETD_HOT_LAB?: string;
  /** fleetd cloud's accounts origin (src/main/cloud/config.ts), inlined at build time; unset in releases. */
  readonly MAIN_VITE_FLEETD_ACCOUNTS_URL?: string;
  /** The WorkOS client id the cloud's sign-in page is opened with, inlined at build time; unset in releases. */
  readonly MAIN_VITE_FLEETD_WORKOS_CLIENT_ID?: string;
  /** Who signs fleetd's releases (fleetd/src/update/release-certs.pem), inlined at build time (electron.vite.config.ts). */
  readonly MAIN_VITE_FLEETD_RELEASE_CERTS?: string;
  /**
   * The certificate (PEM) renderer hot updates are signed with (renderer-bundle.ts): the phone's over-the-air update
   * certificate, inlined from build-release.yml for builds from main and tags. Unset, the app takes none.
   */
  readonly MAIN_VITE_FLEETD_RENDERER_CERT?: string;
  /**
   * The digest of the native shell's packaging and runtime inputs (.github/release/desktop-shell.ts), inlined from the
   * release's builds: it puts them in contractOf's hash of main, so a page applies only over the very shell it was
   * built beside. build.ts SHELL_INPUTS.
   */
  readonly MAIN_VITE_FLEETD_SHELL_INPUTS?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
