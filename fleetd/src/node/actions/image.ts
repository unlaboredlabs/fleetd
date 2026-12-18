// `read_image`: a piece of an image or file an agent made in its own working directory or its own scratch dir
// ($TMPDIR), for the chat, so a screenshot taken as proof needn't go into the repo. The path must resolve inside one
// of them (the scratch dir counting only while it is a real directory, not a link), the file is opened without
// following a last symlink and checked to be the one resolved, and its bytes must be what its name says
// (fleetd-contracts mcp.rs `AttachmentMime`).
import { constants, type FileHandle, lstat, open, realpath } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";
import { ATTACHMENT_MAX_BYTES, type AttachmentMime } from "../../shared/contracts.ts";
import { IMAGE_PIECE_BYTES } from "../../shared/sessions.ts";
import { within } from "../sessions/file_rules.ts";
import { chatMime, HEAD_BYTES, IMAGES, ofName, refused } from "./chat_file.ts";

export { ofFile, ofImage, ofName } from "./chat_file.ts";

export type Image = { name: string; mime: AttachmentMime; bytes: number; piece: Buffer };

export async function withSessionFile<T>(root: string, path: string, scratch: string | undefined, kind: "job" | "file" | "image",
  read: (handle: FileHandle, bytes: number, name: string) => Promise<T>): Promise<T> {
  let realRoot: string;
  try {
    realRoot = await realpath(root);
  } catch (error) {
    throw new Error(refused.rootUnreadable(root, (error as Error).message));
  }
  let real: string;
  try {
    // Relative to the working directory, or absolute inside it or the scratch dir, as the tool says.
    real = await realpath(isAbsolute(path) ? path : join(realRoot, path));
  } catch (error) {
    throw new Error(refused.unreadable(path, (error as Error).message));
  }
  // A scratch dir not made yet holds nothing, nor one that is a link: the agent may swap its $TMPDIR for a link to
  // another session's, or to the node's home, and then it is no root at all.
  let realScratch: string | undefined;
  try {
    realScratch = scratch !== undefined && (await lstat(scratch)).isDirectory() ? await realpath(scratch) : undefined;
  } catch {
    realScratch = undefined;
  }
  if (!within(realRoot, real) && !(realScratch !== undefined && within(realScratch, real))) {
    throw new Error(kind === "job" ? "Job input is outside your working directory and $TMPDIR." : refused.outside(path, realRoot, kind === "file"));
  }
  const name = basename(real);
  if (kind === "image") {
    const byName = ofName(name);
    if (!(byName && IMAGES.includes(byName))) throw new Error(refused.notImageName(path));
  }
  let handle: FileHandle;
  try {
    handle = await open(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    throw new Error(refused.unreadable(path, (error as Error).message));
  }
  try {
    const opened = await handle.stat();
    const named = await lstat(real);
    if (!opened.isFile() || opened.dev !== named.dev || opened.ino !== named.ino || await realpath(real) !== real) throw new Error(refused.notPlain(path));
    return await read(handle, opened.size, name);
  } finally {
    await handle.close();
  }
}

/** The image (or, with `file`, any file the chat takes) at `path` in `root`, or in `scratch` (the session's $TMPDIR),
 * and its piece from `offset`. Throws a person's words for what is wrong. */
export async function readImage(root: string, path: string, offset: number, file: boolean, scratch?: string): Promise<Image> {
  return withSessionFile(root, path, scratch, file ? "file" : "image", async (handle, bytes, name) => {
    if (bytes > ATTACHMENT_MAX_BYTES) throw new Error(refused.tooLarge(path, bytes, file));
    const head = Buffer.alloc(Math.min(HEAD_BYTES, bytes));
    const { bytesRead } = await handle.read(head, 0, head.length, 0);
    const mime = chatMime(name, head.subarray(0, bytesRead), file);
    if (!mime) throw new Error(refused.notWhatItSays(path, file));
    const piece = Buffer.alloc(Math.max(0, Math.min(IMAGE_PIECE_BYTES, bytes - offset)));
    const read = piece.length ? (await handle.read(piece, 0, piece.length, offset)).bytesRead : 0;
    return { name, mime, bytes, piece: piece.subarray(0, read) };
  });
}
