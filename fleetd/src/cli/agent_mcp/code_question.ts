import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { errorResult, type ToolResult } from "./results.ts";

export const codeTool = {
  name: "code_question",
  description: "Find a symbol's likely definitions, callers, tests and last edits together. Searches this checkout including local edits. Literal text works too.",
  inputSchema: {
    type: "object", additionalProperties: false, required: ["symbol"],
    properties: { symbol: { type: "string", minLength: 1, maxLength: 128 } },
  },
};

const run = promisify(execFile);

async function read(cwd: string, program: string, args: string[]) {
  try {
    return (await run(program, args, { cwd, timeout: 5000, maxBuffer: 512 * 1024, encoding: "utf8" })).stdout;
  } catch (error) {
    const { stdout } = error as { stdout?: string };
    return stdout?.slice(0, stdout.lastIndexOf("\n") + 1) || undefined;
  }
}

type Hit = { path: string; line: number; text: string };

function hits(output: string, pattern = /^([^\0\n]+)\0(\d+)\0(.*)$/gm): Hit[] {
  return [...output.matchAll(pattern)].map(([, path, line, text]) => ({ path: path!, line: Number(line), text: text! }));
}

async function changed(cwd: string, hit: Hit) {
  const raw = await read(cwd, "git", ["blame", "--porcelain", "-L", `${hit.line},+1`, "--", hit.path]);
  if (!raw) return "no history";
  if (!raw.endsWith(`\t${hit.text}\n`)) return "stale";
  return raw.startsWith("000000000000") ? "uncommitted" : `${raw.slice(0, 12)} ${/^summary (.*)/m.exec(raw)?.[1]?.slice(0, 100) ?? ""}`;
}

function group(hit: Hit, symbol: string) {
  if (/(?:^|[/.\-_])(?:__tests__|tests?|specs?)(?:[/.\-_]|$)|Test\.[^.]+$/i.test(hit.path)) return "tests";
  const offset = hit.text.indexOf(symbol);
  const before = hit.text.slice(0, offset);
  const after = hit.text.slice(offset + symbol.length);
  if (/\b(?:fn|func|def|function\*?|const|let|var|interface|enum|type|class|struct|trait|module)\s+$/.test(before) ||
    (/^\s*(?:(?:static|public|private|async|protected)\s+)*$/.test(before) && /^\s*(?:=|\(.*\)\s*(?:\{|:))/.test(after))) return "definitions";
  return /^\s*(?:\?\.)?(?:<[^>]+>)?\(/.test(after) ? "callers" : "references";
}

const anchor = (hit: Hit) => `${hit.path.slice(0, 180)}:${hit.line} ${hit.text.trim().slice(0, 200)}`;

export async function codeQuestion(cwd: string, symbol: unknown): Promise<ToolResult> {
  if (typeof symbol !== "string" || !symbol.trim() || symbol.length > 128 || /[\0\n\r]/.test(symbol)) return errorResult("Use one literal symbol or phrase (1–128 characters).");
  const head = await read(cwd, "git", ["rev-parse", "--verify", "HEAD"]);
  const search = ["--exclude-standard", "--no-textconv", "--no-color", "--threads=2", "-nIzF", "-e", symbol, "--"];
  const exact = /^\w+$/.test(symbol) ? ["-w"] : [];
  const output = await read(cwd, "git", ["grep", "--untracked", ...exact, ...search]);
  const groups: Record<ReturnType<typeof group>, Hit[]> = { definitions: [], callers: [], tests: [], references: [] };
  for (const hit of hits(output ?? "")) {
    const bucket = groups[group(hit, symbol)];
    if (bucket.length < 6) bucket.push(hit);
  }
  const lines = [`git grep · ${head?.trim() ?? "unknown HEAD"} + working files · likely matches, sampled`];
  let stale = false;
  for (const [name, bucket] of Object.entries(groups)) {
    if (!bucket.length) continue;
    lines.push(`${name}:`);
    for (const [index, hit] of bucket.entries()) {
      const last = index === 0 && name !== "references" ? await changed(cwd, hit) : undefined;
      if (last === "stale") stale = true;
      lines.push(`${anchor(hit)}${last ? ` [git blame: ${last}]` : ""}`);
    }
  }
  if (stale || !groups.definitions.length || !groups.callers.length || !groups.tests.length) {
    const plain = await read(cwd, "rg", ["--threads=2", "--no-config", "-nH0F", "-e", symbol, "."]);
    const literal = plain ? hits(plain, /^([^\0\n]+)\0(\d+):(.*)$/gm) : hits(await read(cwd, "git", ["grep", "--no-index", ...search]) ?? "");
    lines.push(`${stale ? "Files changed; re-read." : "Incomplete map."} Literal ${plain ? "rg" : "git grep"}:`);
    const extra = literal.filter(hit => !lines.some(line => line.startsWith(anchor(hit).replace(/^\.\//, ""))));
    lines.push(...(extra.length ? extra.slice(0, 5).map(anchor) : ["No further matches available."]));
  }
  return { content: [{ type: "text", text: lines.join("\n").slice(0, 9000) }], isError: false };
}
