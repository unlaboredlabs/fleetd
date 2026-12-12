// The desktop app's shell fingerprint: what a native package (the signed Electron app) holds beside its page, so a
// release can tell a change that needs a new native package from one the signed page alone carries
// (desktop-renderer.yml) and from one that changed nothing the app ships. Shadow only for now: build-release.yml and
// desktop-renderer.yml record and print the decision; nothing they publish depends on it yet. Contract with the app:
// artifact desktop-page-contract (v2).
//
//   node .github/release/desktop-shell.mts inputs [<app dir>]
//       prints the digest of the native package's source inputs (`inputsOf`), passed to every shipped `pnpm build` as
//       MAIN_VITE_FLEETD_SHELL_INPUTS: the app's main inlines it, so the page's `contract` changes with any of them
//   node .github/release/desktop-shell.mts fingerprint <app dir> <commit> <version> > shell.json
//       the fingerprint of a `pnpm build` in <app dir> (its out/), with the inputs read from <app dir>
//   node .github/release/desktop-shell.mts classify <edge dir> <shell.json>
//       prints the decision against what edge holds now (`classify`), as JSON: <edge dir> holds the edge files it
//       read (`EDGE_FILES`), each one missing only where edge has none
//   node .github/release/desktop-shell.mts unchecked <reason> > shell.json
//       a fingerprint that is no checked shell, so no later build counts the one it replaces as checked
//   node .github/release/desktop-shell.mts packaged <shell.json> <app.asar> <resources dir>
//       exits 1 unless the packaged app holds exactly the fingerprinted main, preload and notices
//
// Exact hashes only, never names, numbers or paths changed in git: two archives of one name have differed, and a
// shared source change can leave the built main byte for byte the same. Anything unreadable or unknown is native.
// Only hashes and the repository's own paths are printed: these logs are public.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { contractOf, filesUnder, parsePayload } from "../../app/desktop/src/main/renderer-bundle.ts";
import { pulled } from "../../app/desktop/src/main/update-stage.ts";

export const SCHEMA = 1;
const HEX64 = /^[0-9a-f]{64}$/u;

/**
 * The native package's source inputs under app/desktop, beside the built out/main and out/preload: what electron-builder
 * packs (package.json, the production dependencies through the lockfile, the Electron version, the fuses and the
 * builder's own settings in electron-builder.yml), the build resources (icons, entitlements, app-update.yml), the
 * notices it copies into Resources/licenses, and its afterExtract hook. Whole files: a lockfile or package.json change
 * that only a page dependency needed still goes native, as do 8 of the 426 desktop changes of Nov 12 - Dec 12.
 */
export const APP_INPUTS = [
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  ".npmrc",
  "electron-builder.yml",
  "build/",
  "THIRD_PARTY_NOTICES.md",
  "src/renderer/ui/fonts/OFL-Geist.txt",
  "scripts/electronLicences.ts",
] as const;

/** The release's own native packaging, relative to the repository: the Mac signing and the two jobs that package. */
export const REPO_INPUTS = [".github/release/macos-sign.sh", ".github/release/codesign/"] as const;
export const PACKAGING_JOBS = ["desktop-macos", "desktop-linux"] as const;
const WORKFLOW = ".github/workflows/build-release.yml";

export const sha256 = (data: Uint8Array | string): string => createHash("sha256").update(data).digest("hex");

/** sha256 over `path\0sha256\n` of each entry, sorted by path: one digest of a set of files. */
export const digestOf = (files: Readonly<Record<string, string>>): string =>
  sha256(
    Object.keys(files)
      .sort()
      .map((path) => `${path}\0${files[path] ?? ""}\n`)
      .join(""),
  );

/**
 * A job of a workflow, as its text: from its `  <name>:` line to the next job's. The packaging steps are part of the
 * shell (how the app is signed and packed), the rest of build-release.yml (the CLI's, the phone's) is not. Missing:
 * null, which counts as changed.
 */
export const jobText = (workflow: string, name: string): string | null => {
  const lines = workflow.split("\n");
  const start = lines.indexOf(`  ${name}:`);
  if (start < 0 || !lines.slice(0, start).includes("jobs:")) return null;
  let end = start + 1;
  while (end < lines.length && !/^ {2}[\w-]+:\s*$/u.test(lines[end] ?? "") && !/^\S/u.test(lines[end] ?? "")) end++;
  return lines.slice(start, end).join("\n").trimEnd();
};

/** Every input file with its SHA-256, by `app/desktop/…` or repository path; a listed file that is missing is listed as
 * "missing", so its later appearance is a change too. */
export const inputsOf = (appDir: string, repoDir = join(appDir, "../..")): Record<string, string> => {
  const out: Record<string, string> = {};
  const add = (root: string, prefix: string, path: string) => {
    if (path.endsWith("/")) {
      const dir = join(root, path);
      if (!existsSync(dir)) out[`${prefix}${path}`] = "missing";
      else for (const file of filesUnder(dir)) out[`${prefix}${path}${file}`] = sha256(readFileSync(join(dir, file)));
    } else {
      const file = join(root, path);
      out[`${prefix}${path}`] = existsSync(file) ? sha256(readFileSync(file)) : "missing";
    }
  };
  for (const path of APP_INPUTS) add(appDir, "app/desktop/", path);
  for (const path of REPO_INPUTS) add(repoDir, "", path);
  const workflowFile = join(repoDir, WORKFLOW);
  const workflow = existsSync(workflowFile) ? readFileSync(workflowFile, "utf8") : "";
  for (const job of PACKAGING_JOBS) {
    const text = jobText(workflow, job);
    out[`${WORKFLOW}#${job}`] = text === null ? "missing" : sha256(text);
  }
  return out;
};

export interface Fingerprint {
  readonly schema: number;
  /** The commit built: for the record only, never compared. */
  readonly commit: string;
  /** The version built (FLEETD_VERSION): a native package's is the version its app runs and its feeds offer. */
  readonly version: string;
  /** inputsOf, and its digest (MAIN_VITE_FLEETD_SHELL_INPUTS). */
  readonly inputs: Readonly<Record<string, string>>;
  readonly inputsDigest: string;
  /** contractOf(out/main, out/preload), the app's own: every .js, .cjs and .mjs file there. */
  readonly contract: string;
  /** The other built files the native package holds: out/main and out/preload beyond their code, and the page's
   * notices, which the package copies to Resources/licenses/app-window.md. */
  readonly outputs: Readonly<Record<string, string>>;
  /** The page: digestOf its files (out/renderer), as renderer.json's `files` lists them. */
  readonly page: string;
  /** All of the above that a native package holds, as one digest. */
  readonly shell: string;
}

const CODE = /\.[cm]?js$/u;

/** Built notices the package holds as resources rather than in the asar: output, its path under Resources. */
const NOTICES = [
  ["out/main/licenses.md", "licenses/app-main.md"],
  ["out/renderer/licenses.md", "licenses/app-window.md"],
] as const;

/** The native outputs beyond the code contractOf covers. */
const outputsOf = (outDir: string): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const part of ["main", "preload"]) {
    const dir = join(outDir, part);
    if (!existsSync(dir)) continue;
    for (const file of filesUnder(dir)) if (!CODE.test(file)) out[`out/${part}/${file}`] = sha256(readFileSync(join(dir, file)));
  }
  const notices = join(outDir, "renderer/licenses.md");
  out["out/renderer/licenses.md"] = existsSync(notices) ? sha256(readFileSync(notices)) : "missing";
  return out;
};

export const shellOf = (inputsDigest: string, contract: string, outputs: Readonly<Record<string, string>>): string =>
  sha256(`fleetd desktop shell v${String(SCHEMA)}\n${inputsDigest}\n${contract}\n${digestOf(outputs)}\n`);

/** The fingerprint of a `pnpm build` in `appDir`. Throws when out/main, out/preload or the page isn't there. */
export const fingerprint = (appDir: string, commit: string, version: string, repoDir = join(appDir, "../..")): Fingerprint => {
  const out = join(appDir, "out");
  for (const part of ["main", "preload", "renderer"]) {
    if (!existsSync(join(out, part))) throw new Error(`no ${part} build in ${out}`);
  }
  const inputs = inputsOf(appDir, repoDir);
  const inputsDigest = digestOf(inputs);
  const contract = contractOf({ main: join(out, "main"), preload: join(out, "preload") });
  const outputs = outputsOf(out);
  const renderer = join(out, "renderer");
  const page = digestOf(Object.fromEntries(filesUnder(renderer).map((p) => [p, sha256(readFileSync(join(renderer, p)))])));
  return { schema: SCHEMA, commit, version, inputs, inputsDigest, contract, outputs, page, shell: shellOf(inputsDigest, contract, outputs) };
};

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isFileMap = (v: unknown): v is Record<string, string> =>
  isRecord(v) && Object.values(v).every((h) => typeof h === "string" && (HEX64.test(h) || h === "missing"));

/** A fingerprint read back, checked field by field and against its own digests; null for anything else. */
export const parseFingerprint = (text: string): Fingerprint | null => {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(raw) || raw["schema"] !== SCHEMA) return null;
  const { commit, version, inputs, inputsDigest, contract, outputs, page, shell } = raw;
  if (typeof commit !== "string" || typeof version !== "string" || version === "" || !isFileMap(inputs) || !isFileMap(outputs)) return null;
  for (const h of [inputsDigest, contract, page, shell]) if (typeof h !== "string" || !HEX64.test(h)) return null;
  const f = { schema: SCHEMA, commit, version, inputs, inputsDigest, contract, outputs, page, shell } as Fingerprint;
  if (digestOf(f.inputs) !== f.inputsDigest || shellOf(f.inputsDigest, f.contract, f.outputs) !== f.shell) return null;
  return f;
};

/** The page an app is served now (edge's renderer.json): its version, the shell contract it applies over and its
 * files' digest. */
export interface Served {
  readonly version: string;
  readonly contract: string;
  readonly page: string;
}

/** The served page from a renderer.json's text, its signature unchecked (it only decides what to record); null when
 * it doesn't parse. */
export const servedOf = (text: string): Served | null => {
  try {
    const body = JSON.parse(text) as unknown;
    if (!isRecord(body) || typeof body["payload"] !== "string") return null;
    const payload = parsePayload(body["payload"]);
    return payload === null ? null : { version: payload.version, contract: payload.contract, page: digestOf(payload.files) };
  } catch {
    return null;
  }
};

export type Decision = "native" | "page" | "unchanged";

export interface Classified {
  readonly decision: Decision;
  /** Why, in a few words each: for native, every difference found. */
  readonly reasons: ReadonlyArray<string>;
}

/** Each path whose hash differs between two file maps, with how. */
const changes = (before: Readonly<Record<string, string>>, after: Readonly<Record<string, string>>): Array<string> => {
  const out: Array<string> = [];
  for (const path of [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()) {
    const [a, b] = [before[path], after[path]];
    if (a === b) continue;
    out.push(a === undefined || a === "missing" ? `added ${path}` : b === undefined || b === "missing" ? `removed ${path}` : `changed ${path}`);
  }
  return out;
};

/**
 * Orders versions as the app does (app/desktop/src/shared/pairing.ts `compareVersions`, which renderer-store.ts's
 * `refusal` applies a page by): semver, build metadata (`+day.commit`) not counted, a nightly build an Edge one. Null
 * when either isn't a version.
 */
export const compareVersions = (a: string, b: string): number | null => {
  const parse = (v: string) => /^v?(\d+)\.(\d+)\.(\d+)(?:-([\w.-]+))?(?:\+[\w.-]*)?$/u.exec(v.trim());
  const x = parse(a);
  const y = parse(b);
  if (x === null || y === null) return null;
  for (const i of [1, 2, 3]) {
    const d = Number(x[i]) - Number(y[i]);
    if (d !== 0) return Math.sign(d);
  }
  const series = (pre: string | undefined) => pre?.replace(/^nightly(?=\.|$)/u, "edge");
  const [px, py] = [series(x[4]), series(y[4])];
  if (px === py) return 0;
  if (px === undefined) return 1;
  if (py === undefined) return -1;
  const xs = px.split(".");
  const ys = py.split(".");
  for (let i = 0; i < Math.max(xs.length, ys.length); i++) {
    const [p, q] = [xs[i], ys[i]];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    const [np, nq] = [/^\d+$/u.test(p), /^\d+$/u.test(q)];
    const d = np && nq ? Math.sign(Number(p) - Number(q)) : np ? -1 : nq ? 1 : p < q ? -1 : p > q ? 1 : 0;
    if (d !== 0) return d;
  }
  return 0;
};

/** What edge offers apps now, beside its last native fingerprint. */
export interface Edge {
  /** The page renderer.json serves; null when edge serves none. */
  readonly served: Served | null;
  /** The version each desktop feed apps read offers (latest-*.yml and the stage feeds). */
  readonly offered: ReadonlyArray<string>;
  /** Whether the rollout (rollout.json) pulled `version`, as the app reads it (update-stage.ts `pulled`). */
  readonly pulled: (version: string) => boolean;
}

/**
 * What `candidate` needs, against `baseline` (the last native package that passed its checks and went out; null when
 * unknown) and `edge` (what apps are offered now; null only where a test compares shells alone):
 * - native: anything the native package holds differs (the inputs, main's and preload's code, their other files, the
 *   page's notices), or the baseline is unknown, or the feeds offer another app than the baseline's (a halt or a pull
 *   sent apps back to an older shell);
 * - unchanged: the same shell, and the page apps on it hold: the page served for it when they would take it (its
 *   contract, newer than their app, not pulled: renderer-store.ts `refusal`), else the one the baseline package embeds;
 * - page: the same shell with another page. A page going back to an earlier one is a page too: apps hold the newer.
 */
export const classify = (baseline: Fingerprint | null, candidate: Fingerprint, edge: Edge | null = null): Classified => {
  if (baseline === null) return { decision: "native", reasons: ["no checked native fingerprint to compare with"] };
  if (edge !== null && (edge.offered.length === 0 || edge.offered.some((v) => v !== baseline.version))) {
    const offered = [...new Set(edge.offered)].join(", ") || "no app";
    return { decision: "native", reasons: [`the desktop feeds offer ${offered}, not the checked shell's ${baseline.version}`] };
  }
  const reasons = [
    ...(baseline.contract === candidate.contract ? [] : ["changed main/preload code (contract)"]),
    ...changes(baseline.inputs, candidate.inputs).map((c) => `${c} (input)`),
    ...changes(baseline.outputs, candidate.outputs).map((c) => `${c} (packaged output)`),
  ];
  if (reasons.length === 0 && baseline.shell !== candidate.shell) reasons.push("changed shell digest");
  if (reasons.length > 0) return { decision: "native", reasons };
  const served = edge?.served ?? null;
  const taken =
    served !== null && served.contract === candidate.contract && compareVersions(served.version, baseline.version) === 1 && !(edge?.pulled(served.version) ?? true);
  const held = taken ? served.page : baseline.page;
  const source = taken ? "served page" : "native package's page";
  return held === candidate.page
    ? { decision: "unchanged", reasons: [`same shell, same page as the ${source}`] }
    : { decision: "page", reasons: [`same shell, page differs from the ${source}`] };
};

/** One package-time build in a replay: its shell (any stand-in for the whole shell id, e.g. a contract) and page. */
export interface ReplayStep {
  readonly release: string;
  readonly shell: string;
  readonly page: string;
}

export interface Replayed {
  readonly native: Array<string>;
  readonly page: Array<string>;
  readonly unchanged: Array<string>;
}

/**
 * Replays `steps` in publication order from `seed` (the shell and page apps held before the first): each against the
 * last native shell and the last page published for it, as the release would have decided with no delay or batching.
 */
export const replay = (seed: { readonly shell: string; readonly page: string | null } | null, steps: ReadonlyArray<ReplayStep>): Replayed => {
  const out: Replayed = { native: [], page: [], unchanged: [] };
  let shell = seed?.shell ?? null;
  let page: string | null = seed?.page ?? null;
  for (const step of steps) {
    if (shell === null || step.shell !== shell) out.native.push(step.release);
    else if (step.page === page) out.unchanged.push(step.release);
    else out.page.push(step.release);
    shell = step.shell;
    page = step.page;
  }
  return out;
};

// asar (Electron's archive): an 8-byte pickle holding the header's size, then the header pickle (its payload size, the
// JSON's length, the JSON), then the files at their offsets from the end of the header. Read-only, enough to check what
// the package holds; unpacked files (asarUnpack: the .node modules) are skipped, none is under out/.
interface AsarNode {
  files?: Record<string, AsarNode>;
  size?: number;
  offset?: string;
  unpacked?: boolean;
  link?: string;
}

/** Every packed file under `prefix` of an asar, by its path below that, with its bytes. */
export const asarFiles = (archive: Buffer, prefix: string): Map<string, Buffer> => {
  const headerSize = archive.readUInt32LE(4);
  const jsonSize = archive.readUInt32LE(12);
  const header = JSON.parse(archive.subarray(16, 16 + jsonSize).toString("utf8")) as AsarNode;
  const base = 8 + headerSize;
  const out = new Map<string, Buffer>();
  const walk = (node: AsarNode, path: string) => {
    if (node.files !== undefined) {
      for (const [name, child] of Object.entries(node.files)) walk(child, path === "" ? name : `${path}/${name}`);
      return;
    }
    if (node.unpacked === true || node.link !== undefined || !path.startsWith(`${prefix}/`)) return;
    const start = base + Number(node.offset ?? "NaN");
    const size = node.size ?? -1;
    if (!Number.isSafeInteger(start) || size < 0 || start + size > archive.length) throw new Error(`asar entry ${path} is out of range`);
    out.set(path.slice(prefix.length + 1), archive.subarray(start, start + size));
  };
  walk(header, "");
  return out;
};

/**
 * What differs between the fingerprint and a packaged app: its asar's out/main and out/preload (code by contract, the
 * rest file by file) and the notices in its resources. Empty when the package holds exactly what was fingerprinted.
 */
export const packagedDiff = (f: Fingerprint, asarPath: string, resources: string): Array<string> => {
  const archive = readFileSync(asarPath);
  const tmp = mkdtempSync(join(process.env["RUNNER_TEMP"] ?? tmpdir(), "desktop-shell-"));
  try {
    const outputs: Record<string, string> = {};
    for (const part of ["main", "preload"]) {
      mkdirSync(join(tmp, part), { recursive: true });
      for (const [path, data] of asarFiles(archive, `out/${part}`)) {
        mkdirSync(dirname(join(tmp, part, path)), { recursive: true });
        writeFileSync(join(tmp, part, path), data);
        if (!CODE.test(path)) outputs[`out/${part}/${path}`] = sha256(data);
      }
    }
    const diffs: Array<string> = [];
    if (contractOf({ main: join(tmp, "main"), preload: join(tmp, "preload") }) !== f.contract) diffs.push("main/preload code (contract)");
    // The notices the package copies out of the asar into Resources/licenses (electron-builder.yml extraResources).
    for (const [output, resource] of NOTICES) {
      const file = join(resources, resource);
      outputs[output] = existsSync(file) ? sha256(readFileSync(file)) : "missing";
    }
    diffs.push(...changes(f.outputs, outputs));
    return diffs;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
};

const die = (message: string): never => {
  console.error(`desktop-shell: ${message}`);
  process.exit(2);
};

const readFingerprint = (path: string): Fingerprint | null => {
  if (path === "-" || !existsSync(path)) return null;
  return parseFingerprint(readFileSync(path, "utf8"));
};

/** The desktop feeds apps read (update-stage.ts `feedFile`), which all offer one app now (rollout.ts `feedBuild`). */
export const FEEDS = ["latest-mac.yml", "latest-linux.yml", "stage10-mac.yml", "stage10-linux.yml", "stage50-mac.yml", "stage50-linux.yml"] as const;
/** The files of edge's release `classify` reads: desktop-shell.sh fetches each, leaving out only one edge doesn't have. */
export const EDGE_FILES = ["fleetd-desktop-shell.json", "renderer.json", "rollout.json", ...FEEDS] as const;

/** The marker a native build that didn't pass its shell checks publishes in place of its fingerprint. */
export const unchecked = (reason: string): string => JSON.stringify({ schema: SCHEMA, unchecked: reason });

/**
 * Edge as read into `dir`: its last native fingerprint (null, with why, when it has none or it isn't a checked one)
 * and what apps are offered. Throws when a file edge has doesn't read as what it is, so an unreadable edge is never
 * taken for one that serves nothing.
 */
export const edgeOf = (dir: string): { baseline: Fingerprint | null; why: string | null; edge: Edge } => {
  const at = (name: string): string | null => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8") : null);
  const shellText = at("fleetd-desktop-shell.json");
  const baseline = shellText === null ? null : parseFingerprint(shellText);
  let why: string | null = null;
  if (shellText !== null && baseline === null) {
    let note: unknown;
    try {
      note = (JSON.parse(shellText) as Record<string, unknown> | null)?.["unchecked"];
    } catch {
      note = undefined;
    }
    why = `edge's native fingerprint isn't a checked shell${typeof note === "string" ? `: ${note.replace(/[^\w .,:;()/+-]/gu, "").slice(0, 200)}` : ""}`;
  }
  const rendererText = at("renderer.json");
  const served = rendererText === null ? null : servedOf(rendererText);
  if (rendererText !== null && served === null) throw new Error("edge's renderer.json doesn't read as a page");
  const rolloutText = at("rollout.json");
  const rollout: unknown = rolloutText === null ? { builds: [] } : JSON.parse(rolloutText);
  const offered: Array<string> = [];
  for (const feed of FEEDS) {
    const text = at(feed);
    if (text === null) {
      // A stage feed edge lacks sends apps to latest (update-stage.ts `channelNow`); a latest feed it lacks offers none.
      if (feed.startsWith("latest-")) offered.push(`nothing (${feed})`);
      continue;
    }
    const version = /^version:\s*(\S+)\s*$/mu.exec(text)?.[1];
    if (version === undefined) throw new Error(`edge's ${feed} names no version`);
    offered.push(version);
  }
  return { baseline, why, edge: { served, offered, pulled: (version) => pulled(rollout, version) } };
};

if (import.meta.main) {
  const [command, ...args] = process.argv.slice(2);
  switch (command) {
    case "inputs": {
      console.log(digestOf(inputsOf(args[0] ?? "app/desktop")));
      break;
    }
    case "fingerprint": {
      const [appDir, commit, version] = args;
      if (appDir === undefined || commit === undefined || version === undefined || version === "") die("usage: fingerprint <app dir> <commit> <version>");
      console.log(JSON.stringify(fingerprint(appDir ?? "", commit ?? "", version ?? "")));
      break;
    }
    case "classify": {
      const [edgeDir, candidatePath] = args;
      if (edgeDir === undefined || candidatePath === undefined) die("usage: classify <edge dir> <shell.json>");
      const candidate = readFingerprint(candidatePath ?? "") ?? die(`${candidatePath ?? ""} isn't a fingerprint`);
      const read = (() => {
        try {
          return edgeOf(edgeDir ?? "");
        } catch (e) {
          return die(e instanceof Error ? e.message : String(e));
        }
      })();
      const decided = read.why === null ? classify(read.baseline, candidate, read.edge) : { decision: "native", reasons: [read.why] };
      console.log(JSON.stringify({ ...decided, shell: candidate.shell, baseline: read.baseline?.shell ?? null }));
      break;
    }
    case "unchecked": {
      const [reason] = args;
      if (reason === undefined) die("usage: unchecked <reason>");
      console.log(unchecked(reason ?? ""));
      break;
    }
    case "packaged": {
      const [shellPath, asar, resources] = args;
      if (shellPath === undefined || asar === undefined || resources === undefined) die("usage: packaged <shell.json> <app.asar> <resources>");
      const f = readFingerprint(shellPath ?? "") ?? die(`${shellPath ?? ""} isn't a fingerprint`);
      const diffs = packagedDiff(f, asar ?? "", resources ?? "");
      if (diffs.length > 0) {
        console.log(`the packaged app differs from its fingerprint: ${diffs.join("; ")}`);
        process.exit(1);
      }
      console.log(`the packaged app holds shell ${f.shell}`);
      break;
    }
    default:
      die("usage: desktop-shell.mts inputs|fingerprint|classify|unchecked|packaged …");
  }
}
