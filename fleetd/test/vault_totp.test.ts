// A login's one-time code setup key (src/hub/vault/fields.ts totpParams): the hub keeps only one it can make codes
// from. "3" passed as base32 once, and the phone then showed the raw key as the login's "Verification code".
import { afterEach, beforeEach, expect, test } from "bun:test";
import { totpCode } from "../src/hub/vault/fields.ts";
import { vaultHub, type VaultHub } from "./vault-kit.ts";

// RFC 6238's SHA-1 test key, "12345678901234567890", in base32.
const RFC_KEY = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";

test("RFC 6238's vectors, from a bare key and from an otpauth:// link", () => {
  expect(totpCode(`otpauth://totp/x?secret=${RFC_KEY}&digits=8`, 59_000)).toBe("94287082");
  expect(totpCode(`otpauth://totp/x?secret=${RFC_KEY}&digits=8`, 1_111_111_109_000)).toBe("07081804");
  expect(totpCode(RFC_KEY, 59_000)).toBe("287082");
  // As sites print it: lowercase, in groups.
  expect(totpCode("gezd gnbv gy3t qojq gezd gnbv gy3t qojq", 59_000)).toBe("287082");
});

let k: VaultHub;
beforeEach(async () => {
  k = vaultHub();
  await k.v.load();
});
afterEach(() => k.done());
