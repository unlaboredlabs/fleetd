// A bot's setup that names no inputs (src/node/worktree/setup.ts): keyed on the repo's tracked lockfiles, so a worktree
// set up before is not set up again while they are unchanged, and is when one changes. Inputs a bot named still key it.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Place } from "../../src/node/place/index.ts";
import { imageKey } from "../../src/node/place/image.ts";
import { lockfiles } from "../../src/node/worktree/lockfiles.ts";
import { run, type Plan } from "../../src/node/worktree/setup.ts";
import { projectSettings, taskSetup } from "../../src/hub/projects/settings.ts";
import { kit, project } from "../work-kit.ts";

const root = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "fleetd-setup-lockfiles-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const git = (cwd: string, ...args: string[]) => {
  const r = Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
};

/** A repo at `name` with `files` committed. */
function repo(name: string, files: Record<string, string>): string {
  const cwd = join(root, name);
  mkdirSync(cwd, { recursive: true });
  git(cwd, "init", "-q");
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(cwd, path, ".."), { recursive: true });
    writeFileSync(join(cwd, path), text);
  }
  git(cwd, "add", "-A");
  git(cwd, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init");
  return cwd;
}

/** A place that runs nothing, counting what it was asked to run. */
function counting(): { place: Place; ran: string[] } {
  const ran: string[] = [];
  const place = {
    run: async ({ argv }: { argv: string[] }) => {
      ran.push(argv[argv.length - 1]!);
      return { exitCode: 0, outputTail: "", timedOut: false };
    },
  } as unknown as Place;
  return { place, ran };
}

const setUp = (place: Place, plan: Plan, cwd: string) =>
  run(
    place,
    plan,
    cwd,
    {},
    [],
    () => {},
    () => {},
  );

test("setup with no inputs is reused while the tracked lockfiles are unchanged, and runs again when one changes", async () => {
  const cwd = repo("plain", { "bun.lock": "a\n", "web/pnpm-lock.yaml": "x\n", "README.md": "hi\n" });
  const { place, ran } = counting();
  const plan: Plan = { commands: ["bun install"] };

  expect((await setUp(place, plan, cwd)).kind).toBe("done");
  expect((await setUp(place, plan, cwd)).kind).toBe("reused");
  // A file that is no lockfile changes nothing.
  writeFileSync(join(cwd, "README.md"), "changed\n");
  expect((await setUp(place, plan, cwd)).kind).toBe("reused");

  writeFileSync(join(cwd, "web/pnpm-lock.yaml"), "y\n");
  expect((await setUp(place, plan, cwd)).kind).toBe("done");
  expect((await setUp(place, plan, cwd)).kind).toBe("reused");
  expect(ran).toEqual(["bun install", "bun install"]);
});

test("a fresh worktree runs a bot's saved commands in order and still keys them on its named inputs", async () => {
  const cwd = repo("named", { "bun.lock": "a\n", "deps.txt": "1\n" });
  const { place, ran } = counting();
  const { hub } = kit();
  const bot = project(hub, { machineId: "devbox", projectId: "notes" });
  projectSettings(hub).setSetup(bot, { commands: ["make deps", "make generate"], inputs: ["deps.txt"] });
  const plan = taskSetup(hub, bot, undefined)!;

  expect((await setUp(place, plan, cwd)).kind).toBe("done");
  expect(ran).toEqual(["make deps", "make generate"]);
  writeFileSync(join(cwd, "bun.lock"), "b\n");
  expect((await setUp(place, plan, cwd)).kind).toBe("reused");
  writeFileSync(join(cwd, "deps.txt"), "2\n");
  expect((await setUp(place, plan, cwd)).kind).toBe("done");
});

test("a repo with no lockfile and no inputs sets up every time", async () => {
  const cwd = repo("bare", { "README.md": "hi\n" });
  const { place } = counting();
  const plan: Plan = { commands: ["./configure"] };
  expect((await setUp(place, plan, cwd)).kind).toBe("done");
  expect((await setUp(place, plan, cwd)).kind).toBe("done");
});

test("a computer image's key follows the tracked lockfiles too", () => {
  const files: Record<string, string> = { "bun.lock": "a\n" };
  const read = (p: string) => (p in files ? new TextEncoder().encode(files[p]) : undefined);
  const tracked = () => Object.keys(files);
  const setup = { commands: ["bun install"] };
  const before = imageKey(setup, "base", "boat", read, tracked);
  files["bun.lock"] = "b\n";
  expect(imageKey(setup, "base", "boat", read, tracked)).not.toBe(before);
  expect(lockfiles(["a/yarn.lock", "README.md", "package-lock.json", "notbun.lock"])).toEqual(["a/yarn.lock", "package-lock.json"]);
});
