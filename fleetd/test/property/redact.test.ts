// Credential redaction (shared/redact.ts, which hub/redact.ts and hub/memory/redact.ts re-export) holds for any text:
// a token of each shape it knows, a `Bearer` token, a URL's user and password, a `NAME=value` whose name says secret,
// and a private key's block, wherever they sit among other words, never show once redacted.
import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { redact, SECRET } from "../../src/shared/redact.ts";
import { check } from "./fc.ts";

const LOWER = "abcdefghijklmnopqrstuvwxyz";
const UPPER = LOWER.toUpperCase();
const DIGITS = "0123456789";
const ALNUM = LOWER + UPPER + DIGITS;
const chars = (set: string, min: number, max: number) => fc.string({ unit: fc.constantFrom(...set), minLength: min, maxLength: max });

/** A credential of each shape redact knows, as its issuer makes it. */
const TOKENS: Record<string, fc.Arbitrary<string>> = {
  fleetd: chars("abcdefghijklmnopqrstuvwxyz234567", 16, 52).map((s) => `fld_${s}`),
  github: fc.tuple(fc.constantFrom("p", "o", "u", "s", "r"), chars(ALNUM, 20, 40)).map(([k, s]) => `gh${k}_${s}`),
  "github fine-grained": chars(`${ALNUM}_`, 20, 82).map((s) => `github_pat_${s}`),
  anthropic: chars(`${ALNUM}_-`, 16, 90).map((s) => `sk-ant-${s}`),
  openai: fc.tuple(fc.constantFrom("", "proj-"), chars(`${ALNUM}_-`, 20, 60)).map(([p, s]) => `sk-${p}${s}`),
  slack: fc.tuple(fc.constantFrom(..."abposr"), chars(`${ALNUM}-`, 10, 50)).map(([k, s]) => `xox${k}-${s}`),
  aws: fc.tuple(fc.constantFrom("AKIA", "ASIA"), chars(UPPER + DIGITS, 16, 16)).map(([p, s]) => p + s),
  google: chars(`${ALNUM}_-`, 35, 35).map((s) => `AIza${s}`),
  npm: chars(ALNUM, 36, 36).map((s) => `npm_${s}`),
  jwt: fc.tuple(chars(`${ALNUM}_-`, 8, 40), chars(`${ALNUM}_-`, 8, 60), chars(`${ALNUM}_-`, 8, 43)).map(([a, b, c]) => `eyJ${a}.${b}.${c}`),
  "private key": fc
    .tuple(fc.constantFrom("", "RSA ", "EC ", "OPENSSH ", "ENCRYPTED "), fc.uint8Array({ minLength: 24, maxLength: 120 }), fc.boolean())
    .map(([kind, b, end]) => {
      const body = (Buffer.from(b).toString("base64").match(/.{1,64}/g) ?? []).join("\n");
      return `-----BEGIN ${kind}PRIVATE KEY-----\n${body}${end ? `\n-----END ${kind}PRIVATE KEY-----` : ""}`;
    }),
};

/** A value given a name that says it is secret: what goes, and the text that shows it. */
type Assigned = { value: string; text: string };
const secretValue = fc
  .tuple(chars(`${ALNUM}._-!@#$%^&*+`, 7, 40), fc.constantFrom(...DIGITS), fc.nat())
  .map(([s, d, at]) => {
    const i = at % (s.length + 1);
    return s.slice(0, i) + d + s.slice(i);
  });
const ASSIGNED: Record<string, fc.Arbitrary<Assigned>> = {
  bearer: fc.tuple(fc.constantFrom("Bearer ", "bearer  ", "Authorization: Bearer "), chars(`${ALNUM}._~+/=-`, 16, 60)).map(([pre, value]) => ({ value, text: pre + value })),
  "URL user": fc
    .tuple(fc.constantFrom("https://", "git+ssh://", "postgres://"), chars(`${ALNUM}._-`, 1, 12), chars(`${ALNUM}._-!$`, 1, 30), chars(`${LOWER}.`, 1, 20))
    .map(([scheme, user, pass, host]) => ({ value: `${user}:${pass}`, text: `${scheme}${user}:${pass}@${host}` })),
  "NAME=value": fc
    .tuple(
      fc.constantFrom("DATABASE_PASSWORD", "api_key", "GITHUB_TOKEN", "client-secret", "passphrase", "sealed", "AWS_ACCESS_KEY", "privateKey", "credentials"),
      fc.constantFrom("=", ": ", " = ", '": "', "='"),
      secretValue,
    )
    .map(([name, sep, value]) => ({ value, text: `${name}${sep}${value}` })),
};

/** Words around them: anything, then a break a token's own characters don't continue. */
const filler = fc.string({ unit: fc.constantFrom(...LOWER.slice(0, 8), ...DIGITS.slice(0, 3), " ", "\n", "\t", ".", ",", ":", "(", ")", "/", "@", "'", '"', "é"), maxLength: 20 });
const before = filler.map((f) => ` ${f} `);
const after = filler.map((f) => ` ${f}`);

const shown = fc.array(
  fc.oneof(
    fc.constantFrom(...Object.keys(TOKENS)).chain((kind) => TOKENS[kind]!.map((t) => ({ kind, value: t, text: t }))),
    fc.constantFrom(...Object.keys(ASSIGNED)).chain((kind) => ASSIGNED[kind]!.map((a) => ({ kind, ...a }))),
  ),
  { minLength: 1, maxLength: 4 },
);

const textWith = fc.tuple(shown, fc.array(before, { minLength: 4, maxLength: 4 }), after).map(([items, pre, tail]) => ({
  items,
  text: items.map((it, i) => pre[i]! + it.text).join("") + tail,
}));

describe("credential redaction", () => {
  test("a credential of any known shape, anywhere in text, never shows once redacted", () => {
    check(
      fc.property(textWith, ({ items, text }) => {
        const out = redact(text);
        for (const it of items) expect({ kind: it.kind, shows: out.includes(it.value) }).toEqual({ kind: it.kind, shows: false });
        expect(out).toContain(SECRET);
      }),
      { runs: 1 },
    );
  });
});
