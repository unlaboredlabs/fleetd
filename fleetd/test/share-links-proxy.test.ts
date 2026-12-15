import { expect, test } from "bun:test";
import { COOKIE, cookieEnd, header, read, refreshDue, sign, strip, verify } from "../src/hub/share_links/cookie.ts";
import {
  checkPreviewUrl,
  COOKIE_MS,
  enterUrl,
  lifeMinutes,
  MAX_MINUTES,
  NAME,
  newPreviewName,
  previewHostName,
  previewUrl,
  safePath,
} from "../src/hub/share_links/rules.ts";

test("the cookie: one link's, signed, ending, and never sent on", () => {
  const now = 1_000_000;
  const v = sign("s1", "abcdefabcdef", "p_abc", now + COOKIE_MS);
  expect(verify("s1", "abcdefabcdef", v, now)).toEqual({ personId: "p_abc", expMs: now + COOKIE_MS });
  expect(verify("s2", "abcdefabcdef", v, now)).toBeUndefined();
  expect(verify("s1", "bbbbbbbbbbbb", v, now)).toBeUndefined();
  expect(verify("s1", "abcdefabcdef", v, now + COOKIE_MS)).toBeUndefined();
  expect(verify("s1", "abcdefabcdef", v.replace(`.${now + COOKIE_MS}.`, `.${now + 2 * COOKIE_MS}.`), now)).toBeUndefined();
  expect(read(`a=1; ${COOKIE}=${v}; b=2`)).toBe(v);
  expect(strip(`a=1; ${COOKIE}=${v}; b=2`)).toBe("a=1; b=2");
  expect(strip(`${COOKIE}=${v}`)).toBeUndefined();
  expect(header(v, now + 60_000, now)).toBe(`${COOKIE}=${v}; Max-Age=60; Path=/; Secure; HttpOnly; SameSite=Lax`);
  expect(header(v, now + 60_000, now, false)).toBe(`fleetd_preview=${v}; Max-Age=60; Path=/; HttpOnly; SameSite=Lax`);
  expect(read(`fleetd_preview=${v}`)).toBeUndefined();
  expect(read(`fleetd_preview=${v}`, false)).toBe(v);
  expect(strip(`fleetd_preview=${v}; a=1`)).toBe("a=1");
  expect(cookieEnd(now, now + 10)).toBe(now + 10);
  expect(refreshDue(now + COOKIE_MS / 4, now, now + COOKIE_MS * 2)).toBe(true);
  expect(refreshDue(now + COOKIE_MS / 4, now, now + COOKIE_MS / 4)).toBe(false);
});

test("the rules: names, hosts, addresses, lives", () => {
  for (let i = 0; i < 100; i++) expect(newPreviewName()).toMatch(NAME);
  expect(previewHostName("abcdefabcdef.preview.example.com:443", "preview.example.com")).toBe("abcdefabcdef");
  expect(previewHostName("ABCDEFABCDEF.Preview.Example.com", "preview.example.com")).toBe("abcdefabcdef");
  expect(previewHostName("x.abcdefabcdef.preview.example.com", "preview.example.com")).toBeUndefined();
  expect(previewHostName("preview.example.com", "preview.example.com")).toBeUndefined();
  expect(previewHostName("abcdefabcdef.evilpreview.example.com", "preview.example.com")).toBeUndefined();
  expect(checkPreviewUrl("https://preview.example.com/")).toEqual({ url: "https://preview.example.com" });
  expect(checkPreviewUrl("http://localhost:4790")).toEqual({ url: "http://localhost:4790" });
  expect(checkPreviewUrl("http://preview.example.com")).toEqual({ why: "it must start with https://" });
  expect("why" in checkPreviewUrl("https://preview.example.com/x")).toBe(true);
  expect("why" in checkPreviewUrl("https://example.com", "https://ws.example.com")).toBe(true);
  expect("why" in checkPreviewUrl("https://ws.example.com", "https://ws.example.com")).toBe(true);
  expect(checkPreviewUrl("https://preview.example.com", "https://ws.example.com")).toEqual({ url: "https://preview.example.com" });
  expect(previewUrl("http://localhost:4790", "abcdefabcdef")).toBe("http://abcdefabcdef.localhost:4790");
  expect(enterUrl("https://p.example.com", "abcdefabcdef", "c0de", "/a?b=1")).toBe("https://abcdefabcdef.p.example.com/.fleetd/preview?code=c0de&to=%2Fa%3Fb%3D1");
  expect(safePath("//evil.com")).toBe("/");
  expect(safePath("https://evil.com")).toBe("/");
  expect(safePath("/\\evil.com")).toBe("/");
  // A browser drops a tab or newline from a Location, and `/<tab>/evil.com` is then `//evil.com`: another host.
  expect(new URL("/\t/evil.com", "https://k7.preview.example.com").host).toBe("evil.com");
  expect(safePath("/\t/evil.com")).toBe("/");
  expect(safePath("/\t\\evil.com")).toBe("/");
  expect(safePath("/a\u0000b")).toBe("/");
  expect(safePath("/ok?x")).toBe("/ok?x");
  expect(lifeMinutes(undefined)).toBe(120);
  expect(lifeMinutes(MAX_MINUTES + 1)).toBeUndefined();
  expect(lifeMinutes(0)).toBeUndefined();
});
