// The desktop app's renderer hot update for a release (desktop-renderer.yml, its own workflow; the app's side is
// src/main/renderer-hot.ts). Node's own modules only, so signing runs with no npm install and its key is never near
// npm's packages.
//
//   node scripts/renderer-bundle.ts pack <out dir> <version> <dest> [--generation <n> --commit <sha>]
//       packs <out dir>/renderer (a `pnpm build`'s) into <dest>/renderer-<build>-<sha>.bin and writes the unsigned
//       <dest>/payload.json: the version, the contract of <out dir>/main and <out dir>/preload, the archive and every
//       file's SHA-256. With --generation and --commit, a sequenced page (src/main/renderer-bundle.ts): those, and
//       the Electron in node_modules (run it from app/desktop, where the build ran)
//   node scripts/renderer-bundle.ts sign <dest>
//       signs <dest>/payload.json into <dest>/renderer.json with UPDATES_PRIVATE_KEY_PEM (the phone's update key)
//   node scripts/renderer-bundle.ts sign-withdrawn <list.json> <renderer-withdrawn.json>
//       signs a withdrawal list ({ withdrawn: [archive SHA-256…], floor: <generation> }) with UPDATES_PRIVATE_KEY_PEM
//   node scripts/renderer-bundle.ts newer <held renderer.json> <dest>
//       prints true when <dest>'s page is newer than the held one's: by generation when both are sequenced, else by
//       build (none, or unreadable, counts as older)
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  contractOf,
  filesUnder,
  pack,
  parsePayload,
  parseWithdrawn,
  sha256,
  signManifest,
  signWithdrawn,
  type Payload,
} from "../src/main/renderer-bundle.ts";

const die = (message: string): never => {
  console.error(`renderer-bundle: ${message}`);
  process.exit(1);
};

/** X.Y.Z, compared as numbers; build metadata and pre-release ignored, as release.version-scheme's builds have none. */
const triple = (version: string): Array<number> => (/^(\d+)\.(\d+)\.(\d+)/u.exec(version) ?? []).slice(1).map(Number);

const isNewer = (mine: Payload, heldPayload: Payload | null): boolean => {
  if (heldPayload === null) return true;
  if (mine.generation !== undefined && heldPayload.generation !== undefined) return mine.generation > heldPayload.generation;
  const held = heldPayload.version;
  const [a, b] = [triple(mine.version), triple(held)];
  if (b.length !== 3) return true;
  for (let i = 0; i < 3; i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  return false;
};

/** `--name value` options after the positional arguments. */
const options = (argv: ReadonlyArray<string>): { positional: Array<string>; flags: Map<string, string> } => {
  const positional: Array<string> = [];
  const flags = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    if (arg.startsWith("--")) {
      const value = argv[i + 1];
      if (value === undefined) die(`${arg} needs a value`);
      flags.set(arg.slice(2), value ?? "");
      i++;
    } else positional.push(arg);
  }
  return { positional, flags };
};

const [command, ...rest] = process.argv.slice(2);
const { positional: args, flags } = options(rest);
switch (command) {
  case "pack": {
    // A sequenced page: its generation and commit as given, and the Electron the build ran against.
    const sequence = (): Pick<Payload, "generation" | "commit" | "electron"> => {
      const generation = flags.get("generation");
      const commit = flags.get("commit");
      if (generation === undefined && commit === undefined) return {};
      if (generation === undefined || commit === undefined) return die("--generation and --commit go together");
      if (!/^[1-9]\d{0,14}$/u.test(generation)) die(`--generation ${generation} isn't a positive whole number`);
      const electron = (JSON.parse(readFileSync("node_modules/electron/package.json", "utf8")) as { version?: unknown }).version;
      if (typeof electron !== "string") die("node_modules/electron/package.json has no version");
      return { generation: Number(generation), commit, electron: String(electron) };
    };
    const [out, version, dest] = args;
    if (out === undefined || version === undefined || dest === undefined) die("usage: pack <out dir> <version> <dest>");
    const root = join(out ?? "", "renderer");
    const paths = filesUnder(root);
    const entries = paths.map((path) => [path, readFileSync(join(root, path))] as const);
    const archive = pack(entries);
    const sum = sha256(archive);
    const build = (version ?? "").replace(/\+.*$/u, "");
    const payload: Payload = {
      version: version ?? "",
      contract: contractOf({ main: join(out ?? "", "main"), preload: join(out ?? "", "preload") }),
      file: `renderer-${build}-${sum.slice(0, 16)}.bin`,
      sha256: sum,
      size: archive.length,
      files: Object.fromEntries(entries.map(([path, data]) => [path, sha256(data)])),
      ...sequence(),
    };
    if (parsePayload(JSON.stringify(payload)) === null) die(`the payload for ${payload.version} doesn't parse as the app reads it`);
    mkdirSync(dest ?? "", { recursive: true });
    writeFileSync(join(dest ?? "", payload.file), archive);
    writeFileSync(join(dest ?? "", "payload.json"), JSON.stringify(payload));
    const seq = payload.generation === undefined ? "" : `, generation ${String(payload.generation)}, electron ${payload.electron ?? ""}`;
    console.log(`${payload.file}: ${String(paths.length)} files, ${String(archive.length)} bytes, contract ${payload.contract}${seq}`);
    break;
  }
  case "sign": {
    const [dest] = args;
    const key = process.env["UPDATES_PRIVATE_KEY_PEM"] ?? "";
    if (dest === undefined) die("usage: sign <dest>");
    if (key.trim() === "") die("UPDATES_PRIVATE_KEY_PEM isn't set");
    const payload = parsePayload(readFileSync(join(dest ?? "", "payload.json"), "utf8")) ?? die("payload.json doesn't parse");
    writeFileSync(join(dest ?? "", "renderer.json"), `${JSON.stringify(signManifest(payload, key))}\n`);
    console.log(`signed renderer.json for ${payload.version}`);
    break;
  }
  case "sign-withdrawn": {
    const [listFile, outFile] = args;
    const key = process.env["UPDATES_PRIVATE_KEY_PEM"] ?? "";
    if (listFile === undefined || outFile === undefined) die("usage: sign-withdrawn <list.json> <renderer-withdrawn.json>");
    if (key.trim() === "") die("UPDATES_PRIVATE_KEY_PEM isn't set");
    const list = parseWithdrawn(readFileSync(listFile ?? "", "utf8")) ?? die(`${listFile ?? ""} isn't { withdrawn: [SHA-256…], floor }`);
    writeFileSync(outFile ?? "", `${JSON.stringify(signWithdrawn(list, key))}\n`);
    console.log(`signed ${String(list.withdrawn.length)} withdrawn archives, floor ${String(list.floor)}`);
    break;
  }
  case "newer": {
    const [heldFile, dest] = args;
    if (heldFile === undefined || dest === undefined) die("usage: newer <held renderer.json> <dest>");
    const mine = parsePayload(readFileSync(join(dest ?? "", "payload.json"), "utf8")) ?? die("payload.json doesn't parse");
    let held: Payload | null;
    try {
      const body = JSON.parse(readFileSync(heldFile ?? "", "utf8")) as { payload?: unknown };
      held = parsePayload(String(body.payload));
    } catch {
      held = null;
    }
    console.log(isNewer(mine, held) ? "true" : "false");
    break;
  }
  default:
    die("usage: renderer-bundle.ts pack|sign|sign-withdrawn|newer …");
}
