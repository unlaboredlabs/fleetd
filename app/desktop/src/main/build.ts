// What kind of build this is, fixed when the bundle is built. Never derived from runtime state: app.isPackaged comes
// from the executable's name, so a copy of the release binary renamed `electron` would pass for a development run.

/** `electron-vite dev`. */
export const DEV_BUILD = import.meta.env.DEV;

/** The unpublished CI/QA/lab build (`pnpm build:test`, `pnpm qa:build`). */
export const TEST_BUILD = import.meta.env.MAIN_VITE_FLEETD_TEST_BUILD === "1";

/**
 * The hot-update lab's own test build (`pnpm build:hot-lab`, perf/hot-lab.ts): the only build that trusts a lab's
 * certificate (renderer-hot.ts labCertificate). Any other test build, `pnpm build:test` and `pnpm qa:build` among them,
 * never does.
 */
export const HOT_LAB_BUILD = TEST_BUILD && import.meta.env.MAIN_VITE_FLEETD_HOT_LAB === "1";

/** Every other build: what `pnpm build` makes and what ships. Debugging switches and fixtures stay off. */
export const RELEASE_BUILD = !DEV_BUILD && !TEST_BUILD;

/**
 * The digest of the native shell's packaging and runtime inputs this build was made from (64 hex), or "unknown"
 * (electron.vite.config.ts checks it). It is inlined into main, so it is part of the contract a renderer hot update
 * must match (renderer-bundle.ts contractOf): a page built beside other native inputs never applies here. The release
 * passes the same value to the page's build and the app's; "unknown" on both sides when it passes none.
 */
export const SHELL_INPUTS = import.meta.env.MAIN_VITE_FLEETD_SHELL_INPUTS ?? "unknown";
