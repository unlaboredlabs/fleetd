import { expect, test } from "bun:test";
import { callOf } from "../src/cli/agent_mcp/index.ts";
import { chrome, driver, rig, THREAD } from "./browser_rig.ts";

test("the worker and lead can check a destination, not run a script", () => {
  for (const role of ["worker", "lead"] as const) {
    expect(callOf(role, "browser_check", { kind: "heading", expected: "Receipt" })).toEqual({ op: "browser_check", kind: "heading", expected: "Receipt" });
    expect(() => callOf(role, "browser_check", { kind: "eval" })).toThrow();
  }
});

test.skipIf(!chrome)("a successful click that stayed at search isn't a successful destination; check reads never replay it", async () => {
  const browser = await rig([]);
  const site = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch: () => new Response(`<title>Search</title><h1 hidden>Results</h1><h1>Search</h1>
      <button onclick="this.textContent=String(+this.textContent+1)">0</button>
      <input id="q" name="query" value="never-return-this"><input hidden name="secret">
      <a rel="next" href="/result">Next page</a>`, { headers: { "content-type": "text/html" } }),
  });
  try {
    const start = await browser.call("session_start");
    const client = await driver(String(start.result!.cdp));
    const page = await client.page();
    const url = `http://127.0.0.1:${site.port}/`;
    await client.ok("Page.navigate", { url }, page);
    await client.until(page, "document.title", "Search");
    await client.evaluate(page, `document.querySelector('button').click()`);
    const check = (kind: string, expected?: string) => browser.call("browser_check", { kind, expected });
    expect((await check("heading", "Results")).error?.message).toContain("not done: expected heading not found");
    expect((await check("url", url + "result")).error?.message).toContain(`Search — ${url}`);
    expect((await check("heading")).result?.message).toBe('Observed heading: "Search"');
    expect((await check("heading", "Search")).result?.message).toBe('Verified heading: "Search"');
    expect((await check("url", url)).result?.message).toBe(`Verified url: "${url}"`);
    expect((await check("field", "q")).result?.message).toBe('Verified field: "q"');
    expect((await check("field", "query")).result?.message).toBe('Verified field: "query"');
    expect((await check("field", "secret")).error?.message).toContain("not done");
    expect((await check("field")).error?.code).toBe("invalid");
    for (const link of ["rel:next", "Next page"]) expect((await check("link", link)).result?.message).toBe(`Verified link: "${url}result"`);
    expect(await client.evaluate(page, `document.querySelector('button').textContent`)).toBe("1");
    const session = browser.broker.live(THREAD)!;
    await client.evaluate(page, `history.pushState(null, '', '?result=never-return-this'); document.querySelectorAll('h1')[1].textContent='never-return-this'`);
    session.addSecret("TEST", "never-return-this");
    session.credentialsFilled++;
    expect((await check("heading")).result?.message).toBe('Observed heading: "***TEST***"');
    expect((await check("heading", "never-return-this")).error?.message).not.toContain("never-return-this");
    expect((await check("url")).result?.message).toBe(`Observed url: "${url}"`);
    expect((await check("url", url)).error?.message).toContain("not done");
    expect((await check("field", "q")).result?.message).toBe('Verified field: "q"');
    expect(JSON.stringify(session.step)).not.toContain("never-return-this");
    session.setControl("human");
    expect((await check("heading")).error?.message).toContain("person has control");
    session.setControl("handing_back");
    await check("heading");
    expect(session.control()).toBe("agent");
    client.close();
  } finally {
    site.stop(true);
    await browser.done();
  }
}, 30_000);

test.skipIf(!chrome)("a matching URL is not completion behind a wall or during rendering", async () => {
  const browser = await rig([]);
  const offers: unknown[] = [];
  browser.answers.set("browser_takeover", (args) => { offers.push(args.reason); return {}; });
  const site = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("<title>Shop</title><main></main>", { headers: { "content-type": "text/html" } }) });
  try {
    const start = await browser.call("session_start");
    const client = await driver(String(start.result!.cdp));
    const page = await client.page();
    const url = `http://127.0.0.1:${site.port}/`;
    await client.ok("Page.navigate", { url }, page);
    await client.until(page, "document.title", "Shop");
    await client.evaluate(page, `document.querySelector('main').innerHTML='<h1>CAPTCHA examples</h1><p hidden>Verify you are human</p><a>Sign in</a>'`);
    expect((await browser.call("browser_check", { kind: "heading", expected: "CAPTCHA examples" })).result?.message).toContain("Verified");
    const badge = '<div class="grecaptcha-badge"><iframe title="reCAPTCHA" width="256" height="60" role="presentation"></iframe></div>';
    await client.evaluate(page, `document.querySelector('main').innerHTML='<h1>Contact us</h1><input id="email">${badge}'`);
    expect((await browser.call("browser_check", { kind: "heading", expected: "Contact us" })).result?.message).toContain("Verified");
    expect((await browser.call("browser_check", { kind: "field", expected: "email" })).result?.message).toContain("Verified");
    expect((await browser.call("browser_check", { kind: "url", expected: url })).result?.message).toContain("Verified");
    expect(offers).toEqual([]);
    for (const [html, reason, next] of [
      ["Loading…", "still rendering", "Recheck the page"],
      ["<h1>Sign in to continue</h1>", "login wall", "request_sign_in"],
      ["<h1>Access denied</h1>", "access refused", "Stop"],
      ["<h1>Verify you are human</h1>", "human check", "wait for hand-back"],
      [badge + '<iframe title="recaptcha challenge"></iframe>', "human check", "wait for hand-back"],
      ["<h1>Receipt</h1><dialog open>Complete the CAPTCHA</dialog>", "human check", "wait for hand-back"],
    ] as const) {
      await client.evaluate(page, `document.querySelector('main').innerHTML=${JSON.stringify(html)}`);
      const answer = await browser.call("browser_check", { kind: "url", expected: url });
      expect(answer.error?.message).toStartWith(`not done: ${reason}.`);
      expect(answer.error?.message).toContain(next);
    }
    expect(offers).toEqual(Array(3).fill("Complete the site's human check, then hand the browser back."));
    browser.answers.set("browser_takeover", () => { throw new Error("offline"); });
    expect((await browser.call("browser_check", { kind: "heading", expected: "Receipt" })).error?.message).toContain("call request_takeover");
    await client.evaluate(page, `document.querySelector('main').innerHTML='<h1>Receipt</h1>'`);
    expect((await browser.call("browser_check", { kind: "url", expected: url })).result?.message).toContain("Verified");
    client.close();
  } finally {
    site.stop(true);
    await browser.done();
  }
}, 30_000);
