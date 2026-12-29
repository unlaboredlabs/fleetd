// A stand-in of GitHub's tarballs (codeload's `tar.gz`): a gzipped ustar archive under `owner-repo-<sha>/`, with the
// pax header carrying its commit, as GitHub sends one. For the skills tests and a lead's skill_install.
import { gzipSync } from "node:zlib";

export type Entry = { path: string; text?: string; link?: string; dir?: true };
const pad = (text: string, len: number) => {
  const bytes = new Uint8Array(len);
  bytes.set(new TextEncoder().encode(text).subarray(0, len));
  return bytes;
};
const octal = (n: number, len: number) => pad(`${n.toString(8).padStart(len - 1, "0")}\0`, len);
function header(name: string, size: number, type: string, link = ""): Uint8Array {
  const h = new Uint8Array(512);
  h.set(pad(name, 100), 0);
  h.set(octal(0o644, 8), 100);
  h.set(octal(0, 8), 108);
  h.set(octal(0, 8), 116);
  h.set(octal(size, 12), 124);
  h.set(octal(0, 12), 136);
  h.set(pad("        ", 8), 148);
  h.set(pad(type, 1), 156);
  h.set(pad(link, 100), 157);
  h.set(pad("ustar\x0000", 8), 257);
  const sum = h.reduce((s, x) => s + x, 0);
  h.set(pad(`${sum.toString(8).padStart(6, "0")}\0 `, 8), 148);
  return h;
}
const block = (data: Uint8Array) => {
  const out = new Uint8Array(Math.ceil(data.length / 512) * 512);
  out.set(data);
  return out;
};
export function tarball(commit: string, entries: Entry[]): Uint8Array {
  const parts: Uint8Array[] = [];
  // A pax record counts its own length: `<n> comment=<sha>\n`.
  const rest = ` comment=${commit}\n`;
  let n = rest.length + 1;
  while (String(n).length + rest.length !== n) n++;
  const fixed = new TextEncoder().encode(`${n}${rest}`);
  parts.push(header("pax_global_header", fixed.length, "g"), block(fixed));
  const top = `owner-repo-${commit.slice(0, 7)}/`;
  parts.push(header(top, 0, "5"));
  for (const e of entries) {
    if (e.dir) parts.push(header(`${top}${e.path}/`, 0, "5"));
    else if (e.link !== undefined) parts.push(header(`${top}${e.path}`, 0, "2", e.link));
    else {
      const data = new TextEncoder().encode(e.text ?? "");
      parts.push(header(`${top}${e.path}`, data.length, "0"), block(data));
    }
  }
  parts.push(new Uint8Array(1024));
  return gzipSync(Buffer.concat(parts));
}

