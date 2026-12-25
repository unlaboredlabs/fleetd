// Sets today's app's pages to the clock of its made-up data, as its own pictures do, so that both apps show the same days:
// `electron -r bench/clock.cjs app/desktop`, with BENCH_NOW in ms. BENCH_ROUTE is the page to go to once it is up.
if (process.type === "browser") {
  const { app, session } = require("electron");
  void app.whenReady().then(() => session.defaultSession.registerPreloadScript({ type: "frame", filePath: __filename }));
  const route = process.env.BENCH_ROUTE;
  if (route !== undefined)
    app.on("browser-window-created", (_, window) =>
      window.webContents.once("did-finish-load", () => window.webContents.executeJavaScript(`location.hash = ${JSON.stringify(route)}; 0`)),
    );
} else {
  const { contextBridge } = require("electron");
  const now = Number(process.env.BENCH_NOW);
  contextBridge.executeInMainWorld({
    func: (at) => {
      const Real = Date;
      const off = at - Real.now();
      globalThis.Date = class extends Real {
        constructor(...given) {
          if (given.length === 0) super(Real.now() + off);
          else super(...given);
        }
        static now() {
          return Real.now() + off;
        }
      };
    },
    args: [now],
  });
}
