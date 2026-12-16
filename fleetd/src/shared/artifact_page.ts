import { ToolError } from "./errors.ts";

export const ARTIFACT_READ_CAP = 64 * 1024;
export type ArtifactReadOptions = { offset?: number; length?: number; save?: boolean };

export function cut(content: string, cap: number): { content: string; truncated: boolean } {
  const units = content.length;
  if (units <= cap) return { content, truncated: false };
  let kept = 0;
  let head = "";
  for (const c of content) {
    kept += c.length;
    if (kept > cap) break;
    head += c;
  }
  return { content: `${head}\n\n[cut at ${cap / 1024} KB of ${Math.ceil(units / 1024)} KB]`, truncated: true };
}

export function artifactPage(source: string, options: ArtifactReadOptions) {
  if (options.offset === undefined && options.length === undefined) {
    if (options.save === true) return { content: source };
    const { content, truncated } = cut(source, ARTIFACT_READ_CAP);
    return { content, ...(truncated ? { truncated: true } : {}) };
  }
  if (options.save) throw new ToolError("invalid", "Save the whole report without offset or length.");
  const { offset = 0, length = 4096 } = options;
  const bytes = Buffer.from(source);
  const total = bytes.length;
  const continuation = (index: number) => index < total && (bytes[index]! & 0xc0) === 0x80;
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > total || continuation(offset)) {
    throw new ToolError("invalid", `Use a UTF-8 byte offset from 0 to ${total} at a character boundary.`, "Start at 0, then use next.");
  }
  if (!Number.isSafeInteger(length) || length < 1 || length > ARTIFACT_READ_CAP) {
    throw new ToolError("invalid", `Use a length from 1 to ${ARTIFACT_READ_CAP} bytes.`);
  }
  let end = Math.min(offset + length, total);
  while (continuation(end)) end--;
  if (end === offset && offset < total) throw new ToolError("invalid", "Length cannot fit the next character. Use at least 4 bytes.");
  return { content: bytes.toString("utf8", offset, end), offset, total, next: end < total ? end : null, ...(end < total ? { truncated: true } : {}) };
}
