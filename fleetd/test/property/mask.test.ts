// The secret masker (node/mask.ts) holds for any secrets in any text: whatever the values, however a tool shows them
// (as they are, base64, URL-safe base64, percent- or form-encoded, JSON- or HTML-escaped where a page shows them, a
// value of several lines whole, line by line or joined, a piece a tool cut, a private key's PEM block), and however
// the live text comes in pieces:
// - what goes out never shows a value, a form it was shown in, or any MIN_FRAGMENT-character piece of one;
// - masked as it streams (held back where a form could still be cut) equals masked whole;
// - masking again changes nothing.
import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { HIDDEN, Masker, MIN_FRAGMENT, MIN_LEN } from "../../src/node/mask.ts";
import { check } from "./fc.ts";

type Secret = [name: string, value: string];
const utf8 = (s: string) => Buffer.from(s, "utf8");

const TOKEN = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/_-";
const OTHER = " .=:@!$&'\"<>%#é中😀";
const tokenChars = fc.constantFrom(...TOKEN);
const anyChars = fc.constantFrom(...TOKEN, ...OTHER);

/** A key's body: base64 of random bytes, in lines of 64 as PEM and most key files wrap it. */
const wrapped = fc.uint8Array({ minLength: 40, maxLength: 160 }).map((b) => (Buffer.from(b).toString("base64").match(/.{1,64}/g) ?? []).join("\n"));

/** A secret's value: a token, a password with any characters, or a value of several lines. */
const value = fc.oneof(
  { weight: 4, arbitrary: fc.string({ unit: tokenChars, minLength: MIN_LEN, maxLength: 48 }) },
  { weight: 3, arbitrary: fc.string({ unit: anyChars, minLength: MIN_LEN, maxLength: 40 }).filter((v) => utf8(v).length >= MIN_LEN) },
  { weight: 2, arbitrary: wrapped },
);

/** Secrets named S0, S1…: no name holds a value's piece, so a mark never shows one. */
const secrets = fc.array(value, { minLength: 1, maxLength: 3 }).map((vs) => vs.map((v, i): Secret => [`S${i}`, v]));

const b64 = (v: string) => utf8(v).toString("base64");
const url = (v: string) => b64(v).replace(/\+/g, "-").replace(/\//g, "_");
const lines = (v: string) => v.split("\n");

/** The forms of a value every masker hides. */
const FORMS: Record<string, (v: string) => string> = {
  raw: (v) => v,
  base64: b64,
  base64url: url,
  "base64url unpadded": (v) => url(v).replace(/=+$/, ""),
  percent: encodeURIComponent,
  form: (v) => new URLSearchParams({ v }).toString().slice(2),
  "lines joined": (v) => lines(v).join(""),
  "lines CRLF": (v) => lines(v).join("\r\n"),
  "lines numbered": (v) => lines(v).map((l, i) => `${String(i + 1).padStart(6)}\t${l}`).join("\n"),
  "lines in JSON": (v) => JSON.stringify(lines(v).join("\n")).slice(1, -1),
};
/** The forms only a screen's recording masker (`Masker.thorough`) hides: where a page echoes or encodes a value. */
const THOROUGH: Record<string, (v: string) => string> = {
  ...FORMS,
  json: (v) => JSON.stringify(v).slice(1, -1),
  html: (v) => v.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!),
};

/** A piece a tool cut of the value's longest run (`cut -c`, `head -c`): MIN_FRAGMENT characters or more of it. */
const runsOf = (v: string) => [...v.matchAll(/[A-Za-z0-9+/_-]+/g)].map((m) => m[0]).filter((r) => r.length >= MIN_FRAGMENT);

/** Every MIN_FRAGMENT-character window of the value's runs: none of them may go out. */
const windows = (v: string) => runsOf(v).flatMap((r) => Array.from({ length: r.length - MIN_FRAGMENT + 1 }, (_, i) => r.slice(i, i + MIN_FRAGMENT)));

/** One appearance of secret `i`: a form of it, or a piece cut from one of its runs. */
type Shown = { secret: number; form: string } | { secret: number; cut: [number, number] };

const filler = fc.string({ unit: fc.constantFrom(...TOKEN.slice(0, 20), ...OTHER, "\n", "\t", "\\", " "), maxLength: 24 });

/** Text with the secrets shown in it, between filler. */
const textWith = (forms: Record<string, (v: string) => string>) =>
  secrets.chain((ss) =>
    fc
      .array(
        fc.tuple(
          filler,
          fc.oneof(
            fc.record({ secret: fc.nat(ss.length - 1), form: fc.constantFrom(...Object.keys(forms)) }),
            fc.record({ secret: fc.nat(ss.length - 1), cut: fc.tuple(fc.nat(), fc.nat()) }),
          ) as fc.Arbitrary<Shown>,
        ),
        { minLength: 1, maxLength: 5 },
      )
      .chain((parts) => filler.map((tail) => ({ ss, text: parts.map(([f, s]) => f + show(ss, s, forms)).join("") + tail }))),
  );

function show(ss: Secret[], s: Shown, forms: Record<string, (v: string) => string>): string {
  const v = ss[s.secret]![1];
  if ("form" in s) return forms[s.form]!(v);
  const run = runsOf(v).sort((a, b) => b.length - a.length)[0];
  if (!run) return v;
  const len = MIN_FRAGMENT + (s.cut[0] % (run.length - MIN_FRAGMENT + 1));
  const at = s.cut[1] % (run.length - len + 1);
  return run.slice(at, at + len);
}

/** What the text must not show once masked: each value, each form it was shown in, each piece of a run. */
function leaks(out: string, ss: Secret[], forms: Record<string, (v: string) => string>): string[] {
  const found: string[] = [];
  for (const [name, v] of ss) {
    for (const [form, f] of Object.entries(forms)) {
      const shown = f(v);
      // A form that differs from the value only by line breaks shows its lines, which `windows` covers.
      if (utf8(shown).length >= MIN_LEN && !form.startsWith("lines") && out.includes(shown)) found.push(`${name} ${form}: ${JSON.stringify(shown)}`);
    }
    for (const w of windows(v)) if (out.includes(w)) found.push(`${name} piece: ${w}`);
  }
  return found;
}

/** Live text as the node sends it (sessions/index.ts flushDelta): what has come so far, less what `held` keeps back
 * for the next piece, masked; the rest when the message ends. */
function streamed(m: Masker, text: string, cuts: number[]): string {
  const at = [...new Set(cuts.map((c) => c % (text.length + 1)))].sort((a, b) => a - b);
  let out = "";
  let pending = "";
  let from = 0;
  for (const to of [...at, text.length]) {
    pending += text.slice(from, to);
    from = to;
    const keep = m.held(pending);
    const send = pending.slice(0, pending.length - keep);
    pending = pending.slice(pending.length - keep);
    if (send) out += m.text(send);
  }
  return out + (pending ? m.text(pending) : "");
}

describe("the secret masker", () => {
  test("no value, form of one or piece of one goes out, in any text", () => {
    check(
      fc.property(textWith(FORMS), ({ ss, text }) => {
        expect(leaks(new Masker(ss).text(text), ss, FORMS)).toEqual([]);
      }),
      { runs: 300 },
    );
  });

  test("a recording's masker hides a value as a page shows it too: JSON- and HTML-escaped", () => {
    check(
      fc.property(textWith(THOROUGH), ({ ss, text }) => {
        expect(leaks(Masker.thorough(ss).text(text), ss, THOROUGH)).toEqual([]);
      }),
      { runs: 200 },
    );
  });

  test("masked as it streams, in pieces cut anywhere, equals masked whole", () => {
    check(
      fc.property(textWith(FORMS), fc.array(fc.nat(), { maxLength: 8 }), ({ ss, text }, cuts) => {
        const m = new Masker(ss);
        expect(streamed(m, text, cuts)).toBe(m.text(text));
      }),
      { runs: 300 },
    );
  });

  test("masking twice changes nothing more", () => {
    check(
      fc.property(textWith(THOROUGH), ({ ss, text }) => {
        for (const m of [new Masker(ss), Masker.thorough(ss)]) {
          const once = m.text(text);
          expect(m.text(once)).toBe(once);
        }
      }),
      { runs: 300 },
    );
  });

  // A private key's block, whoever's it is, as a tool prints it: its lines, `cat -n`'s numbers, a diff's `+`, YAML's
  // indent, JSON's escaped breaks, or `echo $KEY`'s spaces.
  const PREFIXES = ["", "  ", "+", "     1\t", "src/key.pem:3:"];
  const pem = fc
    .record({
      kind: fc.constantFrom("", "RSA ", "EC ", "OPENSSH "),
      body: wrapped,
      prefix: fc.constantFrom(...PREFIXES),
      br: fc.constantFrom("\n", "\r\n", "\\n", " "),
      end: fc.boolean(),
    })
    .map(({ kind, body, prefix, br, end }) => {
      const p = br === " " ? "" : prefix;
      const all = [`-----BEGIN ${kind}PRIVATE KEY-----`, ...lines(body), ...(end ? [`-----END ${kind}PRIVATE KEY-----`] : [])];
      return { body, text: all.map((l, i) => (i === 0 ? l : p + l)).join(br) };
    });

  test("a private key's PEM block is hidden whoever's it is, whole or streamed", () => {
    check(
      fc.property(pem, filler, filler, fc.array(fc.nat(), { maxLength: 6 }), (key, before, after, cuts) => {
        const m = new Masker([]);
        const text = `${before}\n${key.text}\n${after}`;
        const out = m.text(text);
        expect(out).toContain(HIDDEN);
        for (const l of lines(key.body)) if (l.length >= MIN_FRAGMENT) expect(out).not.toContain(l);
        expect(streamed(m, text, cuts)).toBe(out);
        expect(m.text(out)).toBe(out);
      }),
      { runs: 300 },
    );
  });
});

// Counterexamples the properties found, kept as plain tests.
describe("the secret masker, counterexamples", () => {
  test("two pieces of one run touching, cut where the first ends, stream as the one mark the whole text shows", () => {
    const m = new Masker([["S0", "YXqt6+TbkOFOcFpB4L7ZErQTGkS9R8NG8CgTwumVu9Ip6Bx17RZHIFNn"]]);
    const text = "YXqt6+TbkOFOcFpBYXqt6+TbkOFOcFpB";
    expect(m.text(text)).toBe("***S0***");
    expect(streamed(m, text, [17])).toBe("***S0***");
  });
});
