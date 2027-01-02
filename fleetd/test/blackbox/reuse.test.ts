// CI takes a test file's kept result only when everything the file used is the same (scripts/reuse/): a small repository's
// test runs once, traced for real, and then one thing of it changes at a time. Here, not beside the other tests: those run
// under the trace themselves, and a traced program can't trace.
import { afterAll, beforeAll, expect, test as bunTest } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type Inputs, inputs, Tree } from "../../scripts/reuse/record.ts";
import { type Ran, traced } from "../../scripts/reuse/run.ts";
import { Store } from "../../scripts/reuse/store.ts";
import { type Suite, testEnv, where } from "../../scripts/reuse/suites.ts";
import { add } from "../../scripts/reuse/tests.ts";

const FILES: Record<string, string> = {
  ".gitignore": "node_modules\nleft.txt\n",
  ".gitattributes": "/docs/** linguist-generated\n",
  ".github/workflows/ci.yml": "env:\n  A: 1\njobs:\n  tests:\n    timeout-minutes: 5\n  other:\n    timeout-minutes: 5\n",
  "suite/package.json": '{ "name": "suite", "type": "module", "dependencies": { "pkg": "1.0.0" } }\n',
  "suite/bun.lock": '{ "lockfileVersion": 1 }\n',
  "suite/tsconfig.json": "{}\n",
  "suite/src/a.ts": 'export { b } from "./b.ts";\n',
  "suite/src/b.ts": "export const b = 1;\n",
  "suite/src/late.ts": "export const late = 1;\n",
  "suite/src/unused.ts": "export const unused = 1;\n",
  "suite/migrations/0001.sql": "create table a (id int);\n",
  "suite/test/fixture.txt": "fixture\n",
  "suite/src/folder/index.ts": "export const folder = 0;\n",
  "suite/seeds/one.txt": "one\n",
  "suite/test/preload.ts": 'import { readdirSync } from "node:fs";\nreaddirSync("seeds");\n',
  "suite/bunfig.toml": '[test]\npreload = ["./test/preload.ts"]\n',
  "shared/word.txt": "word\n",
  "docs/page.md": "word\n",
  "suite/test/a.test.ts": `import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { pkg } from "pkg";
import { b } from "../src/a.ts";
import { folder } from "../src/folder";
import sql from "../migrations/0001.sql" with { type: "text" };
test("uses everything", async () => {
  expect(b + pkg + folder).toBe(2);
  expect(sql).toContain("create");
  expect(readFileSync("test/fixture.txt", "utf8")).toBe("fixture\\n");
  expect(readdirSync("migrations")).toContain("0001.sql");
  expect(existsSync("settings.json")).toBe(false);
  expect((await import("../src/" + ["la", "te"].join("") + ".ts")).late).toBe(1);
  expect(Bun.spawnSync(["sh", "-c", "cd ../shared && cat word.txt"]).stdout.toString()).toBe("word\\n");
});
`,
};

const TEST = "suite/test/a.test.ts";
const box = mkdtempSync(join(tmpdir(), "reuse-test-"));
const base = join(box, "base");
let ran: Ran;
let read: Inputs;

const git = (repo: string, ...args: string[]) => {
  const run = Bun.spawnSync(["git", "-C", repo, "-c", "user.name=a", "-c", "user.email=a@example.com", ...args]);
  if (run.exitCode !== 0) throw new Error(run.stderr.toString());
};
const put = (repo: string, path: string, text: string) => {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), text);
};
const commit = (repo: string) => (git(repo, "add", "-A"), git(repo, "commit", "--allow-empty", "-qm", "change"));

/** A repository as the first, after `change`. */
async function changed(change: (repo: string) => void): Promise<{ repo: string; tree: Tree }> {
  const repo = mkdtempSync(join(box, "changed-"));
  cpSync(base, repo, { recursive: true });
  change(repo);
  commit(repo);
  return { repo, tree: await Tree.read(repo) };
}

/** Runs the test of `repo` as CI does, and what it read there. */
async function run(repo: string, how?: "sudo" | "untraced"): Promise<{ ran: Ran; read: ReturnType<typeof inputs> }> {
  const tmp = mkdtempSync(join(box, "tmp-"));
  const ran = await traced(repo, "suite", "test/a.test.ts", { ...testEnv(process.env), TMPDIR: tmp }, box, [], how);
  if (!ran.reads) throw new Error(`no trace: ${ran.output}`);
  return { ran, read: inputs(ran.reads, await Tree.read(repo), repo, "suite") };
}

const CI = { ImageOS: "ubuntu24", ImageVersion: "1" };
const store = Store.empty();

// The trace is Linux's own (trace.c), as every job that keeps results is.
const test = process.platform === "linux" ? bunTest : bunTest.skip;
// Compiles trace.c (cc -O2) and runs a traced test; cold CI runners take over 3 s and have hit Bun's 5 s hook default.
beforeAll(async () => {
  if (process.platform !== "linux") return;
  for (const [path, text] of Object.entries(FILES)) put(base, path, text);
  put(base, "suite/node_modules/pkg/package.json", '{ "name": "pkg", "version": "1.0.0", "main": "index.js" }');
  put(base, "suite/node_modules/pkg/index.js", "export const pkg = 1;\n");
  git(base, "init", "-q");
  commit(base);
  const first = await run(base);
  if ("why" in first.read) throw new Error(first.read.why);
  ran = first.ran;
  read = first.read.inputs;
  store.add({ test: TEST, setting: where(base, "tests", CI), passed: true, inputs: read, hash: (await Tree.read(base)).hash(read) }, Date.now());
}, 30_000);
afterAll(() => rmSync(box, { recursive: true, force: true }));

const holds = async (change: (repo: string) => void, env = CI, bun?: string) => {
  const { repo, tree } = await changed(change);
  return store.holds(TEST, where(repo, "tests", env, bun), tree);
};
const write = (path: string, text: string) => (repo: string) => put(repo, path, text);

test("a result holds while nothing the test used changed", async () => {
  expect(ran.output).toContain(" 1 pass");
  expect(ran.code).toBe(0);
  expect(await holds(() => {})).toBe(true);
  expect(await holds(write("suite/src/unused.ts", "export const unused = 2;\n"))).toBe(true);
  expect(await holds(write("docs/page.md", "words\n"))).toBe(true);
  expect(await holds(write("shared/another.txt", "word\n"))).toBe(true);
  expect(await holds(write("docs/.gitattributes", "*.md text eol=crlf\n"))).toBe(true);
});

const changes: [string, string, string][] = [
  ["the test itself", TEST, `${FILES[TEST]}// more\n`],
  ["a module it imports through another", "suite/src/b.ts", "export const b = 2;\n"],
  ["a module it imports by a name made at run time", "suite/src/late.ts", "export const late = 2;\n"],
  ["a module that would be found instead", "suite/src/b.tsx", "export const b = 2;\n"],
  ["a module that would be found instead of a folder", "suite/src/folder.ts", "export const folder = 1;\n"],
  ["a file in a folder the preload lists", "suite/seeds/two.txt", "two\n"],
  ["a fixture", "suite/test/fixture.txt", "another\n"],
  ["a file a program it starts reads", "shared/word.txt", "another\n"],
  ["a migration it imports", "suite/migrations/0001.sql", "create table b (id int);\n"],
  ["a new file beside a module it imports", "suite/src/new.ts", "export {};\n"],
  ["a new migration in the folder it lists", "suite/migrations/0002.sql", "create table b (id int);\n"],
  ["a file it found missing", "suite/settings.json", "{}\n"],
  ["the lockfile", "suite/bun.lock", '{ "lockfileVersion": 2 }\n'],
  ["how git writes the files out", ".gitattributes", "/suite/test/fixture.txt text eol=crlf\n"],
  ["how git writes them out, said in a folder that had no word on it", "shared/.gitattributes", "*.txt text eol=crlf\n"],
  ["the package.json", "suite/package.json", '{ "name": "suite", "type": "module" }\n'],
  ["a package.json above", "package.json", "{}\n"],
  ["the TypeScript settings", "suite/tsconfig.json", '{ "compilerOptions": {} }\n'],
  ["Bun's settings", "suite/bunfig.toml", ""],
  ["the tests' preload", "suite/test/preload.ts", "export const more = 1;\n"],
  ["a file of settings for the environment", "suite/.env", "A=1\n"],
  ["its job's lines in the workflow", ".github/workflows/ci.yml", FILES[".github/workflows/ci.yml"]!.replace("minutes: 5", "minutes: 6")],
  ["what stands above the jobs in the workflow", ".github/workflows/ci.yml", FILES[".github/workflows/ci.yml"]!.replace("A: 1", "A: 2")],
];
test.each(changes)("the test runs again after a change of %s", async (_, path, text) => {
  expect(await holds(write(path, text))).toBe(false);
});

/** What the test's shell command `how` read, where it said `says`. */
const reads = async (how: string, says = "word\n", more: (repo: string) => void = () => {}) => {
  const { repo, tree } = await changed((repo) => {
    more(repo);
    put(repo, TEST, `import { expect, test } from "bun:test";\ntest("reads", () => { expect(Bun.spawnSync(["sh", "-c", ${JSON.stringify(how)}]).stdout.toString()).toBe(${JSON.stringify(says)}); });\n`);
  });
  const { ran, read } = await run(repo);
  expect(ran.output).toContain(" 1 pass");
  return { repo, tree, read };
};

test.each([
  ["a hard link to it", "ln ../shared/word.txt $TMPDIR/w && cat $TMPDIR/w"],
  ["a program's own folder in /proc", "cd ../shared && cat /proc/self/cwd/word.txt"],
  ["a folder it has open", "cat /dev/fd/9/word.txt 9< ../shared"],
  ["the folder above where a link leads", "ln -s $PWD/src $TMPDIR/l && cat $TMPDIR/l/../../shared/word.txt"],
  ["another name for a moment", "mv ../shared/word.txt $TMPDIR/w && cat $TMPDIR/w && mv $TMPDIR/w ../shared/word.txt"],
  ["its own folder in /proc by another spelling", "cd ../shared && cat /proc//self/cwd/word.txt"],
  ["a folder it has open, from /proc", "exec 9< ../shared; cd /proc && cat self/fd/9/word.txt"],
  ["a link named self to another program", "cd ../shared && ln -s /proc/$$ $TMPDIR/self && (cd ../suite && cat $TMPDIR/self/cwd/word.txt)"],
  ["its own folder after another program moved that", "mkdir ../mine && cd ../mine && : < /dev/null && mv ../mine ../shared/mine && read x < ../word.txt && echo $x"],
  ["a link to a program's own folder", "ln -s /proc/self/cwd $TMPDIR/l && cd ../shared && cat $TMPDIR/l/word.txt"],
  ["a folder that is its standard input", "cat /dev/stdin/word.txt 0< ../shared"],
  ["a folder that is its standard error", "cat /dev/stderr/word.txt 2< ../shared"],
  ["a link in /dev/shm", 'l=$(mktemp -u /dev/shm/reuse-XXXXXX); ln -s "$PWD/../shared" $l; cat $l/word.txt; rm $l'],
  ["the folders above its own thread's in /proc", "cd ../shared && cat /proc/thread-self/../../cwd/word.txt"],
  ["a link to its own thread's folder", "ln -s /proc/thread-self $TMPDIR/l && cd ../shared && cat $TMPDIR/l/../../cwd/word.txt"],
])("a file read through %s is one it read", async (_, how) => {
  const { read } = await reads(how);
  if ("why" in read) throw new Error(read.why);
  expect(read.inputs).toContain("shared/word.txt");
});

test("nothing is kept of a run that gave a folder of the repository another name for a moment", async () => {
  const { read } = await reads("mv ../shared $TMPDIR/w && cat $TMPDIR/w/word.txt && mv $TMPDIR/w ../shared");
  expect(read).toEqual({ why: "a folder of the repository was moved: shared" });
  // One it made itself is nobody else's.
  expect((await reads("mkdir ../mine && mv ../mine $TMPDIR/w && cat ../shared/word.txt")).read).toHaveProperty("inputs");
});

test("a link on the way to a file is an input of its own", async () => {
  const { repo, tree, read } = await reads("cat link/../word.txt", "word\n", (repo) => {
    put(repo, "shared/inner/a", "");
    put(repo, "other/inner/a", "");
    put(repo, "other/word.txt", "wrong\n");
    symlinkSync("../shared/inner", join(repo, "suite/link"));
  });
  if ("why" in read) throw new Error(read.why);
  expect(read.inputs).toContain("shared/word.txt");
  rmSync(join(repo, "suite/link"));
  symlinkSync("../other/inner", join(repo, "suite/link"));
  commit(repo);
  expect((await Tree.read(repo)).hash(read.inputs)).not.toBe(tree.hash(read.inputs));
});

test("a file on a mount that a sandbox made after it had looked around is an input, also where the mount moved", async () => {
  // Without a word from root, where this computer lets anyone make a sandbox.
  const own = ["unshare", "--user", "--map-root-user", "--mount"];
  const free = Bun.spawnSync([...own, "mount", "--bind", "/usr", "/mnt"]).exitCode === 0;
  const sh = [
    'cd "$TMPDIR" && mkdir -p in/at',
    "read x < in/at/first.txt",
    'mount --bind "$REPO/../far/one" in/at && read x < in/at/first.txt && echo $x',
    // Its own set of mounts, where the same name leads elsewhere.
    `unshare --mount sh -c 'mount --bind "$REPO/../far/two" in/at && read x < in/at/first.txt && echo $x; umount in/at && read x < in/at/second.txt && echo $x'`,
    "mv in out && read x < out/at/third.txt && echo $x; umount out/at; rmdir out/at out",
  ].join("\n");
  const names = ["one/first", "two/first", "one/second", "one/third"];
  const { repo } = await changed((to) => {
    for (const name of names) put(to, `far/${name}.txt`, `${name}\n`);
    const command = [...(free ? own : ["sudo", "-n", "--preserve-env=REPO,TMPDIR", "unshare", "--mount"]), "sh", "-c", sh];
    put(to, TEST, `${FILES[TEST]}test("on a mount", () => { expect(Bun.spawnSync(${JSON.stringify(command)}, { env: { ...process.env, REPO: process.cwd() } }).stdout.toString()).toBe(${JSON.stringify(names.map((name) => `${name}\n`).join(""))}); });\n`);
  });
  const { ran, read } = await run(repo, free ? undefined : "sudo");
  expect(ran.output).toContain(" 0 fail");
  if ("why" in read) throw new Error(read.why);
  for (const name of names) expect(read.inputs).toContain(`far/${name}.txt`);
});

test("a folder a path only passes through is an input", async () => {
  const { read } = await reads("cat src/../../shared/word.txt");
  if ("why" in read) throw new Error(read.why);
  expect(read.inputs).toContain("suite/src");
});

test.each([
  ["past a link's ..", "ln -s $PWD/src $TMPDIR/l && test ! -e $TMPDIR/l/../../shared/optional/input", "shared/optional/input"],
  ["through a link", "ln -s ../shared temp-link && test ! -e temp-link/optional && rm temp-link", "shared/optional"],
])("a file found missing %s is an input", async (_, how, missing) => {
  const { read } = await reads(`${how} && echo word`);
  if ("why" in read) throw new Error(read.why);
  expect(read.inputs).toContain(missing);
});

test.each([
  ["by the test", 'import path from "../src/named.swift" with { type: "file" };\n', "path"],
  ["by the ending alone", 'import path from "../src/named.swift";\n', "path"],
  ["by a module it imports", 'import { path } from "../src/names.ts";\n', "path"],
  ["with a query", 'import path from "../src/named.swift?v=1" with { type: "file" };\n', 'path.replace("?v=1", "")'],
  ["by a name made at run time", 'import "../src/b.ts";\n', '(await import("../src/" + "named.swift", { with: { type: "file" } })).default'],
])("the test runs again once a file imported %s for its path has gone or has another name", async (_, first, path) => {
  const { repo, tree } = await changed((repo) => {
    put(repo, "suite/src/named.swift", "swift\n");
    put(repo, "suite/src/names.ts", 'import path from "./named.swift" with { type: "file" };\nexport { path };\n');
    put(repo, TEST, `${first}import { expect, test } from "bun:test";\ntest("names it", async () => { expect(${path}).toEndWith("/named.swift"); });\n`);
  });
  const { ran, read } = await run(repo);
  expect(ran.output).toContain(" 1 pass");
  if ("why" in read) throw new Error(read.why);
  const now = async () => (commit(repo), (await Tree.read(repo)).hash(read.inputs));
  expect(await now()).toBe(tree.hash(read.inputs));
  renameSync(join(repo, "suite/src/named.swift"), join(repo, "suite/src/other.swift"));
  expect(await now()).not.toBe(tree.hash(read.inputs));
  rmSync(join(repo, "suite/src/other.swift"));
  expect(await now()).not.toBe(tree.hash(read.inputs));
});

test.each([
  ["with Bun.resolveSync", "", 'Bun.resolveSync("../src/named.swift", import.meta.dir)'],
  ["with Bun.resolve under another name", 'import { resolve as find } from "bun";\n', 'await find("../src/named.swift", import.meta.dir)'],
  ["with import.meta.resolve", "", 'import.meta.resolve("../src/named.swift")'],
  ["with require.resolve", "", 'require.resolve("../src/named.swift")'],
  ["by a package", 'import { find } from "pkg/find.js";\n', "find(import.meta.dir)"],
  ["and dropped from what is loaded", 'import path from "../src/named.swift" with { type: "file" };\nconst req = import.meta.require;\n', "(delete req.cache[path], req.cache[path] ?? path)"],
])("the test runs again once a file it found by its name alone, %s, has gone or has another name", async (_, first, path) => {
  const { repo, tree } = await changed((repo) => {
    put(repo, "suite/src/named.swift", "swift\n");
    put(repo, "suite/node_modules/pkg/find.js", 'export const find = (dir) => Bun.resolveSync("../src/named.swift", dir);\n');
    put(repo, TEST, `${first}import "../src/b.ts";\nimport { expect, test } from "bun:test";\ntest("names it", async () => { expect(${path}).toEndWith("/named.swift"); });\n`);
  });
  const { ran, read } = await run(repo);
  expect(ran.output).toContain(" 1 pass");
  if ("why" in read) throw new Error(read.why);
  const now = async () => (commit(repo), (await Tree.read(repo)).hash(read.inputs));
  expect(await now()).toBe(tree.hash(read.inputs));
  renameSync(join(repo, "suite/src/named.swift"), join(repo, "suite/src/other.swift"));
  expect(await now()).not.toBe(tree.hash(read.inputs));
});

const find = (name: string, how = "Bun.resolveSync(ASKED, import.meta.dir)") => how.replace("ASKED", JSON.stringify(name));
test.each<[string, Record<string, string>, string, string, (repo: string) => void]>([
  ["a module of the same name goes first", { "src/asked.js": "" }, find("../src/asked"), "/asked.js", write("suite/src/asked.ts", "")],
  ["one with two endings goes first", { "src/asked.ts": "" }, find("../src/asked.js"), "/asked.ts", write("suite/src/asked.js.ts", "")],
  ["it becomes a link", { "src/named.swift": "", "src/other.swift": "" }, find("../src/named.swift"), "/named.swift", (repo: string) => (rmSync(join(repo, "suite/src/named.swift")), symlinkSync("other.swift", join(repo, "suite/src/named.swift")))],
  ["its link leads elsewhere", { "src/named.swift": "", "src/other.swift": "", "src/link.swift": "-> named.swift" }, find("../src/link.swift"), "/named.swift", (repo: string) => (rmSync(join(repo, "suite/src/link.swift")), symlinkSync("other.swift", join(repo, "suite/src/link.swift")))],
  ["its folder becomes a link", { "src/deep/named.swift": "" }, find("../src/deep/named.swift"), "/deep/named.swift", (repo: string) => (renameSync(join(repo, "suite/src/deep"), join(repo, "suite/src/moved")), symlinkSync("moved", join(repo, "suite/src/deep")))],
  ["a tsconfig.json's first place for it has it", { "tsconfig.json": '{ "compilerOptions": { "paths": { "@/*": ["./src/*", "./lib/*"] } } }', "lib/asked.ts": "" }, find("@/asked"), "lib/asked.ts", write("suite/src/asked.ts", "")],
  ["so it has, in a folder that wasn't there", { "tsconfig.json": '{ "compilerOptions": { "paths": { "@/*": ["./src/deep/*", "./lib/*"] } } }', "lib/asked.ts": "" }, find("@/asked"), "lib/asked.ts", write("suite/src/deep/asked.ts", "")],
  ["so has one that is extended", { "tsconfig.json": '{ "extends": "./base.json" } // here', "base.json": '{ "compilerOptions": { "paths": { "@/*": ["./src/*", "./lib/*"] } } }', "lib/asked.ts": "" }, find("@/asked"), "lib/asked.ts", write("suite/src/asked.ts", "")],
  ["the first of the folders it named has it", { "lib/asked.ts": "" }, find("./asked", 'require.resolve(ASKED, { paths: [import.meta.dir + "/../src", import.meta.dir + "/../lib"] })'), "lib/asked.ts", write("suite/src/asked.ts", "")],
  ["one in capitals goes first", { "src/asked.js": "" }, find("../src/asked"), "/asked.js", write("suite/src/Asked.ts", "")],
  ["its folder's main module is there", { "src/pack/package.json": '{ "main": "start.js" }', "src/pack/index.js": "" }, find("../src/pack"), "/index.js", write("suite/src/pack/start.js", "")],
  ["its folder's main module is there, further down", { "src/pack/package.json": '{ "main": "lib/start.js" }', "src/pack/index.js": "" }, find("../src/pack"), "/index.js", write("suite/src/pack/lib/start.js", "")],
  ["so it is, beside others", { "src/pack/package.json": '{ "main": "lib/start.js" }', "src/pack/index.js": "", "src/pack/lib/other.js": "" }, find("../src/pack"), "/index.js", write("suite/src/pack/lib/start.js", "")],
  ["its folder says which module is its main one", { "src/pack/other.js": "", "src/pack/index.js": "" }, find("../src/pack"), "/index.js", write("suite/src/pack/package.json", '{ "main": "other.js" }')],
])("the test runs again once a file it found by its name alone is another: %s", async (_, files, path, end, change) => {
  const { repo, tree } = await changed((repo) => {
    for (const [name, text] of Object.entries(files)) {
      if (text.startsWith("-> ")) symlinkSync(text.slice(3), join(repo, "suite", name));
      else put(repo, `suite/${name}`, text);
    }
    put(repo, TEST, `import "../src/b.ts";\nimport { expect, test } from "bun:test";\ntest("names it", async () => { expect(${path}).toEndWith("${end}"); });\n`);
  });
  const { ran, read } = await run(repo);
  expect(ran.output).toContain(" 1 pass");
  if ("why" in read) throw new Error(read.why);
  change(repo);
  commit(repo);
  expect((await run(repo)).ran.code).toBe(1);
  expect((await Tree.read(repo)).hash(read.inputs)).not.toBe(tree.hash(read.inputs));
});

test("nothing is kept of a run that may have found a file git doesn't have", async () => {
  const { repo } = await changed((repo) => {
    put(repo, ".gitignore", "left.swift\n");
    put(repo, TEST, `import "../src/b.ts";\nimport { expect, test } from "bun:test";\ntest("names it", () => { expect(${find("../src/left.swift")}).toEndWith("/left.swift"); });\n`);
  });
  put(repo, "suite/src/left.swift", "");
  const { ran, read } = await run(repo);
  expect(ran.output).toContain(" 1 pass");
  expect(read).toEqual({ why: "a file git doesn't have: suite/src/left.swift" });
});

test.each([
  ["an import", 'await import("../src/" + "missing.ts")'],
  ["Bun.resolveSync", 'Bun.resolveSync("../src/missing.ts", import.meta.dir)'],
  ["require.resolve", 'require.resolve("../src/missing")'],
])("a module %s looked for and didn't find is an input", async (_, how) => {
  const { repo, tree } = await changed(write(TEST, `import "../src/b.ts";\nimport { expect, test } from "bun:test";\ntest("misses it", async () => { expect(async () => { ${how}; }).toThrow(); });\n`));
  const { ran, read } = await run(repo);
  expect(ran.output).toContain(" 1 pass");
  if ("why" in read) throw new Error(read.why);
  put(repo, "suite/src/missing.ts", "export {};\n");
  commit(repo);
  expect((await Tree.read(repo)).hash(read.inputs)).not.toBe(tree.hash(read.inputs));
});

test("nothing is kept of a run that asked a server which starts programs for others", async () => {
  const asks = (name: string) => `test("asks", async () => {
  const { mkdirSync, mkdtempSync } = await import("node:fs");
  const dir = mkdtempSync(process.env.TMPDIR + "/s-");
  mkdirSync(dir + "/systemd");
  const unix = dir + "/systemd/${name}";
  using server = Bun.listen({ unix, socket: { data() {} } });
  (await Bun.connect({ unix, socket: { data() {} } })).end();
});
`;
  const asked = async (name: string) => (await run((await changed(write(TEST, FILES[TEST] + asks(name)))).repo));
  const reached = await asked("private");
  expect(reached.ran.output).toContain(" 2 pass");
  expect(reached.read).toEqual({ why: "it asked a server that starts programs, which nobody watches" });
  expect((await asked("other")).read).toHaveProperty("inputs");
});

test.each([
  ["systemctl --user show some.service", true],
  ["systemctl --user stop some.scope", true],
  ["systemctl --user start some.service", false],
  ["systemctl --user --no-block restart some.service", false],
  ["systemd-run --user --scope true", true],
  ["systemd-run --user true", false],
])("whether a run is kept that asked systemd with `%s`: %p", async (command, kept) => {
  const asks = `test("asks", async () => {
  const { mkdirSync, mkdtempSync } = await import("node:fs");
  const dir = mkdtempSync(process.env.TMPDIR + "/s-");
  mkdirSync(dir + "/systemd");
  let asked = 0;
  using server = Bun.listen({ unix: dir + "/systemd/private", socket: { open(socket) { asked++; socket.end(); }, data() {} } });
  await Bun.spawn(${JSON.stringify(`/usr/bin/${command}`.split(" "))}, { env: { XDG_RUNTIME_DIR: dir }, stdout: "ignore", stderr: "ignore" }).exited;
  expect(asked).toBeGreaterThan(0);
});
`;
  const { ran, read } = await run((await changed(write(TEST, FILES[TEST] + asks))).repo);
  expect(ran.output).toContain(" 2 pass");
  expect("inputs" in read).toBe(kept);
});

test("another job's lines in the workflow change nothing", async () => {
  expect(await holds(write(".github/workflows/ci.yml", `${FILES[".github/workflows/ci.yml"]}    steps: []\n`))).toBe(true);
});

test("the test runs again on another Bun and on another image", async () => {
  expect(await holds(() => {}, { ...CI, ImageVersion: "2" })).toBe(false);
  expect(await holds(() => {}, CI, "9.9.9 abc")).toBe(false);
});

test("a failure is never taken for a pass, and a pass on the same inputs doesn't undo it", async () => {
  const { repo } = await changed(write("suite/src/b.ts", "export const b = 3;\n"));
  const failed = await run(repo);
  expect(failed.ran.code).toBe(1);
  if ("why" in failed.read) throw new Error(failed.read.why);
  const tree = await Tree.read(repo);
  const setting = where(repo, "tests", CI);
  const own = Store.empty();
  const result = { test: TEST, setting, inputs: failed.read.inputs, hash: tree.hash(failed.read.inputs) };
  own.add({ ...result, passed: false }, Date.now());
  expect(own.holds(TEST, setting, tree)).toBe(false);
  own.add({ ...result, passed: true }, Date.now());
  expect(own.holds(TEST, setting, tree)).toBe(false);
  expect(Store.empty().merge(own).holds(TEST, setting, tree)).toBe(false);
});

test("a failure takes the test's earlier passes along where nothing shows what it failed on", async () => {
  const setting = where(base, "tests", CI);
  const tree = await Tree.read(base);
  const suite: Suite = { dir: "suite", files: /test/, variants: [], args: [], also: [], scratch: [] };
  // Beside the passes of another image, and of a pull request taken over in the same run.
  const after = (code: number, reads?: Ran["reads"]) => {
    const [main, part] = [Store.empty().merge(store), Store.empty()];
    main.add({ test: TEST, setting: "another", passed: true, inputs: read, hash: tree.hash(read) }, Date.now());
    const why = add(part, { name: TEST, suite }, setting, { code, ms: 1, output: "", ...(reads && { reads }) }, tree, base);
    const all = main.merge(Store.read(part.bytes())).merge(store).settle();
    return [why, all.holds(TEST, setting, tree), all.holds(TEST, "another", tree)];
  };
  expect(after(0)).toEqual([`${TEST}: its trace has no end`, true, true]);
  expect(after(1)).toEqual([`${TEST}: its trace has no end`, false, false]);
  const left = await changed(write(TEST, `${FILES[TEST]}test("reads", () => { expect(readFileSync("../left.txt", "utf8")).toBe("y"); });\n`));
  put(left.repo, "left.txt", "x");
  const failed = await run(left.repo);
  expect(failed.read).toEqual({ why: "a file git doesn't have: left.txt" });
  const part = Store.empty();
  add(part, { name: TEST, suite }, setting, failed.ran, await Tree.read(left.repo), left.repo);
  const all = Store.empty().merge(store).merge(part).settle();
  expect(all.holds(TEST, setting, tree)).toBe(false);
  // Its next pass counts again.
  expect(all.merge(store).settle().holds(TEST, setting, tree)).toBe(true);
});

test("nothing is kept of a run that reached outside this computer or read a file git doesn't have", async () => {
  const outside = await changed(write(TEST, `${FILES[TEST]}test("asks", async () => { await fetch("http://192.0.2.1", { signal: AbortSignal.timeout(50) }).catch(() => {}); });\n`));
  expect((await run(outside.repo)).read).toEqual({ why: "it reached outside this computer: 192.0.2.1" });
  const left = await changed(write(TEST, `${FILES[TEST]}test("reads", () => { readFileSync("../left.txt"); });\n`));
  put(left.repo, "left.txt", "x");
  expect((await run(left.repo)).read).toEqual({ why: "a file git doesn't have: left.txt" });
});

test("a test that reads git's own files holds for that very tree alone", async () => {
  const reads = await changed(write(TEST, `${FILES[TEST]}test("asks git", () => { Bun.spawnSync(["git", "log", "-1"]); });\n`));
  expect((await run(reads.repo)).read).toEqual({ inputs: ["*"] });
});

test("a run without a trace is kept for that very tree alone, and only where the network leads nowhere", async () => {
  const { ran, read } = await run(base, "untraced");
  expect(ran.output).toContain(" 1 pass");
  expect(read).toEqual({ why: "it reached outside this computer: wherever it leads" });
  ran.reads!.net.clear();
  expect(inputs(ran.reads!, await Tree.read(base), base, "suite")).toEqual({ inputs: ["*"] });
});

test("a program under the trace finds no io_uring, whose calls nobody would see", async () => {
  const asks = `import { dlopen } from "bun:ffi";
test("asks", () => { expect(dlopen("libc.so.6", { syscall: { args: ["i64", "i32", "ptr"], returns: "i64" } }).symbols.syscall(425n, 1, new Uint8Array(120))).toBe(-1n); });
`;
  const { repo } = await changed(write(TEST, `${FILES[TEST]}${asks}`));
  expect((await run(repo)).ran.output).toContain(" 2 pass");
});

test("what the test says is all there, though a program it starts opens /dev/stderr anew", async () => {
  const { repo } = await changed(write(TEST, `${FILES[TEST]}test("says", () => { Bun.spawnSync(["sh", "-c", "echo there > /dev/stderr"], { stderr: "inherit" }); });\n`));
  const { output } = (await run(repo)).ran;
  for (const line of ["(pass) uses everything", "there", " 2 pass"]) expect(output).toContain(line);
});

test("a failed test's log is all there and in order, however slowly it is read", async () => {
  const repo = mkdtempSync(join(box, "loud-"));
  cpSync(join(import.meta.dir, "../../scripts/reuse"), join(repo, "fleetd/scripts/reuse"), { recursive: true });
  put(repo, ".github/workflows/ci.yml", "jobs:\n  fleetd-tests:\n    timeout-minutes: 5\n");
  // More than a pipe holds.
  put(repo, "fleetd/test/loud.test.ts", `import { expect, test } from "bun:test";\ntest("loud", () => { console.log("a line\\n".repeat(50_000)); expect("the end").toBe("another"); });\n`);
  git(repo, "init", "-q");
  commit(repo);
  const ci = Bun.spawn(["sh", "-c", '"$0" fleetd/scripts/reuse/tests.ts "$1" | (sleep 2; cat)', process.execPath, join(box, "loud.gz")], {
    cwd: repo,
    env: { ...testEnv(process.env), RUNNER_TEMP: box, TESTS: "fleetd/test/loud.test.ts" },
    stdout: "pipe",
  });
  const lines = (await ci.stdout.text()).split("\n");
  const at = ["(fail) loud", "1 test files, 1 failed", "::error::fleetd/test/loud.test.ts failed"].map((start) => lines.findIndex((line) => line.startsWith(start)));
  expect(lines.filter((line) => line === "a line")).toHaveLength(50_000);
  expect(at[0]).toBeGreaterThan(50_000);
  expect(at).toEqual([...at].sort((a, b) => a - b));
});
