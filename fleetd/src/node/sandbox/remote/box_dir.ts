/** Where the box keeps fleetd and the guest's files: the box user's own, outside any path the node mirrors. */
export const DEFAULT_BOX_DIR = "/tmp/.fleetd-box";
export let BOX_DIR = DEFAULT_BOX_DIR;

/** Tests: a stand-in box runs on the test's machine, where test runs side by side would share one BOX_DIR (its
 * sessions' bundles, which a box's sealing clears by a glob): each test process takes its own (test/preload.ts). */
export function setBoxDir(dir: string): void {
  BOX_DIR = dir;
}
