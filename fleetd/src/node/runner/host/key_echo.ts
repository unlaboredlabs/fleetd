// Takes an endpoint's key out of what the endpoint answers, in case it repeats it: out of the texts of an answer, its
// thoughts, a tool's input and an error's words. Numbers, names of fields and the fields the protocol itself reads stay
// as they came. A streamed text is read as OpenCode puts it together, so a key cut across its pieces goes too: an end
// that may be the key's beginning waits for the text's next piece, or for the text's end. Everything else goes on at once.
type Json = Record<string, any>;
/** One piece of a streamed text: where it stands, which text it continues, and the part of the answer that text is of. */
type Piece = { in: Json; at: string; of: string; part: unknown };
type Waiting = Piece & { data: Json; event?: string; tail: string };

/** The fields that hold text; a list of strings goes by its own field's name. */
const TEXT = new Set(["delta", "text", "output_text", "content", "reasoning", "reasoning_content", "reasoning_text", "thinking", "summary", "refusal", "partial_json", "arguments", "input", "error", "message", "detail"]);
/** What an error's fields hold besides words. */
const PROTOCOL = new Set(["type", "code", "status", "param", "id", "model", "role", "object", "name"]);
/** What people type where an endpoint asks for no key. None is a secret, and each may be a word the model writes. */
const PLACEHOLDERS = new Set(["ollama", "lm-studio", "none", "null", "empty", "test", "dummy", "fake", "local", "placeholder", "no-key", "not-needed", "sk-no-key-required"]);

/** Every text in `value`. `all`: in an error each string but the protocol's is one, in a tool's input each string. */
function texts(value: Json, each: (holder: Json, at: string) => void, all?: "error" | "input", field = ""): void {
  for (const [at, inner] of Object.entries(value)) {
    const name = Array.isArray(value) ? field : at;
    if (typeof inner === "string") {
      if (all === "input" || TEXT.has(name) || (all === "error" && !PROTOCOL.has(name))) each(value, at);
    } else if (inner && typeof inner === "object") texts(inner, each, all ?? (name === "error" ? "error" : name === "input" || name === "arguments" ? "input" : undefined), name);
  }
}

/** The pieces of streamed text in one frame, of any kind of endpoint. */
function pieces(data: Json): Piece[] {
  if (typeof data.delta === "string") return [{ in: data, at: "delta", of: [data.type, data.item_id, data.output_index, data.content_index, data.summary_index].join(), part: data.output_index }];
  const found: Piece[] = [];
  const walk = (value: Json, of: string, part: unknown, field = ""): void => {
    for (const [at, inner] of Object.entries(value)) {
      const name = Array.isArray(value) ? field : at;
      const path = `${of}/${Array.isArray(value) ? (inner?.index ?? at) : at}`;
      if (typeof inner === "string") {
        if (TEXT.has(name)) found.push({ in: value, at, of: path, part });
      } else if (inner && typeof inner === "object") walk(inner, path, part, name);
    }
  };
  if (data.delta && typeof data.delta === "object") walk(data.delta, `block ${data.index}`, data.index);
  if (Array.isArray(data.choices)) for (const c of data.choices) if (c?.delta) walk(c.delta, `choice ${c.index}`, c.index);
  return found;
}

/** Whether `data` says that the text `p` is a piece of has ended. */
function ends(data: Json, p: Piece): boolean {
  if (Array.isArray(data.choices)) {
    // Nothing else ends a thought there: the answer or a tool begins. An answer goes on after a thought in between.
    const thought = /^choice \S+\/(?:reasoning|thinking)/u.test(p.of);
    return data.choices.some((c) => c?.index === p.part && (c.finish_reason || (thought && (c.delta?.content || c.delta?.tool_calls?.length))));
  }
  const type = String(data.type);
  if (type === "content_block_stop") return data.index === p.part;
  if (type.endsWith(".done")) return data.output_index === undefined || data.output_index === p.part;
  return /^(?:message_delta|message_stop|response\.(?:completed|incomplete|failed))$/u.test(type);
}

function json(text: string): Json | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === "object" ? (value as Json) : undefined;
  } catch {
    return undefined;
  }
}

/** `line`: what goes on for one line of a streamed answer; `end`: what still waited when it ended; `whole`: an
 * answer that isn't streamed, such as an error. */
export function withoutKey(key: string | undefined): { line(text: string): string[]; end(): string[]; whole(text: string): string } {
  if (key === undefined || key.length < 4 || PLACEHOLDERS.has(key.toLowerCase())) return { line: (text) => [text], end: () => [], whole: (text) => text };
  const open = new Map<string, Waiting>();
  /** An `event:` line, kept until its data: what waited goes before both. */
  let named: string | undefined;
  const clean = (text: string) => text.replaceAll(key, "…");
  /** How much of `text`'s end is a beginning of the key. */
  const begun = (text: string): number => {
    for (let n = Math.min(text.length, key.length - 1); n > 0; n--) if (key.startsWith(text.slice(-n))) return n;
    return 0;
  };
  /** What waited of the texts that `over` says have ended, each as a frame like the one it came in. */
  const release = (over: (w: Waiting) => boolean): string[] =>
    [...open].flatMap(([of, w]) => {
      if (!over(w)) return [];
      open.delete(of);
      for (const p of pieces(w.data)) p.in[p.at] = "";
      w.in[w.at] = w.tail;
      return [...(w.event === undefined ? [] : [w.event]), `data: ${JSON.stringify(w.data)}`, ""];
    });

  return {
    line(text) {
      const event = named;
      named = undefined;
      const head = event === undefined ? [] : [event];
      if (text.startsWith("event:")) {
        named = text;
        return head;
      }
      const start = /^data: ?/u.exec(text)?.[0] ?? "";
      const rest = text.slice(start.length);
      const data = json(rest);
      if (!data) return rest.trim() === "[DONE]" ? [...release(() => true), ...head, text] : [...head, start + clean(rest)];
      let changed = false;
      const put = (holder: Json, at: string, to: string) => {
        if (holder[at] === to) return;
        holder[at] = to;
        changed = true;
      };
      const streamed = pieces(data);
      texts(data, (holder, at) => {
        if (!streamed.some((p) => p.in === holder && p.at === at)) put(holder, at, clean(holder[at]));
      });
      for (const p of streamed) {
        const all = clean((open.get(p.of)?.tail ?? "") + p.in[p.at]);
        const keep = ends(data, p) ? 0 : begun(all);
        open.delete(p.of);
        put(p.in, p.at, all.slice(0, all.length - keep));
        if (keep > 0) open.set(p.of, { ...p, data, event, tail: all.slice(-keep) });
      }
      const out = changed ? start + JSON.stringify(data) : text;
      return [...release((w) => ends(data, w)), ...head, out];
    },
    end() {
      const rest = release(() => true);
      return [...(named === undefined ? [] : [named]), ...(rest.length > 0 ? ["", ...rest] : [])];
    },
    whole(text) {
      const data = json(text);
      if (!data) return clean(text);
      texts(data, (holder, at) => void (holder[at] = clean(holder[at])), "error");
      return JSON.stringify(data);
    },
  };
}
