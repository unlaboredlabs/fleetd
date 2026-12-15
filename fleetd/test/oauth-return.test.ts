// fleetd's sign-in return page (shared/oauth_return.ts), as the cloud mounts it: it forwards only to a private
// plain-http workspace, always to its /oauth/callback, with the service's query as it came.
import { expect, test } from "bun:test";
import { RETURN_PAGE, returnOrigin, returnResponse, returnState } from "../src/shared/oauth_return.ts";

const NONCE = "n0nceN0nceN0nceN0nceN0nceN0nceN0nceN0nce12";

test("a return state carries the workspace's origin, and nothing but a private plain-http origin", () => {
  const st = returnState(NONCE, "http://devbox.tail1234.ts.net:4790");
  expect(st.startsWith(`${NONCE}.`)).toBe(true);
  expect(returnOrigin(st)).toBe("http://devbox.tail1234.ts.net:4790");
  expect(() => returnState(NONCE, "https://devbox.tail1234.ts.net")).toThrow();
  expect(() => returnState(NONCE, "http://example.com:4790")).toThrow();
  expect(() => returnState(NONCE, "http://user:pw@devbox:4790")).toThrow();
  const forged = (origin: string) => `${NONCE}.${Buffer.from(origin).toString("base64url")}`;
  for (const bad of [
    forged("http://evil.example.com"),
    forged("https://evil.example.com"),
    forged("http://devbox:4790/elsewhere"),
    forged("javascript:alert(1)"),
    // A second spelling of an origin isn't taken.
    forged("http://DEVBOX:4790"),
    `short.${Buffer.from("http://devbox:4790").toString("base64url")}`,
    NONCE,
    `${NONCE}.${"A".repeat(2000)}`,
  ]) {
    expect([bad.slice(0, 60), returnOrigin(bad)]).toEqual([bad.slice(0, 60), undefined]);
  }
});

test("the page refuses a missing or foreign state, and never shows the code", async () => {
  for (const url of [`${RETURN_PAGE}?code=secret-code`, `${RETURN_PAGE}?code=secret-code&state=${NONCE}.${Buffer.from("http://evil.example.com").toString("base64url")}`]) {
    const res = returnResponse(url);
    expect(res.status).toBe(400);
    expect(res.headers.get("location")).toBeNull();
    const html = await res.text();
    expect(html).toContain("Sign-in failed");
    expect(html).not.toContain("secret-code");
    expect(html).not.toContain("evil");
  }
});
