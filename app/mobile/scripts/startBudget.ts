// The phone app's start budget: what the app loads before its first screen, plus a whole-bundle cap, measured on the
// release iOS bundle (minified, before Hermes compiles it).
//
// Metro bundles the whole app into one main.jsbundle, with `inlineRequires: true` (metro.config.js), so modules behind
// `getComponent`, `lazyMount`, `setTimeout` (such as Chat's 1,200 ms preload after firstScreen), and unaccessed export
// getters do not evaluate at launch. `measureStart` walks the built bundle from Metro's entry `__r(...)` calls while
// skipping those deferred loaders and following only accessed getter properties, and also reports the whole bundle as
// `total` so a large library cannot arrive unnoticed. CI's mobile job fails when start grows past start-budget.json, when
// any lazy screen leaks back into start, or when the total bundle exceeds its backstop cap.
//
//   npm run start-budget
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import ts from "typescript";

const ROOT = resolve(import.meta.dirname, "..");

export interface BundleSize {
  /** Minified JavaScript bytes. */
  readonly bytes: number;
  /** Number of Metro `__d` modules. */
  readonly modules: number;
}

export interface StartBudgetConfig {
  /** What the app loads before its first screen. */
  readonly start: BundleSize;
  /** Whole-bundle backstop (not start). */
  readonly total: BundleSize;
  /** Modules that must stay out of start even if their size fits in headroom. */
  readonly lazy?: readonly string[];
}

export interface StartModule {
  readonly id: number;
  readonly source: string;
  readonly bytes: number;
  readonly chain: readonly string[];
}

export interface StartReport {
  readonly start: BundleSize;
  readonly total: BundleSize;
  readonly startModules: readonly StartModule[];
  /** Targets of `getComponent` or `lazyMount` that were also reached eagerly at start. */
  readonly leakedLazy: readonly StartModule[];
}

export interface IndexedSourceMap {
  readonly sections?: ReadonlyArray<{
    readonly offset: { readonly line: number };
    readonly map?: { readonly sources?: readonly string[] };
  }>;
}

interface ParsedModule {
  readonly id: number;
  readonly source: string;
  readonly deps: readonly number[];
  readonly code: string;
  readonly bytes: number;
}

interface DepUse {
  readonly depId: number;
  /** Accessed export name, or `"*"` when the whole module namespace is used. */
  readonly prop: string;
}

interface ModuleGraphInfo {
  readonly directUses: readonly DepUse[];
  readonly getters: ReadonlyMap<string, readonly DepUse[]>;
  readonly unnamedGetterUses: readonly DepUse[];
  readonly lazyTargets: readonly number[];
}

/** Normalizes a Metro sourcemap path (`"/src/screens/Chats.tsx"`) to a repo-relative path (`"src/screens/Chats.tsx"`). */
const normalizeSource = (raw: string | undefined, id: number): string => (raw === undefined || raw === "" ? `module#${String(id)}` : raw.replace(/^\/+/u, ""));

/** The modules a Metro bundle defines. */
export const modulesIn = (bundle: string): number => bundle.match(/^__d\(function/gmu)?.length ?? 0;

/** Parses every `__d(...)` module definition and entry `__r(...)` call from a Metro release bundle. */
export const parseBundle = (bundle: string, sourceMap?: IndexedSourceMap): { readonly modules: ReadonlyMap<number, ParsedModule>; readonly roots: readonly number[] } => {
  const lineToSource = new Map<number, string>();
  for (const section of sourceMap?.sections ?? []) {
    const src = section.map?.sources?.[0];
    if (src !== undefined) lineToSource.set(section.offset.line, src);
  }
  const lines = bundle.split("\n");
  const modules = new Map<number, ParsedModule>();
  const roots: number[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (line.startsWith("__d(function")) {
      const startLine = i;
      let endLine = i;
      while (endLine < lines.length && !/,\d+,\[[^\]]*\]\);$/u.test(lines[endLine]!)) endLine++;
      const code = lines.slice(startLine, endLine + 1).join("\n");
      const m = code.match(/,(\d+),\[([^\]]*)\]\);$/u);
      if (m !== null) {
        const id = Number(m[1]);
        const deps = m[2] === "" ? [] : m[2]!.split(",").map(Number);
        modules.set(id, { id, source: normalizeSource(lineToSource.get(startLine), id), deps, code, bytes: Buffer.byteLength(code) });
      }
      i = endLine + 1;
      continue;
    }
    const rootMatch = line.match(/^__r\((\d+)\);$/u);
    if (rootMatch !== null) roots.push(Number(rootMatch[1]));
    i++;
  }
  return { modules, roots };
};

/** Classifies a function literal as a deferred screen/preload loader (`getComponent`, `lazyMount`, `setTimeout`) or false. */
const lazyLoaderKind = (fnNode: ts.Node): "lazy" | "timeout" | false => {
  const parent = fnNode.parent;
  if (parent === undefined) return false;
  if (ts.isPropertyAssignment(parent) && ts.isIdentifier(parent.name) && parent.name.text === "getComponent") return "lazy";
  if (ts.isCallExpression(parent) && parent.arguments[0] === fnNode) {
    let callee: ts.Expression = parent.expression;
    while (ts.isParenthesizedExpression(callee)) callee = callee.expression;
    if (ts.isBinaryExpression(callee) && callee.operatorToken.kind === ts.SyntaxKind.CommaToken) callee = callee.right;
    if (ts.isPropertyAccessExpression(callee) && callee.name.text === "lazyMount") return "lazy";
    if (ts.isIdentifier(callee) && callee.text === "lazyMount") return "lazy";
    if (ts.isIdentifier(callee) && callee.text === "setTimeout") return "timeout";
  }
  return false;
};

/** Extracts the property name of an `Object.defineProperty(..., "Foo", { get() {} })` or `{ get Foo() {} }` getter. */
const getterExportName = (fnNode: ts.Node): string | null => {
  if (ts.isGetAccessorDeclaration(fnNode)) {
    return ts.isIdentifier(fnNode.name) || ts.isStringLiteral(fnNode.name) ? fnNode.name.text : null;
  }
  const parent = fnNode.parent;
  if (parent !== undefined && ts.isPropertyAssignment(parent) && ts.isIdentifier(parent.name) && parent.name.text === "get") {
    const obj = parent.parent;
    if (ts.isObjectLiteralExpression(obj)) {
      const call = obj.parent;
      if (call !== undefined && ts.isCallExpression(call) && call.arguments.length >= 3 && call.arguments[2] === obj && ts.isStringLiteral(call.arguments[1]!)) {
        return call.arguments[1]!.text;
      }
    }
  }
  return null;
};

const analyzeModule = (mod: ParsedModule): ModuleGraphInfo => {
  const directUses: DepUse[] = [];
  const getters = new Map<string, DepUse[]>();
  const unnamedGetterUses: DepUse[] = [];
  const lazyTargets: number[] = [];

  const sf = ts.createSourceFile("m.js", mod.code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const stmt = sf.statements[0];
  if (stmt === undefined || !ts.isExpressionStatement(stmt) || !ts.isCallExpression(stmt.expression)) {
    return { directUses, getters, unnamedGetterUses, lazyTargets };
  }
  const fn = stmt.expression.arguments[0];
  if (fn === undefined || !ts.isFunctionExpression(fn)) {
    return { directUses, getters, unnamedGetterUses, lazyTargets };
  }
  const param = (index: number): string => {
    const p = fn.parameters[index];
    return p !== undefined && ts.isIdentifier(p.name) ? p.name.text : "";
  };
  const reqNames = new Set([param(1), param(2), param(3)].filter((n) => n !== ""));
  const dName = param(6);

  const extractReq = (node: ts.Node): { readonly depId: number; readonly props: readonly string[] } | null => {
    if (!ts.isCallExpression(node) || !ts.isIdentifier(node.expression) || !reqNames.has(node.expression.text) || node.arguments.length < 1) return null;
    const arg = node.arguments[0]!;
    if (!ts.isElementAccessExpression(arg) || !ts.isIdentifier(arg.expression) || arg.expression.text !== dName || !ts.isNumericLiteral(arg.argumentExpression)) return null;
    const idx = Number(arg.argumentExpression.text);
    const depId = mod.deps[idx];
    if (depId === undefined) return null;
    const p = node.parent;
    if (p !== undefined && ts.isPropertyAccessExpression(p) && p.expression === node) return { depId, props: [p.name.text] };
    if (p !== undefined && ts.isVariableDeclaration(p) && p.initializer === node && ts.isObjectBindingPattern(p.name)) {
      const props: string[] = [];
      for (const el of p.name.elements) {
        if (el.dotDotDotToken !== undefined) return { depId, props: ["*"] };
        const name =
          el.propertyName !== undefined
            ? ts.isIdentifier(el.propertyName) || ts.isStringLiteral(el.propertyName)
              ? el.propertyName.text
              : null
            : ts.isIdentifier(el.name)
              ? el.name.text
              : null;
        if (name === null) return { depId, props: ["*"] };
        props.push(name);
      }
      return { depId, props };
    }
    return { depId, props: ["*"] };
  };

  interface WalkCtx {
    readonly lazy: "lazy" | "timeout" | false;
    readonly lazyDepth: number;
    readonly getterName: string | null;
    readonly inUnnamedGetter: boolean;
  }

  const pushUses = (target: DepUse[], depId: number, props: readonly string[]): void => {
    for (const prop of props) target.push({ depId, prop });
  };

  const walk = (node: ts.Node, ctx: WalkCtx): void => {
    const req = extractReq(node);
    if (req !== null) {
      if (ctx.lazy === "lazy") {
        if (ctx.lazyDepth === 1) lazyTargets.push(req.depId);
      } else if (ctx.lazy === false) {
        if (ctx.getterName !== null) {
          let list = getters.get(ctx.getterName);
          if (list === undefined) {
            list = [];
            getters.set(ctx.getterName, list);
          }
          pushUses(list, req.depId, req.props);
        } else if (ctx.inUnnamedGetter) {
          pushUses(unnamedGetterUses, req.depId, req.props);
        } else {
          pushUses(directUses, req.depId, req.props);
        }
      }
    }
    if ((ts.isFunctionLike(node) || ts.isGetAccessorDeclaration(node)) && node !== fn) {
      const kind = lazyLoaderKind(node);
      let nextCtx: WalkCtx;
      if (kind !== false) {
        nextCtx = { ...ctx, lazy: kind, lazyDepth: 1 };
      } else if (ctx.lazy !== false) {
        nextCtx = { ...ctx, lazyDepth: ctx.lazyDepth + 1 };
      } else {
        const gName = getterExportName(node);
        const unnamedGetter =
          gName === null &&
          ((node.parent !== undefined && ts.isPropertyAssignment(node.parent) && ts.isIdentifier(node.parent.name) && node.parent.name.text === "get") ||
            (ts.isMethodDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "get"));
        nextCtx = {
          ...ctx,
          getterName: gName ?? ctx.getterName,
          inUnnamedGetter: ctx.inUnnamedGetter || unnamedGetter,
        };
      }
      ts.forEachChild(node, (child) => walk(child, nextCtx));
      return;
    }
    ts.forEachChild(node, (child) => walk(child, ctx));
  };

  walk(fn.body, { lazy: false, lazyDepth: 0, getterName: null, inUnnamedGetter: false });
  return { directUses, getters, unnamedGetterUses, lazyTargets };
};

/**
 * Measures what a Metro release bundle loads at start (from entry `__r(...)` calls, honoring `inlineRequires` lazy
 * loaders and export getters) alongside the whole bundle's total size and module count.
 */
export const measureStart = (bundle: string, sourceMap?: IndexedSourceMap, totalBytes = Buffer.byteLength(bundle)): StartReport => {
  const { modules, roots } = parseBundle(bundle, sourceMap);
  const parsed = new Map<number, ModuleGraphInfo>();
  const allLazyTargets = new Set<number>();
  for (const mod of modules.values()) {
    const info = analyzeModule(mod);
    parsed.set(mod.id, info);
    for (const target of info.lazyTargets) allLazyTargets.add(target);
  }

  const visited = new Set<number>();
  const parentOf = new Map<number, number | null>();
  const visitedGetters = new Set<string>();
  const allGettersVisited = new Set<number>();
  const queue: Array<{ readonly kind: "mod"; readonly id: number } | { readonly kind: "getter"; readonly id: number; readonly prop: string } | { readonly kind: "unnamed"; readonly id: number }> = [];

  const touch = (id: number, prop: string, from: number | null): void => {
    if (!modules.has(id)) return;
    if (!visited.has(id)) {
      visited.add(id);
      parentOf.set(id, from);
      queue.push({ kind: "mod", id });
    }
    const info = parsed.get(id);
    if (info === undefined) return;
    if (prop === "*") {
      if (!allGettersVisited.has(id)) {
        allGettersVisited.add(id);
        for (const name of info.getters.keys()) {
          const key = `${String(id)}:${name}`;
          if (!visitedGetters.has(key)) {
            visitedGetters.add(key);
            queue.push({ kind: "getter", id, prop: name });
          }
        }
        if (info.unnamedGetterUses.length > 0) queue.push({ kind: "unnamed", id });
      }
    } else if (info.getters.has(prop)) {
      const key = `${String(id)}:${prop}`;
      if (!visitedGetters.has(key)) {
        visitedGetters.add(key);
        queue.push({ kind: "getter", id, prop });
      }
    }
  };

  for (const root of roots) touch(root, "*", null);
  while (queue.length > 0) {
    const item = queue.shift()!;
    const info = parsed.get(item.id);
    if (info === undefined) continue;
    const uses = item.kind === "mod" ? info.directUses : item.kind === "getter" ? (info.getters.get(item.prop) ?? []) : info.unnamedGetterUses;
    for (const u of uses) touch(u.depId, u.prop, item.id);
  }

  const chainOf = (id: number): readonly string[] => {
    const parts: string[] = [];
    let cur: number | null | undefined = id;
    const seen = new Set<number>();
    while (cur !== null && cur !== undefined && !seen.has(cur)) {
      seen.add(cur);
      parts.push(modules.get(cur)?.source ?? `module#${String(cur)}`);
      cur = parentOf.get(cur);
    }
    parts.reverse();
    return parts;
  };

  let startBytes = 0;
  const startModules: StartModule[] = [];
  for (const id of visited) {
    const mod = modules.get(id)!;
    startBytes += mod.bytes;
    startModules.push({ id, source: mod.source, bytes: mod.bytes, chain: chainOf(id) });
  }
  const leakedLazy = startModules.filter((m) => allLazyTargets.has(m.id));
  return {
    start: { bytes: startBytes, modules: startModules.length },
    total: { bytes: totalBytes, modules: modules.size },
    startModules,
    leakedLazy,
  };
};

/** What in `report` is over `budget` or leaked into start, in words; empty when it fits. */
export const overBudget = (report: StartReport, budget: StartBudgetConfig): string[] => {
  const issues: string[] = [];
  const reportedLeaks = new Set<string>();
  const startBySource = new Map(report.startModules.map((m) => [m.source, m]));

  for (const leaked of report.leakedLazy) {
    reportedLeaks.add(leaked.source);
    issues.push(`start eagerly loads lazy module ${leaked.source} (via ${leaked.chain.join(" -> ")})`);
  }
  for (const lazySource of budget.lazy ?? []) {
    if (reportedLeaks.has(lazySource)) continue;
    const found = startBySource.get(lazySource);
    if (found !== undefined) {
      reportedLeaks.add(lazySource);
      issues.push(`start eagerly loads lazy module ${found.source} (via ${found.chain.join(" -> ")})`);
    }
  }

  if (report.start.bytes > budget.start.bytes) {
    const biggest = [...report.startModules]
      .filter((m) => !m.source.startsWith("node_modules/"))
      .sort((a, b) => b.bytes - a.bytes)
      .slice(0, 5)
      .map((m) => `${m.source} (${String(m.bytes)} B)`)
      .join(", ");
    issues.push(`start is ${String(report.start.bytes)} bytes, over its ${String(budget.start.bytes)} (largest app modules in start: ${biggest})`);
  }
  if (report.start.modules > budget.start.modules) {
    issues.push(`start loads ${String(report.start.modules)} modules, over its ${String(budget.start.modules)}`);
  }
  if (report.total.bytes > budget.total.bytes) {
    issues.push(`total bundle (not start) is ${String(report.total.bytes)} bytes, over its ${String(budget.total.bytes)}`);
  }
  if (report.total.modules > budget.total.modules) {
    issues.push(`total bundle (not start) defines ${String(report.total.modules)} modules, over its ${String(budget.total.modules)}`);
  }
  return issues;
};

const main = (): void => {
  const out = mkdtempSync(join(tmpdir(), "start-budget-"));
  try {
    const file = join(out, "main.jsbundle");
    const mapFile = join(out, "main.jsbundle.map");
    execFileSync(
      "npx",
      ["expo", "export:embed", "--platform", "ios", "--dev", "false", "--minify", "true", "--bundle-output", file, "--sourcemap-output", mapFile, "--assets-dest", join(out, "assets")],
      { cwd: ROOT, stdio: ["ignore", "ignore", "inherit"] },
    );
    const bundle = readFileSync(file, "utf8");
    const sourceMap = JSON.parse(readFileSync(mapFile, "utf8")) as IndexedSourceMap;
    // Match the release bundle size without the trailing sourcemap/debugId comments added by `--sourcemap-output`.
    const totalBytes = Buffer.byteLength(bundle.replace(/(?:\n\/\/# (?:sourceMappingURL|debugId)=[^\n]*)+$/u, ""));
    const report = measureStart(bundle, sourceMap, totalBytes);
    const budget = JSON.parse(readFileSync(join(ROOT, "start-budget.json"), "utf8")) as StartBudgetConfig;
    console.log(
      `start: ${String(report.start.bytes)} bytes (budget ${String(budget.start.bytes)}), ${String(report.start.modules)} modules (budget ${String(budget.start.modules)})`,
    );
    console.log(
      `total bundle: ${String(report.total.bytes)} bytes (budget ${String(budget.total.bytes)}), ${String(report.total.modules)} modules (budget ${String(budget.total.modules)})`,
    );
    const over = overBudget(report, budget);
    for (const o of over) console.error(`start-budget: ${o} (start-budget.json)`);
    if (over.length > 0) process.exit(1);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
};

if (import.meta.main) main();
