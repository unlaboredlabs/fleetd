// What every test file loads before its own code (test/preload.ts): a few small modules, never the hub. With the doctor's
// whole module there, each of 600 files loaded 966 modules first, and any change to the hub reached every test.
import { expect, test } from "bun:test";
import { dirname, join, relative } from "node:path";
import { runCmd } from "../src/hub/doctor/run_cmd.ts";

test("the preload loads a few small modules", async () => {
  const code = new Bun.Transpiler({ loader: "ts" });
  const loaded = new Set([join(import.meta.dir, "preload.ts")]);
  for (const file of loaded) {
    for (const { path } of code.scanImports(await Bun.file(file).text())) if (path.startsWith(".")) loaded.add(join(dirname(file), path));
  }
  expect([...loaded].map((file) => relative(join(import.meta.dir, ".."), file))).toEqual(["test/preload.ts", "scripts/reuse/mark_preload.ts", "src/hub/doctor/run_cmd.ts", "src/node/sandbox/remote/box_dir.ts", "scripts/reuse/trace.ts"]);
});

test("a test that starts the real gh fails at once", async () => {
  await expect(runCmd("gh", ["auth", "status"])).rejects.toThrow("a test started the real gh");
  expect(await runCmd("true", [])).toEqual({ ran: true, exitCode: 0, stdout: "", stderr: "" });
});

test("the package's box/bootstrap has the box's folder and its setter", async () => {
  const root = join(import.meta.dir, "../..");
  const entry = await import(join(root, (await Bun.file(join(root, "package.json")).json()).exports["./box/bootstrap"]));
  const was = entry.BOX_DIR;
  entry.setBoxDir("/tmp/another");
  expect(entry.BOX_DIR).toBe("/tmp/another");
  entry.setBoxDir(was);
});
