// Takes an endpoint's key out of an answer it streams, in case the endpoint repeats it: whole in one line, or cut
// across the pieces of text that OpenCode puts together again. A line whose text may be the key's beginning waits for
// the next piece of that text; every other line goes on at once, as it came.
type Json = Record<string, any>;
type Line = { text: string; data?: Json; changed?: true };
/** One piece of streamed text: where it stands in its line, and which text it continues. */
type Piece = { line: Line; in: Json; at: string; of: string };

/** The fields of a delta that hold text OpenCode joins: an answer's, its reasoning's and a tool's input. */
const TEXT = new Set(["delta", "text", "content", "reasoning", "reasoning_content", "thinking", "summary", "refusal", "partial_json", "arguments"]);

/** A short key that is one plain word ("none", "ollama") is a placeholder, and may be a word the model writes. */
const placeholder = (key: string) => key.length < 4 || /^[a-z]{1,11}$/iu.test(key);

function pieces(line: Line): Piece[] {
  const { data } = line;
  if (!data) return [];
  const found: Piece[] = [];
  const walk = (value: Json, of: string, fields = Object.entries(value)): void => {
    for (const [at, inner] of fields) {
      const name = `${of}/${Array.isArray(value) ? (inner?.index ?? at) : at}`;
      if (typeof inner === "string") {
        if (inner && TEXT.has(at)) found.push({ line, in: value, at, of: name });
      } else if (inner && typeof inner === "object") walk(inner, name);
    }
  };
  if (data.delta !== undefined) walk(data, [data.item_id, data.output_index, data.content_index, data.summary_index, data.index].join(), [["delta", data.delta]]);
  if (Array.isArray(data.choices)) for (const c of data.choices) if (c?.delta) walk(c.delta, `choice ${c.index}`);
  return found;
}

const said = (line: Line) => (line.changed ? `data: ${JSON.stringify(line.data)}` : line.text);

/** How much of `text`'s end is a beginning of `key`. */
function begun(text: string, key: string): number {
  for (let n = Math.min(text.length, key.length - 1); n > 0; n--) if (key.startsWith(text.slice(-n))) return n;
  return 0;
}

/** `line`: what goes on for one line of the answer; `end`: what still waited when it ended. */
export function withoutKey(key: string | undefined): { line(text: string): string[]; end(): string[] } {
  if (key === undefined || placeholder(key)) return { line: (text) => [text], end: () => [] };
  let waiting: Line[] = [];
  let open = new Map<string, Piece[]>();
  const release = (count = waiting.length) => waiting.splice(0, count).map(said);

  /** `text`'s pieces so far with the key taken out, and of them those that may be its beginning. */
  const clean = (all: Piece[]): Piece[] => {
    for (;;) {
      const text = all.map((p) => p.in[p.at]).join("");
      const from = text.indexOf(key);
      const keep = from < 0 ? text.length - begun(text, key) : 0;
      let start = 0;
      const left: Piece[] = [];
      for (const p of all) {
        const own: string = p.in[p.at];
        const end = start + own.length;
        if (from < 0) {
          if (end > keep) left.push(p);
        } else if (end > from && start < from + key.length) {
          p.in[p.at] = own.slice(0, Math.max(0, from - start)) + (start <= from ? "…" : "") + own.slice(from + key.length - start);
          p.line.changed = true;
        }
        start = end;
      }
      if (from < 0) return left;
    }
  };

  return {
    line(text) {
      const line: Line = { text: text.replaceAll(key, "…") };
      if (!text.startsWith("data:")) {
        if (waiting.length === 0) return [line.text];
        waiting.push(line);
        return [];
      }
      try {
        line.data = JSON.parse(line.text.slice(5)) as Json;
      } catch {} // "[DONE]"
      waiting.push(line);
      const now = pieces(line);
      // Another text, or a line of none, ends the ones before; a sign of life doesn't.
      if (now.length === 0) {
        if (line.data?.type === "ping") return open.size === 0 ? release() : [];
        open = new Map();
        return release();
      }
      const next = new Map<string, Piece[]>();
      for (const p of now) next.set(p.of, [...(next.get(p.of) ?? open.get(p.of) ?? []), p]);
      open = new Map([...next].map(([of, all]) => [of, clean(all)] as const).filter(([, left]) => left.length > 0));
      const first = Math.min(...[...open.values()].map((left) => waiting.indexOf(left[0]!.line)));
      return release(Number.isFinite(first) ? first : waiting.length);
    },
    end: () => release(),
  };
}
