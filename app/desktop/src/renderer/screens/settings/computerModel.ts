import type { ComputerImage } from "../../../shared/contracts";
import { age } from "../live/when";
import { fmtBytes } from "../time/format";
import { FLEETD } from "../../../shared/provided";

export type ImageLine = { readonly text: string; readonly tone: "quiet" | "danger" };

const ago = (iso: string | undefined, nowMs: number): string | null => {
  const t = iso === undefined ? Number.NaN : Date.parse(iso);
  if (Number.isNaN(t)) return null;
  const a = age(nowMs - t);
  return a === "<1m" ? "just now" : `${a} ago`;
};

/**
 * A building or failed image may still have an older one serving, built at `builtAt`.
 */
export function imageLine(image: ComputerImage, nowMs: number): ImageLine {
  const built = ago(image.builtAt, nowMs);
  const size = image.bytes === undefined ? null : fmtBytes(image.bytes);
  const last = built === null ? null : `last built ${built}`;
  if (image.state === "building") return { text: ["Building…", last].filter(Boolean).join(" · "), tone: "quiet" };
  if (image.state === "failed") {
    const failed = ago(image.failedAt, nowMs);
    return { text: [failed === null ? "Failed" : `Failed ${failed}`, last].filter(Boolean).join(" · "), tone: "danger" };
  }
  if (built === null) return { text: "Not built yet", tone: "quiet" };
  return { text: [`Built ${built}`, size].filter(Boolean).join(" · "), tone: "quiet" };
}

// Open: a newer hub may keep it somewhere this build has no words for.
const WHERE: Partial<Record<string, string>> = {
  boat: `saved on ${FLEETD}`,
};

/** Where the image is kept, for the row's hover: "a snapshot at fleetd's computers". */
export const whereOf = (image: ComputerImage | undefined): string | null => (image?.where === undefined ? null : (WHERE[image.where] ?? null));
