// A one-time code from a sign-in card (src/node/browser/sign_in.ts), on a real headless Chrome and a throwaway code
// page shaped like Apple's (idmsa.apple.com): six one-digit boxes and no form, in a frame on another origin than the
// page around it, the page's own script moving on a box at a time and sending the code once the sixth digit is in.
// The card's code lands there a digit a box; in boxes the agent's selector no longer names, found by the standard
// autocomplete=one-time-code hint or by their shape; and a code that comes while the page shows no field for it is
// kept sealed on the node for the agent's next request_sign_in, which fills it with nobody asked again: so is a code
// whose page never came after the password's, and one whose row the page drew again part-way. A fake hub stands in
// for the workspace. Never a real code.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { NodeBoxKey } from "../src/node/identity.ts";
import { publicKeyOf, seal } from "../src/shared/sealed_box.ts";
import { chrome, driver, eventually, forms, rig, testTls, THREAD } from "./browser_rig.ts";

setDefaultTimeout(40_000);
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

const CODE = "481902";

/** The boxes' markup: `first` is the first box's own attributes, `ids` each box's id prefix. */
const boxes = (ids: string, first = "") =>
  Array.from({ length: 6 }, (_, i) => `<input id=${ids}${i} class=digit type=tel maxlength=1 aria-label="Digit ${i + 1}" ${i === 0 ? first : "autocomplete=off"}>`).join("");

/** The code site on 127.0.0.1: `/` shows the six boxes, `/later` nothing yet, `/login` a username and password form
 * above them (its submit kept in `logins`, the page staying), `/loginonly` that form alone, `/slow` nothing until the boxes show 6.5 s in (its title "Boxes ready" then), `/around` a postcode field (what is typed there counted
 * in `wrong`) around a frame of `/`. Its script does what such pages do: a typed box moves the cursor to the next, and
 * the sixth digit sends the code (kept in `sent`). */
function codeSite(first = "") {
  const sent: string[] = [];
  const logins: string[] = [];
  const wrong: string[] = [];
  const script = `
    const wire = () => {
      const all = [...document.querySelectorAll('.digit')];
      all.forEach((box, i) => box.addEventListener('input', () => {
        if (box.value && all[i + 1]) all[i + 1].focus();
        if (all.every((b) => b.value.length === 1)) fetch('/verify', { method: 'POST', body: all.map((b) => b.value).join('') }).then(() => { document.title = 'Verified'; });
      }));
    };
    const show = (ids) => { document.querySelector('#stage').innerHTML = ${JSON.stringify(boxes("ID", first))}.replaceAll('ID', ids); wire(); };
    const hide = () => { document.querySelector('#stage').innerHTML = ''; };
    document.querySelector('form')?.addEventListener('submit', (e) => { e.preventDefault(); fetch('/signin', { method: 'POST', body: e.target.user.value + ' ' + e.target.pass.value }); });
    document.querySelector('#postcode')?.addEventListener('input', () => fetch('/wrong', { method: 'POST', body: 'typed' }));
    if (location.pathname === '/slow') setTimeout(() => { show('char'); document.title = 'Boxes ready'; }, 6500);
    wire();`;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    tls: testTls(),
    port: 0,
    async fetch(req): Promise<Response> {
      const path = new URL(req.url).pathname;
      if (req.method === "POST") {
        (path === "/signin" ? logins : path === "/wrong" ? wrong : sent).push(await req.text());
        return new Response("ok");
      }
      // A page opened again (`?again`) says so in its title, which a sealed session still lets its driver read.
      const html = (body: string) => new Response(`<html><head><title>Code${new URL(req.url).search ? " again" : ""}</title></head><body>${body}<script>${script}</script></body></html>`, { headers: { "content-type": "text/html" } });
      if (path === "/around") return html(`<h1>Your account</h1><input id=postcode name=postcode autocomplete=postal-code><iframe src="/" onload="document.title='Embedded'"></iframe>`);
      const login = path.startsWith("/login") ? "<form><input id=user name=user autocomplete=username><input id=pass name=pass type=password><button>Sign in</button></form>" : "";
      const stage = path === "/later" || path === "/slow" ? "<p>One moment</p>" : path === "/loginonly" ? "" : boxes("char", first);
      return html(`<h1>Two-factor authentication</h1>${login}<div id=stage>${stage}</div>`);
    },
  });
  cleanups.push(() => void server.stop(true));
  return { site: `https://127.0.0.1:${server.port}`, sent, logins, wrong };
}

/** A browser session on `url`, its driver, and the person's code as the hub seals it to this machine: with `more`,
 * a form's other fields beside it; `hold`, whether the workspace reads a `held` answer (fleetd's does). */
async function onPage(url: string) {
  const r = await rig([]);
  cleanups.push(r.done);
  const opened: Record<string, unknown>[] = [];
  r.answers.set("sign_in_open", (args) => {
    opened.push(args);
    return { requestId: `Q${opened.length}`, state: "open" };
  });
  const started = await r.call("session_start", { purpose: "A code page" });
  const d = await driver(String(started.result!.cdp));
  cleanups.push(d.close);
  const page = await d.page();
  await d.ok("Page.navigate", { url }, page);
  const secret = crypto.getRandomValues(new Uint8Array(32));
  const box = new NodeBoxKey(secret);
  const give = (requestId: string, otp = CODE, more: Record<string, string> = {}, hold = true) =>
    r.broker.deliver(
      {
        id: `d-${requestId}`,
        sink: `fill:devbox:${started.result!.sessionId}`,
        sealed: Buffer.from(seal(publicKeyOf(secret), new TextEncoder().encode(JSON.stringify({ ...more, otp })))).toString("base64"),
        requestId,
        secretKey: "browser.sign_in",
        ...(hold ? { hold } : {}),
      } as never,
      box,
      "devbox",
    ) as Promise<{ fingerprint?: string; error?: string; held?: string }>;
  return { r, d, page, opened, give };
}

const SITE = { domain: "127.0.0.1", name: "Devbox" };

test.skipIf(!chrome)("a code typed into the card fills six one-digit boxes in a frame on another origin, as Apple's sign-in shows them", async () => {
  const { site, sent } = codeSite();
  // The page around the frame is on another origin (localhost), as appstoreconnect.apple.com is around idmsa.apple.com.
  const shell = Bun.serve({
    hostname: "127.0.0.1",
    tls: testTls(),
    port: 0,
    fetch: () => new Response(`<html><head><title>Shell</title></head><body><iframe src="${site}/" onload="document.title='Embedded'"></iframe></body></html>`, { headers: { "content-type": "text/html" } }),
  });
  cleanups.push(() => void shell.stop(true));
  const { r, d, page, give } = await onPage(`https://localhost:${shell.port}/`);
  await d.until(page, "document.title", "Embedded");

  const asked = await r.call("request_sign_in", { site: SITE, otp: "#char0", why: "the release" });
  expect(asked.error).toBeUndefined();
  expect(asked.result!.requestId).toBe("Q1");
  // The agent ended its turn here: nothing drives the page when the person's code comes.
  const filled = await give("Q1");
  expect(filled.error).toBeUndefined();
  expect(filled.fingerprint).toMatch(/^[0-9a-f]{8}$/);
  await eventually(() => sent.length > 0);
  // Once, whole: the page's own script sent it on the sixth digit, and fleetd pressed nothing after.
  await Bun.sleep(400);
  expect(sent).toEqual([CODE]);
  expect(JSON.stringify([asked, filled, d.got])).not.toContain(CODE);
  expect(r.broker.live(THREAD)!.sealed()).toBe(true);
});

test.skipIf(!chrome)("boxes the agent's selector no longer names are found by autocomplete=one-time-code, and by their shape", async () => {
  for (const first of ["autocomplete=one-time-code", ""]) {
    const { site, sent } = codeSite(first);
    const { r, d, page, give } = await onPage(`${site}/`);
    await d.until(page, "document.title", "Code");
    const asked = await r.call("request_sign_in", { site: SITE, otp: "#char0", why: "the release" });
    expect(asked.result!.requestId).toBe("Q1");
    // The page drew its boxes again since (a code sent again does): `#char0` names nothing now.
    await d.evaluate(page, "show('again')");
    // As the person typed it off the message, in two groups.
    const filled = await give("Q1", "481 902");
    expect(filled.error).toBeUndefined();
    await eventually(() => sent.length > 0);
    await Bun.sleep(400);
    expect(sent).toEqual([CODE]);
    // The boxes hold a digit each: the agent can't read them back off the page.
    const read = await d.send("Runtime.evaluate", { expression: "document.querySelector('#again3').value", returnByValue: true }, page);
    expect(read.error?.message).toContain("refused");
    for (const fn of cleanups.splice(0).reverse()) await fn();
  }
});

test.skipIf(!chrome)("a code that comes while the page shows no field is kept sealed for the agent: its next request_sign_in fills it, and nobody is asked again", async () => {
  const { site, sent } = codeSite();
  const { r, d, page, opened, give } = await onPage(`${site}/`);
  await d.until(page, "document.title", "Code");
  const asked = await r.call("request_sign_in", { site: SITE, otp: "#char0", why: "the release" });
  expect(asked.result!.requestId).toBe("Q1");
  // The page moved on while the person looked for the code (its sign-in timed out): no code field is there.
  await d.ok("Page.navigate", { url: `${site}/later` }, page);
  await d.until(page, "document.querySelector('#stage p')?.textContent", "One moment");

  const kept = await give("Q1");
  // Not an error the person must act on: taken, and held for the agent, with why.
  expect(kept.error).toBeUndefined();
  expect(kept.fingerprint).toMatch(/^[0-9a-f]{8}$/);
  expect(kept.held).toBe("the page shows no field for the one-time code");
  expect(sent).toEqual([]);

  // The agent is woken, opens the code page again and asks as before: filled at once from what fleetd holds.
  await d.ok("Page.navigate", { url: `${site}/` }, page);
  await d.until(page, "document.querySelectorAll('.digit').length", 6);
  const again = await r.call("request_sign_in", { site: SITE, otp: "#char0", why: "the release" });
  expect(again.error).toBeUndefined();
  expect(again.result!.requestId).toBeUndefined();
  expect(String(again.result!.message)).toStartWith("Filled the one-time code from the person (they gave it for Q1");
  expect(opened.length).toBe(1);
  await eventually(() => sent.length > 0);
  expect(sent).toEqual([CODE]);
  // Used once: the next ask is the person's again.
  await d.until(page, "document.title", "Verified");
  await d.ok("Page.navigate", { url: `${site}/` }, page);
  await d.until(page, "document.title", "Code");
  expect((await r.call("request_sign_in", { site: SITE, otp: "#char0", why: "the release" })).result!.requestId).toBe("Q2");
  const heard = JSON.stringify([asked, kept, again, d.got]);
  for (const form of forms(CODE).slice(0, 5)) expect(heard).not.toContain(form);
});

test.skipIf(!chrome)("a held code fills boxes the page drew again since: the agent's next ask, with its old selector, finds them by their hint", async () => {
  const { site, sent } = codeSite("autocomplete=one-time-code");
  const { r, d, page, opened, give } = await onPage(`${site}/`);
  await d.until(page, "document.title", "Code");
  const ask = { site: SITE, otp: "#char0", why: "the release" };
  expect((await r.call("request_sign_in", ask)).result!.requestId).toBe("Q1");
  await d.ok("Page.navigate", { url: `${site}/later` }, page);
  await d.until(page, "document.querySelector('#stage p')?.textContent", "One moment");
  expect((await give("Q1")).held).toBe("the page shows no field for the one-time code");

  // The code page is back, its boxes drawn anew: `#char0` names none of them.
  await d.ok("Page.navigate", { url: `${site}/` }, page);
  await d.until(page, "document.querySelectorAll('.digit').length", 6);
  await d.evaluate(page, "show('again')");
  const again = await r.call("request_sign_in", ask);
  expect(again.error).toBeUndefined();
  expect(String(again.result!.message)).toStartWith("Filled the one-time code from the person (they gave it for Q1");
  await eventually(() => sent.length > 0);
  expect(sent).toEqual([CODE]);
  expect(opened.length).toBe(1);
});

test.skipIf(!chrome)("a sign-in whose code field is gone once its password is in keeps the code for the agent, and says which field is left", async () => {
  const { site, sent, logins } = codeSite();
  const { r, d, page, opened, give } = await onPage(`${site}/login`);
  await d.until(page, "document.title", "Code");
  const ask = { site: SITE, username: "#user", password: "#pass", otp: "#char0", why: "the release" };
  expect((await r.call("request_sign_in", ask)).result!.requestId).toBe("Q1");
  // The page takes its code field away (it asks for the code only after the password).
  await d.evaluate(page, "hide()");

  const kept = await give("Q1", CODE, { username: "ada", password: "not-a-real-password" });
  expect(kept.error).toBeUndefined();
  expect(kept.fingerprint).toMatch(/^[0-9a-f]{8}$/);
  expect(kept.held).toBe("the username and password went in and the form was sent, but no page then showed a field for the one-time code");
  expect(logins).toEqual(["ada not-a-real-password"]);
  expect(sent).toEqual([]);

  // The page shows its boxes again, the form still above them; the agent asks for the form as before: the code alone
  // goes in, and the login is not sent twice.
  await d.ok("Page.navigate", { url: `${site}/login?again` }, page);
  await d.until(page, "document.title", "Code again");
  const again = await r.call("request_sign_in", ask);
  expect(again.error).toBeUndefined();
  expect(String(again.result!.message)).toStartWith("Filled the one-time code from the person (they gave it for Q1");
  await eventually(() => sent.length > 0);
  expect(sent).toEqual([CODE]);
  expect(logins.length).toBe(1);
  expect(opened.length).toBe(1);
  const heard = JSON.stringify([kept, again, d.got]);
  for (const secret of [CODE, "not-a-real-password"]) expect(heard).not.toContain(secret);
});

test.skipIf(!chrome)("a row the page draws again after its first digit is no code sent: the code is kept for the agent, whose next ask fills the new row", async () => {
  const { site, sent } = codeSite();
  const { r, d, page, give } = await onPage(`${site}/`);
  await d.until(page, "document.title", "Code");
  const ask = { site: SITE, otp: "#char0", why: "the release" };
  expect((await r.call("request_sign_in", ask)).result!.requestId).toBe("Q1");
  await d.evaluate(page, "document.querySelector('#char0').addEventListener('input', () => show('new'), { once: true })");

  const kept = await give("Q1");
  expect(kept.error).toBeUndefined();
  expect(kept.held).toStartWith("it may be in the page, but the page changed its row of boxes before the whole code was in");
  expect(sent).toEqual([]);

  const again = await r.call("request_sign_in", ask);
  expect(again.error).toBeUndefined();
  await eventually(() => sent.length > 0);
  expect(sent).toEqual([CODE]);
  expect(JSON.stringify([kept, again, d.got])).not.toContain(CODE);
});

test.skipIf(!chrome)("a code's own field in a frame is found before a postcode field in the page around it, which never takes a code", async () => {
  // The frame draws its boxes again, or takes them away: either way `#char0` names nothing as the code comes, and
  // the page's postcode field has "code" in its name.
  for (const then of ["show('again')", "hide()"]) {
    const { site, sent, wrong } = codeSite("autocomplete=one-time-code");
    const { r, d, page, give } = await onPage(`${site}/around`);
    await d.until(page, "document.title", "Embedded");
    expect((await r.call("request_sign_in", { site: SITE, otp: "#char0", why: "the release" })).result!.requestId).toBe("Q1");
    await d.evaluate(page, `frames[0].eval(${JSON.stringify(then)})`);
    const got = await give("Q1");
    expect(got.error).toBeUndefined();
    if (then === "hide()") {
      // With no code field anywhere the postcode field is still not one: the code is held.
      expect(got.held).toBe("the page shows no field for the one-time code");
      await Bun.sleep(400);
      expect(sent).toEqual([]);
    } else {
      expect(got.held).toBeUndefined();
      await eventually(() => sent.length > 0);
      expect(sent).toEqual([CODE]);
    }
    expect(wrong).toEqual([]);
    for (const fn of cleanups.splice(0).reverse()) await fn();
  }
});

test.skipIf(!chrome)("a workspace that reads no held answer is told the code was not filled, and its form stays open for the person", async () => {
  const { site, sent } = codeSite();
  const { r, d, page, give } = await onPage(`${site}/`);
  await d.until(page, "document.title", "Code");
  expect((await r.call("request_sign_in", { site: SITE, otp: "#char0", why: "the release" })).result!.requestId).toBe("Q1");
  await d.ok("Page.navigate", { url: `${site}/later` }, page);
  await d.until(page, "document.querySelector('#stage p')?.textContent", "One moment");
  // An older workspace would read a fingerprint beside `held` as "filled": it gets the refusal it knows.
  expect(await give("Q1", CODE, {}, false)).toEqual({ id: "d-Q1", error: "not filled: the page shows no field for the one-time code" } as never);
  expect(sent).toEqual([]);
  // Nothing is held: the person's next submit fills the page once it shows the field.
  await d.ok("Page.navigate", { url: `${site}/` }, page);
  await d.until(page, "document.querySelectorAll('.digit').length", 6);
  const filled = await give("Q1", CODE, {}, false);
  expect(filled.error).toBeUndefined();
  await eventually(() => sent.length > 0);
  expect(sent).toEqual([CODE]);
});

test.skipIf(!chrome)("a login the site turned down after its code was held: the agent asks for the whole form again, and the person is asked, the old code dropped", async () => {
  const { site, sent, logins } = codeSite();
  const { r, d, page, opened, give } = await onPage(`${site}/login`);
  await d.until(page, "document.title", "Code");
  const ask = { site: SITE, username: "#user", password: "#pass", otp: "#char0", why: "the release" };
  expect((await r.call("request_sign_in", ask)).result!.requestId).toBe("Q1");
  await d.evaluate(page, "hide()");
  const kept = await give("Q1", CODE, { username: "ada", password: "wrong-password" });
  expect(kept.held).toBeDefined();
  // The site shows its login form again, and no code field.
  await d.ok("Page.navigate", { url: `${site}/loginonly?again` }, page);
  await d.until(page, "document.title", "Code again");
  const again = await r.call("request_sign_in", ask);
  expect(again.error).toBeUndefined();
  expect(again.result!.requestId).toBe("Q2");
  expect(opened.length).toBe(2);
  // Nothing of the first card is held any more: the next ask is the person's too.
  expect((await r.call("request_sign_in", { site: SITE, username: "#user", why: "the release" })).result!.requestId).toBe("Q3");
  expect(logins.length).toBe(1);
  expect(sent).toEqual([]);
});

test.skipIf(!chrome)("a workspace that reads no held answer is not told a form filled whose code no page took: refused, the form left open", async () => {
  const { site, sent, logins } = codeSite();
  const { r, d, page, give } = await onPage(`${site}/login`);
  await d.until(page, "document.title", "Code");
  expect((await r.call("request_sign_in", { site: SITE, username: "#user", password: "#pass", otp: "#char0", why: "the release" })).result!.requestId).toBe("Q1");
  await d.evaluate(page, "hide()");
  const login = { username: "ada", password: "not-a-real-password" };
  expect(await give("Q1", CODE, login, false)).toEqual({
    id: "d-Q1",
    error: "not filled: the username and password went in and the form was sent, but no page then showed a field for the one-time code",
  } as never);
  expect(logins.length).toBe(1);
  expect(sent).toEqual([]);
  // The person's next submit fills what the page shows by then, the code with it.
  await d.ok("Page.navigate", { url: `${site}/login?again` }, page);
  await d.until(page, "document.title", "Code again");
  const filled = await give("Q1", CODE, login, false);
  expect(filled.error).toBeUndefined();
  await eventually(() => sent.length > 0);
  expect(sent).toEqual([CODE]);
});

test.skipIf(!chrome)("an ask for the whole form while the code's page still loads keeps the held code: the ask that finds its boxes fills it", async () => {
  const { site, sent } = codeSite();
  const { r, d, page, opened, give } = await onPage(`${site}/login`);
  await d.until(page, "document.title", "Code");
  const ask = { site: SITE, username: "#user", password: "#pass", otp: "#char0", why: "the release" };
  expect((await r.call("request_sign_in", ask)).result!.requestId).toBe("Q1");
  await d.evaluate(page, "hide()");
  expect((await give("Q1", CODE, { username: "ada", password: "not-a-real-password" })).held).toBeDefined();
  // The agent is woken and asks as it is told to, for the same fields, but the page shows none of them yet.
  await d.ok("Page.navigate", { url: `${site}/later?again` }, page);
  await d.until(page, "document.title", "Code again");
  const early = await r.call("request_sign_in", ask);
  expect(early.error?.message).toStartWith("No field the page shows matches any of");
  expect(opened.length).toBe(1);
  // The boxes show: the code is still there for them, and no second card opens.
  await d.ok("Page.navigate", { url: `${site}/` }, page);
  await d.until(page, "document.title", "Code");
  const next = await r.call("request_sign_in", { site: SITE, otp: "#char0", why: "the release" });
  expect(next.error).toBeUndefined();
  expect(next.result!.requestId).toBeUndefined();
  expect(opened.length).toBe(1);
  await eventually(() => sent.length > 0);
  expect(sent).toEqual([CODE]);
});

test.skipIf(!chrome)("boxes that show while an ask for the whole form still waits for its other fields take the held code, and no second card opens", async () => {
  const { site, sent } = codeSite();
  const { r, d, page, opened, give } = await onPage(`${site}/login`);
  await d.until(page, "document.title", "Code");
  const ask = { site: SITE, username: "#user", password: "#pass", otp: "#char0", why: "the release" };
  expect((await r.call("request_sign_in", ask)).result!.requestId).toBe("Q1");
  await d.evaluate(page, "hide()");
  expect((await give("Q1", CODE, { username: "ada", password: "not-a-real-password" })).held).toBeDefined();
  // The code's page is slow: its boxes show after the ask stopped looking for the held code alone.
  await d.ok("Page.navigate", { url: `${site}/slow?again` }, page);
  await d.until(page, "document.title", "Code again");
  const next = await r.call("request_sign_in", ask);
  expect(next.error).toBeUndefined();
  expect(next.result!.requestId).toBeUndefined();
  expect(opened.length).toBe(1);
  await eventually(() => sent.length > 0);
  expect(sent).toEqual([CODE]);
});
