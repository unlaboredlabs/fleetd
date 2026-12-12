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
  type Fingerprint,
} from "../../.github/release/desktop-shell.mts";
import { signManifest, type Payload } from "../../app/desktop/src/main/renderer-bundle.ts";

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
const print = (r: { app: string }): Fingerprint => fingerprint(r.app, SHA);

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

test("unchanged means the page already served for this shell, else the package's own", () => {
  const base = print(repo());
  const n = repo();
  put(n.app, "out/renderer/assets/index-a1.js", "page(2);");
  const next = print(n);
  // Served already: nothing to publish.
  expect(classify(base, next, { contract: next.contract, page: next.page }).decision).toBe("unchanged");
  // A page back to the package's own bytes while a newer one is served goes out again: apps hold the newer one.
  expect(classify(base, base, { contract: base.contract, page: next.page }).decision).toBe("page");
  // A page served for another shell says nothing about this one's.
  expect(classify(base, next, { contract: "f".repeat(64), page: next.page }).decision).toBe("page");
  expect(classify(base, base, { contract: "f".repeat(64), page: next.page }).decision).toBe("unchanged");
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
  expect(servedOf(JSON.stringify(manifest))).toEqual({ contract: f.contract, page: f.page });
  // Another archive name or version with the same files is the same page.
  const renamed = signManifest({ ...payload, version: "0.9.400+20261213.abcdef0", file: "renderer-0.9.400-fedcba9876543210.bin" }, privateKey.export({ type: "pkcs8", format: "pem" }));
  expect(servedOf(JSON.stringify(renamed))).toEqual(servedOf(JSON.stringify(manifest)));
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

const node = (args: Array<string>, env: Record<string, string> = {}) => {
  const ran = Bun.spawnSync(["node", ...args], { cwd: ROOT, env: { PATH: process.env["PATH"] ?? "", ...env } });
  return { status: ran.exitCode, out: ran.stdout.toString().trim(), err: ran.stderr.toString() };
};

test("the workflows' commands run under Node, and the shadow record never fails a job", () => {
  const tool = ".github/release/desktop-shell.mts";
  const base = repo();
  const next = repo();
  put(next.app, "out/main/index.js", "main(2);");
  const inputs = node([tool, "inputs", base.app]);
  expect(inputs.status).toBe(0);
  expect(inputs.out).toBe(print(base).inputsDigest);
  const fp = (r: { app: string }, name: string) => {
    const ran = node([tool, "fingerprint", r.app, SHA]);
    expect(ran.status).toBe(0);
    writeFileSync(join(TMP, name), ran.out);
    return join(TMP, name);
  };
  const [a, b] = [fp(base, "a.json"), fp(next, "b.json")];
  expect(JSON.parse(node([tool, "classify", a, b]).out).decision).toBe("native");
  expect(JSON.parse(node([tool, "classify", a, a]).out).decision).toBe("unchanged");
  expect(JSON.parse(node([tool, "classify", "-", a]).out).decision).toBe("native");
  writeFileSync(join(TMP, "garbage.json"), "{");
  expect(JSON.parse(node([tool, "classify", join(TMP, "garbage.json"), a]).out).reasons).toEqual(["no checked native fingerprint to compare with"]);
  const p = pack(base);
  expect(node([tool, "packaged", a, p.asar, p.resources]).status).toBe(0);
  expect(node([tool, "packaged", b, p.asar, p.resources]).status).toBe(1);

  const sh = (args: Array<string>, edge: string) => {
    const ran = Bun.spawnSync(["bash", ".github/release/desktop-shell.sh", ...args], {
      cwd: ROOT,
      env: { PATH: process.env["PATH"] ?? "", EDGE_DIR: edge, GITHUB_REPOSITORY: "o/r" },
    });
    return { status: ran.exitCode, out: ran.stdout.toString().trim() };
  };
  const edge = join(TMP, "edge");
  mkdirSync(edge, { recursive: true });
  cpSync(a, join(edge, "fleetd-desktop-shell.json"));
  const shadow = sh(["shadow", b, "page-build"], edge);
  expect(shadow.status).toBe(0);
  expect(shadow.out).toMatch(/^desktop-shell shadow: page-build native shell=[0-9a-f]{16} baseline=[0-9a-f]{16}: changed main\/preload code \(contract\)$/u);
  expect(sh(["shadow", a, "page-build"], join(TMP, "no-edge")).out).toContain("page-build native shell=");
  expect(sh(["shadow", join(TMP, "garbage.json"), "x"], edge)).toEqual({ status: 0, out: expect.stringContaining("x unknown (native)") });
  expect(sh(["packaged", b, p.asar, p.resources, "native-linux"], edge)).toEqual({ status: 0, out: expect.stringContaining("native-linux MISMATCH") });
  expect(sh(["same", a, b, "macos-linux"], edge)).toEqual({ status: 0, out: expect.stringContaining("macos-linux MISMATCH") });
  expect(sh(["same", a, a, "macos-linux"], edge).out).toContain("macos-linux one shell");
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
