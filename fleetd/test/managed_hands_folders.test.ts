import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Options } from "../src/managed/hands/place.ts";
import { PARTS } from "../src/shared/managed/parts.ts";
import { encode, PROTOCOL } from "../src/shared/managed/wire.ts";
import { FakeKeeper, link } from "./fake-managed.ts";
import { Copy } from "./hands-copy.ts";
import { waitFor } from "./helpers.ts";
import { useCgroup, setup } from "./managed_hands_kit.ts";

describe.skipIf(!useCgroup())("a place where commands run", () => {
  describe("the temporary folder", () => {
    /** A place with one, and a keeper that takes its changes unless it says otherwise. */
    async function temporary(most = { bytes: 1_000, things: 6 }) {
      const at = await setup();
      await at.place.close();
      const tmp = join(at.dir, "tmp");
      mkdirSync(tmp);
      const options = { state: join(at.dir, "other"), files: [{ path: "/work", dir: at.work }, { path: "/tmp", dir: tmp }], part: most, stays: "stays" };
      await at.open(options);
      const join_ = (also: string[] | undefined = ["/tmp"]) => {
        at.keeper = new FakeKeeper(at.record, also.length ? { also } : {});
        const [a, b] = link();
        at.place.join(b);
        at.keeper.join(a);
      };
      const run = async (op: string, script: string) => {
        at.begin(op, `cd ${tmp}\n${script}`);
        await at.end(op);
        return { stays: at.op(op).end!.stays, said: at.record.output(op)[1] };
      };
      const has = () => [...at.record.files.keys()].filter((path) => path.startsWith("/tmp/")).sort();
      return { ...at, tmp, options, join: join_, run, has, at };
    }
    const file = (name: string, bytes: number) => `head -c ${bytes} /dev/zero > ${name}`;

    test("goes both ways, without what is fleetd's or a cache", async () => {
      const at = await temporary();
      at.join();
      expect(await at.run("1.1", "echo a > a; mkdir d .fleetd-box bunx-1; echo b > d/b; echo x | tee .fleetd-box/x > bunx-1/x; mkfifo pipe")).toEqual({ stays: undefined, said: "" });
      expect(at.has()).toEqual(["/tmp/a", "/tmp/d/b"]);
      at.at.keeper.edit({ "/tmp/a": "new", "/tmp/e/c": "c", "/tmp/d/b": null });
      await at.run("1.2", "cat a e/c > both; ls d bunx-1 >> both");
      expect(at.record.text("/tmp/both")).toBe("newcbunx-1:\nx\n\nd:\n");
    });

    test("what is too much of it stays, each thing whole, and the agent hears of it", async () => {
      const at = await temporary();
      at.join();
      expect(await at.run("1.1", `${file("small", 100)}; mkdir clone; ${file("clone/a", 600)}; ${file("clone/b", 500)}; mkdir many; touch many/1 many/2 many/3 many/4 many/5 many/6; echo in > ${at.work}/in`)).toEqual({ stays: ["/tmp/clone", "/tmp/many"], said: "fleetd: /tmp stays: /tmp/clone, /tmp/many\n" });
      expect([at.has(), at.record.text("/work/in"), at.record.owner()]).toEqual([["/tmp/small"], "in\n", "box"]);
      // It is said when it changes, and stays while it is there.
      expect(await at.run("1.2", "echo more > ../work/more")).toEqual({ stays: ["/tmp/clone", "/tmp/many"], said: "" });
      // What the keeper puts in it is there, and it stays all the same.
      at.at.keeper.edit({ "/tmp/clone/c": "c" });
      expect(await at.run("1.3", "rm -r many; cat clone/c")).toEqual({ stays: ["/tmp/clone"], said: "" });
      expect(at.record.output("1.3")[0]).toBe("c");
      // A place opened again knows of it.
      await at.place.close();
      await at.open(at.options);
      at.join();
      expect((await at.run("1.4", "echo x > x")).stays).toEqual(["/tmp/clone"]);
      // Once it is small enough it goes along.
      expect(await at.run("1.5", "rm clone/a; echo d > clone/d")).toEqual({ stays: undefined, said: "" });
      expect(at.has()).toEqual(["/tmp/clone/b", "/tmp/clone/c", "/tmp/clone/d", "/tmp/small", "/tmp/x"]);
      // One that was there and grows too large isn't left there as it was.
      expect(await at.run("1.6", file("clone/d", 900))).toEqual({ stays: ["/tmp/clone"], said: "fleetd: /tmp stays: /tmp/clone\n" });
      expect(at.has()).toEqual(["/tmp/small", "/tmp/x"]);
    });

    test("a keeper that knows nothing of it hears nothing, and the next one that does gets all", async () => {
      const at = await temporary();
      at.join([]);
      expect(await at.run("1.1", `echo a > a; ${file("large", 2_000)}; echo in > ${at.work}/in`)).toEqual({ stays: undefined, said: "" });
      expect([...at.record.files.keys()]).toEqual(["/work/in"]);
      at.join();
      expect((await at.run("1.2", "echo b > b")).stays).toEqual(["/tmp/large"]);
      expect(at.has()).toEqual(["/tmp/a", "/tmp/b"]);
    });
  });

  describe("a bot's home", () => {
    const HOME = "/home/fleetd";
    /** A place with one, in which the bot's own folder lies as it does on a computer. `before`: what a new disk comes with. */
    async function homely(before = "true", most: { bytes: number; things: number } | null = { bytes: 100_000, things: 20 }, more: Partial<Options> = {}, bot = "src/bot") {
      const at = await setup();
      await at.place.close();
      const home = join(at.dir, "home");
      const work = join(home, bot);
      mkdirSync(work, { recursive: true });
      expect(Bun.spawnSync(["/bin/sh", "-c", before], { cwd: home }).exitCode).toBe(0);
      const options = { state: join(at.dir, "other"), files: [{ path: `${HOME}/${bot}`, dir: work }, { path: HOME, dir: home }], ...(most ? { part: most } : {}), stays: "stays", ...more };
      await at.open(options);
      const copy = new Copy(HOME);
      const join_ = (also: string[] = [HOME]) => {
        at.keeper = new FakeKeeper(at.record, { also });
        const [a, b] = link();
        at.place.join(b);
        at.keeper.join(copy.beside(a, at.record));
      };
      const run = async (op: string, script: string) => {
        at.begin(op, `cd ${home}\n${script}`);
        // CI traces what a test reads, which makes a script that writes ten thousand files twice as slow.
        await at.end(op, 30_000);
        return { stays: at.op(op).end!.stays, said: at.record.output(op)[1] };
      };
      const has = () => [...at.record.files.keys()].map((path) => path.slice(HOME.length + 1)).sort();
      return { ...at, home, work, copy, options, join: join_, run, has, at };
    }
    const file = (name: string, bytes: number) => `mkdir -p $(dirname ${name}); head -c ${bytes} /dev/zero > ${name}`;

    test("another repository of the bot's has room of its own beside all else", async () => {
      const at = await homely("true", null);
      at.join();
      const many = (folder: string) => `mkdir -p ${folder}; (cd ${folder}; seq 10001 | xargs touch)`;
      expect(await at.run("1.1", `${many("src/other")}; ${many("data")}; echo key > .key`)).toEqual({ stays: [`${HOME}/data`], said: `fleetd: ${HOME} stays: ${HOME}/data\n` });
      const has = at.has();
      expect([has.filter((path) => path.startsWith("src/other/")).length, has.includes(".key"), has.some((path) => path.startsWith("data/"))]).toEqual([10_001, true, false]);
    }, 60_000);

    test("another repository with a file over the limit of one file stays and is named, also when the file grew late", async () => {
      const at = await homely("true", null);
      await at.place.close();
      await at.open({ ...at.options, fileMost: 1 << 20 });
      at.join();
      const big = `${HOME}/src/big`, late = `${HOME}/src/late`;
      const made = "mkdir src/big src/late; truncate -s 2M src/big/disk; echo b > src/big/note; echo l > src/late/note";
      const grows = "(sleep 0.6; truncate -s 2M src/late/disk) </dev/null >/dev/null 2>&1 &";
      expect(await at.run("1.1", `${made}; ${grows}`)).toEqual({ stays: [big], said: `fleetd: ${HOME} stays: ${big}\n` });
      expect(at.has()).toEqual(["src/late/note"]);
      await waitFor(() => at.at.op("1.1").home, 5_000, "the command's last file");
      const gate = at.at.keeper.gate(false, true);
      await waitFor(() => at.at.keeper.gated.has(gate), 5_000, "the gate");
      expect([at.at.keeper.gatedStays, at.has()]).toEqual([[big, late], []]);
      // Once they are small, both go whole.
      expect(await at.run("1.2", "truncate -s 1 src/big/disk src/late/disk")).toEqual({ stays: undefined, said: "" });
      expect(at.has()).toEqual(["src/big/disk", "src/big/note", "src/late/disk", "src/late/note"]);
    });

    /** A bot's own folder as it mostly lies, with its home and the temporary folder, and no file over 64 KiB taken. */
    async function limited(most: { bytes: number; things: number } | null) {
      const at = await homely("true", most, { fileMost: 64 << 10 }, "bots/mybot");
      await at.place.close();
      const tmp = join(at.dir, "tmp");
      mkdirSync(tmp);
      await at.open({ ...at.options, files: [at.options.files[0]!, { path: "/tmp", dir: tmp }, at.options.files[1]!] });
      at.at.keeper = new FakeKeeper(at.record, { also: [HOME, "/tmp"] });
      const [a, b] = link();
      at.at.place.join(b);
      at.at.keeper.join(a);
      const gate = async () => {
        const { keeper } = at.at;
        // One asked before the link is ready goes nowhere.
        const from = keeper.gate();
        await waitFor(() => [...keeper.gated].some((n) => n >= from) || !keeper.gate(), 10_000, "the gate", 5);
        return keeper.gatedStays!;
      };
      return { ...at, tmp, gate };
    }

    test("a repository that stays for a file over the limit stays after a command that changed something else", async () => {
      const at = await limited(null);
      const repo = `${HOME}/src/repo`;
      expect((await at.run("1.1", "mkdir -p src/repo; truncate -s 1M src/repo/disk; echo r > src/repo/note")).stays).toEqual([repo]);
      expect(await at.run("1.2", `echo x > ${at.tmp}/x`)).toEqual({ stays: [repo], said: "" });
      expect([await at.gate(), at.has().filter((path) => path.startsWith("src/"))]).toEqual([[repo], []]);
    });

    test("whatever changes, each file is either in the record or named as one that stays", async () => {
      const at = await limited({ bytes: 200_000, things: 25 });
      const roots: [there: string, here: string][] = [[`${HOME}/bots/mybot`, at.work], ["/tmp", at.tmp], [HOME, at.home]];
      const folders = [at.work, join(at.work, "d"), at.tmp, join(at.tmp, "a"), join(at.tmp, "b/c"), ...["src/one", "src/two", "src/two/d", ".config/one", ".config/two", ".local/share/one", ".local/share/two", "data"].map((name) => join(at.home, name))];
      // Always the same steps.
      let seed = 1;
      const pick = (n: number) => (seed = (seed * 48_271) % 2_147_483_647) % n;
      const sizes = [0, 5, 3_000, 30_000, 64 << 10, (64 << 10) + 1, 90_000, 1 << 20];
      const any = () => join(folders[pick(folders.length)]!, `f${pick(4)}`);
      const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)]));
      const all = () => [...files(at.home), ...files(at.tmp)].sort();
      const there = (path: string) => roots.flatMap(([to, from]) => (path.startsWith(`${from}/`) ? [to + path.slice(from.length)] : []))[0]!;
      const done: string[] = [];
      for (let step = 0; step < 400; step++) {
        for (let n = pick(3); n >= 0; n--) {
          const path = any(), size = sizes[pick(sizes.length)]!, what = pick(10);
          const some = all();
          const one = some.length ? some[pick(some.length)]! : undefined;
          mkdirSync(dirname(path), { recursive: true });
          if (what < 4 || !one) writeFileSync(path, String(pick(10)).repeat(size));
          else if (what < 6) truncateSync(one, size);
          else if (what < 8) rmSync(one);
          else if (what < 9) renameSync(one, path);
          else {
            const folder = folders[pick(folders.length)]!;
            if (folder !== at.work && folder !== at.tmp) rmSync(folder, { recursive: true, force: true });
          }
          done.push(`${step}: ${what} ${path.slice(at.dir.length)} ${one?.slice(at.dir.length)} ${size}`);
        }
        const stays = await at.gate();
        const lost = all().filter((path) => {
          const name = there(path);
          if (stays.some((one) => name === one || name.startsWith(`${one}/`))) return false;
          const has = at.record.files.get(name);
          return !has || !readFileSync(path).equals(has);
        });
        expect({ lost: lost.map((path) => `${there(path)} ${statSync(path).size}`), after: lost.length ? done.slice(-12) : [], stays: lost.length ? stays : [] }).toEqual({ lost: [], after: [], stays: [] });
      }
    }, 60_000);

    test("goes both ways with its rights and links, beside the bot's folder and not through it", async () => {
      const at = await homely();
      at.join();
      expect(await at.run("1.1", `umask 077; mkdir .ssh; echo key > .ssh/id; umask 022; ln -s /etc/hostname .host; echo env > src/bot/.env; mkdir src/other; echo o > src/other/o; mkdir -p .config/gh; echo c > .config/gh/config.yml`)).toEqual({ stays: undefined, said: "" });
      expect(at.has()).toEqual([".config/gh/config.yml", ".ssh/id", "src/bot/.env", "src/other/o"]);
      expect(at.copy.tree().map(([path, kind, mode]) => `${path} ${kind} ${mode.toString(8)}`)).toEqual([".config dir 755", ".config/gh dir 755", ".config/gh/config.yml file 644", ".host link 0", ".ssh dir 700", ".ssh/id file 600", "src dir 755", "src/bot dir 755", "src/bot/.env file 644", "src/other dir 755", "src/other/o file 644"]);
      at.at.keeper.edit({ [`${HOME}/.ssh/id`]: "new", [`${HOME}/.aws/credentials`]: "aws", [`${HOME}/src/bot/.env`]: null });
      await at.run("1.2", "cat .ssh/id .aws/credentials > both; ls -A src/bot >> both");
      expect(at.record.text(`${HOME}/both`)).toBe("newaws");
    });

    test("nothing of it goes that fleetd or a coding program keeps there, nor a cache", async () => {
      const at = await homely();
      at.join();
      const left = [".fleetd/s/x", "src/.fleetd-copy/x", ".claude/projects/p.jsonl", ".claude.json", ".codex/auth.json", ".gemini/oauth.json", ".grok/auth.json", ".config/opencode/x", ".local/share/opencode/auth.json", ".git-credentials", ".gitconfig.lock", ".config/gh/hosts.yml", ".cache/x", ".npm/x", ".cargo/registry/x", "go/pkg/x", ".config/google-chrome/Default/Cookies", ".Xauthority"];
      const goes = [".gitconfig", ".npmrc", ".cargo/credentials.toml", ".config/gcloud/token", ".local/bin/mine", ".claims"];
      expect(await at.run("1.1", [...left, ...goes].map((path) => `mkdir -p $(dirname ${path}); echo x > ${path}`).join("\n"))).toEqual({ stays: undefined, said: "" });
      expect(at.has()).toEqual(goes.toSorted());
    });

    test("small things go first, so a large one can't push a sign-in out; what is too much stays, by name", async () => {
      const at = await homely("true", { bytes: 3 << 20, things: 200 });
      at.join();
      expect(await at.run("1.1", file(".local/share/big/a", 2 << 20))).toEqual({ stays: undefined, said: "" });
      expect(await at.run("1.2", `${file("clone/a", 2 << 20)}; ${file(".local/share/big/b", 900_000)}; echo k > .netrc; echo t > .local/bin`)).toEqual({ stays: [`${HOME}/clone`], said: `fleetd: ${HOME} stays: ${HOME}/clone\n` });
      expect(at.has()).toEqual([".local/bin", ".local/share/big/a", ".local/share/big/b", ".netrc"]);
      // Many files count as much as large ones, and what is there already gives way to a sign-in too.
      expect(await at.run("1.3", `mkdir many; cd many; touch $(seq 250); cd ..; ${file(".aws/credentials", 100)}`)).toEqual({ stays: [`${HOME}/clone`, `${HOME}/many`], said: `fleetd: ${HOME} stays: ${HOME}/many\n` });
      expect(at.has()).toEqual([".aws/credentials", ".local/bin", ".local/share/big/a", ".local/share/big/b", ".netrc"]);
      // A place opened again knows of it.
      await at.place.close();
      await at.open(at.options);
      at.join();
      expect(await at.run("1.4", "rm -r many clone; echo x > x")).toEqual({ stays: undefined, said: "" });
    });

    test("what a new disk came with is no news, and isn't taken away; a thing of it that changed goes whole", async () => {
      const at = await homely("echo rc > .bashrc; mkdir -p .config/tool .nvm; echo 1 > .config/tool/a; echo 2 > .config/tool/b; echo n > .nvm/n");
      at.join();
      await at.run("1.1", "true");
      expect(at.has()).toEqual([]);
      expect(readFileSync(join(at.home, ".bashrc"), "utf8")).toBe("rc\n");
      await at.run("1.2", "echo 3 > .config/tool/b; rm .bashrc");
      expect(at.has()).toEqual([".config/tool/a", ".config/tool/b"]);
      at.at.keeper.edit({ [`${HOME}/.nvm/n`]: "theirs" });
      await at.run("1.3", "cat .nvm/n > got");
      expect(at.record.text(`${HOME}/got`)).toBe("theirs");
    });

    test("a keeper that doesn't name it hears nothing of it, and the next one that does gets all but what came", async () => {
      const at = await homely("echo rc > .bashrc");
      at.join(["/tmp"]);
      expect(await at.run("1.1", "echo k > .netrc; echo in > src/bot/in")).toEqual({ stays: undefined, said: "" });
      expect(at.has()).toEqual(["src/bot/in"]);
      at.join();
      await at.run("1.2", "true");
      expect(at.has()).toEqual([".netrc", "src/bot/in"]);
    });

    test("the way to the bot's folder can't be taken away by a lot", async () => {
      const at = await homely();
      at.join();
      let closed = false;
      const [a, b] = link();
      at.place.join(b);
      a.listen({ bytes: () => {}, closed: () => void (closed = true) });
      a.send(encode({ t: "hello", protocol: PROTOCOL, holder: 99, disk: "d1", us: 0, own: 0, also: [HOME] }));
      a.send(encode({ t: "lot", no: 1, after: 0, seen: 0, piece: 0, last: true, entries: [{ path: `${HOME}/src`, kind: "gone", size: 0 }] }));
      await waitFor(() => closed, 5_000, "the link to end");
      expect(existsSync(at.work)).toBe(true);
    });
  });
});
