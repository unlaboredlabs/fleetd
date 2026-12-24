// Sets today's app's pages to the clock of its made-up data, as its own pictures do, so that both apps show the same days:
// `electron -r bench/clock.cjs app/desktop`, with BENCH_NOW in ms.
if (process.type === "browser") {
  const { app, session } = require("electron");
  void app.whenReady().then(() => session.defaultSession.registerPreloadScript({ type: "frame", filePath: __filename }));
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
