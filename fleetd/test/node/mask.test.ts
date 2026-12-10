// node/mask.ts: the masker every report goes through, the thorough one a screen's recording scrubs with, and the
// recording's Scrub (browser/record.rs tests, ported).
import { expect, test } from "bun:test";
import { HIDDEN, Masker } from "../../src/node/mask.ts";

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

test("multi-line secrets are masked in shell-escaped, literal-newline, and wrapped-base64 forms without false positives", () => {
  const body = Buffer.from("made-up filler for shell and base64 wrap tests, not a key: ".repeat(5) + "end.").toString("base64").match(/.{1,64}/g)!;
  const pem = ["-----BEGIN PRIVATE KEY-----", ...body, "-----END PRIVATE KEY-----"].join("\n");
  // A secret stored with literal `\n` and a short 10-char body line (between MIN_LINE=8 and MIN_FRAGMENT=16) plus a 5-char line (< MIN_LINE).
  const literalKey = ["-----BEGIN PRIVATE KEY-----", body[0]!, "short10chr", "tiny5", "-----END PRIVATE KEY-----"].join("\\n");
  const quoted = `line one with "quotes"\nand a\\backslash\tline`;
  const m = new Masker([
    ["APP_KEY", pem],
    ["LIT_KEY", literalKey],
    ["QUOTED", quoted],
  ]);

  // `printf %q` (`$'...\n...'`) and double-quoted with literal `\n`.
  const ansiC = `$'${pem.replaceAll("\n", "\\n")}'`;
  const doubleQuoted = `"${pem.replaceAll("\n", "\\n")}"`;
  for (const printed of [ansiC, doubleQuoted]) {
    const masked = m.text(printed);
    for (const line of body) expect(masked).not.toContain(line);
    expect(masked).toContain("***APP_KEY***");
  }
  expect(m.text(`QUOTED="${JSON.stringify(quoted).slice(1, -1)}"`)).toBe('QUOTED="***QUOTED***"');

  // Secret stored with literal `\n`: 10-char line is masked, PEM armor and 5-char line are left alone.
  expect(m.text("line: short10chr")).toBe("line: ***LIT_KEY***");
  expect(m.text("tiny5 stays")).toBe("tiny5 stays");
  expect(m.text("-----BEGIN PRIVATE KEY-----")).toBe("-----BEGIN PRIVATE KEY-----");
  expect(m.text("-----END PRIVATE KEY-----")).toBe("-----END PRIVATE KEY-----");

  // `base64` (76-col wrap) and `base64 -w 64` (64-col wrap) at all 3 byte alignments (0, 1, 2): every wrapped line >= 16 is masked.
  for (const prefix of ["", "a", "ab"]) {
    const b64 = Buffer.from(`${prefix}${pem}\n`, "utf8").toString("base64");
    for (const width of [76, 64]) {
      const wrapped = b64.match(new RegExp(`.{1,${width}}`, "g"))!.join("\n");
      const masked = m.text(wrapped);
      for (const line of wrapped.split("\n").slice(1, -1)) {
        expect(masked).not.toContain(line);
      }
      expect(masked).toContain("***APP_KEY***");
    }
  }

  // Secrets with single quotes and shell metacharacters as `shellQuote` (env.sh), bash/zsh `printf %q`, and `declare -p` print them.
  const sq = "abc'def12345\nxyz\"uvw67890";
  const meta = "p$ss!w@rd#12~x";
  const hashStart = "#secret1234";
  const comma = "abcd,efgh";
  const m2 = new Masker([["S1", sq], ["S2", meta], ["S3", hashStart], ["S4", comma]]);
  expect(m2.text(`export S1='${sq.replaceAll("'", "'\\''")}'`)).toBe("export S1='***S1***'");
  expect(m2.text(`$'abc\\'def12345\\nxyz"uvw67890'`)).toBe("$'***S1***'");
  expect(m2.text("p\\$ss\\!w@rd#12~x")).toBe("***S2***");
  expect(m2.text("p\\$ss!w@rd\\#12~x")).toBe("***S2***");
  expect(m2.text('declare -x V="p\\$ss!w@rd#12~x"')).toBe('declare -x V="***S2***"');
  expect(m2.text("\\#secret1234")).toBe("***S3***");
  expect(m2.text("abcd\\,efgh")).toBe("***S4***");
  const eqStart = new Masker([["S5", "=secret1234"]]);
  expect(eqStart.text("\\=secret1234")).toBe("***S5***");

  // jsonValue leaves unchanged pretty JSON and >2^53 integers untouched byte-for-byte.
  const pretty = '{\n  "name": "app",\n  "big": 12345678901234567890\n}';
  const obj = { out: pretty };
  expect(m2.jsonValue(obj)).toBe(obj);
  expect(m2.jsonValue(obj).out).toBe(pretty);

  // Short/medium secrets (12 bytes) in base64 at all 3 byte alignments (0, 1, 2).
  const shortSec = "p$ss!w@rd#12";
  const m3 = new Masker([["PASS", shortSec]]);
  for (const pre of ["", "a", "ab"]) {
    const b64 = Buffer.from(`${pre}export PASS='${shortSec}'\n`, "utf8").toString("base64");
    expect(m3.text(b64)).toContain("***PASS***");
  }

  // Binary/protobuf BLOB in-place masking preserves exact byte length.
  const blob = Buffer.from(`\x0a\x10${shortSec}\x12\x02ok`, "latin1");
  const origLen = blob.length;
  expect(m3.maskBytesInPlace(blob)).toBe(true);
  expect(blob.length).toBe(origLen);
  expect(blob.toString("latin1")).not.toContain(shortSec);
});

test("repeated masking, regex metacharacters, multibyte held lengths, and .and() keep caches consistent", () => {
  const regexMeta = "sec.*[a-z]+(foo|bar)$^\\?";
  const m = new Masker([
    ["EMOJI", "😀😀"], // 8 UTF-8 bytes, 4 UTF-16 code units
    ["ASCII", "abcdefg"], // 7 UTF-8 bytes, 7 UTF-16 code units
    ["REGEX", regexMeta],
  ]);
  // Exercise across the lazy quick-filter threshold and held prefix index.
  for (let i = 0; i < 6; i++) {
    expect(m.text("clean output with no secrets")).toBe("clean output with no secrets");
    expect(m.finds("clean output with no secrets")).toBe(false);
    expect(m.text(`val=${regexMeta}`)).toBe("val=***REGEX***");
    expect(m.finds(`val=${regexMeta}`)).toBe(true);
  }
  // `held()` uses UTF-16 length (not UTF-8 byte length) so a 5-char prefix of ASCII is held even beside 8-byte EMOJI.
  expect(m.held("pre abcde")).toBe(5);
  expect(m.held("pre 😀")).toBe(2);

  // Adding another masker via `.and()` invalidates both the quick-filter and held prefix caches.
  m.and(Masker.thorough([["ADDED", "extra<tag>&value"]]));
  expect(m.text("see extra&lt;tag&gt;&amp;value here")).toBe("see ***ADDED*** here");
  expect(m.finds("see extra&lt;tag&gt;&amp;value here")).toBe(true);
  expect(m.held("tail extra<tag")).toBe("extra<tag".length);
});
