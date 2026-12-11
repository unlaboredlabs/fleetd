// The bench's data in the bot's reports: its cases and the baseline's runs, which another of the bot's agents reads
// back. `artifact_read` returns 64 KB of a report at most (fleetd/src/hub/artifacts/index.ts ARTIFACT_READ_CAP), so the
// data goes as gzipped JSON in base64, in parts of PART_CHARS, each part its own report: `<name>`, `<name>-2`, … A
// task publishes a name that has a version only once it has read that version, so each one is read first: the bench
// owns its reports, and a new run's replace the last.
import { createHash } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import { nodeTool } from "./node.ts";

/** A node tool call: `nodeTool`, or a stand-in in the tests. */
export type Tool = (op: string, args: Record<string, unknown>) => Promise<Record<string, any>>;

/** The base64 characters in one part: with its words above it, a part stays well under what `artifact_read` returns. */
export const PART_CHARS = 40_000;
/** The most a report of the bench's data may hold, under `artifact_read`'s 64 KB. */
const MOST = 60_000;

const PART = /Part (\d+) of (\d+) of the data ([0-9a-f]{12})\b[\s\S]*?```bench-data\n([A-Za-z0-9+/=]*)\n```/u;
const idOf = (packed: string) => createHash("sha256").update(packed).digest("hex").slice(0, 12);
const partName = (name: string, i: number) => (i === 0 ? name : `${name}-${i + 1}`);

/** The reports that hold `value` as `name`, in order: the first with `intro` (a few lines a person reads) above its part. */
export const dataReports = (name: string, intro: string, value: unknown): Array<{ name: string; content: string }> => {
  const packed = gzipSync(JSON.stringify(value)).toString("base64");
  const parts = Math.max(1, Math.ceil(packed.length / PART_CHARS));
  const id = idOf(packed);
  return Array.from({ length: parts }, (_, i) => {
    const content = `${i === 0 ? intro.trimEnd() : `# ${name}, part ${i + 1}`}\n\nPart ${i + 1} of ${parts} of the data ${id}: gzipped JSON in base64, which tests/lab/bench/reports.ts reads back.\n\n\`\`\`bench-data\n${packed.slice(i * PART_CHARS, (i + 1) * PART_CHARS)}\n\`\`\`\n`;
    if (content.length > MOST) throw new Error(`${partName(name, i)} would be ${content.length} characters, past what artifact_read returns: shorten its intro`);
    return { name: partName(name, i), content };
  });
};

const notFound = (e: unknown) => (e as { code?: string }).code === "not_found";

/** Reads `name` so that this task may publish over it; nothing when there's no such report yet. */
const readFirst = async (name: string, tool: Tool) => {
  try {
    await tool("artifact_read", { name });
  } catch (e) {
    if (!notFound(e)) throw e;
  }
};

/** Publishes `content` as the report `name`, over its last version. */
export const publishReport = async (name: string, title: string, content: string, tool: Tool = nodeTool) => {
  await readFirst(name, tool);
  await tool("artifact_publish", { name, title, format: "md", content });
};

/** Publishes `value` as `name`'s reports (`dataReports`). */
export const publishData = async (name: string, title: string, intro: string, value: unknown, tool: Tool = nodeTool) => {
  for (const [i, r] of dataReports(name, intro, value).entries()) await publishReport(r.name, i === 0 ? title : `${title}, part ${i + 1}`, r.content, tool);
};

/** What `publishData` published as `name`, whole; undefined when there's no such report. Throws on a part cut or missing. */
export const readData = async <T>(name: string, tool: Tool = nodeTool): Promise<T | undefined> => {
  const part = async (i: number) => {
    const out = await tool("artifact_read", { name: partName(name, i) });
    if (out.truncated) throw new Error(`${partName(name, i)} came back cut: it is longer than artifact_read returns`);
    const found = PART.exec(String(out.content ?? ""));
    if (found === null || Number(found[1]) !== i + 1) throw new Error(`${partName(name, i)} holds no part ${i + 1} of the bench's data`);
    return { of: Number(found[2]), id: found[3]!, data: found[4]! };
  };
  let first;
  try {
    first = await part(0);
  } catch (e) {
    if (notFound(e)) return undefined;
    throw e;
  }
  const rest = [];
  for (let i = 1; i < first.of; i++) rest.push(await part(i));
  const packed = [first, ...rest].map((p) => p.data).join("");
  // Parts of two publishes (one going on now, or a longer one before) don't make one whole.
  if (rest.some((p) => p.id !== first.id || p.of !== first.of) || idOf(packed) !== first.id) throw new Error(`${name}'s parts aren't of one publish: read them again once it ends`);
  return JSON.parse(gunzipSync(Buffer.from(packed, "base64")).toString("utf8")) as T;
};
