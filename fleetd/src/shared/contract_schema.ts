// The contracts' JSON Schemas as fleetd reads them: a schema file imported as text, parsed, and joined to the
// definitions the files share (schema/defs.json, through schema/defs.ts), so each is one self-contained schema as it
// was when every file held its own copies. Every schema file is imported as text, never as JSON: the bundler keeps one
// module per file, so a second loader for the same file makes the binary's copy a string or an object depending on
// which import it resolves first.
import defsText from "../../../app/desktop/src/shared/contracts/schema/defs.json" with { type: "text" };
import { selfContained } from "../../../app/desktop/src/shared/contracts/schema/defs.ts";
import { importedText } from "./imported_text.ts";

/** defs.json, parsed once. */
let shared: { $defs: Record<string, unknown> } | undefined;

/** A schema file imported `with { type: "text" }`, parsed and joined to the shared definitions. */
export function contractSchema<T extends object = { $defs: Record<string, unknown> }>(imported: unknown): T {
  shared ??= JSON.parse(importedText(defsText)) as { $defs: Record<string, unknown> };
  return selfContained(JSON.parse(importedText(imported)) as T, shared);
}
