import { expect, test } from "bun:test";
import { chrome, driver, rig, THREAD } from "./browser_rig.ts";

const binary = chrome ?? Bun.which("google-chrome") ?? undefined;

test.skipIf(!binary)("a passkey request leaves other sign-in options clickable for the agent and during takeover", async () => {
  const browser = await rig([], {}, binary);
  const site = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch: () => new Response(`<button style="position:fixed;inset:0" onclick="document.title += ':clicked'">Try another way</button>
      <script>
        const deadline = setTimeout(() => document.title = 'still waiting', 1500);
        const challenge = new Uint8Array(32);
        const mediation = location.pathname === '/popup' ? 'conditional' : 'required';
        const attempt = location.pathname === '/create'
          ? navigator.credentials.create({publicKey: {
              challenge, rp: {name: 'Local'}, pubKeyCredParams: [{type: 'public-key', alg: -7}],
              user: {id: new Uint8Array(16), name: 'test', displayName: 'Test'},
            }})
          : navigator.credentials.get({publicKey: {challenge}, mediation});
        attempt.then(
          () => document.title = 'unexpected credential',
          error => { clearTimeout(deadline); document.title = error.name; }
        );
      </script>`, { headers: { "content-type": "text/html" } }),
  });
  try {
    const start = await browser.call("session_start");
    const client = await driver(String(start.result!.cdp));
    const page = await client.page();
    const url = `http://localhost:${site.port}/`;
    await client.ok("Page.navigate", { url }, page);
    await client.until(page, "!!document.title", true);
    for (const type of ["mousePressed", "mouseReleased"]) {
      await client.ok("Input.dispatchMouseEvent", { type, x: 50, y: 50, button: "left", clickCount: 1 }, page);
    }
    expect(await client.evaluate(page, "document.title")).toBe("NotAllowedError:clicked");

    await client.evaluate(page, "void window.open('/popup')");
    const { targetInfos } = await client.ok("Target.getTargets");
    const { targetId } = targetInfos.find((target: { openerId?: string }) => target.openerId);
    const { sessionId: popup } = await client.ok("Target.attachToTarget", { targetId, flatten: true });
    await client.until(popup, "!!document.title", true);
    const session = browser.broker.live(THREAD)!;
    session.setControl("human");
    for (const action of ["pressed", "released"] as const) {
      await session.input({ kind: "mouse", action, x: 50, y: 50, button: "left", clickCount: 1 });
    }
    session.setControl("agent");
    expect(await client.evaluate(popup, "document.title")).toBe("NotAllowedError:clicked");

    const tab = await client.ok("Target.createTarget", { url: url + "create" });
    const { sessionId } = await client.ok("Target.attachToTarget", { targetId: tab.targetId, flatten: true });
    await client.until(sessionId, "!!document.title", true);
    expect(await client.evaluate(sessionId, "document.title")).toBe("NotAllowedError");
    const password = await client.ok("Runtime.evaluate", {
      expression: `navigator.credentials.create({password: {id: 'test', password: 'example'}}).then(credential => credential.type)`,
      awaitPromise: true,
    }, sessionId);
    expect(password.result.value).toBe("password");
    client.close();
  } finally {
    site.stop(true);
    await browser.done();
  }
}, 30_000);
