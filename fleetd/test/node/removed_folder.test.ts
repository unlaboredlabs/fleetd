// A bot deleted with its folder: the folder goes only when no other bot on the computer works in it, however that one's
// path is written.
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CAPABILITIES } from "../../src/node/index.ts";
import { SessionService } from "../../src/node/sessions/index.ts";
import { CAP_FOLDER_CHECKED } from "../../src/shared/node_link.ts";
import { tempHome } from "../helpers.ts";
import { hubCalls, sessionConfig, until } from "./session-kit.ts";

const home = tempHome();
let service: SessionService;
const { ok } = hubCalls(() => service);
beforeAll(async () => void (service = await SessionService.start(sessionConfig(home.dir))));
afterAll(async () => {
  await service.stopAll();
  home.done();
});

test("a computer says that it checks this itself, which a workspace asks of it before it has a folder removed", () => {
  expect(CAPABILITIES).toContain(CAP_FOLDER_CHECKED);
});

const OTHERS = {
  "a path with /./": (root: string) => join(root, "..") + "/./" + root.split("/").at(-1),
  "a link to it": (root: string) => {
    symlinkSync(root, `${root}-link`);
    return `${root}-link`;
  },
  "a link to a folder in it": (root: string) => {
    symlinkSync(join(root, "site"), `${root}-site`);
    return `${root}-site`;
  },
};
for (const [n, [how, other]] of Object.entries(OTHERS).entries()) {
  test(`a removed bot's folder stays while another bot works there by ${how}, and goes with the last`, async () => {
    const root = join(home.dir, `notes${n}`);
    mkdirSync(join(root, "site"), { recursive: true });
    writeFileSync(join(root, "site", "page.html"), "the other bot's");
    const warned = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await ok("project_upsert", { projectId: `a${n}`, title: "Notes", workspaceRoot: root });
      await ok("project_upsert", { projectId: `b${n}`, title: "Site", workspaceRoot: other(root) });
      await ok("project_remove", { projectId: `a${n}`, erase: true, removeFolder: true });
      await until("the folder kept", () => warned.mock.calls.flat().some((line) => String(line).includes("another bot works in it")));
      expect(existsSync(join(root, "site", "page.html"))).toBe(true);
    } finally {
      warned.mockRestore();
    }
    await ok("project_remove", { projectId: `b${n}`, erase: true });
    await ok("project_upsert", { projectId: `c${n}`, title: "Notes", workspaceRoot: root });
    await ok("project_remove", { projectId: `c${n}`, erase: true, removeFolder: true });
    await until("the folder gone", () => !existsSync(root));
  });
}
