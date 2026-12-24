// The wire contract is kept by hand in two forms: the TypeScript types the hub and the apps compile against
// (app/desktop/src/shared/contracts/contracts.ts) and the JSON Schemas the hub decodes calls with (its schema/). They must
// say the same thing: every schema definition has its type, with the same fields, the same optional ones, the same
// enum values and the same union branches; every tool in McpTools.json is in ToolMap with its input and output, and
// every event type in HubEventData.json is in HubEventDataMap with its data. A definition two files use is kept once,
// in schema/defs.json, and they `$ref` it there.
// LeadCall.json's calls are the hub's alone (agent-mcp sends them through the node), so they have no TypeScript twin.
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SHARED_DEFS, selfContained } from "../../app/desktop/src/shared/contracts/schema/defs.ts";
import { events } from "../src/hub/store/events.ts";
import { trainArea } from "../src/hub/train/index.ts";
import { HELD } from "../src/hub/train/notes.ts";
import { PROJECT, testHub } from "./hub-helpers.ts";

const DIR = join(import.meta.dir, "../../app/desktop/src/shared/contracts");
const ts = readFileSync(join(DIR, "contracts.ts"), "utf8");
type Schema = { [key: string]: unknown } & {
  type?: string;
  properties?: Record<string, Schema>;
  required?: string[];
  enum?: unknown[];
  const?: unknown;
  oneOf?: Schema[];
  anyOf?: Schema[];
  allOf?: Schema[];
  $ref?: string;
  "x-open"?: boolean;
};
type Doc = { $defs?: Record<string, Schema> } & { [key: string]: unknown };
const read = (file: string) => JSON.parse(readFileSync(join(DIR, "schema", file), "utf8")) as Doc;
/** Each schema file as kept, defs.json among them: every definition is in exactly one. */
const schemas = readdirSync(join(DIR, "schema"))
  .filter((f) => f.endsWith(".json"))
  .map((file) => ({ file, doc: read(file) }));
const shared = read(SHARED_DEFS);
/** A schema file as its readers see it: joined to the shared defs it reaches. */
const joined = (file: string) => selfContained(read(file), shared) as { $defs: Record<string, Schema> };

/** Each exported type's right-hand side, by name. */
const decls = new Map<string, string>();
for (const m of ts.matchAll(/^export (?:type (\w+)(?:<[^>]*>)? =\s*|interface (\w+) )([\s\S]*?)(?=^export |^\/\*\*|(?![\s\S]))/gm)) {
  decls.set((m[1] ?? m[2])!, m[3]!);
}

/** An object literal's own fields: name → required. */
function fields(body: string): Map<string, boolean> {
  const out = new Map<string, boolean>();
  let depth = 0;
  for (const line of body.split("\n")) {
    const m = depth === 1 ? /^\s+(?:readonly )?"?([\w$-]+)"?(\?)?:/.exec(line) : null;
    if (m) out.set(m[1]!, !m[2]);
    depth += (line.match(/[{([]/g) ?? []).length - (line.match(/[})\]]/g) ?? []).length;
  }
  return out;
}

/** A union's object branches, split where one closes and the next opens at the top level. */
function branches(body: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c === "{" || c === "(" || c === "[") {
      if (depth === 0 && c === "{") start = i;
      depth++;
    } else if (c === "}" || c === ")" || c === "]") {
      depth--;
      if (depth === 0 && c === "}") out.push(body.slice(start, i + 1));
    }
  }
  return out;
}

const literals = (body: string) => new Set([...body.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]!));

/** The string values a schema allows: an enum, or a oneOf of enums and consts. Undefined when it isn't one. */
function stringValues(s: Schema): string[] | undefined {
  if (Array.isArray(s.enum)) return s.enum.every((v) => typeof v === "string") ? (s.enum as string[]) : undefined;
  if (!s.oneOf) return undefined;
  const out: string[] = [];
  for (const b of s.oneOf) {
    if (typeof b.const === "string") out.push(b.const);
    else if (Array.isArray(b.enum) && b.enum.every((v) => typeof v === "string")) out.push(...(b.enum as string[]));
    else return undefined;
  }
  return out;
}

function objectProblems(name: string, s: Schema, body: string): string[] {
  const have = fields(body);
  const req = new Set(s.required ?? []);
  const props = s.properties ?? {};
  return [
    ...Object.keys(props)
      .filter((k) => have.get(k) !== req.has(k))
      .map((k) => `${name}.${k}: ${!have.has(k) ? "no such field in TypeScript" : req.has(k) ? "required in the schema, optional in TypeScript" : "optional in the schema, required in TypeScript"}`),
    ...[...have.keys()].filter((k) => !(k in props)).map((k) => `${name}.${k}: in TypeScript, not in the schema`),
  ];
}

function problems(name: string, s: Schema): string[] {
  const body = decls.get(name);
  if (body === undefined) return [`${name}: no exported type in contracts.ts`];
  const values = stringValues(s);
  if (values) {
    const known = s["x-open"] ? decls.get(`Known${name}`) : body;
    if (known === undefined) return [`${name}: open enum without a Known${name} type`];
    const lits = literals(known);
    const missing = values.filter((v) => !lits.has(v));
    const extra = [...lits].filter((v) => !values.includes(v));
    return [...missing.map((v) => `${name}: "${v}" not in TypeScript`), ...extra.map((v) => `${name}: "${v}" not in the schema`)];
  }
  if (s.oneOf && s.oneOf.every((b) => b.type === "object" && b.properties) && !s.properties) {
    const ours = branches(body);
    if (ours.length !== s.oneOf.length) return [`${name}: ${s.oneOf.length} branches in the schema, ${ours.length} in TypeScript`];
    return s.oneOf.flatMap((b, i) => objectProblems(`${name}[${i}]`, b, ours[i]!));
  }
  if (s.type === "object" && s.properties && !s.oneOf && !s.anyOf && !s.allOf) return objectProblems(name, s, body);
  return [];
}

test("every schema definition has its TypeScript type, and the two agree", () => {
  const seen = new Set<string>();
  const found: string[] = [];
  let checked = 0;
  for (const { file, doc } of schemas) {
    if (file === "LeadCall.json") continue;
    for (const [name, s] of Object.entries(doc.$defs ?? {})) {
      // The two maps, checked against ToolMap and HubEventDataMap below.
      if (name === "McpTools" || name === "HubEventData" || seen.has(name)) continue;
      seen.add(name);
      checked++;
      found.push(...problems(name, s).map((p) => `${file}: ${p}`));
    }
  }
  expect(found).toEqual([]);
  expect(checked).toBeGreaterThan(900);
});

test("every schema file reads alone once joined: each $ref names a def it holds", () => {
  const found: string[] = [];
  for (const { file } of schemas.filter((s) => s.file !== SHARED_DEFS)) {
    const doc = joined(file);
    const text = JSON.stringify(doc);
    for (const m of text.matchAll(/"\$ref":"([^"]*)"/g)) {
      const ref = m[1]!;
      if (!ref.startsWith("#/$defs/") || !(ref.slice("#/$defs/".length) in doc.$defs)) found.push(`${file}: ${ref}`);
    }
  }
  expect(found).toEqual([]);
});

// The apps tolerate newer names, but the JSON Schema validator in tests/compare checks the published list.
const publishedEventTypes = new Set(stringValues(joined("McpTools.json").$defs.HubEventType!)!);

test("events_list covers a PR put on hold without a state change", () => {
  const { hub, done } = testHub();
  try {
    const { train } = trainArea(hub);
    const at = new Date(hub.clock.now()).toISOString();
    const change = train.records.create({
      changeId: "", repo: "org/shop", projectRef: PROJECT, workstreamId: "W1",
      prUrl: "https://github.com/org/shop/pull/7", prNumber: 7, branch: "cart", headSha: "a".repeat(40),
      state: "ready", reviews: [], createdAt: at, updatedAt: at,
    });
    train.update(change.changeId, ["ready"], (c) => ({ ...c, lastError: HELD }));
    const page = events(hub).projectPage(PROJECT, undefined, undefined, false, 50);
    const types = page.events.map((e) => e.type);
    expect(types).toContain("change.held");
    expect(types.filter((type) => !publishedEventTypes.has(type))).toEqual([]);
  } finally {
    done();
  }
});

test("the published event types include the cloud's task, review, pairing and memory events", () => {
  const cloud = ["task.running", "task.kept", "review.choice", "review.cause_sent", "pair.wrong_codes", "memory.private_session"];
  expect(cloud.filter((type) => !publishedEventTypes.has(type))).toEqual([]);
});
