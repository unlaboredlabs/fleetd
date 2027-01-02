// A checkout whose commands end on a slow disk, for the files that time those ends (managed_hands_ends*.test.ts).
import { spyOn } from "bun:test";
import { existsSync } from "node:fs";
import { Notices } from "../src/managed/hands/notices.ts";
import { FakeKeeper } from "./fake-managed.ts";
import { setup } from "./managed_hands_kit.ts";

const fill = (folder: string, files: number, text: string) => `python3 - <<'PY'
import os
for i in range(${files}):
    d = '${folder}/d%d' % (i // 100)
    if i % 100 == 0: os.makedirs(d, exist_ok=True)
    with open(d + '/f%d' % i, 'w') as f: f.write('${text}%d\\n' % i)
PY`;

/** A checkout with its packages installed and still waiting for their first batch, so files can change unseen. */
export async function checkout(source: number, rules = "node_modules/\nvendor/\n") {
  const watch = Notices.prototype.watch;
  using watches = spyOn(Notices.prototype, "watch").mockImplementation(function (this: Notices, ...args) {
    this.fuse.add(a?.work ?? args[0]);
    return watch.apply(this, args);
  });
  let a: Awaited<ReturnType<typeof setup>> | undefined;
  a = await setup();
  a.keeper = new FakeKeeper(a.record, { tools: true, ignored: true });
  a.join();
  a.begin("install", `set -e\ngit init -q\nprintf '${rules}' > .gitignore\n${fill("src", source, "s")}\n${fill("node_modules", 2_000, "old")}`);
  await a.end("install", 60_000);
  return a;
}
export const reinstall = `set -e\nrm -rf node_modules\n${fill("node_modules", 2_000, "new")}\necho edited > src/d0/f7\necho lock > package-lock.json`;

/** Every question to Git (or only one kind) that begins once `file` is there stays without an answer, as on a disk that
 * doesn't read. */
export function silentGit(file: string, only = "/usr/bin/git") {
  const real = Bun.spawn;
  const asked: string[][] = [];
  const spy = spyOn(Bun, "spawn").mockImplementation(((cmd: string[], options: object) => {
    if (!Array.isArray(cmd) || !cmd.includes("/usr/bin/git") || !cmd.includes(only) || !existsSync(file)) return real(cmd, options);
    asked.push(cmd);
    return real(["/bin/sleep", "60"], options);
  }) as typeof Bun.spawn);
  return { asked, [Symbol.dispose]: () => spy.mockRestore() };
}
