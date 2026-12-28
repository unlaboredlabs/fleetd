// What `fleetd init` ends with (cli/setup/hub_wizard.ts, finish): the way to go on writing to a bot that answers
// already is there even while something else is left to do.
import { expect, test } from "bun:test";
import { join } from "node:path";

const setup = join(import.meta.dir, "../../src/cli/setup");
const CHAT = `fleetd chat devbox/garden "What should I look at first?" --wait --key-file /k`;

async function end(left: string, connected = true): Promise<string> {
  const child = `import { finish } from ${JSON.stringify(join(setup, "hub_wizard.ts"))};
import { Checklist } from ${JSON.stringify(join(setup, "checklist.ts"))};
const list = new Checklist();
${left}
finish(list, { hub: "http://127.0.0.1:4790", workers: ["devbox"], connected: ${connected}, project: { title: "garden", machineId: "devbox" }, chat: ${JSON.stringify(CHAT)} });
process.exit(0);`;
  const ran = Bun.spawn([process.execPath, "-e", child], { stdout: "ignore", stderr: "pipe", env: { ...process.env, NO_COLOR: "1" } });
  const [said] = await Promise.all([new Response(ran.stderr).text(), ran.exited]);
  return said;
}

test("the command to chat with the bot is there whatever is left to do", async () => {
  const [ready, todo, failed, unconnected] = await Promise.all([
    end(""),
    end(`list.todo("browser", "lacks libraries", "add the libraries agents' browser needs", "sudo apt-get install -y libnss3");`),
    end(`list.failed("GitHub", "not connected", "fleetd init --step github");`),
    end(`list.failed("GitHub", "not connected", "fleetd init --step github");`, false),
  ]);
  expect(ready).toEndWith(`\n${CHAT}\n`);
  expect(todo).toContain("add the libraries agents' browser needs: sudo apt-get install -y libnss3");
  expect(todo).toEndWith(`\nThen run fleetd init again; it keeps what's done.\n   Meanwhile, chat with garden: ${CHAT}\n`);
  expect(failed).toEndWith(`\nFix those, then run fleetd init again; it keeps what's done.\n   Meanwhile, chat with garden: ${CHAT}\n`);
  expect(unconnected).toEndWith(`\nConnect a model to start garden: fleetd init --step claude\n   Then: ${CHAT}\n`);
}, 20_000);
