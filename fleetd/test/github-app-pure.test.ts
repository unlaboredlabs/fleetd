import { expect, test } from "bun:test";
import { createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { jwt } from "../src/hub/github_app/app_rules.ts";

test("the App's JWT is RS256, issued a minute back for nine minutes, and verifies with its key", () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
  const token = jwt(pem, 42, 1_000_000);
  const [head, claims, sig] = token.split(".") as [string, string, string];
  expect(JSON.parse(Buffer.from(claims, "base64url").toString())).toEqual({ iat: 999_940, exp: 1_000_540, iss: "42" });
  expect(verify("sha256", Buffer.from(`${head}.${claims}`), createPublicKey(privateKey), Buffer.from(sig, "base64url"))).toBe(true);
  expect(() => jwt("not a key", 1, 0)).toThrow("isn't PEM");
});

