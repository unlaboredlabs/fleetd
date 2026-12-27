// The least input a tool's schema takes, made from the schema itself: what its fields must hold and nothing more, and
// the field at `path` with what leads to it. A test calls every tool with one, so a new tool needs no line here; where
// the schema alone doesn't say enough, `sample` throws or the tool's decoder refuses it, and the test says which.
import { type JsonSchema, SCHEMAS } from "fleetd/tools";

const defs = SCHEMAS.$defs as Record<string, JsonSchema>;
const deref = (schema: JsonSchema): JsonSchema => (typeof schema.$ref === "string" ? deref(defs[schema.$ref.slice(schema.$ref.lastIndexOf("/") + 1)] as JsonSchema) : schema);

/** Tried in turn against a string's pattern and length. */
const TEXTS = [
  "a", "abcd1234", "2031-01-01T00:00:00.000Z", "2031-01-01", "W1", "T1", "D1", "F1", "Q1", "m1", "M1", "N1", "C1", "X1", "R1", "1234", "0", "/a", "a/b", "p_abcdefgh", "inv_abcdefgh", "fld_abcdef",
  `V${"0".repeat(32)}`, `M${"0".repeat(32)}`, `B${"0".repeat(32)}`, `vault:V${"0".repeat(32)}`, "0".repeat(40), "0".repeat(64), "https://a.example", "http://127.0.0.1:1", "https://github.com/a/b/pull/1", "au_abcdef", "ar_abcdef", "USD", "1x1", "op://a/b",
];

function text(schema: JsonSchema): string {
  const { pattern, minLength = 0, maxLength = Infinity } = schema as { pattern?: string; minLength?: number; maxLength?: number };
  const fits = [...TEXTS, "a".repeat(minLength)].find((t) => t.length >= minLength && t.length <= maxLength && (pattern === undefined || new RegExp(pattern).test(t)));
  if (fits === undefined) throw new Error(`no sample for the pattern ${pattern}, ${minLength} to ${maxLength} long: add one to TEXTS`);
  return fits;
}

/** The branch that leads to `path`, or the first. */
function branch(schema: JsonSchema, path: readonly string[] | undefined): JsonSchema | undefined {
  const branches = [...((schema.oneOf ?? []) as JsonSchema[]), ...((schema.anyOf ?? []) as JsonSchema[])].map(deref);
  const leads = (one: JsonSchema): boolean => {
    if (!path) return true;
    const properties = (one.properties ?? {}) as Record<string, JsonSchema>;
    if (path.length === 0 ? properties.machineId && properties.projectId : properties[path[0]!]) return true;
    return [...((one.oneOf ?? []) as JsonSchema[]), ...((one.anyOf ?? []) as JsonSchema[])].map(deref).some(leads);
  };
  return branches.find(leads);
}

/** The least `schema` takes; with `path`, that `at` is there, and stands where the path ends. */
export function sample(schema: JsonSchema, path?: readonly string[], at?: object): unknown {
  const s = deref(schema);
  if (s.const !== undefined) return s.const;
  if (Array.isArray(s.enum)) return s.enum[0];
  const chosen = branch(s, path);
  if (chosen && !s.properties) return sample(chosen, path, at);
  if (s.properties || s.type === "object") {
    const properties = (s.properties ?? {}) as Record<string, JsonSchema>;
    const out: Record<string, unknown> = chosen ? (sample(chosen, path, at) as Record<string, unknown>) : {};
    for (const name of (s.required ?? []) as string[]) out[name] ??= sample(properties[name] as JsonSchema);
    const next = path?.[0];
    if (next !== undefined && properties[next]) out[next] = sample(properties[next] as JsonSchema, path!.slice(1), at);
    return path?.length === 0 ? { ...out, ...at } : out;
  }
  const type = Array.isArray(s.type) ? s.type[0] : s.type;
  if (type === "array") return Array.from({ length: (s.minItems as number | undefined) ?? 0 }, () => sample(s.items as JsonSchema));
  if (type === "string") return text(s);
  if (type === "integer" || type === "number") return Math.max(1, (s.minimum as number | undefined) ?? 1);
  if (type === "boolean") return true;
  return {};
}
