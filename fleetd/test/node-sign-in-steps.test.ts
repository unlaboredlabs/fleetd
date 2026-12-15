import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { NodeBoxKey } from "../src/node/identity.ts";
import { publicKeyOf, seal } from "../src/shared/sealed_box.ts";
import { chrome, driver, eventually, forms, formValue, rig, testTls } from "./browser_rig.ts";

setDefaultTimeout(45_000);
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

const USER = "ada@login.devbox.test";
const PASSWORD = 'Steps+Pw &q<9"';

const page = (title: string, body: string) => `<html><head><title>${title}</title></head><body>${body}</body></html>`;
const SIGNED_IN = page("Signed in", "<h1>Signed in</h1>");

function sites() {
  const bodies: { host: string; path: string; body: string }[] = [];
  const routes: Record<string, string> = {
    // A remembered user: the password alone; a newsletter box below it.
    "GET /r": page(
      "Welcome back",
      "<p>Welcome back</p><form method=post action=/r/pwd><input type=password id=pw name=pw><button>Sign in</button></form><form method=post action=/newsletter><input type=email name=newsletter_email></form>",
    ),
    "POST /r/pwd": page("Signed in", "<h1>Signed in</h1><form method=post action=/newsletter><input type=email name=user_email></form>"),
    // A login in a same-site frame: email, then the password page in the frame.
    "GET /i": page("Account", '<h1>Account</h1><input hidden id=user><iframe src="/i/frame" style="width:400px;height:300px"></iframe>'),
    "GET /i/frame": page("Frame", "<form method=post action=/i/user><input id=user name=user autocomplete=username><button>Next</button></form>"),
    "POST /i/user": page("Frame password", `<div id=slot></div><script>setTimeout(() => { slot.innerHTML = '<form method=post action=/i/pwd><input type=password name=pw><button>Sign in</button></form>'; }, 800);</script>`),
    "POST /i/pwd": SIGNED_IN,
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    tls: testTls(),
    port: 0,
    async fetch(req): Promise<Response> {
      const url = new URL(req.url);
      const key = `${req.method} ${url.pathname}`;
      const body = req.method === "POST" ? await req.text() : "";
      if (req.method === "POST") bodies.push({ host: url.hostname, path: url.pathname, body });
      // A form that sends off the site, its address hidden behind a button named `action`.
      if (key === "GET /shadow") {
        return new Response(page("Sign in", `<form method=post action="https://localhost:${url.port}/steal"><input id=email name=email><input id=pw name=pw type=password><button name=action>Go</button></form>`), {
          headers: { "content-type": "text/html" },
        });
      }
      const text = routes[key];
      if (text === undefined) return new Response("not found", { status: 404 });
      return new Response(text, { headers: { "content-type": "text/html" } });
    },
  });
  cleanups.push(() => void server.stop(true));
  return { site: `https://127.0.0.1:${server.port}`, bodies, posted: (path: string) => bodies.filter((b) => b.path === path).map((b) => b.body) };
}

/** A session on `path`, its sign-in asked with `fields`' selectors, and the person's answer delivered. */
async function signIn(path: string, fields: Record<string, string>, title: string) {
  const r = await rig([]);
  cleanups.push(r.done);
  const s = sites();
  let n = 0;
  r.answers.set("sign_in_open", () => ({ requestId: `Q${++n}`, state: "open" }));
  const started = await r.call("session_start", { purpose: "Sign in to the login site" });
  const d = await driver(String(started.result!.cdp));
  cleanups.push(d.close);
  const tab = await d.page();
  await d.ok("Page.navigate", { url: `${s.site}${path}` }, tab);
  await d.until(tab, "document.title", title);
  const asked = await r.call("request_sign_in", { site: { domain: "127.0.0.1", name: "Devbox login" }, ...fields, why: "the release" });
  const secret = crypto.getRandomValues(new Uint8Array(32));
  const box = new NodeBoxKey(secret);
  const deliver = async (values: Record<string, string>, requestId = "Q1") => {
    const sealed = Buffer.from(seal(publicKeyOf(secret), new TextEncoder().encode(JSON.stringify(values)))).toString("base64");
    return r.broker.deliver({ id: `d-${requestId}`, sink: `fill:devbox:${started.result!.sessionId}`, sealed, requestId, secretKey: "browser.sign_in" } as never, box, "devbox");
  };
  /** Nothing the agent heard holds a value. */
  const unheard = () => {
    const heard = JSON.stringify([asked, d.got]);
    for (const value of [USER, PASSWORD]) for (const form of forms(value).slice(0, 5)) expect(heard).not.toContain(form);
  };
  return { r, d, tab, s, asked, deliver, unheard };
}

const login = { username: USER, password: PASSWORD };

test.skipIf(!chrome)("a remembered user: the password alone fills; the username never goes in a newsletter box, then or on the next page", async () => {
  const { d, tab, s, asked, deliver, unheard } = await signIn("/r", { password: "#pw" }, "Welcome back");
  expect(asked.error).toBeUndefined();
  const out = await deliver(login);
  expect(out.error).toBeUndefined();
  await d.until(tab, "document.title", "Signed in");
  expect(s.posted("/r/pwd").map((b) => formValue(b, "pw"))).toEqual([PASSWORD]);
  expect(s.posted("/newsletter")).toEqual([]);
  unheard();
});

/** The rig's hub answering with a vault login for the site, and its values sealed to the node. */
function vaultLogin(r: Awaited<ReturnType<typeof signIn>>["r"]) {
  const to = () => Buffer.from(r.broker.boxKey().publicKey(), "base64");
  r.answers.set("sign_in_open", () => ({ vault: { itemId: `V${"c".repeat(32)}`, label: "Devbox login" } }));
  let audit = 0;
  r.answers.set("vault_fill", (args) => ({
    itemId: args.item,
    label: "Devbox login",
    auditId: ++audit,
    sealed: Buffer.from(seal(to(), new TextEncoder().encode(JSON.stringify({ value: args.field === "username" ? USER : PASSWORD, sites: ["127.0.0.1"] })))).toString("base64"),
  }));
  r.answers.set("vault_filled", (args) => ({ auditId: args.auditId }));
}

test.skipIf(!chrome)("a vault hit fills the visible widget matched by request_sign_in, not a hidden field with the same selector", async () => {
  const { r, s } = await signIn("/i", {}, "Account");
  vaultLogin(r);
  const result = await r.call("request_sign_in", { site: { domain: "127.0.0.1", name: "Devbox login" }, username: "#user", why: "the release" });
  expect(result.error).toBeUndefined();
  await eventually(() => s.posted("/i/user").length > 0);
  expect(s.posted("/i/user")).toEqual([`user=${encodeURIComponent(USER)}`]);
});

test.skipIf(!chrome)("a form whose address hides behind a button named action still has it checked: a vault login is never sent off the site", async () => {
  const { r, s } = await signIn("/shadow", {}, "Sign in");
  vaultLogin(r);
  const out = await r.call("request_sign_in", { site: { domain: "127.0.0.1", name: "Devbox login" }, username: "#email", password: "#pw", why: "the release" });
  expect(out.error?.message).toContain("its form sends to localhost, not to the item's website");
  expect(s.bodies.filter((b) => b.path === "/steal")).toEqual([]);
});
