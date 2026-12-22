// fleetd's sign-in return page (shared/oauth_return.ts), as the cloud mounts it: it forwards only to a private
// plain-http workspace, always to its /oauth/callback, with the service's query as it came; at an address that names a
// workspace, only for that workspace.
import { expect, test } from "bun:test";
import { RETURN_PAGE, returnOrigin, returnPageFor, returnResponse, returnState } from "../src/shared/oauth_return.ts";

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

const WORKSPACE = "http://devbox.tail1234.ts.net:4790";
const part = (text: string) => Buffer.from(text).toString("base64url");

test("the address from before forwards by the state, as it did", () => {
  const st = returnState(NONCE, WORKSPACE);
  const res = returnResponse(`${RETURN_PAGE}?code=c-1&state=${st}`);
  expect([res.status, res.headers.get("location"), res.headers.get("cache-control")]).toEqual([302, `${WORKSPACE}/oauth/callback?code=c-1&state=${st}`, "no-store"]);
});

test("an address that names a workspace forwards only a sign-in of that workspace", async () => {
  const at = returnPageFor(WORKSPACE);
  expect(at).toBe(`${RETURN_PAGE}/${part(`${WORKSPACE}/`)}`);
  const st = returnState(NONCE, WORKSPACE);
  const res = returnResponse(`${at}?code=c-1&state=${st}`);
  expect([res.status, res.headers.get("location")]).toEqual([302, `${WORKSPACE}/oauth/callback?code=c-1&state=${st}`]);
  // A page mounted elsewhere reads its own path, as it is written: with a closing slash, or at the root.
  const own = "https://signin.example/back/";
  expect(returnPageFor(WORKSPACE, own)).toBe(`https://signin.example/back/${part(`${WORKSPACE}/`)}`);
  expect(returnResponse(`${returnPageFor(WORKSPACE, own)}?state=${st}`, own).status).toBe(302);
  expect(returnResponse(`${at}?state=${st}`, own).status).toBe(400);
  for (const mounted of [own, "https://signin.example/back", "https://signin.example/", "https://signin.example"]) {
    expect([mounted, returnResponse(`${mounted}?code=c-1&state=${st}`, mounted).headers.get("location")]).toEqual([mounted, `${WORKSPACE}/oauth/callback?code=c-1&state=${st}`]);
    expect([mounted, returnResponse(`${returnPageFor(WORKSPACE, mounted)}?code=c-1&state=${st}`, mounted).status]).toEqual([mounted, 302]);
    expect([mounted, returnResponse(`${returnPageFor("http://devbox-2:4790", mounted)}?code=c-1&state=${st}`, mounted).status]).toEqual([mounted, 400]);
  }

  for (const origin of ["https://devbox.tail1234.ts.net", "http://example.com:4790", "http://user:pw@devbox:4790", "http://devbox:4790/elsewhere"]) expect(() => returnPageFor(origin)).toThrow();
  const refusedAt = [
    // The state names another workspace, or none.
    `${at}?code=secret-code&state=${returnState(NONCE, "http://devbox-2.tail1234.ts.net:4790")}`,
    `${at}?code=secret-code&state=${returnState(NONCE, "http://devbox.tail1234.ts.net:4791")}`,
    `${at}?code=secret-code`,
    // The address names no workspace the page forwards to, or isn't written as returnPageFor writes it.
    ...[part("http://example.com/"), part(WORKSPACE), part(`${WORKSPACE}//`), part(`${WORKSPACE}/x/`), part("http://DEVBOX:4790/"), `${part(`${WORKSPACE}/`)}A`, `${part(`${WORKSPACE}/`)}/more`, "", "not%20base64"].map(
      (last) => `${RETURN_PAGE}/${last}?code=secret-code&state=${st}`,
    ),
    // Another path altogether.
    `https://accounts.fleetd.dev/oauth/elsewhere?code=secret-code&state=${st}`,
  ];
  for (const url of refusedAt) {
    const res = returnResponse(url);
    expect([url.slice(0, 120), res.status, res.headers.get("location")]).toEqual([url.slice(0, 120), 400, null]);
    const html = await res.text();
    expect(html).toContain("Sign-in failed");
    expect(html).not.toContain("secret-code");
  }
});
