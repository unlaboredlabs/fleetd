// A one-time code from a sign-in card (src/node/browser/sign_in.ts), on a real headless Chrome and a throwaway code
// page shaped like Apple's (idmsa.apple.com): six one-digit boxes and no form, in a frame on another origin than the
// page around it, the page's own script moving on a box at a time and sending the code once the sixth digit is in.
// The card's code lands there a digit a box; in boxes the agent's selector no longer names, found by the standard
// autocomplete=one-time-code hint or by their shape; and a code that comes while the page shows no field for it is
// kept sealed on the node for the agent's next request_sign_in, which fills it with nobody asked again. A fake hub
// stands in for the workspace. Never a real code.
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

/** The code site on 127.0.0.1: `/` shows the six boxes, `/later` nothing yet. Its script does what such pages do: a
 * typed box moves the cursor to the next, and the sixth digit sends the code (kept in `sent`). */
function codeSite(first = "") {
  const sent: string[] = [];
  const script = `
    const wire = () => {
      const all = [...document.querySelectorAll('.digit')];
      all.forEach((box, i) => box.addEventListener('input', () => {
        if (box.value && all[i + 1]) all[i + 1].focus();
        if (all.every((b) => b.value.length === 1)) fetch('/verify', { method: 'POST', body: all.map((b) => b.value).join('') }).then(() => { document.title = 'Verified'; });
      }));
    };
    const show = (ids) => { document.querySelector('#stage').innerHTML = ${JSON.stringify(boxes("ID", first))}.replaceAll('ID', ids); wire(); };
    wire();`;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    tls: testTls(),
    port: 0,
    async fetch(req): Promise<Response> {
      const path = new URL(req.url).pathname;
      if (req.method === "POST") {
        sent.push(await req.text());
        return new Response("ok");
      }
      const stage = path === "/later" ? "<p>One moment</p>" : boxes("char", first);
      return new Response(`<html><head><title>Code</title></head><body><h1>Two-factor authentication</h1><div id=stage>${stage}</div><script>${script}</script></body></html>`, {
        headers: { "content-type": "text/html" },
      });
    },
  });
  cleanups.push(() => void server.stop(true));
  return { site: `https://127.0.0.1:${server.port}`, sent };
}

/** A browser session on `url`, its driver, and the person's code as the hub seals it to this machine. */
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
  const give = (requestId: string, otp = CODE) =>
    r.broker.deliver(
      {
        id: `d-${requestId}`,
        sink: `fill:devbox:${started.result!.sessionId}`,
        sealed: Buffer.from(seal(publicKeyOf(secret), new TextEncoder().encode(JSON.stringify({ otp })))).toString("base64"),
        requestId,
        secretKey: "browser.sign_in",
      } as never,
      box,
      "devbox",
    );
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

  const kept = (await give("Q1")) as { fingerprint?: string; error?: string; held?: string };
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
