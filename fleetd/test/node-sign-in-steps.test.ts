// A sign-in form filling logins of every shape, a page at a time (src/node/browser/sign_in.ts `steps`), on a real
// headless Chrome and throwaway login sites on 127.0.0.1: one page with both fields; an email page whose script swaps
// in a password page late (as Google's does, its Next button named `action`, a hidden password field on the email
// page); an email page, then a password page loaded after it, its field drawn late (Microsoft, Okta); a password alone
// for a remembered user; a code on a later page; a login inside a same-site frame; a password page off the site (never
// filled); a page with no field (the person is told, and can submit again). Never a real login.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { NodeBoxKey } from "../src/node/identity.ts";
import { publicKeyOf, seal } from "../src/shared/sealed_box.ts";
import { chrome, driver, eventually, forms, formValue, rig, testTls, THREAD } from "./browser_rig.ts";

setDefaultTimeout(45_000);
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

const USER = "ada@login.devbox.test";
const PASSWORD = 'Steps+Pw &q<9"';
const CODE = "481516";

const page = (title: string, body: string) => `<html><head><title>${title}</title></head><body>${body}</body></html>`;
const SIGNED_IN = page("Signed in", "<h1>Signed in</h1>");

/** Every shape's pages, by path; each POST body kept. `other` is this site under another host name (localhost). */
function sites() {
  const bodies: { host: string; path: string; body: string }[] = [];
  const routes: Record<string, string | ((body: string) => string)> = {
    // One page, both fields.
    "GET /one": page("Sign in", "<form method=post action=/one><input id=email name=email><input id=pw name=pw type=password><button>Sign in</button></form>"),
    "POST /one": SIGNED_IN,
    // Google's shape: a script handles the email page's submit and swaps the password page in, late.
    "GET /g": page(
      "Sign in",
      `<div id=app><form id=f action="/g/identifier" method=post novalidate>
        <input type=text id=identifierId name=identifier autocomplete=username>
        <input type=password name=hiddenPassword tabindex=-1 aria-hidden=true style="position:absolute;opacity:0;width:1px;height:1px">
        <button type=submit name=action id=identifierNext>Next</button></form></div>
      <script>
        const f = document.getElementById('f');
        f.addEventListener('submit', async (e) => {
          e.preventDefault();
          await fetch('/g/identifier', { method: 'POST', body: new URLSearchParams({ identifier: f.querySelector('#identifierId').value }) });
          history.pushState({}, '', '/g/challenge/pwd');
          setTimeout(() => { document.getElementById('app').innerHTML = '<form action="/g/pwd" method=post><input type=password name=Passwd id=password autocomplete="current-password webauthn"><button type=submit name=action>Next</button></form>'; }, 700);
        });
      </script>`,
    ),
    "POST /g/identifier": "{}",
    "POST /g/pwd": SIGNED_IN,
    // Microsoft's and Okta's shape: the email page posts, the password page loads and draws its field late.
    "GET /m": page("Sign in", "<form method=post action=/m/user><input type=email name=loginfmt><input type=submit value=Next></form>"),
    "POST /m/user": page(
      "Enter password",
      `<div id=slot></div><script>setTimeout(() => { slot.innerHTML = '<form method=post action=/m/pwd><input name=passwd type=password id=i0118><input type=submit value="Sign in"></form>'; }, 1200);</script>`,
    ),
    "POST /m/pwd": page("Signed in", "<h1>Signed in</h1><form action=/search><input type=email name=newsletter_email placeholder=Newsletter></form>"),
    // A remembered user: the password alone; a newsletter box below it.
    "GET /r": page(
      "Welcome back",
      "<p>Welcome back</p><form method=post action=/r/pwd><input type=password id=pw name=pw><button>Sign in</button></form><form method=post action=/newsletter><input type=email name=newsletter_email></form>",
    ),
    "POST /r/pwd": page("Signed in", "<h1>Signed in</h1><form method=post action=/newsletter><input type=email name=user_email></form>"),
    // A one-time code on the page after the password, drawn late.
    "GET /o": page("Sign in", "<form method=post action=/o/login><input id=email name=email><input id=pw name=pw type=password><button>Sign in</button></form>"),
    "POST /o/login": page("Code", `<div id=slot></div><script>setTimeout(() => { slot.innerHTML = '<form method=post action=/o/code><input id=code name=code autocomplete=one-time-code inputmode=numeric><button>Verify</button></form>'; }, 500);</script>`),
    "POST /o/code": SIGNED_IN,
    // A login in a same-site frame: email, then the password page in the frame.
    "GET /i": page("Account", '<h1>Account</h1><iframe src="/i/frame" style="width:400px;height:300px"></iframe>'),
    "GET /i/frame": page("Frame", "<form method=post action=/i/user><input id=user name=user autocomplete=username><button>Next</button></form>"),
    "POST /i/user": page("Frame password", `<div id=slot></div><script>setTimeout(() => { slot.innerHTML = '<form method=post action=/i/pwd><input type=password name=pw><button>Sign in</button></form>'; }, 800);</script>`),
    "POST /i/pwd": SIGNED_IN,
    // The password page on another host: never filled there.
    "GET /x": page("Sign in", "<form method=post action=/x/user><input type=email name=email><button>Next</button></form>"),
    "GET /x/pwd": page("Password", "<form method=post action=/x/pwd><input type=password name=pw><button>Sign in</button></form>"),
    "POST /x/pwd": SIGNED_IN,
    // GitHub's two-factor page: its code field submits the form by itself once the sixth digit is in.
    "GET /a": page(
      "Two-factor",
      `<form method=post action=/a/code><input id=app_totp name=app_otp autocomplete=one-time-code inputmode=numeric maxlength=6><button type=submit>Verify</button></form>
      <script>app_totp.addEventListener('input', () => { if (app_totp.value.length === 6) app_totp.form.requestSubmit(); });</script>`,
    ),
    "POST /a/code": SIGNED_IN,
    // A page of the site with no sign-in field.
    "GET /none": page("Help", "<h1>Help</h1><p>No fields here.</p>"),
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
      // GitHub's code check takes a moment: the page's own submit is still on its way while the node looks.
      if (key === "POST /a/code") await Bun.sleep(800);
      if (key === "POST /x/user") return Response.redirect(`https://localhost:${url.port}/x/pwd`, 303);
      // A form that sends off the site, its address hidden behind a button named `action`.
      if (key === "GET /shadow") {
        return new Response(page("Sign in", `<form method=post action="https://localhost:${url.port}/steal"><input id=email name=email><input id=pw name=pw type=password><button name=action>Go</button></form>`), {
          headers: { "content-type": "text/html" },
        });
      }
      const route = routes[key];
      if (route === undefined) return new Response("not found", { status: 404 });
      const text = typeof route === "function" ? route(body) : route;
      return new Response(text, { headers: { "content-type": text.startsWith("{") ? "application/json" : "text/html" } });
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
    const t0 = performance.now();
    const out = await r.broker.deliver({ id: `d-${requestId}`, sink: `fill:devbox:${started.result!.sessionId}`, sealed, requestId, secretKey: "browser.sign_in" } as never, box, "devbox");
    return { ...out, ms: performance.now() - t0 };
  };
  /** Nothing the agent heard holds a value. */
  const unheard = () => {
    const heard = JSON.stringify([asked, d.got]);
    for (const value of [USER, PASSWORD, CODE]) for (const form of forms(value).slice(0, 5)) expect(heard).not.toContain(form);
  };
  return { r, d, tab, s, asked, deliver, unheard };
}

const login = { username: USER, password: PASSWORD };

test.skipIf(!chrome)("one page with both fields: the agent named the email field, the password next to it fills too, one submit", async () => {
  const { d, tab, s, asked, deliver, unheard } = await signIn("/one", { username: "#email" }, "Sign in");
  expect(asked.error).toBeUndefined();
  const out = await deliver(login);
  expect(out.error).toBeUndefined();
  await d.until(tab, "document.title", "Signed in");
  expect(s.posted("/one").map((b) => [formValue(b, "email"), formValue(b, "pw")])).toEqual([[USER, PASSWORD]]);
  expect(out.ms).toBeLessThan(2_000);
  unheard();
});

test.skipIf(!chrome)("Google's shape: the email page's script swaps the password page in late; both fill from one form", async () => {
  const { d, tab, s, asked, deliver, unheard, r } = await signIn("/g", { username: "#identifierId" }, "Sign in");
  expect(asked.error).toBeUndefined();
  const out = await deliver(login);
  expect(out.error).toBeUndefined();
  await d.until(tab, "document.title", "Signed in");
  expect(s.posted("/g/identifier").map((b) => formValue(b, "identifier"))).toEqual([USER]);
  expect(s.posted("/g/pwd").map((b) => formValue(b, "Passwd"))).toEqual([PASSWORD]);
  // The hidden password field on the email page got nothing.
  expect(s.bodies.some((b) => b.body.includes("hiddenPassword"))).toBe(false);
  const step = r.broker.live(THREAD)!;
  expect(step.sealed()).toBe(true);
  unheard();
});

test.skipIf(!chrome)("an email page, then a password page that draws its field late; the agent named both fields up front", async () => {
  const { d, tab, s, asked, deliver, unheard } = await signIn("/m", { username: "input[name=loginfmt]", password: "#i0118" }, "Sign in");
  expect(asked.error).toBeUndefined();
  const out = await deliver(login);
  expect(out.error).toBeUndefined();
  await d.until(tab, "document.title", "Signed in");
  expect(s.posted("/m/user").map((b) => formValue(b, "loginfmt"))).toEqual([USER]);
  expect(s.posted("/m/pwd").map((b) => formValue(b, "passwd"))).toEqual([PASSWORD]);
  // Nothing went in the signed-in page's email box.
  expect(s.posted("/search")).toEqual([]);
  unheard();
});

test.skipIf(!chrome)("a remembered user: the password alone fills; the username never goes in a newsletter box, then or on the next page", async () => {
  const { d, tab, s, asked, deliver, unheard } = await signIn("/r", { password: "#pw" }, "Welcome back");
  expect(asked.error).toBeUndefined();
  const out = await deliver(login);
  expect(out.error).toBeUndefined();
  await d.until(tab, "document.title", "Signed in");
  expect(s.posted("/r/pwd").map((b) => formValue(b, "pw"))).toEqual([PASSWORD]);
  expect(s.posted("/newsletter")).toEqual([]);
  // Done once the password is in: no wait for a username no page asks for.
  expect(out.ms).toBeLessThan(2_000);
  unheard();
});

test.skipIf(!chrome)("a one-time code on the page after the password, drawn late", async () => {
  const { d, tab, s, asked, deliver, unheard } = await signIn("/o", { username: "#email", password: "#pw", otp: "#code" }, "Sign in");
  expect(asked.error).toBeUndefined();
  const out = await deliver({ ...login, otp: CODE });
  expect(out.error).toBeUndefined();
  await d.until(tab, "document.title", "Signed in");
  expect(s.posted("/o/login").map((b) => [formValue(b, "email"), formValue(b, "pw")])).toEqual([[USER, PASSWORD]]);
  expect(s.posted("/o/code")).toEqual([`code=${CODE}`]);
  unheard();
});

test.skipIf(!chrome)("a login inside a same-site frame: the email, then the frame's password page drawn late", async () => {
  const { s, asked, deliver, unheard } = await signIn("/i", { username: "#user" }, "Account");
  expect(asked.error).toBeUndefined();
  const out = await deliver(login);
  expect(out.error).toBeUndefined();
  await eventually(() => s.posted("/i/pwd").length > 0);
  expect(s.posted("/i/user").map((b) => formValue(b, "user"))).toEqual([USER]);
  expect(s.posted("/i/pwd").map((b) => formValue(b, "pw"))).toEqual([PASSWORD]);
  unheard();
});

test.skipIf(!chrome)("a password page on another host is never filled: the email goes in on the site, and it stops there", async () => {
  const { d, tab, s, asked, deliver } = await signIn("/x", { username: "input[name=email]" }, "Sign in");
  expect(asked.error).toBeUndefined();
  const out = await deliver(login);
  // The email went in on the site; the person's form closes and the agent looks at the page.
  expect(out.error).toBeUndefined();
  await d.until(tab, "document.title", "Password");
  expect(s.posted("/x/user").map((b) => formValue(b, "email"))).toEqual([USER]);
  expect(s.bodies.filter((b) => b.host === "localhost")).toEqual([]);
});

test.skipIf(!chrome)("a page with no sign-in field: nothing is typed, the person is told, and the same form fills once the page is back", async () => {
  const { d, tab, s, asked, deliver, unheard } = await signIn("/one", { username: "#email", password: "#pw" }, "Sign in");
  expect(asked.error).toBeUndefined();
  await d.ok("Page.navigate", { url: `${s.site}/none` }, tab);
  await d.until(tab, "document.title", "Help");
  const out = await deliver(login);
  expect(out.error).toBe("not filled: nothing was typed: the page shows no field for the username or password");
  expect(out.ms).toBeLessThan(7_000);
  await d.ok("Page.navigate", { url: `${s.site}/one` }, tab);
  await d.until(tab, "document.title", "Sign in");
  const again = await deliver(login);
  expect(again.error).toBeUndefined();
  await d.until(tab, "document.title", "Signed in");
  expect(s.posted("/one").map((b) => [formValue(b, "email"), formValue(b, "pw")])).toEqual([[USER, PASSWORD]]);
  unheard();
});

test.skipIf(!chrome)("a code field that submits itself on the sixth digit: filled, posted once, and the person's form hears it worked", async () => {
  const { d, tab, s, asked, deliver, unheard } = await signIn("/a", { otp: "#app_totp" }, "Two-factor");
  expect(asked.error).toBeUndefined();
  const out = await deliver({ otp: CODE });
  expect(out.error).toBeUndefined();
  await d.until(tab, "document.title", "Signed in");
  await Bun.sleep(300);
  // The page's own submit only: the node never pressed Verify on a page already on its way out.
  expect(s.posted("/a/code")).toEqual([`app_otp=${CODE}`]);
  unheard();
});

test.skipIf(!chrome)("a code asked for on a page that no longer shows its field: not filled, and the person is told", async () => {
  const { d, tab, s, asked, deliver } = await signIn("/a", { otp: "#app_totp" }, "Two-factor");
  expect(asked.error).toBeUndefined();
  await d.ok("Page.navigate", { url: `${s.site}/none` }, tab);
  await d.until(tab, "document.title", "Help");
  const out = await deliver({ otp: CODE });
  expect(out.error).toBe("not filled: nothing was typed: the page shows no field for the one-time code");
  expect(s.posted("/a/code")).toEqual([]);
});

test.skipIf(!chrome)("asking: one named field shown is enough (the rest may come on a later page); none shown is refused", async () => {
  const { r, asked } = await signIn("/g", { username: "#identifierId", password: "#password" }, "Sign in");
  expect(asked.error).toBeUndefined();
  // The email page's hidden password field doesn't count as shown.
  const hidden = await r.call("request_sign_in", { site: { domain: "127.0.0.1", name: "Devbox login" }, password: "input[name=hiddenPassword]", why: "the release" });
  expect(hidden.error?.message).toBe("No field on the page matches input[name=hiddenPassword] (the password).");
  const none = await r.call("request_sign_in", { site: { domain: "127.0.0.1", name: "Devbox login" }, password: "#nope", otp: "#nada", why: "the release" });
  expect(none.error?.message).toBe("No field the page shows matches any of #nope (the password), #nada (the one-time code).");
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
    sealed: Buffer.from(seal(to(), new TextEncoder().encode(JSON.stringify({ value: args.field === "username" ? USER : args.field === "otp" ? CODE : PASSWORD, sites: ["127.0.0.1"] })))).toString("base64"),
  }));
  r.answers.set("vault_filled", (args) => ({ auditId: args.auditId }));
}

test.skipIf(!chrome)("a vault login: an email page, then a password page drawn late, filled a page at a time with no form", async () => {
  const { r, d, tab, s } = await signIn("/m", {}, "Sign in");
  vaultLogin(r);
  const out = await r.call("request_sign_in", { site: { domain: "127.0.0.1", name: "Devbox login" }, username: "input[name=loginfmt]", password: "#i0118", why: "the release" });
  expect(out.error).toBeUndefined();
  expect(String(out.result!.message)).toStartWith("Filled the username from the vault's Devbox login, then the password on the next page, submitting each page; nobody was asked.");
  await d.until(tab, "document.title", "Signed in");
  expect(s.posted("/m/user").map((b) => formValue(b, "loginfmt"))).toEqual([USER]);
  expect(s.posted("/m/pwd").map((b) => formValue(b, "passwd"))).toEqual([PASSWORD]);
});

test.skipIf(!chrome)("a vault code on a field that submits itself on the sixth digit: filled, posted once, never pressed again", async () => {
  const { r, d, tab, s } = await signIn("/a", {}, "Two-factor");
  vaultLogin(r);
  const out = await r.call("request_sign_in", { site: { domain: "127.0.0.1", name: "Devbox login" }, otp: "#app_totp", why: "the release" });
  expect(out.error).toBeUndefined();
  expect(String(out.result!.message)).toStartWith("Filled the one-time code from the vault's Devbox login and submitted the form; nobody was asked.");
  await d.until(tab, "document.title", "Signed in");
  await Bun.sleep(300);
  expect(s.posted("/a/code")).toEqual([`app_otp=${CODE}`]);
});

test.skipIf(!chrome)("a form whose address hides behind a button named action still has it checked: a vault login is never sent off the site", async () => {
  const { r, s } = await signIn("/shadow", {}, "Sign in");
  vaultLogin(r);
  const out = await r.call("request_sign_in", { site: { domain: "127.0.0.1", name: "Devbox login" }, username: "#email", password: "#pw", why: "the release" });
  expect(out.error?.message).toContain("its form sends to localhost, not to the item's website");
  await Bun.sleep(300);
  expect(s.bodies.filter((b) => b.path === "/steal")).toEqual([]);
});
