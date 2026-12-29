// Run from app/desktop after a frozen install. ESLint's own cache misses errors in an
// unchanged caller when a callee's return type changes. Keep only a green tree's
// input hashes and walk TypeScript's resolved imports backwards in all three projects.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { relative, resolve } from "node:path";

const require = createRequire(resolve("package.json"));
const ts = require("typescript");
const cache = "node_modules/.desktop-lint.json";
const hash = (data) => createHash("sha256").update(data).digest("hex");
const inputs = new Map();
const callers = new Map();
const global = new Set();

function project(config) {
  const { fileNames, options } = ts.getParsedCommandLineOfConfigFile(config, {}, ts.sys);
  const program = ts.createProgram(fileNames, options);
  for (const file of program.getSourceFiles()) {
    const name = relative(".", file.fileName);
    inputs.set(name, hash(file.text));
    // Scripts, declarations and module/global augmentations can affect files
    // without an import. A change anywhere below one invalidates the whole run.
    if (!ts.isExternalModule(file) || file.isDeclarationFile || file.moduleAugmentations.length) global.add(name);
    for (const ref of file.referencedFiles) global.add(relative(".", ts.resolveTripleslashReference(ref.fileName, file.fileName)));
  }
  // These compiler APIs include type-only imports, re-exports, import() and JSX's
  // implicit runtime. A TS upgrade that removes one must fail, never lose edges.
  program.forEachResolvedModule(({ resolvedModule }, _name, _mode, from) => {
    if (!resolvedModule) return;
    const target = relative(".", resolvedModule.resolvedFileName);
    if (!callers.has(target)) callers.set(target, new Set());
    callers.get(target).add(relative(".", from));
  });
}

const root = ts.readConfigFile("tsconfig.json", ts.sys.readFile).config;
for (const { path } of root.references) project(resolve(path));

// Only edits to existing ordinary modules can take the shortcut. A new or
// removed path might change resolution. Include packages, rules, settings,
// this script, and inputs outside the app, even those not linted themselves.
const files = execFileSync("git", ["ls-files", "-z"], { encoding: "utf8" }).split("\0").filter(Boolean);
const fixed = createHash("sha256").update(process.version).update(readFileSync(new URL(import.meta.url)));
for (const file of files) {
  fixed.update(file).update("\0");
  // CSS contents aren't linted or used to resolve types. Keep the path above
  // so adding, renaming or deleting a stylesheet still invalidates the cache.
  if (!inputs.has(file) && !file.endsWith(".css")) fixed.update(hash(readFileSync(file)));
}
const settings = fixed.digest("hex");
const previous = existsSync(cache) ? JSON.parse(readFileSync(cache, "utf8")) : {};
const changed = new Set();
let full = settings !== previous.settings || inputs.size !== Object.keys(previous.inputs ?? {}).length;
for (const [file, digest] of inputs) {
  if (!Object.hasOwn(previous.inputs ?? {}, file)) full = true;
  if (previous.inputs?.[file] !== digest) changed.add(file);
}
for (const file of changed) {
  if (global.has(file) || previous.globals?.includes(file)) full = true;
  for (const caller of callers.get(file) ?? []) changed.add(caller);
}

const run = (args) => execFileSync("pnpm", args, { stdio: "inherit" });
if (full) {
  console.log("Full desktop lint");
  run(["lint"]);
} else {
  const check = files.filter((file) => changed.has(file) && /\.[cm]?[jt]sx?$/.test(file));
  console.log(`Desktop lint: ${check.length} changed files and dependants`);
  if (check.length) run(["exec", "eslint", "--max-warnings", "0", "--no-warn-ignored", "--", ...check]);
}
writeFileSync(cache, JSON.stringify({ settings, inputs: Object.fromEntries(inputs), globals: [...global] }));
