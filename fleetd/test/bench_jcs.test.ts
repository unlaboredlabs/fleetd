import { expect, test } from "bun:test";
import { jcs } from "../src/hub/train/bench_jcs.ts";

test("RFC 8785 serializes numbers and strings as ECMAScript JSON without extra escapes", () => {
  const sample = JSON.parse(String.raw`{
    "numbers": [333333333.33333329, 1E30, 4.50, 2e-3, 0.000000000000000000000000001],
    "string": "\u20ac$\u000F\u000aA'\u0042\u0022\u005c\\\"\/",
    "literals": [null, true, false]
  }`);
  expect(jcs(sample)).toBe(String.raw`{"literals":[null,true,false],"numbers":[333333333.3333333,1e+30,4.5,0.002,1e-27],"string":"${"€"}$\u000f\nA'B\"\\\\\"/"}`);
  expect(jcs([-0, Number.MIN_VALUE, 1e-7, 1e-6, 1e20, 1e21])).toBe("[0,5e-324,1e-7,0.000001,100000000000000000000,1e+21]");
});

test("RFC 8785 sorts raw UTF-16 keys recursively, preserving array order", () => {
  const keys = { "€": 5, "\r": 1, "דּ": 7, "1": 2, "😀": 6, "\u0080": 3, "ö": 4 };
  expect(jcs({ z: [keys, { "2": true, "10": false }], a: [] })).toBe(
    '{"a":[],"z":[{"\\r":1,"1":2,"\u0080":3,"ö":4,"€":5,"😀":6,"דּ":7},{"10":false,"2":true}]}');
});

test("RFC 8785 refuses non-finite numbers and unpaired surrogates in keys and values", () => {
  for (const invalid of [NaN, Infinity, -Infinity, "\ud800", { "\udfff": true }]) expect(() => jcs(invalid)).toThrow();
});
