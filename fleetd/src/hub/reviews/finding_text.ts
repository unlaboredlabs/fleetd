// A review's structured findings in words, for the writer's "Fix your PR" message, the PR comment and review_read: the
// blocking ones numbered, each with where, what breaks and its evidence (a reproduction's test whole, for the writer
// to commit with the fix), then the non-blocking ones a line each, then the reviewer's summary. Pure.
import type { ReviewFinding } from "./verdict_input.ts";

/** A finding's place: `path:line`, `path:line-end`, the path alone, or nothing. */
export function where(f: Pick<ReviewFinding, "path" | "line" | "endLine">): string | undefined {
  if (f.path === undefined) return undefined;
  if (f.line === undefined) return f.path;
  return f.endLine !== undefined && f.endLine > f.line ? `${f.path}:${f.line}-${f.endLine}` : `${f.path}:${f.line}`;
}

const indent = (text: string, by: string) =>
  text
    .trimEnd()
    .split("\n")
    .map((l) => `${by}${l}`)
    .join("\n");

/** A fence that the text inside can't close. */
function fenced(text: string, lang = ""): string {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = "`".repeat(longest + 1);
  return `${fence}${lang}\n${text.trimEnd()}\n${fence}`;
}

/** One finding: its place and claim, then its evidence and reproduction, indented under it. `by` names who found it. */
export function findingText(f: ReviewFinding, n: number | undefined, by?: string): string {
  const at = where(f);
  const head = `${n === undefined ? "-" : `${n}.`} ${at !== undefined ? `\`${at}\`: ` : ""}${f.claim.trim()}${by ? ` (${by})` : ""}`;
  const lines = [head];
  if (f.evidence !== undefined) lines.push(indent(`Evidence: ${f.evidence.trim()}`, "   "));
  if (f.repro !== undefined) {
    lines.push(indent(`Reproduced at this head with \`${f.repro.command.trim()}\`:\n${fenced(f.repro.output)}`, "   "));
    if (f.repro.test !== undefined) lines.push(indent(`The failing test (commit it with the fix):\n${fenced(f.repro.test)}`, "   "));
  }
  return lines.join("\n");
}

/** A list of findings, blocking ones numbered first; `by` names each one's reviewer, when there are several. */
export function findingsText(findings: ReviewFinding[], by?: (f: ReviewFinding) => string | undefined): string {
  const blocking = findings.filter((f) => f.severity === "blocking");
  const rest = findings.filter((f) => f.severity !== "blocking");
  const parts: string[] = [];
  if (blocking.length > 0) parts.push(`Blocking:\n${blocking.map((f, i) => findingText(f, i + 1, by?.(f))).join("\n")}`);
  if (rest.length > 0) parts.push(`Non-blocking:\n${rest.map((f) => findingText(f, undefined, by?.(f))).join("\n")}`);
  return parts.join("\n\n");
}

/** A batch of findings formatted with their prompt ids (`F1: ...`), for one round checker. */
export function checkFindingsText(items: readonly { id: string; finding: ReviewFinding }[]): string {
  return items.map((item) => `${item.id}: ${findingText(item.finding, undefined).replace(/^-\s*/, "")}`).join("\n");
}

/** A verdict in words: its findings when it listed them, then its summary. An older verdict is its summary alone. */
export function verdictText(v: { summary: string; findings?: ReviewFinding[] }): string {
  if (v.findings === undefined || v.findings.length === 0) return v.summary;
  return `${findingsText(v.findings)}\n\n${v.summary}`;
}
