// Files, pictures and artifacts of today's app and this one, side by side: the same steps on the same throwaway
// workspace (bench/files.ts), at the same size and twice the pixels.
//
//   (app/desktop) MAIN_VITE_FLEETD_TEST_BUILD=1 npx electron-vite build; node fixtures/build.ts artifacts-published
//   cargo build -p fleetd-native --features rune/tooling,rune/json,rune/headless
//   xvfb-run -a -s "-screen 0 2900x1900x24" bun app/native/qa/files.ts <out> 1400x900 light [step…]
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { open } from "./drive.ts";

const [dir, size = "1400x900", theme = "light", ...only] = process.argv.slice(2);
if (!dir) throw new Error("files.ts <out> [size] [light|dark] [step…]");
const out = resolve(dir);
mkdirSync(out, { recursive: true });
const [width = 0, height = 0] = size.split("x").map(Number);
const root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "native-files-"));
const desktop = resolve(import.meta.dir, "../../desktop");
process.env.WINIT_X11_SCALE_FACTOR = "2";

/** What opens each page: in today's app by the words on it, in this one by its keys. */
const steps: Record<string, { today: string[]; native: string[] }> = {
  chat: { today: [], native: [] },
  list: { today: ["tab:Artifacts"], native: ["panel.Artifacts"] },
  report: { today: ["tab:Artifacts", "row:Dependency sweep"], native: ["panel.Artifacts", "artifact:dependency-sweep"] },
  web: { today: ["tab:Artifacts", "row:Build times"], native: ["panel.Artifacts", "artifact:build-times"] },
  table: { today: ["tab:Artifacts", "row:build-profile.csv"], native: ["panel.Artifacts", "file:build-profile.csv"] },
  json: { today: ["tab:Artifacts", "row:config.json"], native: ["panel.Artifacts", "file:config.json"] },
  code: { today: ["tab:Artifacts", "row:retry.ts"], native: ["panel.Artifacts", "file:retry.ts"] },
  text: { today: ["tab:Artifacts", "row:deploy.log"], native: ["panel.Artifacts", "file:deploy.log"] },
  notes: { today: ["tab:Artifacts", "row:notes.md"], native: ["panel.Artifacts", "file:notes.md"] },
  pdf: { today: ["tab:Artifacts", "row:handbook.pdf"], native: ["panel.Artifacts", "file:handbook.pdf"] },
  viewer: { today: ["label:Open page.png"], native: ["picture:page.png"] },
};
const wanted = only.length > 0 ? only : Object.keys(steps);

const place = process.env.FLEETD_FILES ? resolve(process.env.FLEETD_FILES) : join(root, "workspace");
const rig = process.env.FLEETD_FILES ? undefined : Bun.spawn(["bun", resolve(import.meta.dir, "../bench/files.ts"), place, ...(process.env.PICTURE ? [process.env.PICTURE] : [])], { stdout: "ignore", stderr: "inherit" });
const at = await (async () => {
  for (let i = 0; i < 120; i++) {
    try {
      return JSON.parse(readFileSync(join(place, "hub.json"), "utf8")) as { hub: string; code: string; ids: Record<string, string> };
    } catch {
      await Bun.sleep(250);
    }
  }
  throw new Error("the workspace didn't start");
})();
const code = async () => (await fetch(at.code)).text();

/** Today's app, over its debugging port. */
const today = async () => {
  const home = join(root, "today");
  mkdirSync(join(home, "fleetd"), { recursive: true });
  chmodSync(join(home, "fleetd"), 0o700);
  writeFileSync(join(home, "fleetd/app-pair.json"), JSON.stringify({ code: await code(), expiresAt: new Date(Date.now() + 300_000).toISOString(), hub: at.hub }), { mode: 0o600 });
  const keep = Object.fromEntries(["PATH", "DISPLAY", "XAUTHORITY", "TMPDIR"].flatMap((k) => (process.env[k] ? [[k, process.env[k]]] : [])));
  const app = Bun.spawn([join(desktop, "node_modules/electron/dist/electron"), desktop, `--user-data-dir=${join(home, "chromium")}`, "--no-sandbox", "--remote-debugging-port=0", "--remote-allow-origins=*"], {
    env: { ...keep, HOME: home, FLEETD_HOME: join(home, "fleetd"), LANG: "en_US.UTF-8" },
    stdout: "ignore",
    stderr: "pipe",
  });
  let port = "";
  const reader = app.stderr.getReader();
  for (let said = ""; port === ""; ) {
    const { value, done } = await reader.read();
    if (done) throw new Error("today's app ended");
    said += new TextDecoder().decode(value);
    port = /127\.0\.0\.1:(\d+)\/devtools/u.exec(said)?.[1] ?? "";
  }
  void (async () => {
    while (!(await reader.read()).done);
  })();
  let page: { type: string; webSocketDebuggerUrl: string } | undefined;
  while (page === undefined) {
    await Bun.sleep(200);
    page = ((await (await fetch(`http://127.0.0.1:${port}/json`)).json()) as { type: string; webSocketDebuggerUrl: string }[]).find((p) => p.type === "page");
  }
  const line = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((done) => (line.onopen = done));
  const waiting = new Map<number, (answer: { result?: any; error?: { message: string } }) => void>();
  line.onmessage = (e) => {
    const answer = JSON.parse(String(e.data));
    waiting.get(answer.id)?.(answer);
  };
  let id = 0;
  const call = (method: string, params: object = {}) =>
    new Promise<any>((done, fail) => {
      waiting.set(++id, ({ result, error }) => (error ? fail(new Error(`${method}: ${error.message}`)) : done(result)));
      line.send(JSON.stringify({ id, method, params }));
    });
  await call("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 2, mobile: false });
  await call("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: theme }, { name: "prefers-reduced-motion", value: "reduce" }] });
  const run = async (js: string) => (await call("Runtime.evaluate", { expression: js, returnByValue: true })).result?.value as unknown;
  /** Presses what `what` names once it is there. */
  const press = async (what: string) => {
    const [kind = "", words = ""] = [what.slice(0, what.indexOf(":")), what.slice(what.indexOf(":") + 1)];
    const find = {
      bot: `[...document.querySelectorAll("a,button,[role=option],[role=button]")].find((e) => e.textContent.startsWith(${JSON.stringify(words)}))`,
      tab: `[...document.querySelectorAll("[role=tab],button")].find((e) => (e.getAttribute("aria-label") ?? e.textContent).startsWith(${JSON.stringify(words)}))`,
      row: `[...document.querySelectorAll("ul button, section button")].find((e) => e.textContent.includes(${JSON.stringify(words)}))`,
      title: `document.querySelector("button[data-glass]")`,
      label: `document.querySelector(${JSON.stringify(`[aria-label="${words}"]`)})`,
    }[kind];
    for (let i = 0; i < 40; i++) {
      const spot = (await run(`(() => { const e = ${find}; if (!e) return; e.scrollIntoView({ block: "nearest" }); const r = e.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`)) as [number, number] | undefined;
      if (spot !== undefined) {
        const [x, y] = spot;
        for (const type of ["mousePressed", "mouseReleased"]) await call("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
        await call("Input.dispatchMouseEvent", { type: "mouseMoved", x: 2, y: 2 });
        return;
      }
      await Bun.sleep(100);
    }
    throw new Error(`today's app has no ${what}`);
  };
  return {
    press,
    panel: () => run(`document.querySelector("[role=tab]") !== null`),
    shows: (tab: string) => run(`[...document.querySelectorAll("[role=tab][aria-selected=true]")].some((e) => (e.getAttribute("aria-label") ?? e.textContent).startsWith(${JSON.stringify(tab)}))`),
    fresh: async () => {
      await call("Page.reload");
      await Bun.sleep(1200);
      await press("bot:Storefront");
      await Bun.sleep(500);
    },
    snap: async (file: string) => {
      await Bun.sleep(700);
      // A PDF's first page is drawn a while after its place is there.
      const drawing = `document.querySelector("[aria-label='Zoom in']") !== null && document.querySelector("[data-page='1'][data-state=drawn]") === null`;
      for (let i = 0; i < 100 && file.includes("pdf") && (await run(drawing)); i++) await Bun.sleep(100);
      writeFileSync(file, Buffer.from((await call("Page.captureScreenshot", { format: "png" })).data, "base64"));
    },
    end: async () => {
      line.close();
      app.kill();
      await app.exited;
    },
  };
};

const native = async () => {
  const app = await open(join(root, "native"), theme, { width, height });
  await app.tap("signin.own");
  await app.tap("signin.address");
  await app.type(at.hub);
  await app.key("Tab");
  await app.type(await code());
  await app.key("Enter");
  await app.at("row.devbox/storefront");
  return app;
};

let failed = 0;
const pair = async (name: string, app: { snap: (file: string) => Promise<void> }, go: () => Promise<void>) => {
  try {
    await go();
  } catch (error) {
    failed++;
    console.log(`FAIL ${name}: ${error instanceof Error ? error.message : String(error)}`);
  }
  await app.snap(join(out, `${name}.png`));
};
const names = (step: string, side: string) => `${step}-${size}-${theme}-${side}`;
try {
  await Promise.all([
    (async () => {
      const app = await today();
      for (const step of wanted) {
        await pair(names(step, "today"), app, async () => {
          await app.fresh();
          for (const p of steps[step]!.today) {
            // A narrow window hides the panel; the bot's name brings it.
            if (p === "tab:Artifacts" && !(await app.panel())) {
              await app.press("title:");
              await Bun.sleep(400);
            }
            // Pressing the tab that is on show would close the panel.
            if (p === "tab:Artifacts" && (await app.shows("Artifacts"))) continue;
            await app.press(p);
          }
        });
      }
      await app.end();
    })(),
    (async () => {
      const app = await native();
      let asked = false;
      for (const step of wanted) {
        await pair(names(step, "native"), app, async () => {
          for (let i = 0; i < 3; i++) await app.key("Escape");
          await app.tap("row.devbox/atlas");
          await app.tap("row.devbox/storefront");
          // A narrow window keeps the panel away until it's asked for.
          if (width < 1000 && !asked && steps[step]!.native[0] === "panel.Artifacts") {
            await app.tap("panel.show");
            asked = true;
          }
          for (const p of steps[step]!.native) {
            const [kind, name = ""] = p.split(":");
            // It opens only once it is drawn.
            if (kind === "picture") await Bun.sleep(700);
            await app.tap(kind === "artifact" ? `a.${name}` : kind === "file" ? `f.${at.ids[name] ?? ""}` : kind === "picture" ? `picture.${at.ids[name] ?? ""}` : p);
            // Its first page is drawn after it opens, slowly in a debug build.
            if (name.endsWith(".pdf")) await Bun.sleep(2500);
          }
        });
      }
      await app.end();
    })(),
  ]);
} finally {
  rig?.kill();
}
console.log(out);
process.exit(failed > 0 ? 1 : 0);
