// Bots' browser profiles from before their sign-ins were kept in the workspace, the warm pool and the browser's install:
// a bot's profile on this machine's disk is imported once into the workspace by its lead's next session, then goes
// (one whose sign-ins were forgotten since only goes); one browser at a time runs on it; a machine without Chrome
// installs it. node-signins.test.ts has the sign-ins themselves.
import { afterEach, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Kept, keptDir, launch, readyKept } from "../src/node/browser/chrome.ts";
import { screenHooks } from "../src/node/browser/index.ts";
import { oldProfilesDir } from "../src/node/own_homes.ts";
import { chrome, driver, rig, signinsWorkspace, THREAD, wireSignins } from "./browser_rig.ts";
import { noSharedPlaywright, tempHome } from "./helpers.ts";

noSharedPlaywright();

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

test("a bot's profile from before is its own, one browser at a time, and keeps only sign-ins", async () => {
  const home = tempHome();
  cleanups.push(home.done);
  expect(keptDir(home.dir, "ada")).toBe(join(home.dir, "browser/kept/ada"));
  // One not moved yet from where it was before D310 stays the project's until it moves (own_homes.ts).
  mkdirSync(join(oldProfilesDir(home.dir), "old"), { recursive: true });
  expect(keptDir(home.dir, "old")).toBe(join(oldProfilesDir(home.dir), "old"));
  for (const name of ["", "..", "../ada", "a/b", ".hidden"]) expect(keptDir(home.dir, name)).toBeUndefined();
  const kept = new Kept(home.dir);
  const ada = kept.take("ada");
  expect(() => kept.take("ada")).toThrow("This bot's profile from before is open in another session");
  const bee = kept.take("bee");
  expect(ada.dir).not.toBe(bee.dir);
  // What a killed browser left: its lock, a cache, history, a saved password; and its cookies.
  const def = join(ada.dir, "Default");
  mkdirSync(join(def, "Cache/Cache_Data"), { recursive: true });
  writeFileSync(join(def, "Cache/Cache_Data/x"), "a page");
  for (const file of ["History", "Login Data", "Cookies"]) writeFileSync(join(def, file), "x");
  writeFileSync(join(def, "Preferences"), JSON.stringify({ intl: { accept_languages: "de" }, profile: { name: "x" } }));
  symlinkSync("devbox-123", join(ada.dir, "SingletonLock"));
  await readyKept(ada.dir);
  expect(existsSync(join(def, "Cookies"))).toBe(true);
  for (const gone of ["Cache", "History", "Login Data"]) expect(existsSync(join(def, gone))).toBe(false);
  expect(() => lstatSync(join(ada.dir, "SingletonLock"))).toThrow();
  const prefs = JSON.parse(readFileSync(join(def, "Preferences"), "utf8"));
  expect(prefs.credentials_enable_service).toBe(false);
  expect(prefs.profile).toEqual({ name: "x", password_manager_enabled: false });
  expect(prefs.autofill.profile_enabled).toBe(false);
  expect(prefs.intl.accept_languages).toBe("de");
  ada.release();
  ada.release();
  bee.release();
  expect(kept.locks()).toBe(0);
  expect(() => kept.take("ada").release()).not.toThrow();
});

/** A site that signs a browser in: /login sets a lasting cookie, / says whether it has one. */
function site() {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const signedIn = (req.headers.get("cookie") ?? "").includes("session=ada");
      const title = new URL(req.url).pathname === "/login" ? "Signed in" : signedIn ? "Welcome back" : "Signed out";
      const headers: Record<string, string> = { "content-type": "text/html" };
      if (new URL(req.url).pathname === "/login") headers["set-cookie"] = "session=ada; Max-Age=86400; Path=/";
      return new Response(`<html><head><title>${title}</title></head><body></body></html>`, { headers });
    },
  });
  cleanups.push(() => void server.stop(true));
  return `http://127.0.0.1:${server.port}`;
}

/** Opens a session for `thread`, visits `url`, waits for `title`. */
async function visit(r: Awaited<ReturnType<typeof rig>>, thread: string, url: string, title: string, asked: { clean?: boolean } = {}): Promise<void> {
  const started = await r.call("session_start", { purpose: "a visit", ...asked }, thread);
  if (started.error) throw new Error(started.error.message);
  const d = await driver(String(started.result!.cdp));
  try {
    const page = await d.page();
    await d.ok("Page.navigate", { url }, page);
    await d.until(page, "document.title", title);
  } finally {
    d.close();
  }
}

/** A profile as a bot's lead's sessions kept it before (D221): a browser on `dir` that signed in to `url`, closed. */
async function oldProfile(dir: string, url: string): Promise<void> {
  const b = await launch(chrome!, `${dir}-scratch`, false, dir);
  try {
    await b.cdp.call(undefined, "Target.createTarget", { url: `${url}/login` });
    for (const end = Date.now() + 10_000; Date.now() < end; await Bun.sleep(30)) {
      const got = (await b.cdp.call(undefined, "Storage.getCookies", {})) as { cookies: { name: string }[] };
      if (got.cookies.some((c) => c.name === "session")) break;
    }
  } finally {
    // Closed as a browser closes, so its cookies are on disk.
    await b.close();
  }
  expect(existsSync(join(dir, "Default"))).toBe(true);
}

test.skipIf(!chrome)("a bot's profile from before goes into the workspace once, from its lead's next session, and then goes", async () => {
  const r = await rig();
  cleanups.push(r.done);
  const url = site();
  const ws = signinsWorkspace();
  wireSignins(r, ws);
  const hooks = screenHooks(r.node, (thread) => !!r.broker.live(thread));
  const dir = keptDir(r.home, "proj-1")!;
  await oldProfile(dir, url);

  // Another agent of the bot doesn't open it: its session starts from the workspace's set, empty yet.
  await visit(r, "t-worker", url, "Signed out");
  await r.call("session_end", {}, "t-worker");
  expect(existsSync(dir)).toBe(true);
  // Nor does the lead's own clean browser.
  hooks.launched(THREAD, "assistant", "proj-1");
  await visit(r, THREAD, url, "Signed out", { clean: true });
  await r.call("session_end");
  expect(existsSync(dir)).toBe(true);
  // The lead's next session runs on it, signed in; its end saves the sign-ins to the workspace, and the profile goes.
  expect(r.broker.staysHere(THREAD)).toBe(true);
  await visit(r, THREAD, url, "Welcome back");
  await r.call("session_end");
  expect(ws.state.set?.cookies.map((c) => [c.name, c.value])).toEqual([["session", "ada"]]);
  // The profile goes once its browser has closed, after the answer.
  await r.broker.finished(THREAD);
  expect(existsSync(dir)).toBe(false);
  // Every session of the bot is signed in from the workspace now: the lead's, an agent's, a person's screen.
  await visit(r, THREAD, url, "Welcome back");
  await r.call("session_end");
  await visit(r, "t-worker", url, "Welcome back");
  await r.call("session_end", {}, "t-worker");
  r.broker.personScreen("person-key", "proj-1");
  await visit(r, "person-key", url, "Welcome back");
  await r.call("session_end", {}, "person-key");
  // A lead with repos is the bot's lead too, but isn't held here.
  hooks.launched("t-lead-repos", "lead", "proj-2");
  expect(r.broker.staysHere("t-lead-repos")).toBe(false);
  expect(r.broker.hasKept("t-lead-repos")).toBe(true);
  // The lead's claude exited: its browser ends, and it is no bot's lead any more.
  await visit(r, THREAD, url, "Welcome back");
  r.node.area("launch").ended(THREAD);
  for (let i = 0; i < 100 && r.broker.live(THREAD); i++) await Bun.sleep(20);
  expect(r.broker.live(THREAD)).toBeUndefined();
  expect(r.broker.hasKept(THREAD)).toBe(false);
}, 60_000);
