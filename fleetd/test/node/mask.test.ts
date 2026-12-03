// node/mask.ts: the masker every report goes through, the thorough one a screen's recording scrubs with, and the
// recording's Scrub (browser/record.rs tests, ported).
import { expect, test } from "bun:test";
import { HIDDEN, Masker, Scrub } from "../../src/node/mask.ts";

const formEncoded = (v: string) =>
  [...Buffer.from(v)].map((b) => (b === 32 ? "+" : /[A-Za-z0-9*\-._]/.test(String.fromCharCode(b)) ? String.fromCharCode(b) : `%${b.toString(16).toUpperCase().padStart(2, "0")}`)).join("");
const percent = (v: string) => encodeURIComponent(v);
const htmlEscaped = (v: string) => v.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

test("two maskers together mask both and the longer form first", () => {
  const both = new Masker([["KEY", "abcd-1234"]]).and(Masker.thorough([["op://T/I/password", "abcd-1234-xyz"]]));
  expect(both.text("a abcd-1234-xyz b abcd-1234")).toBe("a ***op://T/I/password*** b ***KEY***");
  expect(new Masker().and(new Masker()).empty).toBe(true);
});

test("a thorough masker also catches what a script posts with plus for space", () => {
  const value = "it's a top secret!";
  const m = Masker.thorough([["CODE", value]]);
  const posted = `code=${percent(value).replaceAll("%20", "+")}`;
  expect(posted).toBe("code=it's+a+top+secret!");
  expect(m.text(posted)).toBe("code=***CODE***");
  expect(m.text(`code=${formEncoded(value)}`)).toBe("code=***CODE***");
});

test("a thorough masker also catches escaped and embedded encodings", () => {
  const value = 'hunter2<&>"pass word';
  const m = Masker.thorough([["LOGIN", value]]);
  expect(m.text(JSON.stringify({ v: value }))).not.toContain("hunter2");
  expect(m.text(`<input value="${htmlEscaped(value)}">`)).not.toContain("hunter2");
  expect(m.text(`user=a&pw=${formEncoded(value)}`)).not.toContain("hunter2");
  // btoa of a longer string the value sits in, at each alignment.
  for (const prefix of ["", "a", "ab", "abc"]) {
    const masked = m.text(Buffer.from(`${prefix}${value}${prefix}`).toString("base64"));
    expect(masked).toContain("***LOGIN***");
  }
  // The plain masker doesn't: it is for reports, where these forms would garble ordinary output less often.
  expect(new Masker([["LOGIN", value]]).text(JSON.stringify({ v: value }))).toContain("hunter2");
});

test("a recording scrubs a short value only where it is a field's whole value", () => {
  const scrub = new Scrub([["CVC", "123"], ["KEY", "sk_test_4242"]]);
  expect(scrub.text("123")).toBe("***CVC***");
  expect(scrub.text('<input value="123"> and 1234 and value=\'123\'')).toBe('<input value="***CVC***"> and 1234 and value=\'***CVC***\'');
  expect(scrub.text("order 123 of sk_test_4242")).toBe("order 123 of ***KEY***");
  expect(scrub.value({ cvc: "123", note: "x123", key: ["sk_test_4242"] })).toEqual({ cvc: "***CVC***", note: "x123", key: ["***KEY***"] });
  // Thorough: a page's JSON escaping of a filled value is scrubbed too.
  expect(new Scrub([["PW", 'a"b\\c-long']]).text(JSON.stringify('a"b\\c-long'))).toBe('"***PW***"');
});

test("a private key's PEM block is hidden whoever's it is, and an open one is held back in live text", () => {
  const body = Buffer.from("made-up filler, not a key ".repeat(4)).toString("base64").match(/.{1,64}/g)!.join("\n");
  const block = `-----BEGIN RSA PRIVATE KEY-----\n${body}\n-----END RSA PRIVATE KEY-----`;
  const m = new Masker();
  expect(m.text(`key:\n${block}\nafter`)).toBe(`key:\n${HIDDEN}\nafter`);
  // As JSON escapes it, and cut short at the end of a text.
  expect(m.text(JSON.stringify({ k: block }))).toBe(JSON.stringify({ k: HIDDEN }));
  expect(m.text(`cut: -----BEGIN PRIVATE KEY-----\n${body.slice(0, 30)}`)).toBe(`cut: ${HIDDEN}`);
  expect(m.text("-----BEGIN CERTIFICATE-----\nabc\n-----END CERTIFICATE-----")).toContain("abc");
  // Live text holds back an open block and what could become its header; a closed one goes.
  const open = `see -----BEGIN PRIVATE KEY-----\n${body.slice(0, 20)}`;
  expect(m.held(open)).toBe(open.length - 4);
  expect(m.held("ends ---")).toBe(3);
  expect(m.held(`${block} done`)).toBe(0);
});

test("a multi-line value is masked line by line, a line cut at its = padding too", () => {
  const value = ["-----BEGIN PRIVATE KEY-----", "QUJDREVGR0hJSktMTU5PUFFSU1RVVldY", "WVphYmNkZWZnaA==", "-----END PRIVATE KEY-----"].join("\n");
  const m = new Masker([["APP_KEY", value]]);
  // As `env | cut -d= -f1` prints it: the body lines, the last without its padding.
  expect(m.text("APP_KEY\nQUJDREVGR0hJSktMTU5PUFFSU1RVVldY\nWVphYmNkZWZnaA\n-----END PRIVATE KEY-----")).toBe("APP_KEY\n***APP_KEY***\n***APP_KEY***\n-----END PRIVATE KEY-----");
  expect(m.text(value)).toBe("***APP_KEY***");
  // A short line isn't masked wherever it appears.
  expect(new Masker([["V", "line one is long\nshort"]]).text("a short word")).toBe("a short word");
});

test("text that only names a private key's header is left as it is, and isn't held back in live text", () => {
  const m = new Masker();
  for (const prose of [
    "The parser expects -----BEGIN PRIVATE KEY----- but this file has an RSA header, so convert it",
    "convert -----BEGIN RSA PRIVATE KEY----- to -----BEGIN PRIVATE KEY----- with openssl",
    'grep -n "-----BEGIN PRIVATE KEY-----" src/keys.ts',
  ])
    expect(m.text(prose)).toBe(prose);
  // Held only while what follows could still be a key's body: a word could, words with a space between can't.
  expect(m.held("expects -----BEGIN PRIVATE KEY----- but")).toBe(31);
  expect(m.held("expects -----BEGIN PRIVATE KEY----- but this")).toBe(0);
  // A key's block cut short keeps the text after its body lines.
  const body = Buffer.from("made-up filler, not a key ".repeat(3)).toString("base64").match(/.{1,64}/g)!.join("\n");
  expect(m.text(`-----BEGIN PRIVATE KEY-----\n${body}\n(output cut)`)).toBe(`${HIDDEN}\n(output cut)`);
});

test("live text streamed in small pieces never cuts a secret in two, even where one line's end starts another", () => {
  // A value whose lines repeat: one line's end is another line's start.
  const filler = Buffer.from("not a real key, only filler for a test of fleetd's masking: ".repeat(7) + "end.").toString("base64").match(/.{1,64}/g)!;
  const key = ["-----BEGIN PRIVATE KEY-----", ...filler, "-----END PRIVATE KEY-----"].join("\n");
  const m = new Masker([["APP_KEY", key]]);
  for (const line of filler.slice(1, -1)) {
    for (const size of [1, 3, 5, 7]) {
      const said = `a line ${line} there`;
      // As the pump's flushDelta: hold back what could still be cut, mask what goes.
      let out = "";
      let buffered = "";
      for (const piece of said.match(new RegExp(`[\\s\\S]{1,${size}}`, "g"))!) {
        buffered += piece;
        const keep = m.held(buffered);
        out += m.text(buffered.slice(0, buffered.length - keep));
        buffered = buffered.slice(buffered.length - keep);
      }
      out += m.text(buffered);
      expect(out).toBe("a line ***APP_KEY*** there");
    }
  }
});

test("a private key is hidden however a tool prints its lines: numbered, indented, grepped, in a diff or joined by spaces", () => {
  const body = Buffer.from("made-up filler for the shapes test, not a key: ".repeat(5)).toString("base64").match(/.{1,64}/g)!;
  const lines = ["-----BEGIN PRIVATE KEY-----", ...body, "-----END PRIVATE KEY-----"];
  const shapes: Record<string, string> = {
    read: lines.map((l, i) => `${String(i + 1).padStart(6)}→${l}`).join("\n"),
    "cat -n": lines.map((l, i) => `${String(i + 1).padStart(6)}\t${l}`).join("\n"),
    "grep -n": lines.map((l, i) => `${i + 1}:${l}`).join("\n"),
    "grep -rn": lines.map((l, i) => `keys/app.pem:${i + 1}:${l}`).join("\n"),
    yaml: `data:\n  key: |\n${lines.map((l) => `    ${l}`).join("\n")}\nkind: Secret`,
    echo: lines.join(" "),
    crlf: lines.join("\r\n"),
    "git diff, removed": `diff --git a/app.pem b/app.pem\ndeleted file mode 100644\n--- a/app.pem\n+++ /dev/null\n@@ -1,${lines.length} +0,0 @@\n${lines.map((l) => `-${l}`).join("\n")}`,
    "git diff, added": `@@ -0,0 +1,${lines.length} @@\n${lines.map((l) => `+${l}`).join("\n")}`,
  };
  const m = new Masker();
  const leaked = (text: string) => body.filter((l) => text.includes(l.slice(0, 16)));
  for (const [shape, text] of Object.entries(shapes)) {
    for (const shown of [m.text(text), JSON.parse(m.text(JSON.stringify(text))) as string]) {
      expect({ shape, leaked: leaked(shown) }).toEqual({ shape, leaked: [] });
      expect(shown).toContain(HIDDEN);
    }
    // Streamed in small pieces as live text.
    let out = "";
    let buffered = "";
    for (const piece of text.match(/[\s\S]{1,6}/g)!) {
      buffered += piece;
      const keep = m.held(buffered);
      out += m.text(buffered.slice(0, buffered.length - keep));
      buffered = buffered.slice(buffered.length - keep);
    }
    out += m.text(buffered);
    expect({ shape, leaked: leaked(out) }).toEqual({ shape, leaked: [] });
  }
  expect(m.text(shapes.yaml!)).toBe(`data:\n  key: |\n    ${HIDDEN}\nkind: Secret`);
});

test("a long whitespace run after a key's header or line is matched in linear time, and the key still hidden", () => {
  const body = Buffer.from("made-up filler for the whitespace test, not a key: ".repeat(4)).toString("base64").match(/.{1,64}/g)!;
  const m = new Masker();
  const shapes = (n: number) => {
    const run = " ".repeat(n);
    return [
      `-----BEGIN PRIVATE KEY-----\n${run}.`,
      `-----BEGIN PRIVATE KEY-----\n${body[0]}\n${run}.`,
      // As JSON escapes a tab: the prefix's alternation over a long run.
      `-----BEGIN PRIVATE KEY-----\\n${body.join("\\n")}\\n${"\\t".repeat(n)}.`,
      `-----BEGIN PRIVATE KEY-----\n${body.join("\n")}${"\t".repeat(n)}`,
    ];
  };
  // Its growth, not a time budget a loaded machine could miss: the fastest of three tries at 30k and at 150k. Linear
  // takes ~5x as long for 5x the input, quadratic ~25x; a floor of 2 ms keeps a sub-millisecond base from counting. At
  // 150k an unbounded run also made the regex engine give up, so the key went through unmasked.
  const fastest = (text: string) => {
    let best = Infinity;
    for (let i = 0; i < 3; i++) {
      const started = performance.now();
      m.text(text);
      m.held(text);
      best = Math.min(best, performance.now() - started);
    }
    return best;
  };
  const [small, large] = [shapes(30_000), shapes(150_000)];
  for (const [i, text] of large.entries()) {
    expect(body.filter((l) => m.text(text).includes(l))).toEqual([]);
    const ratio = fastest(text) / Math.max(fastest(small[i]!), 2);
    expect({ shape: i, linear: ratio < 15 }).toEqual({ shape: i, linear: true });
  }
});

test("a piece of a value's line long enough to mask is masked wherever it shows, and a short one or prose is left", () => {
  const body = Buffer.from("made-up filler for the pieces test, not a key at all: ".repeat(4)).toString("base64").match(/.{1,64}/g)!;
  const value = ["-----BEGIN PRIVATE KEY-----", ...body, "-----END PRIVATE KEY-----"].join("\n");
  const m = new Masker([["APP_KEY", value], ["TOKEN", "made-up-token-Qx7Lw2Vb9Rt4"]]);
  const line = body[1]!;
  // `cut -c1-40`, `cut -c11-34` and `grep -o` of a line, and lines joined by `tr -d '\n'` then cut.
  expect(m.text(`APP_KEY=${line}`.slice(0, 40))).toBe("APP_KEY=***APP_KEY***");
  expect(m.text(`x ${line.slice(10, 34)} y`)).toBe("x ***APP_KEY*** y");
  expect(m.text(`${body[0]}${body[1]}${body[2]!.slice(0, 20)}`)).toBe("***APP_KEY***");
  expect(m.text(`${body[0]!.slice(30)}${body[1]!.slice(0, 30)}`)).toBe("***APP_KEY***");
  // As JSON holds it, and a single-line value's piece.
  expect(m.text(JSON.stringify({ out: `a\n${line.slice(5, 30)}\nb` }))).toBe(JSON.stringify({ out: "a\n***APP_KEY***\nb" }));
  expect(m.text("TOKEN=made-up-token-Qx7L")).toBe("TOKEN=***TOKEN***");
  // Under MIN_FRAGMENT characters, the key's armor and prose stay.
  expect(m.text(`short ${line.slice(0, 15)} piece`)).toBe(`short ${line.slice(0, 15)} piece`);
  expect(m.text("the BEGIN PRIVATE KEY header, a made-up token")).toBe("the BEGIN PRIVATE KEY header, a made-up token");
  expect(m.finds(line.slice(3, 20))).toBe(true);
  expect(m.finds(line.slice(3, 18))).toBe(false);
  // A thorough masker (a recording's) and two together keep the pieces.
  expect(Masker.thorough([["APP_KEY", value]]).text(line.slice(2, 22))).toBe("***APP_KEY***");
  expect(new Masker().and(new Masker([["APP_KEY", value]])).text(line.slice(2, 22))).toBe("***APP_KEY***");
});

test("live text streamed in small pieces never shows a piece of a value's line", () => {
  const body = Buffer.from("made-up filler for the live pieces test, not a key: ".repeat(4)).toString("base64").match(/.{1,64}/g)!;
  const m = new Masker([["APP_KEY", ["-----BEGIN PRIVATE KEY-----", ...body, "-----END PRIVATE KEY-----"].join("\n")]]);
  const windows = body.flatMap((l) => Array.from({ length: l.length - 15 }, (_, i) => l.slice(i, i + 16)));
  for (const said of [`cut: ${body[1]!.slice(0, 40)} then ${body[2]!.slice(7, 50)}.`, `joined ${body[0]}${body[1]!.slice(0, 20)} end`]) {
    for (const size of [1, 3, 7, 16]) {
      let out = "";
      let buffered = "";
      for (const piece of said.match(new RegExp(`[\\s\\S]{1,${size}}`, "g"))!) {
        buffered += piece;
        const keep = m.held(buffered);
        out += m.text(buffered.slice(0, buffered.length - keep));
        buffered = buffered.slice(buffered.length - keep);
      }
      out += m.text(buffered);
      expect({ size, out }).toEqual({ size, out: m.text(said) });
      expect(windows.filter((w) => out.includes(w))).toEqual([]);
    }
  }
});

test("pieces are found in time linear in the output's length", () => {
  const body = Buffer.from("made-up filler for the timing test, not a key: ".repeat(6)).toString("base64").match(/.{1,64}/g)!;
  const m = new Masker([["APP_KEY", body.join("\n")]]);
  // A long base64 run (an image a tool printed) is the worst case: every window is looked up.
  const output = (n: number) => Buffer.from("x".repeat(n)).toString("base64");
  const fastest = (text: string) => {
    let best = Infinity;
    for (let i = 0; i < 3; i++) {
      const started = performance.now();
      m.text(text);
      m.held(text);
      best = Math.min(best, performance.now() - started);
    }
    return best;
  };
  const ratio = fastest(output(1_500_000)) / Math.max(fastest(output(300_000)), 2);
  expect({ linear: ratio < 15 }).toEqual({ linear: true });
  expect(m.text(`${output(300_000)} ${body[2]!.slice(4, 30)}`)).toEndWith(" ***APP_KEY***");
});
