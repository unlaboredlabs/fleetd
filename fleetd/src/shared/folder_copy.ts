// A no-repo bot's folder as the workspace keeps a copy of it, so its lead can carry on on another computer with the
// bot's files: deterministic POSIX tar bytes, sent in pieces after each lead turn (`folder_copy`), and put back on a
// computer before the moved lead starts (`folder_restore`). Pure: the node, the hub and fleetd cloud read it alike.
//
// Entries are sorted by POSIX path with zeroed mtime/uid/gid so unchanged folders produce identical bytes and sha256,
// letting `folder_copy` skip transfer when the workspace already holds that hash. Standard ustar/PAX format is used
// (and GNU long-name headers are also accepted on unpack) so archives move seamlessly between nodes and hosted boxes.

/** The most bytes one `folder_copy` answer, or one `folder_restore` call, carries. */
export const FOLDER_COPY_PIECE = 4 * 1024 * 1024;

/** Maximum uncompressed tar size a node will pack or unpack for a no-repo bot folder. */
export const FOLDER_COPY_MAX_BYTES = 128 * 1024 * 1024;

/** Directory or file names left out of a no-repo bot's folder sync: caches, dependencies, metadata and VCS state. */
export const FOLDER_EXCLUDES: readonly string[] = [
  ".git",
  ".fleetd",
  "node_modules",
  "target",
  "dist",
  "build",
  ".next",
  ".nuxt",
  ".venv",
  "venv",
  "__pycache__",
  ".cache",
  ".pytest_cache",
  ".mypy_cache",
  ".DS_Store",
  "Thumbs.db",
];

const EXCLUDE_SET = new Set<string>(FOLDER_EXCLUDES);

/** Whether a POSIX relative path contains any excluded directory or file segment. */
export function shouldExcludePath(relPath: string): boolean {
  const parts = relPath.split("/").filter((p) => p.length > 0 && p !== ".");
  return parts.some((p) => EXCLUDE_SET.has(p));
}

/**
 * Normalizes a POSIX relative path inside a bot folder; returns undefined for empty paths, absolute paths, NUL bytes,
 * backslashes, drive prefixes, or any `..` traversal segment.
 */
export function safeArchivePath(raw: string): string | undefined {
  if (!raw || raw.includes("\0") || raw.includes("\\")) return undefined;
  let s = raw;
  while (s.startsWith("./")) s = s.slice(2);
  while (s.endsWith("/")) s = s.slice(0, -1);
  if (!s || s === "." || s.startsWith("/") || /^[A-Za-z]:/.test(s)) return undefined;
  const parts = s.split("/").filter((p) => p.length > 0 && p !== ".");
  if (parts.length === 0 || parts.some((p) => p === "..")) return undefined;
  return parts.join("/");
}

/** Whether a symlink at `entryPath` pointing to `target` stays strictly within the archive root. */
export function safeSymlinkTarget(entryPath: string, target: string): boolean {
  if (!target || target.includes("\0") || target.includes("\\") || target.startsWith("/") || /^[A-Za-z]:/.test(target)) {
    return false;
  }
  const base = entryPath.split("/").slice(0, -1);
  const stack = [...base];
  for (const seg of target.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (stack.length === 0) return false;
      stack.pop();
    } else {
      stack.push(seg);
    }
  }
  return true;
}

export type TarEntry =
  | { kind: "dir"; path: string; mode?: number }
  | { kind: "file"; path: string; data: Uint8Array; mode?: number }
  | { kind: "symlink"; path: string; target: string; mode?: number };

const enc = new TextEncoder();
const dec = new TextDecoder();

const BLOCK = 512;
const pad512 = (n: number) => (n % BLOCK === 0 ? n : n + (BLOCK - (n % BLOCK)));

function writeAscii(buf: Uint8Array, offset: number, maxLen: number, text: string): void {
  const bytes = enc.encode(text);
  buf.set(bytes.subarray(0, maxLen), offset);
}

function writeOctal(buf: Uint8Array, offset: number, width: number, value: number): void {
  const digits = width - 1;
  const s = Math.max(0, Math.floor(value)).toString(8).padStart(digits, "0");
  writeAscii(buf, offset, digits, s.slice(-digits));
  buf[offset + digits] = 0;
}

function headerBlock(opts: {
  name: string;
  mode: number;
  size: number;
  typeflag: string;
  linkname?: string;
}): Uint8Array {
  const h = new Uint8Array(BLOCK);
  writeAscii(h, 0, 100, opts.name);
  writeOctal(h, 100, 8, opts.mode & 0o7777);
  writeOctal(h, 108, 8, 0);
  writeOctal(h, 116, 8, 0);
  writeOctal(h, 124, 12, opts.size);
  writeOctal(h, 136, 12, 0);
  // Checksum field filled with spaces while summing.
  h.fill(0x20, 148, 156);
  h[156] = opts.typeflag.charCodeAt(0);
  if (opts.linkname) writeAscii(h, 157, 100, opts.linkname);
  writeAscii(h, 257, 6, "ustar\0");
  writeAscii(h, 263, 2, "00");
  writeOctal(h, 329, 8, 0);
  writeOctal(h, 337, 8, 0);
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += h[i]!;
  const chk = sum.toString(8).padStart(6, "0");
  writeAscii(h, 148, 6, chk.slice(-6));
  h[154] = 0;
  h[155] = 0x20;
  return h;
}

function paxRecord(key: string, value: string): Uint8Array {
  const body = ` ${key}=${value}\n`;
  const bodyLen = enc.encode(body).length;
  let total = bodyLen + 1;
  while (true) {
    const line = `${total}${body}`;
    const bytes = enc.encode(line);
    if (bytes.length === total) return bytes;
    total = bytes.length;
  }
}

function needsPax(name: string, linkname: string | undefined, size: number): boolean {
  const nameBytes = enc.encode(name);
  if (nameBytes.length > 100 || nameBytes.some((b) => b >= 0x80)) return true;
  if (linkname !== undefined) {
    const linkBytes = enc.encode(linkname);
    if (linkBytes.length > 100 || linkBytes.some((b) => b >= 0x80)) return true;
  }
  if (size > 0o77777777777) return true;
  return false;
}

/**
 * Packs `entries` into deterministic POSIX ustar/PAX tar bytes. Entries are sorted lexicographically by path,
 * validated for path safety, and written with zeroed timestamps/ownership.
 */
export function packTar(entries: readonly TarEntry[], maxBytes = FOLDER_COPY_MAX_BYTES): Uint8Array {
  const normalized: TarEntry[] = [];
  for (const e of entries) {
    const p = safeArchivePath(e.path);
    if (p === undefined) throw new Error(`unsafe archive path: ${e.path}`);
    if (e.kind === "symlink" && !safeSymlinkTarget(p, e.target)) {
      throw new Error(`unsafe symlink target for ${p}: ${e.target}`);
    }
    normalized.push(e.kind === "file" ? { ...e, path: p } : e.kind === "symlink" ? { ...e, path: p } : { ...e, path: p });
  }
  normalized.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const chunks: Uint8Array[] = [];
  let total = 0;
  const push = (chunk: Uint8Array) => {
    total += chunk.length;
    if (total + BLOCK * 2 > maxBytes) {
      throw new Error(`folder archive exceeds the ${Math.floor(maxBytes / (1024 * 1024))} MiB sync limit`);
    }
    chunks.push(chunk);
  };

  for (const e of normalized) {
    const name = e.kind === "dir" ? `${e.path}/` : e.path;
    const size = e.kind === "file" ? e.data.length : 0;
    const linkname = e.kind === "symlink" ? e.target : undefined;
    if (needsPax(name, linkname, size)) {
      const recs: Uint8Array[] = [paxRecord("path", name)];
      if (linkname !== undefined) recs.push(paxRecord("linkpath", linkname));
      if (size > 0o77777777777) recs.push(paxRecord("size", String(size)));
      const paxLen = recs.reduce((n, r) => n + r.length, 0);
      const paxData = new Uint8Array(pad512(paxLen));
      let off = 0;
      for (const r of recs) {
        paxData.set(r, off);
        off += r.length;
      }
      push(headerBlock({ name: "PaxHeaders/entry", mode: 0o644, size: paxLen, typeflag: "x" }));
      push(paxData);
    }
    const mode = e.mode ?? (e.kind === "dir" ? 0o755 : e.kind === "symlink" ? 0o777 : 0o644);
    const typeflag = e.kind === "dir" ? "5" : e.kind === "symlink" ? "2" : "0";
    push(headerBlock({ name: name.slice(0, 100), mode, size, typeflag, linkname: linkname?.slice(0, 100) }));
    if (e.kind === "file" && size > 0) {
      const padded = pad512(size);
      if (padded === size) {
        push(e.data);
      } else {
        const block = new Uint8Array(padded);
        block.set(e.data, 0);
        push(block);
      }
    }
  }
  // End-of-archive: two 512-byte zero blocks.
  chunks.push(new Uint8Array(BLOCK * 2));
  total += BLOCK * 2;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.length;
  }
  return out;
}

function isZeroBlock(buf: Uint8Array, offset: number): boolean {
  for (let i = 0; i < BLOCK; i++) if (buf[offset + i] !== 0) return false;
  return true;
}

function readString(buf: Uint8Array, offset: number, maxLen: number): string {
  let end = offset;
  const limit = offset + maxLen;
  while (end < limit && buf[end] !== 0) end++;
  return dec.decode(buf.subarray(offset, end));
}

function readOctal(buf: Uint8Array, offset: number, width: number): number {
  const s = readString(buf, offset, width).trim();
  if (!s) return 0;
  const n = Number.parseInt(s, 8);
  if (!Number.isSafeInteger(n) || n < 0) throw new Error(`invalid tar octal field: ${s}`);
  return n;
}

function verifyChecksum(buf: Uint8Array, offset: number): void {
  const expected = readOctal(buf, offset + 148, 8);
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) {
    sum += i >= 148 && i < 156 ? 0x20 : buf[offset + i]!;
  }
  if (sum !== expected) throw new Error("invalid tar header checksum");
}

function parsePax(data: Uint8Array): Record<string, string> {
  const text = dec.decode(data);
  const out: Record<string, string> = {};
  let i = 0;
  while (i < text.length) {
    const sp = text.indexOf(" ", i);
    if (sp < 0) break;
    const len = Number.parseInt(text.slice(i, sp), 10);
    if (!Number.isSafeInteger(len) || len <= 0) break;
    // PAX record lengths are byte lengths.
    const rest = enc.encode(text.slice(i));
    if (len > rest.length) break;
    const rec = dec.decode(rest.subarray(0, len));
    const eq = rec.indexOf("=");
    if (eq > 0) {
      const k = rec.slice(rec.indexOf(" ") + 1, eq);
      const v = rec.slice(eq + 1, rec.endsWith("\n") ? -1 : undefined);
      out[k] = v;
    }
    i += rec.length;
  }
  return out;
}

export type UnpackOptions = {
  maxBytes?: number;
  /** When set (e.g. a hosted box's top-level wrapper folder), extract only entries under `<stripPrefix>/` with that prefix removed. */
  stripPrefix?: string;
};

/**
 * Unpacks POSIX ustar/PAX (and GNU long-name) tar bytes into validated entries. Rejects bad checksums, truncated
 * streams, absolute/traversal paths, escaping symlinks, and archives over `maxBytes`. Empty bytes (`length === 0`)
 * unpack to an empty list so empty folders restore cleanly.
 */
export function unpackTar(bytes: Uint8Array, opts: number | UnpackOptions = FOLDER_COPY_MAX_BYTES): TarEntry[] {
  const maxBytes = typeof opts === "number" ? opts : (opts.maxBytes ?? FOLDER_COPY_MAX_BYTES);
  const rawPrefix = typeof opts === "number" ? undefined : opts.stripPrefix;
  const prefix = rawPrefix !== undefined && rawPrefix !== "" ? safeArchivePath(rawPrefix) : undefined;
  if (rawPrefix !== undefined && rawPrefix !== "" && prefix === undefined) {
    throw new Error(`unsafe stripPrefix: ${rawPrefix}`);
  }
  if (bytes.length === 0) return [];
  if (bytes.length > maxBytes) {
    throw new Error(`folder archive exceeds the ${Math.floor(maxBytes / (1024 * 1024))} MiB sync limit`);
  }
  const out: TarEntry[] = [];
  let pos = 0;
  let pax: Record<string, string> | undefined;
  let gnuName: string | undefined;
  let gnuLink: string | undefined;

  while (pos + BLOCK <= bytes.length) {
    if (isZeroBlock(bytes, pos)) break;
    verifyChecksum(bytes, pos);
    const mode = readOctal(bytes, pos + 100, 8);
    let size = readOctal(bytes, pos + 124, 12);
    const typeflag = String.fromCharCode(bytes[pos + 156]!);
    const rawName = readString(bytes, pos + 0, 100);
    const rawPrefixHdr = readString(bytes, pos + 345, 155);
    const rawLink = readString(bytes, pos + 157, 100);
    pos += BLOCK;

    if (pax?.size !== undefined) {
      const parsed = Number.parseInt(pax.size, 10);
      if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error("invalid PAX size");
      size = parsed;
    }
    const padded = pad512(size);
    if (pos + padded > bytes.length) throw new Error("truncated tar entry");
    const body = bytes.subarray(pos, pos + size);
    pos += padded;

    if (typeflag === "x") {
      pax = parsePax(body);
      continue;
    }
    if (typeflag === "g") {
      // PAX global header: ignored.
      continue;
    }
    if (typeflag === "L") {
      gnuName = dec.decode(body).replace(/\0+$/, "");
      continue;
    }
    if (typeflag === "K") {
      gnuLink = dec.decode(body).replace(/\0+$/, "");
      continue;
    }

    const fullName = pax?.path ?? gnuName ?? (rawPrefixHdr ? `${rawPrefixHdr}/${rawName}` : rawName);
    const linkTarget = pax?.linkpath ?? gnuLink ?? rawLink;
    pax = undefined;
    gnuName = undefined;
    gnuLink = undefined;

    if (fullName === "." || fullName === "./") continue;
    let safe = safeArchivePath(fullName);
    if (safe === undefined) throw new Error(`unsafe archive path: ${fullName}`);

    if (prefix !== undefined) {
      if (safe === prefix) continue;
      if (!safe.startsWith(`${prefix}/`)) continue;
      safe = safe.slice(prefix.length + 1);
      if (!safe) continue;
    }

    if (typeflag === "5") {
      out.push({ kind: "dir", path: safe, mode });
    } else if (typeflag === "2") {
      if (!safeSymlinkTarget(safe, linkTarget)) throw new Error(`unsafe symlink target for ${safe}: ${linkTarget}`);
      out.push({ kind: "symlink", path: safe, target: linkTarget, mode });
    } else if (typeflag === "0" || typeflag === "\0") {
      out.push({ kind: "file", path: safe, data: new Uint8Array(body), mode });
    }
  }
  return out;
}

const sha256Hex = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

/**
 * Selects the next piece of `archive` for a caller holding `held`:
 * - If `held.sha256` matches the archive's whole sha256 and `held.offset` is omitted or at `archive.length`,
 *   returns an empty slice (`offset === end === size`, `more: false`) so unchanged folders skip transfer.
 * - If `held.sha256` matches and `0 <= held.offset < archive.length`, continues from `held.offset`.
 * - Otherwise starts from 0.
 */
export function folderCopyPiece(
  archive: Uint8Array,
  held?: { offset?: number; sha256?: string },
  max = FOLDER_COPY_PIECE,
): { offset: number; end: number; size: number; sha256: string; more: boolean } {
  const size = archive.length;
  const sha256 = sha256Hex(archive);
  if (held?.sha256 === sha256) {
    if (held.offset === undefined || held.offset === size) {
      return { offset: size, end: size, size, sha256, more: false };
    }
    if (Number.isSafeInteger(held.offset) && held.offset >= 0 && held.offset < size) {
      const end = Math.min(held.offset + max, size);
      return { offset: held.offset, end, size, sha256, more: end < size };
    }
  }
  const end = Math.min(max, size);
  return { offset: 0, end, size, sha256, more: end < size };
}
