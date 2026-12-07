// A lead's block that didn't show (it broke a rule, or this build can't draw it), as the words it holds: a table or
// checklist as plain lines, a chart as its labels and numbers, any other kind as its text fields. Never its JSON, and
// never markup: the caller draws these as plain text. The block failed its checks, so every field is read warily.
// Plain code with no imports: the desktop and the phone both draw it.

/** At most this many lines; a cut block ends in "…". */
const MAX_LINES = 60;
/** At most this many characters a line. */
const MAX_LINE = 300;

type Json = Record<string, unknown>;

const isObject = (v: unknown): v is Json => v !== null && typeof v === "object" && !Array.isArray(v);
const words = (v: unknown): string => (typeof v === "string" ? v.replace(/\s+/gu, " ").trim() : typeof v === "number" && Number.isFinite(v) ? String(v) : "");
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const row = (cells: unknown): string =>
  list(cells)
    .map(words)
    .join(" · ")
    .replace(/^( · )+|( · )+$/gu, "");

function lines(v: Json): string[] {
  const title = words(v.title);
  const out = title ? [title] : [];
  switch (v.kind) {
    case "table": {
      out.push(row(v.columns), ...list(v.rows).map(row));
      break;
    }
    case "checklist":
      for (const item of list(v.items)) {
        const text = isObject(item) ? words(item.text) : words(item);
        if (text) out.push(`${isObject(item) && item.done === true ? "☑" : "☐"} ${text}`);
      }
      break;
    case "chart": {
      const series = list(v.series).filter(isObject);
      const unit = words(v.unit);
      const named = series.length > 1;
      for (const [i, x] of list(v.x).entries()) {
        const values = series
          .map((s) => {
            const n = words(list(s.values)[i]);
            if (!n) return "";
            return `${named && words(s.name) ? `${words(s.name)} ` : ""}${n}${unit ? ` ${unit}` : ""}`;
          })
          .filter(Boolean);
        if (words(x) || values.length > 0) out.push(`${words(x)}: ${values.join(", ")}`);
      }
      break;
    }
    default:
      for (const [key, field] of Object.entries(v)) {
        if (key === "v" || key === "kind" || key === "title") continue;
        const text = Array.isArray(field) ? row(field) : words(field);
        if (text) out.push(text);
      }
  }
  return out.filter((l) => l !== "");
}

/** The block's words, one line each, from a fleetd-block fence's body; undefined when its JSON doesn't parse or holds none. */
export function blockText(json: string): string | undefined {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return undefined;
  }
  if (!isObject(value)) return undefined;
  const all = lines(value).map((l) => (l.length > MAX_LINE ? `${l.slice(0, MAX_LINE - 1)}…` : l));
  if (all.length === 0) return undefined;
  return (all.length > MAX_LINES ? [...all.slice(0, MAX_LINES - 1), "…"] : all).join("\n");
}
