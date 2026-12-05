// The definitions more than one schema file uses are kept once, in defs.json; a file refers to one as
// "defs.json#/$defs/<Name>". Every reader joins the two through here, so what it reads (and what the hub serves, as
// MCP's tools/list) is one self-contained schema per file, as when each file held its own copies. Plain code with no
// imports: it is read by the hub, the apps' fixtures, the docs build and tests/compare (which fleetd-cloud's suite
// copies with this directory).

/** The shared definitions' file, beside the schema files that `$ref` it. */
export const SHARED_DEFS = "defs.json";

const SHARED_REF = `${SHARED_DEFS}#/$defs/`;
const OWN_REF = "#/$defs/";

type Defs = Record<string, unknown>;

/**
 * `doc` (a schema file, parsed) on its own: each `$ref` into defs.json points into its own `$defs` instead, which gain
 * every shared definition those refs reach, sorted by name with the file's own. `shared` is defs.json, parsed. Returns
 * a new document; neither argument is changed.
 */
export function selfContained<T extends object>(doc: T, shared: { $defs?: Defs }): T {
  const sharedDefs = shared.$defs ?? {};
  const pending: string[] = [];
  const seen = new Set<string>();
  // A ref starting `from` names a shared def: it becomes a ref into the document's own `$defs`.
  const rewrite = (value: unknown, from: string): unknown => {
    if (Array.isArray(value)) return value.map((item) => rewrite(item, from));
    if (value === null || typeof value !== "object") return value;
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if (key === "$ref" && typeof item === "string" && item.startsWith(from)) {
        const name = item.slice(from.length);
        if (!seen.has(name)) {
          seen.add(name);
          pending.push(name);
        }
        out[key] = OWN_REF + name;
      } else {
        out[key] = rewrite(item, from);
      }
    }
    return out;
  };
  const out = rewrite(doc, SHARED_REF) as Record<string, unknown>;
  const defs: Defs = { ...((out.$defs as Defs | undefined) ?? {}) };
  // Inside defs.json a ref is its own ("#/$defs/<Name>"): another shared def.
  for (let name = pending.pop(); name !== undefined; name = pending.pop()) {
    if (!Object.hasOwn(sharedDefs, name)) throw new Error(`schema: ${SHARED_DEFS} has no def ${name}`);
    if (Object.hasOwn(defs, name)) throw new Error(`schema: ${name} is both a file's own def and a shared one`);
    defs[name] = rewrite(sharedDefs[name], OWN_REF);
  }
  out.$defs = Object.fromEntries(Object.entries(defs).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  return out as T;
}
