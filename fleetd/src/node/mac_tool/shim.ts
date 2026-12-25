// The agents' Mac on every agent's PATH (`forwarder`;
// node/session_route.rs `env`): `mac`, written at the node's start in `<home>/mac/bin`, runs this node's binary as
// `fleetd mac`; while the session holds a simulator on the Mac, a forwarding `agent-device` in
// `<home>/sessions/<thread>/device-remote` runs each command there (`fleetd mac agent-device`). Both folders go first
// on the session's PATH, the forwarder's before `mac`'s, ahead of the Android wrapper's agent-device (node/device).
import { rmSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { writeFresh } from "../secrets/files.ts";
import { errnoName, sessionsWith } from "../util.ts";
import { binDir, forwarder, forwarderDir, shim } from "./paths.ts";

export { binDir, forwarder, forwarderDir, launchEnv, shim } from "./paths.ts";

/** Writes `mac` at the node's start, for the binary running now. */
export async function installShim(home: string, self: string[]): Promise<void> {
  const dir = binDir(home);
  await mkdir(dir, { recursive: true });
  await writeFresh(join(dir, "mac"), shim(self), 0o755);
}

/** Puts the forwarder first on the session's PATH (`mac sim start`); it runs `mac`. */
export async function installForwarder(home: string, thread: string, mac: string[]): Promise<void> {
  const dir = forwarderDir(home, thread);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFresh(join(dir, "agent-device"), forwarder(mac), 0o700);
}

/** At the node's start, every forwarder a session kept across the restart (sessions outlive the node) runs `mac` where
 * this node wrote it. One an older node wrote names that node's own pin, which went with it. */
export async function refreshForwarders(home: string): Promise<void> {
  const at = (thread: string) => join(forwarderDir(home, thread), "agent-device");
  for (const thread of await sessionsWith(home, at)) {
    try {
      await writeFresh(at(thread), forwarder([join(binDir(home), "mac")]), 0o700);
    } catch (e) {
      // Taken away meanwhile: the session's agent-device is this machine's own again.
      if (errnoName(e) !== "ENOENT") throw e;
    }
  }
}

/** Takes the forwarder off the session's PATH (`mac sim end`): agent-device is this machine's own again. */
export function removeForwarder(home: string, thread: string): void {
  rmSync(forwarderDir(home, thread), { recursive: true, force: true });
}
