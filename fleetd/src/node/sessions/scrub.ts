// Claude's own copy of a session's conversation (`<config dir>/projects/<cwd>/<id>.jsonl`, what `--resume` reads)
// keeps what its commands printed as they printed it: the node masks only what it stores and sends. Once the
// session's claude has exited, each line holding a secret's value or a piece of one, or a private key's PEM block, is
// written again masked (../mask.ts), so the file keeps none either. Every other line stays byte for byte, and a session
// resumes from it as before. The model itself saw what a command printed: that can't be taken back.
import { readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { Masker } from "../mask.ts";

/** Masks `file`'s lines that hold one of `secrets` (in any form claude's JSON may write it) or a private key, and the
 * values `filled` into its browsers in every form a page shows them, as its pump masked them. Whether it changed. */
export function scrubTranscript(file: string, secrets: [name: string, value: string][], filled: [name: string, value: string][] = []): boolean {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return false;
  }
  const next = maskTranscript(text, secrets, filled);
  if (next === text) return false;
  const tmp = `${file}.scrub`;
  writeFileSync(tmp, next, { mode: statSync(file).mode & 0o777 });
  renameSync(tmp, file);
  return true;
}

/** `text` (a transcript's lines) with each line that holds one of `secrets` or `filled` (in any form claude's JSON may
 * write it) or a private key masked: its JSON's strings, or its text when it isn't JSON. Every other line stays byte
 * for byte; `text` itself when none changed. */
export function maskTranscript(text: string, secrets: [name: string, value: string][], filled: [name: string, value: string][] = []): string {
  // The thorough masker's forms include each value JSON-escaped: they find a line, the plain masker masks its strings.
  const finder = Masker.thorough([...secrets, ...filled]);
  const hit = (s: string) => finder.finds(s);
  if (!hit(text)) return text;
  const masker = filled.length ? new Masker(secrets).and(Masker.thorough(filled)) : new Masker(secrets);
  const lines = text.split("\n");
  let changed = false;
  for (const [i, line] of lines.entries()) {
    if (!hit(line)) continue;
    let next: string;
    try {
      const entry = JSON.parse(line);
      next = JSON.stringify(masker.value(entry));
      if (next === JSON.stringify(entry)) continue;
    } catch {
      next = masker.text(line);
    }
    if (next === line) continue;
    lines[i] = next;
    changed = true;
  }
  return changed ? lines.join("\n") : text;
}
