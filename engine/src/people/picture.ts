// A person's picture made from their upload, as the hub makes it (its projects/avatar-render.ts `render`, imported),
// bounded for a service every team shares. The hub renders on a worker of a self-hoster's own machine; here the
// render runs on the instance's thread, beside every team's sockets, so:
// - One at a time per instance (`renders`): a few at once would each hold hundreds of MiB.
// - The hub's own refusals from the header (not a png, jpeg or webp; over SOURCE_MAX_PX a side; empty) come first, so
//   a picture the hub refuses is refused here too, shrunk or not; and a source over MAX_SOURCE_PIXELS, before it is
//   decoded.
// - The hub's render shrinks natively only when the crop is wider than the kept picture; for a small crop it writes
//   the whole source as an uncompressed PNG and walks it in JavaScript, which takes far more memory than the
//   picture itself. A source longer than WORK_SIDE is first shrunk natively to it, upright, and the crop scaled with
//   it: the kept picture is at most 512 px a side, so only a crop of a few pixels of a very large photo loses detail.
import type { AvatarCrop } from "fleetd/contracts";
import { Turns } from "fleetd/hub/intake/preview";
import { render } from "fleetd/hub/projects/avatar-render";
import { ToolError } from "fleetd/shared/errors";
import { perInstance } from "../area.ts";

/** The largest source taken: a 48-megapixel phone photo fits. Decoding one natively takes about 200 MiB. */
export const MAX_SOURCE_PIXELS = 50_000_000;
/** The hub's widest or tallest source (avatar-render.ts `SOURCE_MAX_PX`, which it doesn't export). */
export const SOURCE_MAX_PX = 12_000;
/** The longest side the hub's render is given: what it then holds in JavaScript stays a few tens of MiB. */
export const WORK_SIDE = 2048;

/** Renders on this instance: one at a time, the rest in order. */
export const renders = perInstance(() => new Turns(1));

const unusable = (why: string) => new ToolError("invalid", `That picture can't be used: ${why}.`, "Pick a photo or a png, jpeg or webp image.");

/** The kept picture (a JPEG of at most 512 px a side) of `bytes`, cropped to `crop`; the hub's refusals as its. */
export async function picture(bytes: Uint8Array, crop: AvatarCrop | undefined): Promise<Uint8Array> {
  let meta: { width: number; height: number; format: string };
  try {
    meta = await new Bun.Image(bytes).metadata();
  } catch (error) {
    throw unusable((error as Error).message || "it doesn't decode");
  }
  if (meta.format !== "png" && meta.format !== "jpeg" && meta.format !== "webp") throw unusable("it isn't a png, jpeg or webp image");
  if (meta.width > SOURCE_MAX_PX || meta.height > SOURCE_MAX_PX) throw unusable(`it is over ${SOURCE_MAX_PX} pixels a side`);
  if (meta.width === 0 || meta.height === 0) throw unusable("it is empty");
  if (meta.width * meta.height > MAX_SOURCE_PIXELS) throw unusable(`it is over ${MAX_SOURCE_PIXELS / 1_000_000} megapixels`);
  const long = Math.max(meta.width, meta.height);
  if (long <= WORK_SIDE) return await render(bytes, crop);
  const scale = WORK_SIDE / long;
  let smaller: Uint8Array;
  try {
    smaller = await new Bun.Image(bytes, { maxPixels: MAX_SOURCE_PIXELS, autoOrient: true })
      .resize(WORK_SIDE, WORK_SIDE, { fit: "inside", filter: "lanczos3" })
      .png({ compressionLevel: 1 })
      .bytes();
  } catch (error) {
    throw unusable((error as Error).message || "it doesn't decode");
  }
  const scaled = crop && { x: Math.floor(crop.x * scale), y: Math.floor(crop.y * scale), size: Math.max(1, Math.round(crop.size * scale)) };
  return await render(smaller, scaled);
}
