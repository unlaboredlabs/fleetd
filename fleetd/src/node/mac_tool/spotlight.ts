// macOS's search index (Spotlight) on the agents' Mac. It keeps the text of every file agents ever had there, long after
// the files are gone: 20 to 36 GB of the disk on Dec 25. macOS gives that up only once the disk is nearly full, which
// fleetd's floor (disk.ts) never lets it be. So agents' folders stay out of the index, and the node asks for the space
// (host.ts `askPurge`). Never on a person's own Mac.
import { lstatSync, renameSync, symlinkSync } from "node:fs";
import { join } from "node:path";

const isFolder = (path: string) => lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true;

/** Agents' folders: `~/work.noindex`, a name macOS never indexes (a `.metadata_never_index` file does nothing here), with
 * `~/work`, where they were, a link to it. Moving them leaves running jobs alone: an open file or a job's own folder
 * moves along, and its paths lead through the link. Still `~/work` where it can't be moved. */
export function workRoot(home: string): string {
  const old = join(home, "work");
  const root = `${old}.noindex`;
  try {
    if (!isFolder(root) && isFolder(old)) renameSync(old, root);
    if (!lstatSync(old, { throwIfNoEntry: false })) symlinkSync(root, old);
  } catch (e) {
    console.warn(`${new Date().toISOString()} WARN agents' folders on the Mac stay in its search index {"error":${JSON.stringify(String(e))}}`);
  }
  return isFolder(root) || !isFolder(old) ? root : old;
}

/** The request macOS makes itself when its disk is nearly full, for the index alone, at the lowest urgency. It has no
 * command, so it goes through the system's own framework. The call stops waiting after a minute while macOS carries on
 * (5 GB took two on Dec 25), and the index's figure changes only at the end: so this looks again for up to 5 minutes
 * more. Prints how much less the index then has to give. */
export const PURGE_SCRIPT = `function run([bytes]) {
  ObjC.import("Foundation");
  if (!$.NSBundle.bundleWithPath("/System/Library/PrivateFrameworks/CacheDelete.framework").load) throw new Error("no CacheDelete");
  ObjC.bindFunction("CacheDeleteCopyItemizedPurgeableSpaceWithInfo", ["id", ["id"]]);
  ObjC.bindFunction("CacheDeletePurgeSpaceWithInfoSync", ["id", ["id"]]);
  const index = "com.apple.metadata.mds.cachedelete";
  const disk = { CACHE_DELETE_VOLUME: "/System/Volumes/Data", CACHE_DELETE_URGENCY: 1 };
  const left = () => ObjC.deepUnwrap($.CacheDeleteCopyItemizedPurgeableSpaceWithInfo($(disk)))[index] ?? 0;
  const before = left();
  $.CacheDeletePurgeSpaceWithInfoSync($({ ...disk, CACHE_DELETE_AMOUNT: Number(bytes), CACHE_DELETE_SERVICES: [index] }));
  let freed = before - left();
  for (let waited = 0; freed < bytes / 5 && waited < 300; waited += 10) {
    delay(10);
    freed = before - left();
  }
  return String(freed);
}`;

/** Asks macOS to free `bytes` of its search index; what it freed, once it has: 9 s a gigabyte, 90 s beside a build. */
export async function purgeIndex(bytes: number): Promise<number> {
  const child = Bun.spawn(["/usr/bin/osascript", "-l", "JavaScript", "-e", PURGE_SCRIPT, String(bytes)], { stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 15 * 60_000 });
  const [freed, error, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (code !== 0 || !Number.isFinite(parseFloat(freed))) throw new Error(error.trim() || `osascript ended with ${code}`);
  return Number(freed);
}
