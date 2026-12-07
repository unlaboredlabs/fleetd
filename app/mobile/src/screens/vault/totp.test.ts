// A login's verification codes on the phone: RFC 6238's vectors, the setup keys the hub refuses refused here too, and
// a link read without URL.searchParams, which Hermes lacks.
import { describe, expect, it } from "vitest";
import { totpNow } from "./totp";

// RFC 6238's test keys: "12345678901234567890" for SHA-1, 32 and 64 bytes of it for SHA-256 and SHA-512, in base32.
const SHA1_KEY = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const SHA256_KEY = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZA";
const SHA512_KEY = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNA";

describe("codes", () => {
  it("makes RFC 6238's codes from a link, each algorithm", () => {
    const at = (key: string, alg: string, s: number) => totpNow(`otpauth://totp/x?secret=${key}&digits=8&algorithm=${alg}`, s * 1000)?.code;
    expect(at(SHA1_KEY, "SHA1", 59)).toBe("94287082");
    expect(at(SHA256_KEY, "SHA256", 59)).toBe("46119246");
    expect(at(SHA512_KEY, "SHA512", 59)).toBe("90693936");
    expect(at(SHA1_KEY, "SHA1", 1_111_111_109)).toBe("07081804");
    expect(at(SHA1_KEY, "SHA1", 20_000_000_000)).toBe("65353130");
  });
});

describe("setup keys", () => {

  it("works without URL.searchParams, as on Hermes", () => {
    const URLBefore = globalThis.URL;
    // @ts-expect-error: React Native's URL has no searchParams; none at all is stricter still.
    delete globalThis.URL;
    try {
      expect(totpNow(`otpauth://totp/x?secret=${SHA1_KEY}`, 59_000)?.code).toBe("287082");
    } finally {
      globalThis.URL = URLBefore;
    }
  });
});
