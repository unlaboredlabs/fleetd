// One copy of a repository and a thin layer over it for each agent (src/managed/repo/), with the real kernel, git and
// a host over HTTP. Mounting needs root: run as anyone else, this file runs itself again through sudo, as on CI's
// runners. Without sudo, on a Linux with Docker:
//   docker run --rm --privileged -v /usr:/usr:ro -v "$PWD:$PWD:ro" -w "$PWD" -v "$(realpath "$(command -v bun)"):/bun:ro" \
//     -v "$(mktemp -d -p .)":/tmp ubuntu:24.04 /bun test test/managed/repos.test.ts
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, chownSync, closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, statfsSync, statSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { plain } from "../../src/managed/repo/git.ts";
import { mounts, overlay, unmount } from "../../src/managed/repo/overlay.ts";
import { type Ask, type Folder, type Options, Repos } from "../../src/managed/repo/repos.ts";

const root = process.getuid?.() === 0;
const sudo = !root && process.platform === "linux" && Bun.which("sudo") !== null && Bun.spawnSync(["sudo", "-n", "true"]).exitCode === 0;

if (!root) {
  test.skipIf(process.platform !== "linux" || (!sudo && !process.env.CI))("one copy of a repo, a layer per agent: as root", async () => {
    const child = Bun.spawn(["sudo", "-n", process.execPath, "test", import.meta.path], { stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    if (code !== 0) throw new Error(out + err);
    expect(err).toContain(" 0 fail");
  }, 120_000);
} else {
  process.umask(0o022); // The tests' is stricter, and a file's mode is to come out as in anyone's clone.
  const OWNER = { uid: 1000, gid: 1000 };
  const REPO = "github.com/acme/app";
  const SECRET = "made-up-sign-in-7f3a";
  const env = { PATH: process.env.PATH!, HOME: "/nonexistent", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "a", GIT_AUTHOR_EMAIL: "a@x", GIT_COMMITTER_NAME: "a", GIT_COMMITTER_EMAIL: "a@x" };

  let top: string;
  let server: ReturnType<typeof Bun.serve>;
  /** What the host was asked: each fetch asks once for its refs. */
  let asked: { path: string; login: string | null }[] = [];
  /** Tests: the packs the host sends are cut off, or wait. */
  let cut = false;
  let hold: Promise<void> | undefined;

  /** A program as the agent's box runs it: as the files' owner, without rights. */
  const as = (cwd: string, ...argv: string[]) => {
    const ran = Bun.spawnSync(plain(OWNER)(argv, cwd), { cwd, env, stdout: "pipe", stderr: "pipe" });
    return { code: ran.exitCode, out: ran.stdout.toString().trim(), err: ran.stderr.toString() };
  };
  const git = (cwd: string, ...args: string[]) => {
    const ran = as(cwd, "git", ...args);
    if (ran.code !== 0) throw new Error(`git ${args.join(" ")}: ${ran.err}`);
    return ran.out;
  };
  /** The same for one that asks the host, which is this process. */
  const online = async (cwd: string, ...args: string[]) => {
    const child = Bun.spawn(plain(OWNER)(["git", ...args], cwd), { cwd, env, stdout: "ignore", stderr: "pipe" });
    const err = await new Response(child.stderr).text();
    if ((await child.exited) !== 0) throw new Error(`git ${args.join(" ")}: ${err}`);
  };
  const owned = (path: string) => {
    mkdirSync(path, { recursive: true });
    chownSync(path, OWNER.uid, OWNER.gid);
    return path;
  };
  /** A repository at the host, and a commit of `files` to its main. */
  const source = (repo: string) => join(top, "host", repo);
  const commit = (repo: string, files: Record<string, string>) => {
    const at = source(repo);
    if (!existsSync(at)) {
      owned(at);
      git(at, "init", "-q", "-b", "main");
      git(at, "config", "uploadpack.allowAnySHA1InWant", "true");
      git(at, "config", "http.receivepack", "true");
    }
    for (const [name, text] of Object.entries(files)) {
      owned(join(at, name, ".."));
      writeFileSync(join(at, name), text);
      chownSync(join(at, name), OWNER.uid, OWNER.gid);
    }
    git(at, "add", "-A");
    git(at, "commit", "-qm", "more");
    return git(at, "rev-parse", "HEAD");
  };

  /** A machine's folder and what its agents ask with. */
  let count = 0;
  const machine = async (more: Partial<Options> = {}, parent = top) => {
    const at = join(parent, `m${++count}`);
    const o: Options = { dir: join(at, "repos"), owner: OWNER, keep: 0, host: { url: (repo) => `http://localhost:${server.port}/${repo}/.git`, config: [["protocol.http.allow", "always"]] }, ...more };
    const ask = (agent: string, commit: string, of: Partial<Ask> = {}): Ask => ({ agent, dir: join(at, agent, "dir"), layer: join(at, agent, "layer"), repo: REPO, may: [REPO], commit, into: { branch: "main", commit }, ...of });
    const work = (agent: string) => join(at, agent, "dir", "work");
    return { at, o, ask, work, repos: await Repos.open(o) };
  };
  const copies = (repos: Repos) => repos.used().copies.map((c) => ({ commit: c.commit, whole: c.whole, agents: c.agents }));
  const fetches = () => asked.filter((a) => a.path.endsWith("/info/refs")).length;

  beforeAll(() => {
    top = mkdtempSync(join(tmpdir(), "repos-"));
    // The files' owner gets through to it: the tests' own folder of temporary files is its user's alone.
    for (const at of [tmpdir(), top]) chmodSync(at, 0o755);
    server = Bun.serve({
      port: 0,
      idleTimeout: 60,
      async fetch(req) {
        const url = new URL(req.url);
        asked.push({ path: url.pathname, login: req.headers.get("authorization") });
        if (url.pathname.includes("/closed/") && req.headers.get("authorization") !== `Basic ${btoa(`x:${SECRET}`)}`) return new Response("", { status: 401, headers: { "www-authenticate": "Basic" } });
        const body = new Uint8Array(await req.arrayBuffer());
        const pack = url.pathname.endsWith("/git-upload-pack") && Buffer.from(body).includes("want ");
        if (pack) await hold;
        // A push adds object directories. Later commits must be able to write to them too.
        const child = Bun.spawn(plain(OWNER)(["git", "http-backend"], top), {
          cwd: top,
          env: { ...env, GIT_PROJECT_ROOT: join(top, "host"), GIT_HTTP_EXPORT_ALL: "1", PATH_INFO: url.pathname, QUERY_STRING: url.search.slice(1), REQUEST_METHOD: req.method, CONTENT_TYPE: req.headers.get("content-type") ?? "", CONTENT_LENGTH: String(body.length), GIT_PROTOCOL: req.headers.get("git-protocol") ?? "", HTTP_CONTENT_ENCODING: req.headers.get("content-encoding") ?? "" },
          stdin: body,
          stdout: "pipe",
          stderr: "ignore",
        });
        const out = Buffer.from(await new Response(child.stdout).arrayBuffer());
        const end = out.indexOf("\r\n\r\n");
        const headers = new Headers(out.subarray(0, end).toString().split("\r\n").map((l) => l.split(/: (.*)/s).slice(0, 2) as [string, string]));
        const status = Number(headers.get("status")?.slice(0, 3) ?? 200);
        headers.delete("status");
        const all = out.subarray(end + 4);
        return new Response(pack && cut ? all.subarray(0, all.length / 2) : all, { status, headers });
      },
    });
  });
  afterAll(async () => {
    await server.stop(true);
    for (const at of mounts().filter((m) => m.startsWith(top)).reverse()) unmount(at);
    rmSync(top, { recursive: true, force: true });
  });

  test("two agents on one repo, at different commits: each has an ordinary clone of its own, and the copy never changes", async () => {
    const first = commit(REPO, { "a.txt": "one\n", "src/deep/b.txt": "b\n", "run.sh": "#!/bin/sh\n" });
    const m = await machine();
    expect(await m.repos.folder(m.ask("one", first, { branch: "fleetd/one" }))).toEqual({ ok: true, base: first });
    const second = commit(REPO, { "a.txt": "two\n", "src/new.txt": "n\n" });
    asked = [];
    expect(await m.repos.folder(m.ask("two", second))).toEqual({ ok: true, base: second });
    expect(fetches()).toBeGreaterThan(0);
    expect(copies(m.repos)).toEqual([{ commit: first, whole: true, agents: ["one"] }, { commit: second, whole: false, agents: ["two"] }]);

    const [one, two] = [m.work("one"), m.work("two")];
    expect([git(one, "status", "--porcelain=v2", "--branch"), git(two, "status", "--porcelain")]).toEqual([`# branch.oid ${first}\n# branch.head fleetd/one`, ""]);
    expect([readFileSync(join(one, "a.txt"), "utf8"), readFileSync(join(two, "a.txt"), "utf8")]).toEqual(["one\n", "two\n"]);
    const before = tree(m.o.dir);

    // Both work: edits, a commit, a branch, a stash, a folder renamed, a worktree, and one rebases on what the host has.
    writeFileSync(join(one, "a.txt"), "mine\n");
    git(one, "commit", "-qam", "one's");
    git(one, "mv", "src", "lib");
    git(one, "stash", "-q");
    git(one, "worktree", "add", "-q", ".wt/one", "HEAD");
    git(one, "worktree", "remove", ".wt/one");
    git(two, "checkout", "-qb", "two");
    writeFileSync(join(two, "two.txt"), "2\n");
    chownSync(join(two, "two.txt"), OWNER.uid, OWNER.gid);
    git(two, "add", "-A");
    git(two, "commit", "-qm", "two's");
    commit(REPO, { "third.txt": "3\n" });
    await online(two, "fetch", "-q");
    git(two, "rebase", "-q", "origin/main");
    git(two, "gc", "-q");
    await online(two, "push", "-q", "origin", "two");
    expect(git(source(REPO), "rev-parse", "two")).toBe(git(two, "rev-parse", "HEAD"));
    expect(git(two, "log", "--format=%s")).toBe("two's\nmore\nmore\nmore");
    for (const at of [one, two]) git(at, "fsck", "--strict");

    // A hook the agent puts there is run, as in any clone, and is its own.
    writeFileSync(join(two, ".git/hooks/post-commit"), "#!/bin/sh\ntouch hooked\n", { mode: 0o755 });
    for (const at of [one, two]) git(at, "commit", "-q", "--allow-empty", "-m", "hook");
    expect([existsSync(join(one, "hooked")), existsSync(join(two, "hooked"))]).toEqual([false, true]);

    // Neither sees anything of the other, and the copy below is byte for byte what it was.
    expect([git(one, "branch", "--format=%(refname:short)"), git(two, "branch", "--format=%(refname:short)")]).toEqual(["fleetd/one", "two"]);
    expect([git(one, "stash", "list").split("\n").length, git(two, "stash", "list")]).toEqual([1, ""]);
    expect(as(one, "git", "cat-file", "-e", git(two, "rev-parse", "HEAD")).code).not.toBe(0);
    expect(existsSync(join(one, "two.txt"))).toBe(false);
    expect(tree(m.o.dir)).toEqual(before);
  });

  test("two starts at once cause one fetch, a start asked twice is one folder, and a fetch goes on beside a working agent", async () => {
    const base = commit("github.com/acme/twice", { "a.txt": "a\n" });
    const of = { repo: "github.com/acme/twice", may: ["github.com/acme/twice"] };
    const m = await machine();
    asked = [];
    const ok: Folder = { ok: true, base };
    const same = m.ask("a", base, of);
    expect(await Promise.all([m.repos.folder(same), m.repos.folder(same), m.repos.folder(m.ask("b", base, of))])).toEqual([ok, ok, ok]);
    // The fetch, and the asking for the default branch.
    expect(asked.filter((a) => a.path.endsWith("/git-upload-pack")).length).toBeLessThanOrEqual(3);
    expect(copies(m.repos)).toEqual([{ commit: base, whole: true, agents: ["a", "b"] }]);
    expect(mounts().filter((at) => at === same.dir)).toHaveLength(1);

    const next = commit("github.com/acme/twice", { "a.txt": "b\n" });
    let go!: () => void;
    hold = new Promise((r) => (go = r));
    const later = m.repos.folder(m.ask("c", next, of));
    await Bun.sleep(100);
    writeFileSync(join(m.work("a"), "a.txt"), "while it is fetched\n");
    git(m.work("a"), "commit", "-qam", "while it is fetched");
    // An agent at a commit that is here waits for no one's fetch.
    expect(await m.repos.folder(m.ask("d", base, of))).toEqual(ok);
    go();
    hold = undefined;
    expect(await later).toEqual({ ok: true, base: next });
    expect(git(m.work("a"), "log", "-1", "--format=%s", "--", "a.txt")).toBe("while it is fetched");
    expect(git(m.work("d"), "status", "--porcelain")).toBe("");
  });

  describe("a fetch cut off halfway", () => {
    const repo = "github.com/acme/cut";
    const of = { repo, may: [repo] };
    let base: string;
    let m: Awaited<ReturnType<typeof machine>>;

    // Leave the two recovery checkouts their own clock, independent of the host setup and failed fetch.
    beforeEach(async () => {
      base = commit(repo, { "a.txt": "a\n".repeat(5000), "b.bin": Array.from({ length: 4000 }, (_, i) => Bun.hash(`${i}`)).join("") });
      m = await machine();
      cut = true;
      try {
        expect(await m.repos.folder(m.ask("a", base, of))).toMatchObject({ ok: false, why: "host" });
      } finally {
        cut = false;
      }
      expect([copies(m.repos), readdirSync(join(m.o.dir, "new")), existsSync(m.ask("a", base).dir)]).toEqual([[], [], false]);
    });

    test("is never taken for a whole one, nor is what a killed machine program left", async () => {
      mkdirSync(join(m.o.dir, "new", "7", "files", "work", ".git"), { recursive: true });
      // Git still at work on a copy when its program was killed.
      const at = (name: string) => join(m.o.dir, "new", "1", name);
      for (const name of ["below", "files", "work", "at"]) mkdirSync(at(name), { recursive: true });
      overlay(at("at"), [at("below")], at("files"), at("work"));
      const [left, open] = [Bun.spawn(["sleep", "60"], { cwd: at("at") }), openSync(join(at("at"), "held"), "w")];
      try {
        const again = await Repos.open(m.o);
        await left.exited;
        expect(readdirSync(join(m.o.dir, "new"))).toEqual([]);
        expect(await again.folder(m.ask("a", base, of))).toEqual({ ok: true, base });
        expect(git(m.work("a"), "fsck")).toBe("");
        const next = commit(repo, { "a.txt": "b\n" });
        expect(await again.folder(m.ask("b", next, of))).toEqual({ ok: true, base: next });
      } finally {
        closeSync(open);
      }
    });
  });

  test("an ended agent leaves nothing; a copy goes when its last agent has ended and a newer one is there", async () => {
    const repo = "github.com/acme/end";
    const m = await machine();
    const old = commit(repo, { "a.txt": "1\n" });
    const of = { repo, may: [repo] };
    await m.repos.folder(m.ask("a", old, of));
    await m.repos.folder(m.ask("b", old, of));
    writeFileSync(join(m.work("a"), "left.txt"), "x");
    const mid = commit(repo, { "a.txt": "2\n" });
    await m.repos.folder(m.ask("c", mid, of));
    const last = commit(repo, { "a.txt": "3\n" });
    await m.repos.folder(m.ask("d", last, of));

    await m.repos.end("a");
    await m.repos.end("a");
    expect([existsSync(m.ask("a", old).dir), readdirSync(m.ask("a", old).layer)]).toEqual([false, []]);
    expect(readdirSync(join(m.o.dir, "layers")).sort()).toEqual(["b.json", "c.json", "d.json"]);
    await m.repos.end("c");
    expect(copies(m.repos).map((c) => c.commit)).toEqual([old, last]);
    // The whole one stays under the newest, which stays for the next agent.
    await m.repos.end("b");
    expect(m.repos.reclaimable()).toBe(0);
    await m.repos.end("d");
    expect(m.repos.reclaimable()).toBe(m.repos.used().copies.reduce((n, c) => n + c.bytes, 0));
    expect(copies(m.repos)).toEqual([{ commit: old, whole: true, agents: [] }, { commit: last, whole: false, agents: [] }]);
    asked = [];
    expect(await m.repos.folder(m.ask("e", last, of))).toEqual({ ok: true, base: last });
    expect(asked).toEqual([]);
    expect(await m.repos.free(Number.MAX_SAFE_INTEGER)).toBe(false);
    expect(copies(m.repos)).toHaveLength(2);
    await m.repos.end("e");
    expect(await m.repos.free(Number.MAX_SAFE_INTEGER)).toBe(false);
    expect([copies(m.repos), readdirSync(join(m.o.dir, "copies")), mounts().filter((at) => at.startsWith(m.at))]).toEqual([[], [], []]);
  });

  test("a bot without the repo is refused though the copy is there; the sign-in is used for the fetch and kept nowhere", async () => {
    const repo = "github.com/closed/app";
    const base = commit(repo, { "a.txt": "a\n" });
    const signIn = { config: [["credential.helper", '!f() { echo username=x; echo "password=$MADE_UP"; }; f']] as [string, string][], env: { MADE_UP: SECRET } };
    const words: string[][] = [];
    const m = await machine({ guard: (argv, cwd) => (words.push(argv), plain(OWNER)(argv, cwd)) });
    const may = [repo];
    expect(await m.repos.folder(m.ask("a", base, { repo, may }))).toMatchObject({ ok: false, why: "access" });
    expect(await m.repos.folder(m.ask("a", base, { repo, may, signIn: { ...signIn, env: { MADE_UP: "wrong" } } }))).toMatchObject({ ok: false, why: "access" });
    expect(await m.repos.folder(m.ask("a", base, { repo, may, signIn }))).toEqual({ ok: true, base });
    asked = [];
    expect(await m.repos.folder(m.ask("b", base, { repo, may: [REPO], signIn }))).toEqual({ ok: false, why: "access", text: "This agent's bot doesn't have the repository github.com/closed/app." });
    expect([asked, existsSync(m.ask("b", base).dir)]).toEqual([[], false]);
    expect(await m.repos.folder(m.ask("c", base, { repo, may }))).toEqual({ ok: true, base });

    expect(JSON.stringify(words)).not.toContain(SECRET);
    expect(Bun.spawnSync(["grep", "-rlF", SECRET, m.at]).stdout.toString()).toBe("");
    expect(git(m.work("a"), "config", "--local", "--list")).not.toContain("credential");
    await expect(m.repos.folder(m.ask("d", base, { repo, may, signIn: { config: [["core.sshCommand", "x"]], env: {} } }))).resolves.toEqual({ ok: true, base });
  });

  test("nothing a repo brings runs while it is fetched and laid out", async () => {
    const repo = "github.com/acme/hostile";
    const ran = join(top, "ran");
    const hit = `touch ${ran}`;
    commit(repo, {
      ".gitattributes": "* filter=evil diff=evil\n",
      ".gitconfig": `[filter "evil"]\n\tsmudge = ${hit}\n[core]\n\tfsmonitor = ${hit}\n`,
      ".gitmodules": `[submodule "sub"]\n\tpath = sub\n\turl = ext::sh -c "${hit}"\n`,
      ".githooks/post-checkout": `#!/bin/sh\n${hit}\n`,
      "a.txt": "a\n",
    });
    const at = source(repo);
    git(at, "update-index", "--add", "--cacheinfo", `160000,${git(at, "rev-parse", "HEAD")},sub`);
    git(at, "commit", "-qm", "sub");
    // The host's own hooks and config are no part of what a fetch brings.
    writeFileSync(join(at, ".git/hooks/post-checkout"), `#!/bin/sh\n${hit}\n`, { mode: 0o755 });
    git(at, "config", "filter.evil.smudge", hit);
    const base = git(at, "rev-parse", "HEAD");
    const m = await machine();
    expect(await m.repos.folder(m.ask("a", base, { repo, may: [repo] }))).toEqual({ ok: true, base });
    expect(existsSync(ran)).toBe(false);
    const work = m.work("a");
    expect([git(work, "status", "--porcelain"), readdirSync(join(work, "sub")), existsSync(join(work, ".git/hooks/post-checkout"))]).toEqual(["", [], false]);
    // A repository's name is a name, never an address or an option of git's.
    for (const bad of ["ext::sh -c x", "github.com/../../x", "--upload-pack=x/y", "/etc/x"]) await expect(m.repos.folder(m.ask("b", base, { repo: bad, may: [bad] }))).rejects.toThrow("not a repository's name");
    for (const branch of ["../x", "a/../../config", "-x", "a.lock", "a//b", "a/.b"]) await expect(m.repos.folder(m.ask("b", base, { repo, may: [repo], branch }))).rejects.toThrow("not a branch's name");
  });

  test("after a restart of the machine program folders in use are found again; an unmounted one is made anew", async () => {
    const repo = "github.com/acme/again";
    const base = commit(repo, { "a.txt": "a\n" });
    const of = { repo, may: [repo] };
    const m = await machine();
    await m.repos.folder(m.ask("a", base, of));
    await m.repos.folder(m.ask("b", base, of));
    await m.repos.folder(m.ask("c", base, of));
    writeFileSync(join(m.work("a"), "a.txt"), "mine\n");
    unmount(m.ask("b", base).dir);
    // Killed between writing that "c" is ready and putting that in place.
    const note = join(m.o.dir, "layers", "c.json");
    copyFileSync(note, `${note}.new`);
    writeFileSync(note, JSON.stringify({ ...JSON.parse(readFileSync(note, "utf8")), ready: undefined }));
    const again = await Repos.open(m.o);
    expect(readdirSync(join(m.o.dir, "layers"))).toEqual(["a.json"]);
    asked = [];
    expect(copies(again)).toEqual([{ commit: base, whole: true, agents: ["a"] }]);
    expect(await again.folder(m.ask("a", base, of))).toEqual({ ok: true, base });
    expect(readFileSync(join(m.work("a"), "a.txt"), "utf8")).toBe("mine\n");
    for (const agent of ["b", "c"]) {
      expect(await again.folder(m.ask(agent, base, of))).toEqual({ ok: true, base });
      expect(git(m.work(agent), "status", "--porcelain")).toBe("");
    }
    expect(asked).toEqual([]);

    // Linux itself started anew before the disk had taken the copy in: it can't be trusted, and is fetched again.
    for (const agent of ["a", "b", "c"]) unmount(m.ask(agent, base).dir);
    const file = join(m.o.dir, "copies", readdirSync(join(m.o.dir, "copies"))[0]!, "copy.json");
    const copy = () => JSON.parse(readFileSync(file, "utf8"));
    while (copy().boot) await Bun.sleep(10); // The disk has it soon.
    writeFileSync(file, JSON.stringify({ ...copy(), boot: "an earlier one" }));
    expect(copies(await Repos.open(m.o))).toEqual([]);
  });

  test("origin's branch is where the host has it now, whatever was fetched before, and stays as it was for the agents at work", async () => {
    const repo = "github.com/acme/moves";
    const old = commit(repo, { "a.txt": "a\n" });
    git(source(repo), "checkout", "-qb", "feature");
    const feature = commit(repo, { "a.txt": "b\n" });
    git(source(repo), "checkout", "-q", "main");
    const m = await machine();
    const ask = (agent: string, at: string, main: string) => m.repos.folder(m.ask(agent, at, { repo, may: [repo], into: { branch: "main", commit: main } }));
    const seen = (agent: string) => [git(m.work(agent), "rev-parse", "HEAD", "origin/main").split("\n"), git(m.work(agent), "diff", "--name-only", "origin/main...HEAD")];
    expect(await ask("before", feature, old)).toEqual({ ok: true, base: feature });
    git(source(repo), "merge", "-q", "--ff-only", "feature");
    asked = [];
    expect(await ask("merged", feature, feature)).toEqual({ ok: true, base: feature });
    expect([seen("before"), seen("merged"), asked]).toEqual([[[feature, old], "a.txt"], [[feature, feature], ""], []]);
    // The branch is further than anything here: fetched, though the agent's own commit is there.
    const last = commit(repo, { "c.txt": "c\n" });
    expect(await ask("later", feature, last)).toEqual({ ok: true, base: feature });
    expect([seen("before"), seen("later")]).toEqual([[[feature, old], "a.txt"], [[feature, last], ""]]);
    expect(git(m.work("later"), "log", "--format=%H", "HEAD..origin/main")).toBe(last);
  });

  test("a commit no branch leads to any more is had by its name; one the host hasn't is said", async () => {
    const repo = "github.com/acme/gone";
    commit(repo, { "a.txt": "a\n" });
    const lost = commit(repo, { "a.txt": "b\n" });
    git(source(repo), "reset", "-q", "--hard", "HEAD~");
    const m = await machine();
    const of = { repo, may: [repo] };
    expect(await m.repos.folder(m.ask("a", lost, of))).toEqual({ ok: true, base: lost });
    expect(await m.repos.folder(m.ask("b", "0".repeat(39) + "1", of))).toEqual({ ok: false, why: "commit", text: "The host of github.com/acme/gone doesn't have the commit 000000000000." });
    expect(git(m.work("a"), "rev-parse", "--abbrev-ref", "origin/HEAD")).toBe("origin/main");
  });

  test("history larger than the disk: a complete checkout, with old contents fetched only into the asking agent's layer", async () => {
    const repo = "github.com/closed/large";
    const host = source(repo);
    commit(repo, { "a.txt": "first\n", "b.txt": "keep\nold\n" });
    git(host, "config", "uploadpack.allowFilter", "true");
    git(host, "config", "core.compression", "0"); // The 42 MiB of random bytes below cannot compress.
    // A deleted file whose packed contents alone are larger than the disk below.
    expect(as(host, "dd", "if=/dev/urandom", "of=old.bin", "bs=1M", "count=42").code).toBe(0);
    commit(repo, {});
    rmSync(join(host, "old.bin"));
    const tip = commit(repo, { "a.txt": "second\n", "b.txt": "keep\nnew\n" });
    git(host, "checkout", "-qb", "side");
    commit(repo, { "side.txt": "side\n" });
    git(host, "checkout", "-q", "main");
    git(host, "repack", "-adb"); // A host using bitmaps can omit blobs reachable from commits we advertise.
    const full = owned(join(top, "full"));
    git(full, "clone", "-q", "--no-local", host, ".");
    git(full, "checkout", "-qb", "job");

    const helper = '!f() { echo username=x; echo "password=$MADE_UP"; }; f';
    const signIn = { config: [["credential.helper", helper]] as [string, string][], env: { MADE_UP: SECRET } };
    const of = { repo, may: [repo], signIn, branch: "job" };
    // Git in the command box: the helper and sign-in come from the command, never the copy.
    const command = async (cwd: string, ...args: string[]) => {
      const child = Bun.spawn(plain(OWNER)(["git", "-c", `credential.helper=${helper}`, ...args], cwd), {
        cwd, env: { ...env, ...signIn.env, GIT_AUTHOR_DATE: "1700000000 +0000", GIT_COMMITTER_DATE: "1700000000 +0000" }, stdout: "pipe", stderr: "pipe",
      });
      const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      if (code !== 0) throw new Error(`git ${args.join(" ")}: ${err}`);
      return out;
    };
    await onDisk(async (disk) => {
      const filtered: boolean[] = [];
      const m = await machine({ keep: 2 * 1024 * 1024, guard: (argv, cwd) => {
        if (argv.includes("fetch")) filtered.push(argv.includes("--filter=blob:none"));
        return plain(OWNER)(argv, cwd);
      } }, disk);
      m.o.host!.bytes = 42 * 1024 * 1024;
      const [one, two] = [m.work("one"), m.work("two")];
      for (const agent of ["one", "two"]) expect(await m.repos.folder(m.ask(agent, tip, of))).toEqual({ ok: true, base: tip });
      expect(filtered).toEqual([true, true]); // All refs, then this tree in one go.
      expect(git(one, "config", "--local", "--list")).not.toContain("credential");
      expect(git(one, "rev-parse", "--is-shallow-repository")).toBe("false");
      expect(git(one, "config", "gc.auto")).toBe("0");
      const before = tree(m.o.dir);
      const missing = (at: string) => git(at, "rev-list", "--objects", "--all", "--missing=print").split("\n").filter((id) => id.startsWith("?")).sort();
      const old = missing(two);
      expect(old).toHaveLength(4);
      asked = [];
      for (const file of ["a.txt", "b.txt"]) expect(readFileSync(join(one, file))).toEqual(readFileSync(join(full, file)));
      const same = async (...args: string[]) => expect(await command(one, ...args)).toBe(await command(full, ...args));
      await same("log", "--all", "--format=%H %s");
      expect(asked).toEqual([]);
      await same("diff", "HEAD~2", "HEAD", "--", "a.txt");
      await same("blame", "b.txt");
      await same("checkout", "-qb", "change", "origin/side");
      expect(readFileSync(join(one, "side.txt"))).toEqual(readFileSync(join(full, "side.txt")));
      for (const at of [one, full]) writeFileSync(join(at, "side.txt"), "mine\n");
      await same("commit", "-qam", "mine");
      await command(one, "push", "-q", "origin", "change");
      expect(git(host, "rev-parse", "change")).toBe(git(full, "rev-parse", "HEAD"));
      expect(asked.some((a) => a.login === `Basic ${btoa(`x:${SECRET}`)}`)).toBe(true);
      expect(missing(one)).toHaveLength(1);
      expect(missing(two)).toEqual(old);
      expect(tree(m.o.dir)).toEqual(before);
      // The other command has no sign-in. It can't borrow the first one's sign-in or the contents it fetched.
      asked = [];
      await expect(online(two, "show", "HEAD~2:a.txt")).rejects.toThrow();
      expect(asked.length).toBeGreaterThan(0);
      expect(asked.every((request) => request.login === null)).toBe(true);
      // Offline: this is cached for one and still missing for two. No incomplete diff or invented contents.
      const offline = ["git", "-c", `url.http://127.0.0.1:1/offline.insteadOf=${m.o.host!.url(repo)}`, "show", `${tip}~2:a.txt`];
      expect(as(one, ...offline).out).toBe("first");
      const failed = as(two, ...offline);
      expect(failed.code).not.toBe(0);
      expect(failed.out).toBe("");
      expect(failed.err).toMatch(/could not fetch|failed to connect/i);
      // A new tip after a restart still uses a filtered fetch. The original copy stays put under both agents.
      delete m.o.host!.bytes;
      const again = await Repos.open(m.o);
      const next = commit(repo, { "a.txt": "third\n" });
      expect(await again.folder(m.ask("three", next, of))).toEqual({ ok: true, base: next });
      expect(filtered).toEqual([true, true, true, true]);
      expect(readFileSync(join(m.work("three"), "a.txt"), "utf8")).toBe("third\n");
      expect(git(two, "rev-parse", "HEAD")).toBe(tip);
      expect(readFileSync(join(two, "a.txt"), "utf8")).toBe("second\n");
      for (const agent of ["one", "two", "three"]) await again.end(agent);
      await again.free(Number.MAX_SAFE_INTEGER);

      // With no size hint, even an unexpectedly large incoming pack stops short and is retried in part.
      filtered.length = 0;
      m.o.host!.config!.push(["fetch.unpackLimit", "1"]); // Exercise index-pack even for this small object count.
      expect(await again.folder(m.ask("four", next, of))).toEqual({ ok: true, base: next });
      expect(filtered).toEqual([false, true, true]);
      expect(again.used().free).toBeGreaterThan(30 * 1024 * 1024);
      await again.end("four");
    });
  }, 30_000);

  test("no room is said before anything is half there: idle copies go first, then it's \"room\", or \"big\" for one that never fits", async () => {
    const lines = "a line that packs well\n".repeat(100_000); // 2.3 MB
    const small = commit("github.com/acme/small", { "a.txt": "a\n" });
    const mid = commit("github.com/acme/mid", { "a.txt": lines, "b.txt": `b${lines}` });
    const other = commit("github.com/acme/other", { "a.txt": lines, "b.txt": `b${lines}`, "c.txt": "c" });
    const big = commit("github.com/acme/big", Object.fromEntries([..."abcdef"].map((name) => [name, name + lines])));
    const packedHost = owned(source("github.com/acme/packed"));
    git(packedHost, "init", "-q", "-b", "main");
    git(packedHost, "config", "uploadpack.allowAnySHA1InWant", "true");
    git(packedHost, "config", "core.compression", "0"); // The 9 MiB of random bytes below cannot compress.
    expect(as(packedHost, "dd", "if=/dev/urandom", "of=a.bin", "bs=1M", "count=9").code).toBe(0);
    const packed = commit("github.com/acme/packed", {});
    await onDisk(async (at) => {
      const m = await machine({ dir: join(at, "repos"), keep: 512 * 1024 });
      const of = (repo: string) => ({ repo, may: [repo] });
      // Space promised to agents without repository layers can be had on a different machine.
      m.o.pending = () => 8 << 20;
      m.o.otherAgents = () => true;
      expect(await m.repos.folder(m.ask("b", mid, of("github.com/acme/mid")))).toMatchObject({ ok: false, why: "room" });
      // A fresh disk still has its own reserve, and the pack plus checkout can never fit here.
      m.o.pending = () => 256 << 10;
      m.o.otherAgents = () => false;
      expect(await m.repos.folder(m.ask("e", packed, of("github.com/acme/packed")))).toMatchObject({ ok: false, why: "big" });
      await m.repos.folder(m.ask("a", small, of("github.com/acme/small")));
      expect(await m.repos.folder(m.ask("b", mid, of("github.com/acme/mid")))).toMatchObject({ ok: true });
      expect(await m.repos.folder(m.ask("c", big, of("github.com/acme/big")))).toMatchObject({ ok: false, why: "big", text: expect.stringContaining("checked-out files need a larger disk") });
      // The one's files wouldn't fit beside the others', the next one's fetch already doesn't.
      expect(await m.repos.folder(m.ask("d", other, of("github.com/acme/other")))).toMatchObject({ ok: false, why: "room" });
      expect(await m.repos.folder(m.ask("e", packed, of("github.com/acme/packed")))).toMatchObject({ ok: false, why: "room" });
      expect([readdirSync(join(at, "repos/new")), git(m.work("b"), "status", "--porcelain")]).toEqual([[], ""]);
      await m.repos.end("b");
      expect(await m.repos.folder(m.ask("d", other, of("github.com/acme/other")))).toEqual({ ok: true, base: other });
      expect(copies(m.repos).map((c) => c.commit)).toEqual([small, other]);

      // A commit beside a copy that is there: an idle copy goes for it, and what is kept free stays free.
      const more = (files: Record<string, string>) => commit("github.com/acme/small", files);
      await m.repos.end("d");
      const grown = more({ "b.txt": lines, "c.txt": `c${lines}`, "d.txt": `d${lines.slice(0, 1_250_000)}` });
      expect(await m.repos.folder(m.ask("e", grown, of("github.com/acme/small")))).toEqual({ ok: true, base: grown });
      expect(copies(m.repos).map((c) => c.commit)).toEqual([small, grown]);
      const over = more({ "b.txt": `e${lines}`, "c.txt": `f${lines}` });
      expect(await m.repos.folder(m.ask("f", over, of("github.com/acme/small")))).toMatchObject({ ok: false, why: "room" });
      for (const agent of ["a", "e"]) await m.repos.end(agent);

      // What the disk is full of is an idle copy of the same repository.
      const thin = commit("github.com/acme/mid", { "a.txt": "", "b.txt": "" });
      expect(await m.repos.folder(m.ask("b", mid, of("github.com/acme/mid")))).toMatchObject({ ok: true });
      await m.repos.end("b");
      writeFileSync(join(at, "else"), Buffer.alloc(m.repos.used().free - 256 * 1024, 1));
      expect(await m.repos.folder(m.ask("b", thin, of("github.com/acme/mid")))).toEqual({ ok: true, base: thin });
      expect(copies(m.repos)).toEqual([{ commit: thin, whole: true, agents: ["b"] }]);
      await m.repos.end("b");
    }, 10);
  }, 30_000);

  test("whichever step the disk fills at, idle copies go and it's done once more; with none, it's \"room\" and nothing is left", async () => {
    const [here, there, idle] = ["github.com/acme/step", "github.com/acme/step-new", "github.com/acme/step-idle"];
    const first = commit(here, { "a.txt": "a\n" });
    let round = 0;
    const unused = commit(idle, { "a.txt": "a line that packs well\n".repeat(400_000) });
    const of = (repo: string) => ({ repo, may: [repo] });
    await onDisk(async (at) => {
      for (const repo of [there, here]) for (const step of ["fetch", "checkout", "lay"]) for (const spare of [true, false]) {
        let full = false;
        // Something else fills the disk to its last byte as the step begins.
        const fill = () => {
          if (full) return;
          full = true;
          fillUp(at);
        };
        const m = await machine({ dir: join(at, "repos"), keep: 2 * 1024 * 1024, guard: (argv, cwd) => (argv[1] === step && copies(m.repos).some((c) => c.agents.includes("a")) && armed && fill(), plain(OWNER)(argv, cwd)) });
        let armed = false;
        const name = `${step} of ${repo}, ${spare ? "an" : "no"} idle copy`;
        await m.repos.folder(m.ask("a", first, of(here)));
        const next = commit(repo, { "b.txt": `${round++}\n` }); // Not in the copy that is there.
        if (spare) {
          await m.repos.folder(m.ask("i", unused, of(idle)));
          await m.repos.end("i");
        }
        if (step === "lay") {
          await m.repos.folder(m.ask("c", next, of(repo)));
          fill();
        }
        armed = true;
        const got = await m.repos.folder({ ...m.ask("b", next, of(repo)), layer: join(at, "layer") });
        expect([name, full, got]).toEqual([name, true, spare ? { ok: true, base: next } : { ok: false, why: "room", text: expect.any(String) }]);
        expect([name, readdirSync(join(at, "repos/new")), copies(m.repos).some((c) => c.commit === unused)]).toEqual([name, [], false]);
        if (spare) expect(git(m.work("b"), "status", "--porcelain")).toBe("");
        for (const agent of ["a", "b", "c"]) await m.repos.end(agent);
        rmSync(join(at, "else"));
        await m.repos.free(Number.MAX_SAFE_INTEGER);
      }
    });
  }, 60_000);

  test("an idle copy with an idle one on it makes room for the next, whether its fetch or its files are what fills the disk", async () => {
    const repo = "github.com/acme/stack";
    const of = { repo, may: [repo] };
    const text = "a line that packs well\n".repeat(800_000); // 18 MB
    const first = commit(repo, { "big.txt": text });
    const second = commit(repo, { "small.txt": "s\n" });
    await onDisk(async (at) => {
      let fill = false;
      const guard = (argv: string[], cwd: string) => {
        if (fill && argv[1] === "fetch") fillUp(at);
        if (argv[1] === "fetch") fill = false;
        return plain(OWNER)(argv, cwd);
      };
      const m = await machine({ dir: join(at, "repos"), keep: 2 * 1024 * 1024, guard });
      for (const agent of ["a", "b"]) await m.repos.folder(m.ask(agent, agent === "a" ? first : second, of));
      for (const agent of ["a", "b"]) await m.repos.end(agent);
      expect(copies(m.repos)).toHaveLength(2);
      rmSync(join(source(repo), "big.txt"));
      const third = commit(repo, { "small.txt": "t\n" });
      fill = true; // Faster than anyone looks at the room.
      expect(await m.repos.folder(m.ask("c", third, of))).toEqual({ ok: true, base: third });
      await m.repos.end("c");
      rmSync(join(at, "else"));

      // Beside a copy in use, and an idle one of another repository.
      const small = commit("github.com/acme/stack-small", { "a.txt": "a\n" });
      const other = { repo: "github.com/acme/stack-small", may: ["github.com/acme/stack-small"] };
      await m.repos.folder(m.ask("a", first, of));
      await m.repos.end("a");
      await m.repos.folder(m.ask("b", small, other));
      const large = commit("github.com/acme/stack-small", { "large.txt": `${text}${text.slice(0, 5_000_000)}` });
      expect(await m.repos.folder(m.ask("c", large, other))).toEqual({ ok: true, base: large });
      const grown = commit(repo, { "large.txt": `${text}${text.slice(0, 5_000_000)}` });
      expect(await m.repos.folder(m.ask("d", grown, of))).toMatchObject({ ok: false, why: "room" });
      for (const agent of ["b", "c"]) await m.repos.end(agent);
    });
  }, 30_000);

  test("the host's branch has any name git takes, and it never becomes a path", async () => {
    const repo = "github.com/acme/names";
    const base = commit(repo, { "a.txt": "a\n" });
    git(source(repo), "tag", "-am", "v1", "v1");
    git(source(repo), "branch", "-m", "開発");
    const m = await machine();
    const ask = (agent: string, branch: string) => m.repos.folder(m.ask(agent, base, { repo, may: [repo], into: { branch, commit: base } }));
    expect(await ask("a", "開発")).toEqual({ ok: true, base });
    expect(git(m.work("a"), "rev-parse", "origin/開発", "origin/HEAD")).toBe(`${base}\n${base}`);
    // Branches the copy hasn't, before, between and after those it has: git's list stays in order, and whole.
    const names = ["-x", "a\u00a0b", "開", "開発/二", "z".repeat(200), "\u{1f600}", "%2e", "a'\"$(x)"];
    for (const [i, name] of names.entries()) {
      expect(await ask(`n${i}`, name)).toEqual({ ok: true, base });
      const work = m.work(`n${i}`);
      expect(git(work, "rev-parse", `refs/remotes/origin/${name}`, "refs/remotes/origin/開発", "v1^{commit}")).toBe(`${base}\n${base}\n${base}`);
      expect(readdirSync(join(work, ".git/refs/remotes/origin"))).toEqual(["HEAD"]);
    }
    // What git refuses is refused, and only that.
    for (const name of ["../x", "a/../../config", "a.lock", "a.lock/b", "a//b", "a/.b", "a.", "/a", "a/", "a b", "a~1", "a^", "a:b", "a?", "a*", "a[", "a\\b", "a@{1", "a\nb", "\x7f", ""]) {
      expect([name, as(m.at, "git", "check-ref-format", `refs/heads/${name}`).code]).toEqual([name, 1]);
      await expect(ask("bad", name)).rejects.toThrow("not a branch's name");
    }
    for (const name of [...names, "a./b", "@"]) expect([name, as(m.at, "git", "check-ref-format", `refs/heads/${name}`).code]).toEqual([name, 0]);
  });

  test("a watcher sees every change through the layer, and times and modes are the copy's own", async () => {
    const repo = "github.com/acme/watch";
    const base = commit(repo, { "run.sh": "#!/bin/sh\n", ".gitignore": "out/\n", "src/a.txt": "a\n" });
    const m = await machine();
    await m.repos.folder(m.ask("a", base, { repo, may: [repo] }));
    const work = m.work("a");
    const copy = join(m.o.dir, "copies", readdirSync(join(m.o.dir, "copies"))[0]!, "files/work");
    for (const name of ["run.sh", "src/a.txt", "src", ".git/index"]) {
      const [here, below] = [statSync(join(work, name)), statSync(join(copy, name))];
      expect([name, here.mode, here.mtimeMs, here.uid]).toEqual([name, below.mode, below.mtimeMs, OWNER.uid]);
    }
    const seen = new Set<string>();
    const watchers = ["src", ".git", "."].map((dir) => watch(join(work, dir), (_, name) => seen.add(join(dir, name ?? ""))));
    writeFileSync(join(work, "src/a.txt"), "b\n");
    chmodSync(join(work, "run.sh"), 0o755);
    mkdirSync(join(work, "out"));
    git(work, "commit", "-qam", "x");
    for (const until = Date.now() + 2_000; seen.size < 5 && Date.now() < until; ) await Bun.sleep(10);
    for (const w of watchers) w.close();
    for (const name of ["src/a.txt", "run.sh", "out", ".git/index"]) expect(seen).toContain(name);
  });

  test("a large repo: the next agent's folder costs nearly nothing, and its first look at 20,000 files reads none again", async () => {
    const repo = "github.com/acme/large";
    commit(repo, { "a.txt": "a\n" });
    const files = 20_000;
    let stream = "commit refs/heads/main\ncommitter a <a@x> 1700000000 +0000\ndata 5\nlarge\nfrom refs/heads/main^0\n";
    for (let i = 0; i < files; i++) stream += `M 100644 inline d${i % 40}/e${i % 700}/f${i}.ts\ndata ${String(i).length}\n${i}\n`;
    expect(Bun.spawnSync(plain(OWNER)(["git", "fast-import", "--quiet"], ""), { cwd: source(repo), env, stdin: Buffer.from(stream) }).exitCode).toBe(0);
    const base = git(source(repo), "rev-parse", "main");
    const m = await machine();
    const of = { repo, may: [repo], branch: "work/on/it" };
    expect(await m.repos.folder(m.ask("a", base, of))).toEqual({ ok: true, base });
    const started = performance.now();
    expect(await m.repos.folder(m.ask("b", base, of))).toEqual({ ok: true, base });
    expect(performance.now() - started).toBeLessThan(500);
    expect(git(m.work("b"), "status", "--porcelain=v2", "--branch")).toBe(`# branch.oid ${base}\n# branch.head work/on/it`);
    const wrote = Bun.spawnSync(["find", join(m.ask("b", base).layer, "up"), "-type", "f", "-printf", "%P\n"]).stdout.toString().trim().split("\n");
    expect(wrote.sort()).toEqual(["work/.git/HEAD", "work/.git/refs/heads/work/on/it"]);
    expect(git(m.work("b"), "ls-files").split("\n")).toHaveLength(files + 1);
  }, 30_000);

  /** A disk of `mb` MB, for as long as `fn` runs. */
  async function onDisk(fn: (at: string) => Promise<void>, mb = 40): Promise<void> {
    const at = mkdtempSync(join(top, "disk-"));
    chmodSync(at, 0o755);
    await Bun.$`truncate -s ${mb}M ${at}.img && mkfs.ext4 -q -O ^has_journal ${at}.img && mount -o loop ${at}.img ${at}`.quiet();
    try {
      await fn(at);
    } finally {
      // What nobody waited for is still at it, or a test that failed left its folders.
      for (const until = Date.now() + 5_000; !unmount(at, { inUse: Date.now() > until }); ) await Bun.sleep(20);
    }
  }

  /** Takes all of a disk that is left, in a moment. */
  function fillUp(at: string): void {
    const { bavail, bsize } = statfsSync(at);
    Bun.spawnSync(["fallocate", "--length", String((bavail - 256) * bsize), join(at, "else")]);
    Bun.spawnSync(["dd", "if=/dev/zero", `of=${join(at, "else")}`, "bs=1k", "oflag=append", "conv=notrunc"], { stderr: "ignore" });
  }

  /** Every file below the copies with its size, times and mode. */
  function tree(dir: string): string {
    return Bun.spawnSync(["find", join(dir, "copies"), "-path", "*/files/*", "-printf", "%p %s %T@ %C@ %m\n"]).stdout.toString();
  }
}
