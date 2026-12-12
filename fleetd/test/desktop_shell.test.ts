// The desktop shell's fingerprint (.github/release/desktop-shell.mts): which desktop builds need a native package,
// which only a page, and which change nothing the app ships, by exact hashes of what a build made and what the package
// holds. Shadow only: the workflows record it (desktop-shell.sh) and every build still packages natively.
import { afterAll, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  asarFiles,
  classify,
  digestOf,
  fingerprint,
  inputsOf,
  jobText,
  packagedDiff,
  parseFingerprint,
  replay,
  servedOf,
  compareVersions,
  edgeOf,
  unchecked,
  type Edge,
  type Fingerprint,
  type Served,
} from "../../.github/release/desktop-shell.mts";
import { signManifest, type Payload } from "../../app/desktop/src/main/renderer-bundle.ts";
import { refusal } from "../../app/desktop/src/main/renderer-store.ts";
import { compareVersions as appCompare } from "../../app/desktop/src/shared/pairing.ts";

const ROOT = join(import.meta.dir, "../..");
const TMP = mkdtempSync(join(process.env["TMPDIR"] ?? "/tmp", "fleetd-desktop-shell-"));
afterAll(() => rmSync(TMP, { recursive: true, force: true }));

const WORKFLOW = `name: Build release
jobs:
  cli:
    runs-on: ubuntu-latest
    steps:
      - run: bun build
  desktop-macos:
    runs-on: macos-latest
    steps:
      - run: electron-builder --mac
  desktop-linux:
    runs-on: ubuntu-latest
    steps:
      - run: electron-builder --linux
  publish:
    steps:
      - run: publish.sh
`;

const put = (root: string, path: string, data: string) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), data);
};

let made = 0;
/** A repository with a built desktop app (app/desktop with its out/), as a build job's checkout after `pnpm build`. */
const repo = (): { root: string; app: string } => {
  const root = join(TMP, `repo-${String(made++)}`);
  const files: Record<string, string> = {
    ".github/workflows/build-release.yml": WORKFLOW,
    ".github/release/macos-sign.sh": "#!/bin/sh\ncodesign\n",
    ".github/release/codesign/codesign": "#!/bin/sh\n",
    "app/desktop/package.json": '{"name":"fleetd-desktop","devDependencies":{"electron":"44.11.6"}}',
    "app/desktop/pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
    "app/desktop/pnpm-workspace.yaml": "packages: [.]\n",
    "app/desktop/electron-builder.yml": "appId: sh.fleetd.app\n",
    "app/desktop/build/icon.png": "png",
    "app/desktop/build/entitlements.mac.plist": "<plist/>",
    "app/desktop/THIRD_PARTY_NOTICES.md": "notices",
    "app/desktop/src/renderer/ui/fonts/OFL-Geist.txt": "ofl",
    "app/desktop/scripts/electronLicences.ts": "export default () => {};",
    "app/desktop/out/main/index.js": "main();",
    "app/desktop/out/main/licenses.md": "main licences",
    "app/desktop/out/main/chunks/hub.js": "hub();",
    "app/desktop/out/preload/index.cjs": "bridge();",
    "app/desktop/out/renderer/index.html": "<html>",
    "app/desktop/out/renderer/assets/index-a1.js": "page();",
    "app/desktop/out/renderer/licenses.md": "page licences",
  };
  for (const [path, data] of Object.entries(files)) put(root, path, data);
  return { root, app: join(root, "app/desktop") };
};

const SHA = "a".repeat(40);
/** The native package's version, which edge's feeds offer while it is the one out. */
const NATIVE = "0.9.382+20261212.cd88661";
const print = (r: { app: string }): Fingerprint => fingerprint(r.app, SHA, NATIVE);
/** Edge offering the native package on every feed, serving `served`, with nothing pulled. */
const edgeWith = (served: Served | null, offered: Array<string> = [NATIVE, NATIVE], pulls: Array<string> = []): Edge => ({
  served,
  offered,
  pulled: (v) => pulls.includes(v),
});

/** The decision for a build of the base repository with `change` applied, against the base build. */
const after = (change: (r: { root: string; app: string }) => void) => {
  const base = repo();
  const next = repo();
  change(next);
  return classify(print(base), print(next));
};

test("a page-only change is a page, the same build unchanged, an unknown baseline native", () => {
  const r = repo();
  const f = print(r);
  expect(classify(f, f)).toEqual({ decision: "unchanged", reasons: ["same shell, same page as the native package's page"] });
  expect(classify(null, f).decision).toBe("native");
  const page = after((n) => put(n.app, "out/renderer/assets/index-a1.js", "page(2);"));
  expect(page.decision).toBe("page");
  // A page file added or removed is a page change too.
  expect(after((n) => put(n.app, "out/renderer/assets/extra.css", "a{}")).decision).toBe("page");
  expect(after((n) => rmSync(join(n.app, "out/renderer/assets/index-a1.js"))).decision).toBe("page");
});

test("anything the native package holds is native, each difference named", () => {
  const cases: Array<[string, (r: { root: string; app: string }) => void, string]> = [
    ["main's code", (n) => put(n.app, "out/main/chunks/hub.js", "hub(2);"), "changed main/preload code (contract)"],
    ["a new main chunk", (n) => put(n.app, "out/main/chunks/new.mjs", "x"), "changed main/preload code (contract)"],
    ["the preload", (n) => put(n.app, "out/preload/index.cjs", "bridge(2);"), "changed main/preload code (contract)"],
    ["a non-code file beside main", (n) => put(n.app, "out/main/data.json", "{}"), "added out/main/data.json (packaged output)"],
    ["main's notices", (n) => put(n.app, "out/main/licenses.md", "more"), "changed out/main/licenses.md (packaged output)"],
    ["the page's notices (Resources/licenses)", (n) => put(n.app, "out/renderer/licenses.md", "more"), "changed out/renderer/licenses.md (packaged output)"],
    ["package.json (Electron)", (n) => put(n.app, "package.json", '{"devDependencies":{"electron":"45.0.0"}}'), "changed app/desktop/package.json (input)"],
    ["the lockfile", (n) => put(n.app, "pnpm-lock.yaml", "lockfileVersion: '9.1'\n"), "changed app/desktop/pnpm-lock.yaml (input)"],
    ["an .npmrc appearing", (n) => put(n.app, ".npmrc", "x=1"), "added app/desktop/.npmrc (input)"],
    ["the fuses and builder config", (n) => put(n.app, "electron-builder.yml", "appId: x\n"), "changed app/desktop/electron-builder.yml (input)"],
    ["an icon", (n) => put(n.app, "build/icon.png", "png2"), "changed app/desktop/build/icon.png (input)"],
    ["a new build resource", (n) => put(n.app, "build/new.plist", "p"), "added app/desktop/build/new.plist (input)"],
    ["the notices copied in", (n) => put(n.app, "THIRD_PARTY_NOTICES.md", "n2"), "changed app/desktop/THIRD_PARTY_NOTICES.md (input)"],
    ["the afterExtract hook", (n) => put(n.app, "scripts/electronLicences.ts", "x"), "changed app/desktop/scripts/electronLicences.ts (input)"],
    ["Mac signing", (n) => put(n.root, ".github/release/macos-sign.sh", "#!/bin/sh\n"), "changed .github/release/macos-sign.sh (input)"],
    [
      "the Linux packaging job",
      (n) => put(n.root, ".github/workflows/build-release.yml", WORKFLOW.replace("electron-builder --linux", "electron-builder --linux deb")),
      "changed .github/workflows/build-release.yml#desktop-linux (input)",
    ],
  ];
  for (const [what, change, reason] of cases) {
    const got = after(change);
    expect([what, got.decision]).toEqual([what, "native"]);
    expect([what, got.reasons.includes(reason)]).toEqual([what, true]);
  }
  // Another job of build-release.yml (the CLI's) isn't the app's packaging.
  expect(after((n) => put(n.root, ".github/workflows/build-release.yml", WORKFLOW.replace("bun build", "bun build --minify"))).decision).toBe("unchanged");
  // Nor are the app's sources, tests or fixtures, other than through what they build.
  expect(after((n) => put(n.app, "src/main/index.test.ts", "test"))).toEqual(after(() => {}));
});

test("unchanged means the page apps on this shell hold: the served one when they take it, else the package's own", () => {
  const base = print(repo());
  const n = repo();
  put(n.app, "out/renderer/assets/index-a1.js", "page(2);");
  const next = print(n);
  const newer = "0.9.383+20261212.bc1f6f7";
  const served = (contract: string, page: string, version = newer): Served => ({ version, contract, page });
  // Served already: nothing to publish.
  expect(classify(base, next, edgeWith(served(next.contract, next.page))).decision).toBe("unchanged");
  // A page back to the package's own bytes while a newer one is served goes out again: apps hold the newer one.
  expect(classify(base, base, edgeWith(served(base.contract, next.page))).decision).toBe("page");
  // A page served for another shell says nothing about this one's.
  expect(classify(base, next, edgeWith(served("f".repeat(64), next.page))).decision).toBe("page");
  expect(classify(base, base, edgeWith(served("f".repeat(64), next.page))).decision).toBe("unchanged");
  // A served page the app refuses as not newer than itself (the native package won the race and its page was never
  // published: renderer-plan.sh) isn't what apps hold: the package's own is.
  for (const stale of ["0.9.381+20261211.0123456", NATIVE, "0.9.382+20261213.fedcba9"]) {
    const refused = refusal({ version: stale, contract: base.contract, file: "f", sha256: "0".repeat(64), size: 1, files: {} }, { version: NATIVE, contract: base.contract }, { bad: [] }, false);
    expect([stale, refused]).toEqual([stale, "not newer than this app"]);
    expect(classify(base, next, edgeWith(served(base.contract, next.page, stale)))).toEqual({ decision: "page", reasons: ["same shell, page differs from the native package's page"] });
    expect(classify(base, base, edgeWith(served(base.contract, next.page, stale))).decision).toBe("unchanged");
  }
  // Nor is one the rollout pulled: apps go back to the package's own.
  expect(classify(base, next, edgeWith(served(next.contract, next.page), [NATIVE], [newer])).decision).toBe("page");
  expect(classify(base, base, edgeWith(served(base.contract, next.page), [NATIVE], [newer])).decision).toBe("unchanged");
});

test("a fingerprint counts only while the feeds offer its package: after a halt or a pull, every build is native", () => {
  const base = print(repo());
  const n = repo();
  put(n.app, "out/renderer/assets/index-a1.js", "page(2);");
  const next = print(n);
  expect(classify(base, next, edgeWith(null)).decision).toBe("page");
  // app-pull of this package: the feeds offer the one before, whose shell this fingerprint isn't.
  const back = classify(base, next, edgeWith(null, ["0.9.381+20261211.0123456", "0.9.381+20261211.0123456"]));
  expect(back).toEqual({ decision: "native", reasons: [`the desktop feeds offer 0.9.381+20261211.0123456, not the checked shell's ${NATIVE}`] });
  expect(classify(base, base, edgeWith(null, [NATIVE, "0.9.381+20261211.0123456"])).decision).toBe("native");
  expect(classify(base, base, edgeWith(null, [])).decision).toBe("native");
});

test("versions order as the app orders them", () => {
  const versions = ["0.9.381", "0.9.382", "0.9.382+20261212.cd88661", "0.9.382+20261213.fedcba9", "0.10.0", "0.9.382-edge.2", "0.9.382-edge.10", "0.9.382-nightly.3", "v1.0.0", "x", ""];
  for (const a of versions) for (const b of versions) expect([a, b, compareVersions(a, b)]).toEqual([a, b, appCompare(a, b)]);
});

test("the served page is read from renderer.json's payload by its files, never by its name or number", () => {
  const r = repo();
  const f = print(r);
  const renderer = join(r.app, "out/renderer");
  const files = Object.fromEntries(
    ["assets/index-a1.js", "index.html", "licenses.md"].map((p) => [p, new Bun.CryptoHasher("sha256").update(readFileSync(join(renderer, p))).digest("hex")]),
  );
  const { privateKey } = require("node:crypto").generateKeyPairSync("ed25519") as { privateKey: { export: (o: object) => string } };
  const payload: Payload = { version: "0.9.382+20261212.cd88661", contract: f.contract, file: "renderer-0.9.382-0123456789abcdef.bin", sha256: "b".repeat(64), size: 1, files };
  const manifest = signManifest(payload, privateKey.export({ type: "pkcs8", format: "pem" }));
  expect(servedOf(JSON.stringify(manifest))).toEqual({ version: payload.version, contract: f.contract, page: f.page });
  // Another archive name or version with the same files is the same page.
  const renamed = signManifest({ ...payload, version: "0.9.400+20261213.abcdef0", file: "renderer-0.9.400-fedcba9876543210.bin" }, privateKey.export({ type: "pkcs8", format: "pem" }));
  expect(servedOf(JSON.stringify(renamed))?.page).toBe(f.page);
  expect(servedOf("not json")).toBeNull();
  expect(servedOf(JSON.stringify({ payload: "{}" }))).toBeNull();
});

test("a fingerprint is read back only whole and self-consistent", () => {
  const f = print(repo());
  expect(parseFingerprint(JSON.stringify(f))).toEqual(f);
  expect(parseFingerprint("")).toBeNull();
  expect(parseFingerprint(JSON.stringify({ ...f, schema: 2 }))).toBeNull();
  expect(parseFingerprint(JSON.stringify({ ...f, contract: "0".repeat(64) }))).toBeNull();
  expect(parseFingerprint(JSON.stringify({ ...f, inputs: { ...f.inputs, "app/desktop/package.json": "0".repeat(64) } }))).toBeNull();
  expect(parseFingerprint(JSON.stringify({ ...f, outputs: {} }))).toBeNull();
  expect(parseFingerprint(JSON.stringify({ ...f, version: "" }))).toBeNull();
  expect(parseFingerprint(unchecked("native-linux: the packaged app differs from its fingerprint"))).toBeNull();
});

test("the inputs digest is the same before and after the build, so both builds inline the same", () => {
  const r = repo();
  const after = digestOf(inputsOf(r.app));
  rmSync(join(r.app, "out"), { recursive: true });
  expect(digestOf(inputsOf(r.app))).toBe(after);
  expect(after).toBe(print({ app: (() => { const s = repo(); return s.app; })() }).inputsDigest);
  expect(after).toMatch(/^[0-9a-f]{64}$/u);
});

test("a job's text runs to the next job, and a missing job reads as missing", () => {
  expect(jobText(WORKFLOW, "desktop-linux")).toBe("  desktop-linux:\n    runs-on: ubuntu-latest\n    steps:\n      - run: electron-builder --linux");
  expect(jobText(WORKFLOW, "nope")).toBeNull();
  const real = readFileSync(join(ROOT, ".github/workflows/build-release.yml"), "utf8");
  for (const job of ["desktop-macos", "desktop-linux"]) {
    const text = jobText(real, job) ?? "";
    expect(text).toContain("electron-builder");
    expect(text).not.toMatch(/\n {2}[\w-]+:\s*\n/u);
  }
});

/** An asar as Electron's packs it: the header's size pickle, the header pickle (its payload, the JSON's length, the
 * JSON, padded to 4), then the files. */
const asar = (files: Record<string, string>, unpacked: Array<string> = []): Buffer => {
  const header: { files: Record<string, unknown> } = { files: {} };
  const bodies: Array<Buffer> = [];
  let offset = 0;
  for (const [path, data] of Object.entries(files)) {
    const parts = path.split("/");
    let node = header;
    for (const part of parts.slice(0, -1)) node = ((node.files[part] as typeof header | undefined) ??= { files: {} }) as typeof header;
    const body = Buffer.from(data);
    if (unpacked.includes(path)) node.files[parts.at(-1) ?? ""] = { size: body.length, unpacked: true };
    else {
      node.files[parts.at(-1) ?? ""] = { size: body.length, offset: String(offset) };
      bodies.push(body);
      offset += body.length;
    }
  }
  const json = Buffer.from(JSON.stringify(header));
  const padded = Math.ceil(json.length / 4) * 4;
  const pickle = Buffer.alloc(8 + padded);
  pickle.writeUInt32LE(4 + padded, 0);
  pickle.writeUInt32LE(json.length, 4);
  json.copy(pickle, 8);
  const size = Buffer.alloc(8);
  size.writeUInt32LE(4, 0);
  size.writeUInt32LE(pickle.length, 4);
  return Buffer.concat([size, pickle, ...bodies]);
};

/** The package electron-builder makes of a built app: out/main and out/preload in the asar but main's notices, which
 * go to Resources/licenses with the page's. */
const pack = (r: { root: string; app: string }, edit: (files: Record<string, string>, resources: Record<string, string>) => void = () => {}) => {
  const read = (p: string) => readFileSync(join(r.app, p), "utf8");
  const files: Record<string, string> = {
    "package.json": read("package.json"),
    "out/main/index.js": read("out/main/index.js"),
    "out/main/chunks/hub.js": read("out/main/chunks/hub.js"),
    "out/preload/index.cjs": read("out/preload/index.cjs"),
    "node_modules/keyring/keyring.node": "native",
  };
  const resources: Record<string, string> = { "licenses/app-main.md": read("out/main/licenses.md"), "licenses/app-window.md": read("out/renderer/licenses.md") };
  edit(files, resources);
  const dir = join(r.root, `pack-${String(made++)}`);
  for (const [path, data] of Object.entries(resources)) put(dir, path, data);
  writeFileSync(join(dir, "app.asar"), asar(files, ["node_modules/keyring/keyring.node"]));
  return { asar: join(dir, "app.asar"), resources: dir };
};

test("the packaged app is checked against its fingerprint: its asar's code and files, and its notices", () => {
  const r = repo();
  const f = print(r);
  const ok = pack(r);
  expect(packagedDiff(f, ok.asar, ok.resources)).toEqual([]);
  expect([...asarFiles(readFileSync(ok.asar), "out/preload").keys()]).toEqual(["index.cjs"]);
  const bad = (edit: Parameters<typeof pack>[1]) => {
    const p = pack(r, edit);
    return packagedDiff(f, p.asar, p.resources);
  };
  expect(bad((files) => (files["out/main/index.js"] = "other();"))).toEqual(["main/preload code (contract)"]);
  expect(bad((files) => delete files["out/preload/index.cjs"])).toEqual(["main/preload code (contract)"]);
  expect(bad((files) => (files["out/main/extra.json"] = "{}"))).toEqual(["added out/main/extra.json"]);
  expect(bad((_, res) => (res["licenses/app-window.md"] = "stale"))).toEqual(["changed out/renderer/licenses.md"]);
  expect(bad((_, res) => delete res["licenses/app-main.md"])).toEqual(["removed out/main/licenses.md"]);
});

interface Ledger {
  seed: { release: string; shell: string; page: string | null };
  steps: Array<{ release: string; commit: string; shell: string; page: string; ledger: "native" | "page" | "unchanged" }>;
}

test("replayed over 0.9.289-0.9.382, 46 desktop packages need 9 native, 26 page-only, 11 nothing", () => {
  const ledger = JSON.parse(readFileSync(join(import.meta.dir, "fixtures/desktop-shell/ledger-0.9.289-382.json"), "utf8")) as Ledger;
  expect(ledger.steps).toHaveLength(46);
  const got = replay(ledger.seed, ledger.steps);
  expect([got.native.length, got.page.length, got.unchanged.length]).toEqual([9, 26, 11]);
  expect(got.native).toEqual(["0.9.289", "0.9.290", "0.9.294", "0.9.326", "0.9.327", "0.9.348", "0.9.354", "0.9.357", "0.9.363"]);
  // Each as the backtest's measured ("likely") column has it.
  for (const step of ledger.steps) {
    const mine = got.native.includes(step.release) ? "native" : got.page.includes(step.release) ? "page" : "unchanged";
    expect([step.release, mine]).toEqual([step.release, step.ledger]);
  }
  // 80.4% fewer native packages, with no batching: 4 to 5 times fewer.
  expect(Math.round((1 - got.native.length / ledger.steps.length) * 1000) / 10).toBe(80.4);
  // The shell is compared with the last native one, not the last build: .327 changed the shell and kept the page, and
  // .299's shared change kept .294's exact contract.
  expect(got.native).toContain("0.9.327");
  expect(got.page).toContain("0.9.299");
});

test("replay keeps native for a shell that comes back: no build is skipped by a name or an older match", () => {
  const steps = [
    { release: "1", shell: "A", page: "p1" },
    { release: "2", shell: "B", page: "p1" },
    { release: "3", shell: "A", page: "p1" },
    { release: "4", shell: "A", page: "p1" },
    { release: "5", shell: "A", page: "p2" },
  ];
  expect(replay({ shell: "A", page: "p0" }, steps)).toEqual({ native: ["2", "3"], page: ["1", "5"], unchanged: ["4"] });
  expect(replay(null, steps.slice(0, 1)).native).toEqual(["1"]);
});

/**
 * The release tool's CLI as a workflow runs it: `node`, as the workflows do, or `bun`, the same file under Bun,
 * which starts several times sooner. A few Node runs prove the commands run under Node; the rest run under Bun so
 * these tests stay well inside the test runner's time limit.
 */
const TOOL = ".github/release/desktop-shell.mts";
const cli = (runtime: "node" | "bun", args: Array<string>) => {
  const ran = Bun.spawnSync([runtime === "node" ? "node" : process.execPath, TOOL, ...args], { cwd: ROOT, env: { PATH: process.env["PATH"] ?? "" } });
  return { status: ran.exitCode, out: ran.stdout.toString().trim(), err: ran.stderr.toString() };
};

/** Two shells' fingerprints (`a` the base, `b` a changed main), written as the CLI writes them. */
const shells = (() => {
  const base = repo();
  const next = repo();
  put(next.app, "out/main/index.js", "main(2);");
  const write = (r: { app: string }, name: string) => {
    writeFileSync(join(TMP, name), JSON.stringify(print(r)));
    return join(TMP, name);
  };
  return { base, next, a: write(base, "a.json"), b: write(next, "b.json") };
})();
let edges = 0;
/** An edge directory holding `files` (name: text); `shell` its last native fingerprint, copied from that path. */
const edgeDir = (shell: string | null, files: Record<string, string> = {}) => {
  const dir = join(TMP, `edge-${String(edges++)}`);
  mkdirSync(dir, { recursive: true });
  const feeds = { "latest-mac.yml": `version: ${NATIVE}\n`, "latest-linux.yml": `version: ${NATIVE}\n` };
  for (const [name, text] of Object.entries({ ...feeds, ...files })) writeFileSync(join(dir, name), text);
  if (shell !== null) cpSync(shell, join(dir, "fleetd-desktop-shell.json"));
  return dir;
};
/**
 * desktop-shell.sh with edge read from `edge`, or (EDGE_DIR "") through a curl that answers `curl`'s code; its tool
 * under Node, or (`bun`) under Bun through a `node` on PATH.
 */
const sh = (args: Array<string>, edge: string, curl = "404", runtime: "node" | "bun" = "bun") => {
  const bin = join(TMP, `bin-${runtime}`);
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "curl"), `#!/bin/sh\n[ "${curl}" = timeout ] && exit 28\nprintf '%s' "${curl}"\n`, { mode: 0o755 });
  if (runtime === "bun") writeFileSync(join(bin, "node"), `#!/bin/sh\nexec '${process.execPath}' "$@"\n`, { mode: 0o755 });
  const ran = Bun.spawnSync(["bash", ".github/release/desktop-shell.sh", ...args], {
    cwd: ROOT,
    env: { PATH: `${bin}:${process.env["PATH"] ?? ""}`, EDGE_DIR: edge, GITHUB_REPOSITORY: "o/r" },
  });
  return { status: ran.exitCode, out: ran.stdout.toString().trim() };
};

test("the workflows' commands run under Node", () => {
  const { base, next, a, b } = shells;
  const inputs = cli("node", ["inputs", base.app]);
  expect(inputs).toMatchObject({ status: 0, out: print(base).inputsDigest });
  const fp = cli("node", ["fingerprint", next.app, SHA, NATIVE]);
  expect(fp.status).toBe(0);
  expect(JSON.parse(fp.out)).toEqual(JSON.parse(readFileSync(b, "utf8")));
  // The shadow record as the workflows run it: the shell script, its tool under Node.
  expect(sh(["shadow", b, "page-build"], edgeDir(a), "404", "node")).toEqual({
    status: 0,
    out: expect.stringMatching(/^desktop-shell shadow: page-build native shell=[0-9a-f]{16} baseline=[0-9a-f]{16}: changed main\/preload code \(contract\)$/u),
  });
});

test("the CLI classifies against edge as it reads, and fails on edge that doesn't read as what it is", () => {
  const { base, a, b } = shells;
  expect(cli("bun", ["fingerprint", base.app, SHA]).status).toBe(2);
  const decide = (edge: string, shell: string) =>
    JSON.parse(cli("bun", ["classify", edge, shell]).out) as { decision: string; reasons: Array<string>; shell: string; baseline: string | null };
  expect(decide(edgeDir(a), b).decision).toBe("native");
  expect(decide(edgeDir(a), a).decision).toBe("unchanged");
  expect(decide(edgeDir(null), a).reasons).toEqual(["no checked native fingerprint to compare with"]);
  writeFileSync(join(TMP, "garbage.json"), "{");
  expect(decide(edgeDir(join(TMP, "garbage.json")), a).reasons).toEqual(["edge's native fingerprint isn't a checked shell"]);
  writeFileSync(join(TMP, "marker.json"), unchecked("macos-linux: the Mac and Linux packages hold different shells"));
  expect(decide(edgeDir(join(TMP, "marker.json")), a)).toEqual({
    decision: "native",
    reasons: ["edge's native fingerprint isn't a checked shell: macos-linux: the Mac and Linux packages hold different shells"],
    shell: expect.any(String),
    baseline: null,
  });
  // The feeds offer another app (a halt or a pull), or a stage feed lags: native.
  expect(decide(edgeDir(a, { "latest-linux.yml": "version: 0.9.381+20261211.0123456\n" }), a).decision).toBe("native");
  expect(decide(edgeDir(a, { "stage10-mac.yml": "version: 0.9.381+20261211.0123456\n" }), a).decision).toBe("native");
  // Edge that doesn't read as what it is fails, never reads as an empty edge.
  const bads: Array<Record<string, string>> = [{ "renderer.json": "<html>rate limited</html>" }, { "rollout.json": "{" }, { "latest-mac.yml": "" }];
  for (const bad of bads) {
    const ran = cli("bun", ["classify", edgeDir(a, bad), a]);
    expect([bad, ran.status]).toEqual([bad, 2]);
  }
  expect(edgeOf(edgeDir(a)).edge.offered).toEqual([NATIVE, NATIVE]);
  const p = pack(base);
  expect(cli("bun", ["packaged", a, p.asar, p.resources]).status).toBe(0);
  expect(cli("bun", ["packaged", b, p.asar, p.resources]).status).toBe(1);
});

test("the shadow record never fails a job: edge it can't read or classify is unknown (native)", () => {
  const { a } = shells;
  const edge = edgeDir(a);
  expect(sh(["shadow", a, "page-build"], join(TMP, "no-edge")).out).toContain("page-build native shell=");
  writeFileSync(join(TMP, "garbage.json"), "{");
  expect(sh(["shadow", join(TMP, "garbage.json"), "x"], edge)).toEqual({ status: 0, out: expect.stringContaining("x unknown (native)") });
  expect(sh(["shadow", a, "x"], edgeDir(a, { "renderer.json": "{" }))).toEqual({ status: 0, out: "desktop-shell shadow: x unknown (native): couldn't classify: desktop-shell: edge's renderer.json doesn't read as a page" });
  // Edge it can't read is unknown, not empty: a server error or a timeout. Only a 404 says edge has no such file.
  expect(sh(["shadow", a, "x"], "", "503")).toEqual({ status: 0, out: "desktop-shell shadow: x unknown (native): couldn't read edge's fleetd-desktop-shell.json (HTTP 503)" });
  expect(sh(["shadow", a, "x"], "", "timeout")).toEqual({ status: 0, out: "desktop-shell shadow: x unknown (native): couldn't read edge's fleetd-desktop-shell.json (HTTP 000)" });
  expect(sh(["shadow", a, "x"], "", "404").out).toContain("x native shell=");
});

test("a failed packaged or Mac/Linux check never leaves a fingerprint to publish: the marker takes its place", () => {
  const { base, a, b } = shells;
  const edge = edgeDir(a);
  const p = pack(base);
  const checked = (path: string) => parseFingerprint(readFileSync(path, "utf8")) !== null;
  cpSync(b, join(TMP, "b-packaged.json"));
  expect(sh(["packaged", join(TMP, "b-packaged.json"), p.asar, p.resources, "native-linux"], edge)).toEqual({ status: 0, out: expect.stringContaining("native-linux MISMATCH") });
  expect(checked(join(TMP, "b-packaged.json"))).toBe(false);
  cpSync(a, join(TMP, "a-packaged.json"));
  expect(sh(["packaged", join(TMP, "a-packaged.json"), p.asar, p.resources, "native-linux"], edge).out).toContain("native-linux the packaged app holds shell");
  expect(checked(join(TMP, "a-packaged.json"))).toBe(true);
  const same = (linux: string, mac: string | null) => {
    cpSync(linux, join(TMP, "linux.json"));
    const ran = sh(["same", join(TMP, "linux.json"), mac ?? join(TMP, "none.json"), "macos-linux"], edge);
    return { ...ran, checked: checked(join(TMP, "linux.json")) };
  };
  expect(same(a, a)).toEqual({ status: 0, out: expect.stringContaining("macos-linux one shell"), checked: true });
  expect(same(a, b)).toEqual({ status: 0, out: expect.stringContaining("macos-linux MISMATCH"), checked: false });
  expect(same(a, null)).toEqual({ status: 0, out: expect.stringContaining("macos-linux MISMATCH"), checked: false });
  expect(same(a, join(TMP, "b-packaged.json")).checked).toBe(false);
  writeFileSync(join(TMP, "a-other-version.json"), JSON.stringify({ ...JSON.parse(readFileSync(a, "utf8")), version: "0.9.383" }));
  expect(same(a, join(TMP, "a-other-version.json")).checked).toBe(false);
});

const workflow = (name: string) => Bun.YAML.parse(readFileSync(join(ROOT, ".github/workflows", name), "utf8")) as Record<string, any>;
const steps = (w: Record<string, any>, job: string) => w["jobs"][job]["steps"] as Array<{ name?: string; run?: string; if?: string }>;

test("every shipped desktop build inlines the shell's inputs, and only a checked native build records its shell", () => {
  const release = workflow("build-release.yml");
  const renderer = workflow("desktop-renderer.yml");
  const shipped = [
    ...steps(release, "desktop-macos"),
    ...steps(release, "desktop-linux"),
    ...steps(renderer, "build"),
  ].filter((s) => /^\s*pnpm build\s*$/mu.test(s.run ?? ""));
  expect(shipped).toHaveLength(3);
  for (const s of shipped) {
    const run = s.run ?? "";
    const set = run.indexOf('MAIN_VITE_FLEETD_SHELL_INPUTS="$(node ../../.github/release/desktop-shell.mts inputs .)"');
    expect(set).toBeGreaterThanOrEqual(0);
    expect(run.indexOf("export MAIN_VITE_FLEETD_SHELL_INPUTS")).toBeGreaterThan(set);
    expect(run.search(/^\s*pnpm build\s*$/mu)).toBeGreaterThan(set);
  }
  // Only the Linux native build writes the fleetd-* file publish.sh puts on edge; the page's build never does.
  const writes = (job: Array<{ run?: string }>) => job.some((s) => (s.run ?? "").includes("dist/fleetd-desktop-shell.json"));
  expect(writes(steps(release, "desktop-linux"))).toBe(true);
  expect(writes(steps(release, "desktop-macos"))).toBe(false);
  expect(JSON.stringify(renderer)).not.toContain("fleetd-desktop-shell.json\"");
  // The publish job compares the two platforms' shells and drops the Mac's copy before publish.sh runs.
  const publish = steps(release, "publish");
  const same = publish.findIndex((s) => (s.run ?? "").includes("desktop-shell.sh same"));
  expect(same).toBeGreaterThan(-1);
  expect(publish[same]?.run).toContain("rm -f dist/desktop-shell-macos.json");
  expect(same).toBeLessThan(publish.findIndex((s) => s.run === ".github/release/publish.sh"));
  // Each packaging job checks what it packed and records the decision.
  for (const [job, label] of [["desktop-macos", "native-macos"], ["desktop-linux", "native-linux"]] as const) {
    const run = steps(release, job).map((s) => s.run ?? "").join("\n");
    expect(run).toContain(`desktop-shell.sh packaged`);
    expect(run).toContain(`desktop-shell.sh shadow`);
    expect(run).toContain(label);
  }
  expect(steps(renderer, "build").some((s) => (s.run ?? "").includes("desktop-shell.sh shadow"))).toBe(true);
  // Recorded, not acted on: nothing the plans decide reads it yet.
  expect(JSON.stringify(release["jobs"]["plan"])).not.toContain("desktop-shell");
  expect(JSON.stringify(renderer["jobs"]["plan"])).not.toContain("desktop-shell");
});
