// agent-browser's own script shapes: its commands, run on a real Chrome through a relay in front of the session's proxy
// that keeps every script it evaluates. With FLEETD_WRITE_SHAPES set, `scripts/agent-browser-shapes.sh` writes them to
// src/node/browser/agent_browser_shapes.json; without, every one must already be pinned there. It runs when
// FLEETD_TEST_AGENT_BROWSER names agent-browser's binary and this machine has a Chrome (browser_rig.ts); CI's fleetd job
// runs it on the pinned version.
import { expect, setDefaultTimeout, test } from "bun:test";
import { type Node as AstNode, parse, tokenizer } from "acorn";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { binDir, env as browserEnv, policyPath, VERSION } from "../src/node/browser/agent_browser.ts";
import { launch } from "../src/node/browser/chrome.ts";
import { Broker, start } from "../src/node/browser/index.ts";
import { sealedRefusal } from "../src/node/browser/guard.ts";
import { type Kind, pinned, refusal, shape, writes } from "../src/node/browser/shapes.ts";
import { chrome, driver, fakeVault, rig, signinsWorkspace, testTls, THREAD, wireSignins } from "./browser_rig.ts";
import { tempHome } from "./helpers.ts";
import { testNode } from "./node_helpers.ts";

setDefaultTimeout(300_000);

const BINARY = process.env.FLEETD_TEST_AGENT_BROWSER;
const FILE = join(import.meta.dir, "../src/node/browser/agent_browser_shapes.json");

/** A page with one of each thing agent-browser's commands act on, and a second to go back and forth to. */
function playground() {
  return Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req) =>
      new Response(
        new URL(req.url).pathname === "/next"
          ? "<html><head><title>Next</title></head><body><p id=n>Next page</p></body></html>"
          : "<html><head><title>Playground</title></head><body style='height:3000px'>" +
              "<h1 id=h>Playground</h1><a id=link href=/next>Next</a>" +
              "<label for=name>Name</label><input id=name placeholder=Name data-testid=name>" +
              "<input id=agree type=checkbox><label><input id=news type=checkbox>News</label>" +
              "<select id=pick><option value=a>Apple</option><option value=b>Banana</option></select>" +
              "<button id=b title=Go aria-label=Go>Go</button><img alt=Logo src=data:,>" +
              "<textarea id=t></textarea><p id=far style='margin-top:2000px'>Far</p></body></html>",
        { headers: { "content-type": "text/html" } },
      ),
  });
}

/** A CDP relay to `upstream` that keeps every script its client sends. */
function relay(upstream: string) {
  const seen: [Kind, string][] = [];
  const server = Bun.serve<{ browser: WebSocket; queued: string[] }>({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req, server) {
      const browser = new WebSocket(upstream);
      const data = { browser, queued: [] as string[] };
      return server.upgrade(req, { data }) ? undefined : new Response("not a websocket", { status: 400 });
    },
    websocket: {
      open(client) {
        const { browser } = client.data;
        browser.onmessage = (e) => client.send(String(e.data));
        browser.onclose = () => client.close();
        browser.onopen = () => {
          for (const m of client.data.queued.splice(0)) browser.send(m);
        };
      },
      message(client, message) {
        const text = String(message);
        try {
          const { method, params } = JSON.parse(text);
          if (method === "Runtime.evaluate" || method === "Runtime.compileScript") {
            if (typeof params?.expression === "string") seen.push(["script", params.expression]);
          } else if (method === "Runtime.callFunctionOn" && typeof params?.functionDeclaration === "string") {
            seen.push(["function", params.functionDeclaration]);
          }
        } catch {}
        const { browser } = client.data;
        if (browser.readyState === WebSocket.OPEN) browser.send(text);
        else client.data.queued.push(text);
      },
      close(client) {
        client.data.browser.close();
      },
    },
  });
  return { url: `ws://127.0.0.1:${server.port}/devtools/browser/relay`, seen, stop: () => server.stop(true) };
}

/** agent-browser's commands, each the way an agent runs it, but `eval`, `get value` and `wait --fn`: their scripts are
 * the agent's own, and a sealed session's policy denies the first two anyway. */
const commands = (site: string): string[][] => [
  ["open", site],
  ["snapshot"],
  ["snapshot", "-i"],
  ["snapshot", "-i", "-c"],
  ["click", "#b"],
  ["click", "@e1"],
  ["dblclick", "#h"],
  ["hover", "#b"],
  ["focus", "#name"],
  ["fill", "#name", "Ada"],
  ["type", "#t", "hello"],
  ["press", "Tab"],
  ["press", "Control+a"],
  ["keyboard", "type", "x"],
  ["keyboard", "inserttext", "y"],
  ["check", "#agree"],
  ["uncheck", "#agree"],
  ["check", "#news"],
  ["select", "#pick", "b"],
  ["select", "#pick", "Apple"],
  ["scroll", "down", "300"],
  ["scroll", "up"],
  ["scroll", "right", "10"],
  ["scrollintoview", "#far"],
  ["wait", "#h"],
  ["wait", "50"],
  ["wait", "--text", "Playground"],
  ["wait", "--load", "load"],
  ["get", "text", "#h"],
  ["get", "text", "body"],
  ["get", "html", "#h"],
  ["get", "attr", "#link", "href"],
  ["get", "title"],
  ["get", "url"],
  ["get", "count", "input"],
  ["get", "box", "#b"],
  ["get", "styles", "#b"],
  ["is", "visible", "#b"],
  ["is", "enabled", "#b"],
  ["is", "checked", "#agree"],
  ["find", "role", "button", "click", "--name", "Go"],
  ["find", "text", "Playground", "hover"],
  ["find", "label", "Name", "fill", "Grace"],
  ["find", "placeholder", "Name", "fill", "Ada"],
  ["find", "alt", "Logo", "hover"],
  ["find", "title", "Go", "hover"],
  ["find", "testid", "name", "fill", "Lin"],
  ["find", "first", "input", "check"],
  ["find", "nth", "1", "input", "hover"],
  ["find", "role", "heading", "text"],
  ["mouse", "move", "10", "10"],
  ["mouse", "wheel", "100"],
  ["highlight", "#h"],
  ["screenshot"],
  ["set", "viewport", "1024", "768"],
  ["scrollintoview", "#link"],
  ["click", "#link"],
  ["wait", "--url", "**/next"],
  ["back"],
  ["forward"],
  ["reload"],
  ["open", `${site}/next`],
  ["tab", "list"],
  ["console"],
  ["errors"],
  ["diff", "snapshot"],
];

/**
 * The script as the file keeps it: as read (a function wrapped as shapes.ts reads one), with each value a placeholder
 * of its kind, so its shape is the script's. Property keys and a computed member's string name what the script
 * touches, and stay.
 */
export function placeheld(script: string, kind: Kind): string {
  const text = kind === "function" ? `(\n${script}\n)` : script;
  const spans: [number, number, string][] = [];
  const visit = (node: unknown) => {
    if (Array.isArray(node)) return node.forEach((n) => visit(n));
    if (!node || typeof node !== "object") return;
    const n = node as AstNode & Record<string, any>;
    if (typeof n.type !== "string") return;
    switch (n.type) {
      case "Literal":
        if (typeof n.value === "string") spans.push([n.start, n.end, '""']);
        else if (n.bigint !== undefined) spans.push([n.start, n.end, " 0n "]);
        else if (typeof n.value === "number") spans.push([n.start, n.end, " 0 "]);
        else if (typeof n.value === "boolean") spans.push([n.start, n.end, " false "]);
        return;
      case "UnaryExpression":
        if ((n.operator === "-" || n.operator === "+") && n.argument.type === "Literal" && (typeof n.argument.value === "number" || n.argument.bigint !== undefined)) {
          spans.push([n.start, n.end, " 0 "]);
          return;
        }
        break;
      case "TemplateElement":
        spans.push([n.start, n.end, ""]);
        return;
      case "Property":
      case "MethodDefinition":
      case "PropertyDefinition":
        if (n.key?.type === "Literal" && (typeof n.key.value === "string" || typeof n.key.value === "number")) {
          for (const [k, v] of Object.entries(n)) if (k !== "key") visit(v);
          return;
        }
        break;
      case "MemberExpression":
        if (n.computed && n.property.type === "Literal" && typeof n.property.value === "string") {
          visit(n.object);
          return;
        }
        break;
      case "CallExpression":
        if (n.callee.type === "Identifier" && ["get", "call"].includes(n.callee.name) && typeof n.arguments[1]?.value === "string") {
          n.arguments.forEach((arg: unknown, index: number) => { if (index !== 1) visit(arg); });
          return;
        }
        break;
    }
    for (const [k, v] of Object.entries(n)) if (k !== "type" && k !== "start" && k !== "end") visit(v);
  };
  visit(parse(text, { ecmaVersion: "latest", sourceType: "script" }));
  spans.sort((a, b) => a[0] - b[0]);
  let out = "";
  let at = 0;
  for (const [start, end, placeholder] of spans) {
    if (start < at) continue;
    out += text.slice(at, start) + placeholder;
    at = end;
  }
  return compact(out + text.slice(at));
}

/** `text` without its comments and spacing, token by token: a line break stays where dropping it could change what
 * the script means (a semicolon it stands for), and a space where the two tokens would run together. */
function compact(text: string): string {
  let out = "";
  let end = 0;
  for (const token of tokenizer(text, { ecmaVersion: "latest" })) {
    const piece = text.slice(token.start, token.end);
    const gap = text.slice(end, token.start);
    const [before, after] = [out.at(-1) ?? "", piece[0] ?? ""];
    if (out && /[\n\r\u2028\u2029]/.test(gap) && !";{([,".includes(before) && !";)],}".includes(after)) out += "\n";
    else if (out && gap && !"{}()[];,:".includes(before) && !"{}()[];,:".includes(after)) out += " ";
    out += piece;
    end = token.end;
  }
  return out;
}

test("CI has what the shapes test needs", () => {
  // CI sets FLEETD_REQUIRE_AGENT_BROWSER, so that the test below fails there, not skips, without either.
  if (!process.env.FLEETD_REQUIRE_AGENT_BROWSER) return;
  expect(BINARY, "FLEETD_TEST_AGENT_BROWSER").toBeTruthy();
  expect(chrome, "a Chrome (FLEETD_TEST_CHROME)").toBeTruthy();
});

for (const taken of [false, true]) {
  test.skipIf(!BINARY || !chrome)(`a running agent drives Chrome after a node restart with the proxy port ${taken ? "taken" : "free"}`, async () => {
    const home = tempHome();
    const boot = () => {
      const { node, local } = testNode("devbox", {}, home.dir);
      const broker = start(node, new Broker(node, () => launch(chrome!, join(home.dir, "profiles"), true)));
      return { node, local, broker };
    };
    let current = boot();
    const port = current.broker.proxy.port;
    const env = {
      HOME: home.dir, AGENT_BROWSER_SOCKET_DIR: join(home.dir, "s"),
      ...Object.fromEntries(current.node.area("launch").env(THREAD, "/usr/bin:/bin")),
    };
    symlinkSync(BINARY!, join(binDir(home.dir), "agent-browser"));
    const run = (command: string, cli = "agent-browser") =>
      Bun.spawn([cli, command], { env, cwd: home.dir, stdin: "ignore", stdout: "ignore", stderr: "ignore", timeout: 10_000 }).exited;
    let occupied: Bun.Server<undefined> | undefined;
    let requests = 0;
    try {
      await current.local.call("session_start", {}, THREAD);
      expect(await run("snapshot")).toBe(0);
      await current.broker.shutdown();
      if (taken) {
        occupied = Bun.serve({
          hostname: "127.0.0.1", port,
          fetch() {
            requests++;
            return new Response(null, { status: 403 });
          },
        });
      }
      current = boot();
      expect(current.broker.proxy.port !== port).toBe(taken);
      await current.local.call("session_start", {}, THREAD);
      // The agent still has its original environment and a daemon from before the restart.
      expect(await run("snapshot")).toBe(0);
      expect(requests).toBe(0);
      // Another agent knows the port and thread, but only has its own signature.
      const other = current.broker.proxy.url("other").replace("other.", `${THREAD}.`).replace("ws:", "http:");
      expect((await fetch(other)).status).toBe(403);
    } finally {
      await run("close");
      if (taken) await run("close", BINARY!);
      occupied?.stop(true);
      await current.broker.shutdown();
      home.done();
    }
  });
}

test.skipIf(!BINARY || !chrome)("agent-browser distinguishes a closed browser from a policy denial", async () => {
  const r = await rig();
  mkdirSync(binDir(r.home), { recursive: true });
  symlinkSync(BINARY!, join(binDir(r.home), "agent-browser"));
  const env = {
    HOME: r.home, AGENT_BROWSER_SOCKET_DIR: join(r.home, "sockets"),
    ...Object.fromEntries(browserEnv(r.home, THREAD, r.broker.proxy.url(THREAD), "/usr/bin:/bin")),
  };
  const run = async (...args: string[]) => {
    const child = Bun.spawn(["agent-browser", ...args], { env, cwd: r.home, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 10_000 });
    const [out, err, code] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
    return { out, err, code };
  };
  try {
    const before = await run("snapshot");
    expect((await r.call("session_start")).error).toBeUndefined();
    const snapshot = await run("snapshot", "--json");
    expect(snapshot.code).toBe(0);
    expect(JSON.parse(snapshot.out).success).toBe(true);
    await r.broker.policy(THREAD, true);
    const denied = await run("eval", "document.title");
    expect(denied.code).toBe(1);
    expect(denied.err).toContain("denied by policy");
    await r.broker.housekeep(Date.now() + 60 * 60_000);
    const idle = await run("eval", "document.title");
    expect((await r.call("session_start")).error).toBeUndefined();
    expect((await run("snapshot")).code).toBe(0);
    expect((await r.call("session_end")).error).toBeUndefined();
    const ended = await run("snapshot");
    for (const result of [before, idle, ended]) {
      expect(result.code).toBe(1);
      expect(result.out).toBe("");
      expect(result.err).toContain("No browser is open. Call session_start to open one.");
      expect(result.err).not.toContain("denied by policy");
    }
  } finally {
    const close = Bun.spawn([BINARY!, "close"], { env, cwd: r.home, stdout: "ignore", stderr: "ignore", timeout: 10_000 });
    await close.exited;
    await r.done();
  }
});

test.skipIf(!BINARY || !chrome)("agent-browser can click, fill and scroll refs after a vault fill and the next browser opens signed in", async () => {
  const html = (body: string) => new Response(body, { headers: { "content-type": "text/html" } });
  const widget = Bun.serve({
    hostname: "127.0.0.1", port: 0, tls: testTls(),
    fetch: () => html(`<script>window.name='Widget'</script><label>Email or Phone Number<input id=email></label>
      <button onclick="this.textContent='Selected'">Continue</button>
      <label>Notes<textarea oninput="this.setAttribute('aria-label', this.value === 'hello' ? 'Saved' : 'Notes')"></textarea></label>
      ${'<button>Option</button>'.repeat(28)}
      <a href="#other" onclick="event.preventDefault(); this.textContent='Other options'"><span>Try another way</span></a>`),
  });
  const login = `https://localhost:${widget.port}/`;
  const shell = Bun.serve({
    hostname: "127.0.0.1", port: 0, tls: testTls(),
    fetch(req) {
      if (req.method === "POST") {
        const signedIn = html("<h1 id=signed>Signed in</h1>");
        signedIn.headers.append("Set-Cookie", "__Host-session=ada; Secure; HttpOnly; Path=/");
        signedIn.headers.append("Set-Cookie", "__Secure-auth=active; Domain=.example.localhost; Secure; HttpOnly; Path=/; SameSite=None");
        return signedIn;
      }
      const cookies = req.headers.get("cookie")?.split("; ") ?? [];
      if (cookies.includes("__Host-session=ada") && cookies.includes("__Secure-auth=active")) return html("<title>Welcome back</title>");
      return html(`<iframe role=none name=auth id=auth-widget src="${login}"></iframe><form method=post><button id=done>Done</button></form>
        <label>Amount<input type=range value=1></label><label>Day<input type=date role=textbox></label><label>Shade<input type=color></label>
        <script>document.oninput = event => document.getElementById('done').textContent = event.target.type + ':' + event.target.value</script>`);
    },
  });
  const site = `https://accounts.example.localhost:${shell.port}/`;
  const ref = "op://Team/Widget/username";
  const user = "ada@login.devbox.test";
  const browser = await rig();
  const workspace = signinsWorkspace();
  wireSignins(browser, workspace);
  browser.broker.credentials.vaultFor = fakeVault({ [ref]: user }, [site, login]).vaultFor;
  const dir = mkdtempSync(join(tmpdir(), "fleetd-widget-"));
  const started = await browser.call("session_start", { purpose: "Embedded sign-in" });
  const trace = relay(String(started.result!.cdp));
  const env = {
    PATH: "/usr/bin:/bin", HOME: dir, AGENT_BROWSER_CDP: trace.url, AGENT_BROWSER_SOCKET_DIR: join(dir, "sockets"),
    AGENT_BROWSER_SESSION: "widget", AGENT_BROWSER_ACTION_POLICY: policyPath(browser.home, THREAD),
  };
  const run = async (...args: string[]) => {
    const child = Bun.spawn([BINARY!, ...args], { env, cwd: dir, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 30_000 });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { code, text: out + err };
  };
  try {
    expect((await run("open", site)).code).toBe(0);
    const snapshot = await run("snapshot", "-i");
    const frame = await run("frame", "#auth-widget");
    expect(frame.code, frame.text).toBe(0);
    expect(snapshot.text).toContain('textbox "Email or Phone Number"');
    expect((await run("snapshot", "-i")).text).toContain('textbox "Email or Phone Number"');
    expect((await browser.call("fill_credential", { ref, target: "#email", submit: false })).error).toBeUndefined();
    const sealed = await run("snapshot", "-i");
    expect(sealed.text).toContain('textbox "Email or Phone Number"');
    expect(sealed.text).not.toContain(user);
    const link = sealed.text.match(/link "Try another way" \[ref=(e\d+)\]/)?.[1];
    expect(link, sealed.text).toBeDefined();
    for (const command of [["click", `@${link}`], ["hover", `@${link}`], ["press", "Tab"], ["scrollintoview", `@${link}`]]) {
      const result = await run(...command);
      expect(result.code, `${command.join(" ")}: ${result.text}`).toBe(0);
    }
    expect((await run("snapshot", "-i")).text).toContain('link "Other options"');
    const scroll = await run("scroll", "up", "100", "-s", `@${link}`, "--json");
    expect(scroll.code, scroll.text).toBe(0);
    expect(scroll.text).toContain('"scrolled":true');
    for (const command of [
      ["get", "value", "#email"], ["eval", "document.title"], ["cookies", "get"], ["storage", "local", "get"], ["storage", "session", "get"],
    ]) {
      const result = await run(...command);
      expect(result.code, command.join(" ")).not.toBe(0);
      expect(result.text).toMatch(/denied|refused/);
      expect(result.text).not.toContain(user);
    }
    for (const kind of ["text", "html"]) {
      const result = await run("get", kind, "#email");
      expect(result.code, result.text).toBe(0);
      expect(result.text).not.toContain(user);
    }
    const button = sealed.text.match(/button "Continue" \[ref=(e\d+)\]/)?.[1];
    const notes = sealed.text.match(/textbox "Notes" \[ref=(e\d+)\]/)?.[1];
    expect(button, sealed.text).toBeDefined();
    expect(notes, sealed.text).toBeDefined();
    for (const command of [["click", `@${button}`], ["fill", `@${notes}`, "hello"], ["scroll", "down", "100", "-s", `@${notes}`]]) {
      const result = await run(...command);
      expect(result.code, `${command[0]}: ${result.text}`).toBe(0);
    }
    const after = await run("snapshot", "-i");
    expect(after.text).toContain('button "Selected"');
    expect(after.text).toContain('textbox "Saved"');
    expect(after.text).not.toContain(user);
    expect((await run("frame", "main")).code).toBe(0);
    for (const [type, name, value] of [["range", "Amount", "17"], ["date", "Day", "2026-12-20"], ["color", "Shade", "#abcdef"]] as const) {
      const before = await run("snapshot");
      const control = before.text.match(new RegExp(`"${name}" \\[ref=(e\\d+)`))?.[1];
      expect(control, before.text).toBeDefined();
      const result = await run("fill", `@${control}`, value);
      expect(result.code, result.text).toBe(0);
      expect((await run("snapshot", "-i")).text).toContain(`button "${type}:${value}"`);
    }
    const inspect = trace.seen.find(([kind, script]) => kind === "function" && script.includes("el.value"))![1];
    const params = { functionDeclaration: inspect };
    expect(sealedRefusal("Runtime.callFunctionOn", params)).toBeUndefined();
    expect(params.functionDeclaration).not.toMatch(/el\.(value|innerText|selectionStart|selectionEnd)/);
    for (const altered of [inspect.replace("'password'", "'text'"), inspect.replace("el.value", "this.value")]) {
      expect(sealedRefusal("Runtime.callFunctionOn", { functionDeclaration: altered })).toContain("refused");
    }
    const setter = trace.seen.find(([kind, script]) => kind === "function" && script.startsWith("function(value)"))![1];
    const native = { functionDeclaration: setter };
    expect(sealedRefusal("Runtime.callFunctionOn", native)).toBeUndefined();
    expect(native.functionDeclaration).not.toMatch(/el\.value|stored:/);
    expect(sealedRefusal("Runtime.callFunctionOn", { functionDeclaration: setter.replace("'input'", "'text'") })).toContain("refused");
    const clicked = await run("click", "#done");
    expect(clicked.code, clicked.text).toBe(0);
    expect((await run("wait", "#signed")).code).toBe(0);
    expect((await browser.call("session_end")).error).toBeUndefined();
    expect(workspace.state.set?.cookies.map((cookie) => cookie.expires)).toEqual([-1, -1]);
    const reopened = await browser.call("session_start", { purpose: "Return signed in" }, "t-return");
    const client = await driver(String(reopened.result!.cdp));
    try {
      const page = await client.page();
      await client.ok("Page.navigate", { url: site }, page);
      await client.until(page, "document.title", "Welcome back");
    } finally {
      client.close();
      await browser.call("session_end", {}, "t-return");
    }
  } finally {
    await run("close");
    trace.stop();
    await browser.done();
    shell.stop(true);
    widget.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});

test.skipIf(!BINARY || !chrome)("agent-browser's scripts are all pinned shapes", async () => {
  const site = playground();
  const r = await rig();
  const dir = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "fleetd-shapes-"));
  let relayed: ReturnType<typeof relay> | undefined;
  try {
    const started = await r.call("session_start", { purpose: "agent-browser's scripts" });
    relayed = relay(String(started.result!.cdp));
    const env = {
      PATH: "/usr/bin:/bin",
      HOME: dir,
      AGENT_BROWSER_CDP: relayed.url,
      AGENT_BROWSER_SOCKET_DIR: join(dir, "sockets"),
      AGENT_BROWSER_SESSION: "fleetd-shapes",
    };
    for (const args of [...commands(`http://127.0.0.1:${site.port}`), ["close"]]) {
      // Not spawnSync: the relay runs in this process, and answers only while it waits.
      const child = Bun.spawn([BINARY!, ...args], { env, cwd: dir, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 60_000 });
      const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      if (code !== 0 && args[0] !== "close") console.error(`${args.join(" ")}: ${stdout}${stderr}`);
    }
    await r.call("session_end");

    // By shape: each once, in a stable order. One that writes where a sealed session never lets a script write is left
    // out, as a sealed session would refuse it anyway.
    const found = new Map<string, string>();
    for (const [kind, script] of relayed.seen) {
      const why = writes(script, kind);
      if (why) {
        console.error(`left out, ${why}: ${script}`);
        continue;
      }
      const kept = placeheld(script, kind);
      const hash = shape(script, kind);
      expect(shape(kept, "script"), kept).toBe(hash);
      if (!found.has(hash)) found.set(hash, kept);
    }
    expect(found.size).toBeGreaterThan(10);
    if (process.env.FLEETD_WRITE_SHAPES) {
      const shapes = [...found].sort(([a], [b]) => (a < b ? -1 : 1)).map(([hash, script]) => ({ hash, script }));
      writeFileSync(FILE, `${JSON.stringify({ agentBrowser: VERSION, shapes }, null, 2)}\n`);
      return;
    }
    for (const [kind, script] of relayed.seen) {
      if (writes(script, kind)) continue;
      expect(pinned(script, kind), `not pinned (run scripts/agent-browser-shapes.sh): ${script}`).toBe(true);
      // And a sealed session runs each as agent-browser sent it, its values included.
      expect(refusal(script, kind), script).toBeUndefined();
    }
  } finally {
    relayed?.stop();
    await r.done();
    site.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});
