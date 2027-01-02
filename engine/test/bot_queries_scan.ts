// Every statement in src/ on rows that each belong to a bot and that says of which nowhere, for the places no test runs
// (bot_queries.test.ts). What is put into a statement is followed where the code says it, a constant or a function that
// gives a piece of SQL; anything else stands as a value.
import { dirname, join, relative } from "node:path";
import { Glob } from "bun";
import ts from "../../fleetd/node_modules/typescript";
import { ENGINE } from "./bot_queries.ts";
import { unnamed } from "./bot_statement.ts";

/** `texts`: what it can be, one for each choice among its pieces. */
export type Query = { file: string; line: number; texts: string[]; everyBot: boolean };

const CHOICES = 16;
const VALUE = "${}";
const STATEMENT = /\b(?:select|insert into|delete from|update\s[^;]{1,80}?\sset)\b/i;

const sources = new Map<string, ts.SourceFile | undefined>();
async function load(files: Iterable<string>): Promise<ts.SourceFile[]> {
  const all: ts.SourceFile[] = [];
  for (const file of files) {
    const source = ts.createSourceFile(file, await Bun.file(join(ENGINE, file)).text(), ts.ScriptTarget.Latest, true);
    sources.set(file, source);
    all.push(source);
  }
  return all.sort((a, b) => (a.fileName < b.fileName ? -1 : 1));
}

/** What `name` stands for at the top of `source`, or in the file it is imported from. */
const declared = new Map<ts.SourceFile, Map<string, ts.Node>>();
function declarations(source: ts.SourceFile): Map<string, ts.Node> {
  let found = declared.get(source);
  if (found) return found;
  declared.set(source, (found = new Map()));
  for (const one of source.statements) {
    if (ts.isFunctionDeclaration(one) && one.name) found.set(one.name.text, one);
    else if (ts.isVariableStatement(one)) for (const d of one.declarationList.declarations) if (ts.isIdentifier(d.name) && d.initializer) found.set(d.name.text, d.initializer);
    if (!ts.isImportDeclaration(one) || !ts.isStringLiteral(one.moduleSpecifier) || !one.moduleSpecifier.text.startsWith(".")) continue;
    const from = relative(ENGINE, join(ENGINE, dirname(source.fileName), one.moduleSpecifier.text));
    const names = one.importClause?.namedBindings;
    if (names && ts.isNamedImports(names)) for (const n of names.elements) found.set(n.name.text, ts.factory.createStringLiteral(`${from}#${(n.propertyName ?? n.name).text}`));
  }
  return found;
}
const imported = (node: ts.Node | undefined): ts.Node | undefined => {
  if (!node || node.pos >= 0 || !ts.isStringLiteral(node)) return node;
  const [file, name] = node.text.split("#") as [string, string];
  const source = sources.get(file);
  return source && imported(declarations(source).get(name));
};
/** What the functions being followed were called with: their parameters stand for it. */
type Given = ReadonlyMap<ts.Node, { args: readonly ts.Expression[]; given: Given }>;
const NOTHING: Given = new Map();
/** The nearest declaration of `name` around `at`, and what was given where that stands. */
function meaning(at: ts.Node, name: string, given: Given): { node: ts.Node | undefined; given: Given } {
  for (let scope: ts.Node | undefined = at.parent; scope; scope = scope.parent) {
    if (ts.isSourceFile(scope)) return { node: imported(declarations(scope).get(name)), given };
    if (ts.isFunctionLike(scope) && scope.parameters.some((p) => p.name.getText().match(/\w+/g)?.includes(name))) {
      const i = scope.parameters.findIndex((p) => p.name.getText() === name);
      const call = given.get(scope);
      const arg = call?.args[i];
      return arg ? { node: arg, given: call!.given } : { node: call && scope.parameters[i]?.initializer, given };
    }
    if (!ts.isBlock(scope)) continue;
    for (const one of scope.statements) {
      if (ts.isFunctionDeclaration(one) && one.name?.text === name) return { node: one, given };
      if (ts.isVariableStatement(one)) for (const d of one.declarationList.declarations) if (ts.isIdentifier(d.name) && d.name.text === name) return { node: d.initializer, given };
    }
  }
  return { node: undefined, given };
}

/** Whether `node` stands in a template written with `name`. */
const isTag = (node: ts.Node, name: string): boolean => {
  for (let p = node.parent; p; p = p.parent) if (ts.isTaggedTemplateExpression(p)) return p.tag.getText().split("<")[0] === name;
  return false;
};

/** The pieces some query took in: no statements of their own. */
const taken = new Set<ts.Node>();

/** What `node` can put into a statement as SQL, or undefined for a value. `raw`: into one made of plain text, where a string is SQL too. */
function piece(node: ts.Node | undefined, given: Given, raw: boolean, depth = 0): string[] | undefined {
  if (!node || depth > 12) return undefined;
  const at = (next: ts.Node | undefined, by = given, text = raw) => piece(next, by, text, depth + 1);
  const named = (name: string) => { const found = meaning(node, name, given); return at(found.node, found.given); };
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node) || ts.isSatisfiesExpression(node)) return at(node.expression);
  if (ts.isTaggedTemplateExpression(node)) return (taken.add(node), written(node.template, given, false, depth));
  if (ts.isTemplateExpression(node) || ts.isNoSubstitutionTemplateLiteral(node)) return raw ? (taken.add(node), written(node, given, true, depth)) : undefined;
  if (ts.isStringLiteral(node)) return raw ? (taken.add(node), [node.text]) : undefined;
  if (ts.isConditionalExpression(node)) {
    const [yes, no] = [at(node.whenTrue), at(node.whenFalse)];
    return yes || no ? [...(yes ?? [VALUE]), ...(no ?? [VALUE])] : undefined;
  }
  if (ts.isIdentifier(node)) return named(node.text);
  if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)) {
    const held = meaning(node, node.expression.text, given).node;
    const object = held && (ts.isAsExpression(held) ? held.expression : held);
    const own = object && ts.isObjectLiteralExpression(object) ? object.properties.find((p) => p.name?.getText() === node.name.text) : undefined;
    return own && ts.isPropertyAssignment(own) ? at(own.initializer) : undefined;
  }
  if (ts.isCallExpression(node)) {
    // `tx.unsafe(text)` is its text, `tx("tasks")` that name; a function is what it gives.
    if (ts.isPropertyAccessExpression(node.expression)) return node.expression.name.text === "unsafe" ? at(node.arguments[0], given, true) : undefined;
    if (!ts.isIdentifier(node.expression)) return undefined;
    const { node: work, given: around } = meaning(node, node.expression.text, given);
    if (!work) return isTag(node, node.expression.text) ? at(node.arguments[0], given, true) : undefined;
    return ts.isFunctionLike(work) ? at(work, new Map([...around, [work, { args: node.arguments, given }]])) : undefined;
  }
  if (ts.isArrowFunction(node) && !ts.isBlock(node.body)) return at(node.body);
  if (ts.isFunctionLike(node) && "body" in node && node.body) {
    const gives: string[] = [];
    const look = (n: ts.Node): void => {
      if (ts.isReturnStatement(n)) gives.push(...(at(n.expression) ?? []));
      else if (!ts.isFunctionLike(n)) ts.forEachChild(n, look);
    };
    ts.forEachChild(node.body as ts.Node, look);
    return gives.length > 0 ? gives : undefined;
  }
  return undefined;
}

function written(template: ts.TemplateLiteral, given: Given, raw: boolean, depth = 0): string[] {
  if (ts.isNoSubstitutionTemplateLiteral(template)) return [template.text];
  let texts = [template.head.text];
  for (const span of template.templateSpans) {
    const choices = [...new Set(piece(span.expression, given, raw, depth + 1) ?? [VALUE])];
    texts = texts.flatMap((text) => choices.map((one) => text + one + span.literal.text)).slice(0, CHOICES);
  }
  return texts;
}

/** Whether `node` is in the work handed to `forEveryBot`, to `forAll`, or to `viewing` as the system. */
function forEvery(node: ts.Node): boolean {
  for (let p: ts.Node | undefined = node.parent; p; p = p.parent) {
    if (!ts.isCallExpression(p)) continue;
    const called = p.expression.getText();
    if (called === "forEveryBot" || called === "forAll" || called === "seeingAll" || (called === "viewing" && /^(bySystem|every\w*)\b/.test(p.arguments[0]?.getText() ?? ""))) return true;
  }
  return false;
}

/** The statements in `files` that leave a bot's rows unnamed, or those of a table that can't be read here: it may be a bot's. */
export async function queries(files: Iterable<string> = new Glob("src/**/*.ts").scanSync({ cwd: ENGINE, followSymlinks: true })): Promise<Query[]> {
  const found: { node: ts.Node; query: Query }[] = [];
  for (const source of await load(files)) {
    const visit = (node: ts.Node): void => {
      const literal = ts.isTaggedTemplateExpression(node) ? node.template : ts.isStringLiteral(node) || ts.isTemplateExpression(node) || ts.isNoSubstitutionTemplateLiteral(node) ? node : undefined;
      const own = literal?.getText() ?? "";
      if (literal && !(ts.isTaggedTemplateExpression(node.parent) && node.parent.template === node) && /\b(select|insert into|update|delete from)\b/i.test(own)) {
        const texts = ts.isStringLiteral(literal) ? [literal.text] : written(literal as ts.TemplateLiteral, NOTHING, !ts.isTaggedTemplateExpression(node));
        if (texts.some((text) => STATEMENT.test(text) && unnamed(text).length > 0)) {
          const line = source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
          found.push({ node, query: { file: source.fileName, line, texts, everyBot: forEvery(node) } });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return found.filter(({ node }) => !taken.has(node)).map(({ query }) => query);
}
