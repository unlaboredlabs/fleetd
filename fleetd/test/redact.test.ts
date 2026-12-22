import { expect, test } from "bun:test";
import { holdsToken, keyLike, redact } from "../src/shared/redact.ts";

test("credentials are replaced by their shape", () => {
  const cases: [string, string][] = [
    ["export GH=ghp_abcdefghijklmnopqrstuvwxyz0123456789", "export GH=[secret]"],
    ["key fld_abcdefghijklmnopqrstuvwxyz234567abcdefghijklmnopqrst", "key [secret]"],
    ["ANTHROPIC_API_KEY=sk-ant-api03-AbCdEf0123456789_xyz", "ANTHROPIC_API_KEY=[secret]"],
    ["curl -H 'Authorization: Bearer abc123def456ghi789jkl'", "curl -H 'Authorization: Bearer [secret]'"],
    ["git clone https://bot:hunter2token@github.com/o/r", "git clone https://[secret]@github.com/o/r"],
    ["DATABASE_PASSWORD=s3cr3t-v4lue npm test", "DATABASE_PASSWORD=[secret] npm test"],
    ['{"api_key": "a1b2c3d4e5f6g7"}', '{"api_key": "[secret]"}'],
    ["aws AKIAABCDEFGHIJKLMNOP", "aws [secret]"],
  ];
  for (const [input, want] of cases) expect(redact(input)).toBe(want);
  const key = "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXk\n-----END OPENSSH PRIVATE KEY-----\nnext";
  expect(redact(key)).toBe("[secret]\nnext");
  expect(redact("-----BEGIN RSA PRIVATE KEY-----\nMIIE cut off")).toBe("[secret]");
});

test("holdsToken counts a literal value in a recognised format, not the words redact names a value by", () => {
  const literal = [`gh auth login --with-token <<< ghp_${"a".repeat(30)}`, `key sk-ant-${"b".repeat(20)}`, "aws AKIAABCDEFGHIJKLMNOP", "-----BEGIN RSA PRIVATE KEY-----\nMIIE"];
  for (const text of literal) expect([text, holdsToken(text)]).toEqual([text, true]);
  // The same test twice: it keeps no place in the text between calls.
  expect(holdsToken(literal[0]!)).toBe(true);
  const named = ["curl -H 'Authorization: Bearer abc123def456ghi789jkl'", "git clone https://bot:hunter2token@github.com/o/r", "DATABASE_PASSWORD=s3cr3t-v4lue npm test"];
  for (const text of named) expect([text, holdsToken(text), redact(text) !== text]).toEqual([text, false, true]);
});

test("keyLike names each credential by kind and where it starts, never its value", () => {
  const text = `ok ghp_${"a".repeat(30)} then Authorization: Bearer abcdefghijklmnop1234 and API_KEY=zz9zz9zz9zz9 and sk-ant-${"b".repeat(20)}`;
  const found = keyLike(text);
  expect(found.map((k) => k.kind)).toEqual(["github_token", "bearer", "assigned", "anthropic_key"]);
  expect(found[0]?.at).toBe(text.indexOf("ghp_"));
  expect(found[1]?.at).toBe(text.indexOf("abcdefghijklmnop1234"));
  expect(found[2]?.at).toBe(text.indexOf("zz9"));
  expect(JSON.stringify(found)).not.toContain("aaaa");
  expect(keyLike("nothing secret here, token: short")).toEqual([]);
});
