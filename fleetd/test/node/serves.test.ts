// Whether what an agent left running is a server, or a test run with the web server it started for itself (`serves`,
// ../../src/node/runner/kept.ts). The command lines are those real ones show while only their server is up.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { serves } from "../../src/node/runner/kept.ts";
import { descendants, table } from "../../src/node/runner/procs.ts";
import { tempHome } from "../helpers.ts";

const home = tempHome();
afterAll(() => home.done());

beforeAll(() => {
  // On a port below those the system hands out, as a dev server's is.
  writeFileSync(join(home.dir, "server.cjs"), `const server = require("node:net").createServer();
const listen = () => server.listen(20_000 + Math.floor(Math.random() * 12_000), "127.0.0.1");
server.on("error", listen).on("listening", () => console.log("up"));
listen();`);
  // What starts it and, so far, nothing else, as Playwright does while it sets up and between two of its workers.
  for (const file of ["npm.cjs", ...["playwright", "start-server-and-test", "start.js", "turbo", "test/nodemon"].map((name) => `bin/${name}`), "node_modules/playwright/cli.js", "node_modules/@playwright/test/cli.js"]) {
    mkdirSync(dirname(join(home.dir, file)), { recursive: true });
    writeFileSync(join(home.dir, file), `require("node:child_process").spawn(process.execPath, ["server.cjs"], { detached: true, stdio: ["pipe", "inherit", "inherit"] });`);
  }
  writeFileSync(join(home.dir, "app.test.cjs"), `require("bun:test").test("waits for its server", () => new Promise(() => require("./npm.cjs")), 60_000);`);
});

test.skipIf(process.platform !== "linux").each([
  [["node", "bin/playwright", "test"], false],
  [["node", "node_modules/playwright/cli.js", "test"], false],
  [["node", "node_modules/@playwright/test/cli.js", "test"], false],
  [["node", "bin/start-server-and-test", "dev", "http://127.0.0.1:3000", "node run.js"], false],
  // npm shows its command as one word, and so stand the commands of other programs here.
  [["npm run test:e2e        "], false],
  [["npm run test:integration        "], false],
  [["bun --env-file=.env.test test"], false],
  [["bun", "--env-file=config files/.env.test", "test", "./app.test.cjs"], false],
  [["bun --smol --cwd app test"], false],
  [["bun --conditions development test"], false],
  [["bun --port 4000 test"], false],
  [["npm run dev        "], true],
  // What is handed on to a dev server.
  [["npm run dev ./test"], true],
  [["npm run dev --mode test"], true],
  [["npm run dev test"], true],
  [["npm start ./test"], true],
  [["bun --cwd test dev"], true],
  [["node", "bin/start.js", "test"], true],
  [["node", "bin/test/nodemon", "--env", "test", "server.js"], true],
  [["node", "bin/turbo", "run", "dev", "--filter=test-app"], true],
  [["node", "bin/test/nodemon", "server.js"], true],
] as [[string, ...string[]], boolean][])("%j with only its web server up is a server: %p", async ([name, ...args], server) => {
  const run = Bun.spawn(["bash", "-c", `(exec -a "$0" '${process.execPath}' "$@"); exit 5`, name, ...(args.length ? args : ["npm.cjs"])], { cwd: home.dir, stdout: "pipe" });
  try {
    // `bun test` says its version first.
    let said = "";
    for await (const chunk of run.stdout) if ((said += new TextDecoder().decode(chunk)).endsWith("up\n")) break;
    expect(said).toEndWith("up\n");
    expect(serves(run.pid)).toBe(server);
  } finally {
    for (const { pid } of [...descendants(table(), run.pid), run]) process.kill(pid, "SIGKILL");
  }
});
