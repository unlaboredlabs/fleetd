// `folder_copy` and `folder_restore`: sync a no-repo bot's folder files so a moved lead carries on with them on
// another computer (shared/folder_copy.ts).
import {
  appendFileSync,
  chmodSync,
  closeSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { lstat, readdir, readFile, readlink } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import {
  FOLDER_COPY_MAX_BYTES,
  folderCopyPiece,
  packTar,
  safeArchivePath,
  safeSymlinkTarget,
  shouldExcludePath,
  type TarEntry,
  unpackTar,
} from "../../shared/folder_copy.ts";
import type { FolderCopy } from "../../shared/sessions.ts";
import { mkdirPrivate } from "../config.ts";

/** How long an incomplete staged folder archive is kept before sweeping. */
export const FOLDER_STAGED_KEPT_MS = 24 * 3_600_000;

const stagedDir = (home: string) => join(home, "folder-restore");
export const folderStagedPath = (home: string, projectId: string) => join(stagedDir(home), `${projectId}.tar`);

function toPosix(rel: string): string {
  return sep === "/" ? rel : rel.split(sep).join("/");
}

/** Walks `root` recursively (excluding FOLDER_EXCLUDES and escaping symlinks) and returns deterministic tar bytes. */
export async function packFolder(root: string, maxBytes = FOLDER_COPY_MAX_BYTES): Promise<Uint8Array> {
  const absRoot = resolve(root);
  const entries: TarEntry[] = [];

  const walk = async (dir: string): Promise<void> => {
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      return;
    }
    names.sort();
    for (const name of names) {
      const full = join(dir, name);
      const rel = toPosix(relative(absRoot, full));
      if (shouldExcludePath(rel)) continue;
      const safe = safeArchivePath(rel);
      if (safe === undefined) continue;
      let st;
      try {
        st = await lstat(full);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) {
        let target: string;
        try {
          target = await readlink(full);
        } catch {
          continue;
        }
        if (safeSymlinkTarget(safe, target)) {
          entries.push({ kind: "symlink", path: safe, target, mode: st.mode & 0o7777 });
        }
      } else if (st.isDirectory()) {
        entries.push({ kind: "dir", path: safe, mode: st.mode & 0o7777 });
        await walk(full);
      } else if (st.isFile()) {
        const data = await readFile(full);
        entries.push({ kind: "file", path: safe, data, mode: st.mode & 0o7777 });
      }
    }
  };

  await walk(absRoot);
  return packTar(entries, maxBytes);
}

/** Builds a `folder_copy` reply for `projectId` at `root`, skipping bytes when `held.sha256` already matches. */
export async function folderCopyOf(
  projectId: string,
  root: string,
  held?: { offset?: number; sha256?: string },
): Promise<FolderCopy> {
  const archive = await packFolder(root);
  const piece = folderCopyPiece(archive, held);
  return {
    projectId,
    offset: piece.offset,
    size: piece.size,
    sha256: piece.sha256,
    dataB64: piece.end > piece.offset ? Buffer.from(archive.subarray(piece.offset, piece.end)).toString("base64") : "",
    more: piece.more,
  };
}

function stagedAt(path: string, offset: number, length: number): Buffer | undefined {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return undefined;
  }
  try {
    const out = Buffer.alloc(length);
    const read = readSync(fd, out, 0, length, offset);
    return read === length ? out : undefined;
  } finally {
    closeSync(fd);
  }
}

const fileSize = (path: string) => {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
};

const sha256Hex = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

/**
 * Stages a chunk of a no-repo bot folder archive (`folder_restore`) and, once `more` is false, verifies `sha256` and
 * extracts it safely into `destPath`. Idempotent on retries at the same offset and into an existing `destPath`.
 */
export function restoreFolderPiece(
  home: string,
  opts: { projectId: string; path: string; offset: number; sha256: string; data: Uint8Array; more: boolean; stripPrefix?: string },
  now = Date.now(),
): void {
  const dir = stagedDir(home);
  mkdirPrivate(dir);
  for (const name of readdirSync(dir)) {
    const other = join(dir, name);
    try {
      if (now - statSync(other).mtimeMs > FOLDER_STAGED_KEPT_MS) rmSync(other, { force: true });
    } catch {}
  }
  const staged = folderStagedPath(home, opts.projectId);
  if (!Number.isSafeInteger(opts.offset) || opts.offset < 0) {
    throw new Error(`offset ${opts.offset} is no byte offset`);
  }
  if (opts.offset === 0) {
    const held = opts.data.length > 0 ? stagedAt(staged, 0, opts.data.length) : undefined;
    if (!held || !held.equals(opts.data) || fileSize(staged) !== opts.data.length) {
      writeFileSync(staged, opts.data, { mode: 0o600 });
    }
  } else {
    const held = stagedAt(staged, opts.offset, opts.data.length);
    if (!held || !held.equals(opts.data)) {
      const size = fileSize(staged);
      const torn = size > opts.offset && size < opts.offset + opts.data.length ? stagedAt(staged, opts.offset, size - opts.offset) : undefined;
      if (torn?.equals(opts.data.subarray(0, torn.length))) {
        appendFileSync(staged, opts.data.subarray(torn.length), { mode: 0o600 });
      } else if (opts.offset === size) {
        appendFileSync(staged, opts.data, { mode: 0o600 });
      } else {
        throw new Error(`the staged folder for ${opts.projectId} holds ${size} bytes: send its next piece from ${size}, or start it over from 0`);
      }
    }
  }
  if (opts.more) return;

  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(readFileSync(staged));
  } finally {
    rmSync(staged, { force: true });
  }
  const gotSha = sha256Hex(bytes);
  if (gotSha !== opts.sha256) {
    throw new Error(`folder archive checksum mismatch for ${opts.projectId}: expected ${opts.sha256}, got ${gotSha}`);
  }
  extractTarTo(bytes, opts.path, opts.stripPrefix);
}

/** Extracts validated tar bytes safely into `destPath`, ensuring every target remains inside `destPath`. */
export function extractTarTo(bytes: Uint8Array, destPath: string, stripPrefix?: string): void {
  const entries = unpackTar(bytes, { ...(stripPrefix !== undefined ? { stripPrefix } : {}) });
  const absRoot = resolve(destPath);
  mkdirSync(absRoot, { recursive: true });

  const inside = (rel: string): string => {
    const full = resolve(absRoot, rel);
    if (full !== absRoot && !full.startsWith(absRoot + sep)) {
      throw new Error(`path escapes destination folder: ${rel}`);
    }
    return full;
  };

  for (const e of entries) {
    const target = inside(e.path);
    if (e.kind === "dir") {
      mkdirSync(target, { recursive: true });
      if (e.mode !== undefined) {
        try {
          chmodSync(target, (e.mode & 0o777) | 0o700);
        } catch {}
      }
    } else if (e.kind === "file") {
      mkdirSync(dirname(target), { recursive: true });
      rmSync(target, { force: true });
      writeFileSync(target, e.data);
      if (e.mode !== undefined) {
        try {
          chmodSync(target, e.mode & 0o777);
        } catch {}
      }
    } else if (e.kind === "symlink") {
      mkdirSync(dirname(target), { recursive: true });
      rmSync(target, { force: true });
      symlinkSync(e.target, target);
    }
  }
}
