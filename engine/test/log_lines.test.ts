// No log line in src/ is handed a caught error whole: a Postgres error printed whole carries a row's values. It logs
// the error's message, as `failure(error)` and `error instanceof Error ? error.message : String(error)` do.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Glob } from "bun";

/** The text between the parenthesis at `open` and the one that closes it; strings and templates skipped whole. */
function inside(text: string, open: number): string {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (c === '"' || c === "'" || c === "`") {
      for (i++; i < text.length && text[i] !== c; i++) if (text[i] === "\\") i++;
    } else if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") {
      depth--;
      if (depth === 0) return text.slice(open + 1, i);
    }
  }
  return text.slice(open + 1);
}

/** Splits at the commas between arguments, not those inside a call, an object or a string. */
function args(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"' || c === "'" || c === "`") {
      for (i++; i < text.length && text[i] !== c; i++) if (text[i] === "\\") i++;
    } else if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") depth--;
    else if (c === "," && depth === 0) {
      out.push(text.slice(from, i).trim());
      from = i + 1;
    }
  }
  out.push(text.slice(from).trim());
  return out;
}

/**
 * The log calls of a file handed an error whole: a `console.*` argument that is a name a `catch` binds (`catch (e)`,
 * `.catch((e) =>`), or an error's usual name, alone or as an object's field.
 */
function wholeErrors(text: string): string[] {
  const caught = new Set(["e", "err", "error", "failed", "reason", "cause"]);
  for (const m of text.matchAll(/catch\s*\(\s*\(?\s*([A-Za-z_$][\w$]*)/g)) caught.add(m[1]!);
  const found: string[] = [];
  for (const m of text.matchAll(/console\.(?:error|warn|log|info|debug)\s*\(/g)) {
    const open = m.index + m[0].length - 1;
    const call = inside(text, open);
    for (const arg of args(call)) {
      const name = arg.replace(/^\{\s*|\s*\}$/g, "");
      const whole = caught.has(arg) || (arg.startsWith("{") && name.split(/\s*,\s*/).some((field) => caught.has(field) || caught.has(field.split(/\s*:\s*/)[1] ?? "")));
      if (whole) found.push(`line ${text.slice(0, open).split("\n").length}: console.${m[0].slice(8, -1).trim()}(${call.replace(/\s+/g, " ")})`);
    }
  }
  return found;
}

test("no log line in src/ is handed a caught error whole", () => {
  expect(wholeErrors('try {} catch (why) { console.error("a, b:", why); console.log(`c: ${why.message}`); }')).toEqual(['line 1: console.error("a, b:", why)']);
  const root = join(import.meta.dir, "..");
  const found = [...new Glob("src/**/*.ts").scanSync(root)].flatMap((file) => wholeErrors(readFileSync(join(root, file), "utf8")).map((line) => `${file} ${line}`));
  expect(found).toEqual([]);
});
