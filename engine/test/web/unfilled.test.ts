// What sign-in and Google answer where nothing private is there (src/plugs/sign_in.ts, a copy nobody filled): they refuse.
import { expect, test } from "bun:test";
import type { Asked, Service } from "../../src/area.ts";
import type * as Frame from "../../src/plugs.ts";
import type * as Plugs from "../../src/plugs/sign_in.ts";

const file = "../../src/plugs/sign_in.ts?unfilled";
const plugs = (await import(file)) as typeof Plugs;
const frame = "../../src/plugs.ts?unfilled-sign-in";
const { browserSession } = (await import(frame)) as typeof Frame;
const service = {} as Service;
const team = "11111111-1111-4111-8111-111111111111";

test("a session no private code vouches for is signed out, and a browser is nobody's", async () => {
  expect(plugs.webSession.filled()).toBe(false);
  expect(browserSession.filled()).toBe(false);
  expect(await browserSession(service, new Request("https://app.example.com/login/approve", { headers: { cookie: "__Host-fleetd_web=anything" } }))).toBeUndefined();

  const session = await plugs.webSession({} as never, service);
  if (!(session instanceof Response)) throw new Error("let through");
  expect([session.status, ((await session.json()) as { code: string }).code]).toEqual([401, "signed_out"]);

  const whose = await plugs.signedIn({} as Asked, service, team, "a person", "/back");
  if (!(whose instanceof Response)) throw new Error("let through");
  expect([whose.status, whose.headers.get("location")]).toEqual([403, null]);
});

test("Google isn't set up: closed, no call left, and no client", async () => {
  expect(await plugs.googleOpen(service, team)).toBe(false);
  expect(await plugs.countGoogleCall(service, team)).toBeUndefined();
  expect(() => plugs.composio(service)).toThrow("Google connections aren't set up here");
  expect(await plugs.eraseGoogleAccount(service, "an account")).toBeUndefined();
});
