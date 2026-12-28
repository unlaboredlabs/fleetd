// A start that keeps a workspace on its own disk can answer with the space it has now.
// During upload, give the largest whole file that fits, including the bytes already uploaded.
// During the import itself, give the bytes still free for its rows and files.
import type { Service } from "../area.ts";
import { plug } from "../plugs.ts";

export const importSpace = plug((_service: Service, _uploaded?: number): number | undefined => undefined);

/** An absent or unusable measurement always leaves the shared service's limits in place. */
export function diskBytes(service: Service, uploaded?: number): number | undefined {
  try {
    const bytes = importSpace(service, uploaded);
    if (bytes !== undefined && Number.isSafeInteger(bytes) && bytes >= 0) return bytes;
  } catch {
    // No measurement.
  }
  return undefined;
}
