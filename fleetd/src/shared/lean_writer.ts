export const CODE_CHECKOUT = "FLEETD_CODE_CHECKOUT";
const RULE = "- Use code_question for definitions, callers, tests and line history in this checkout. Base: origin/";

export function writerRule(base: string, override?: string, fallback = process.env.FLEETD_LEAN_WRITERS) {
  return (override ?? fallback) === "1" ? `\n${RULE}${base}` : "";
}

export function writerBase(system?: string) {
  return system?.split("\n").findLast(line => line.startsWith(RULE))?.slice(RULE.length);
}
