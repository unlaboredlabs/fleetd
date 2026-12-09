// The desktop app's renderer hot update for a release (build-release.yml's desktop-renderer jobs; the app's side is
// src/main/renderer-hot.ts). Node's own modules only, so signing runs with no npm install and its key is never near
// npm's packages.
//
//   node scripts/renderer-bundle.ts pack <out dir> <version> <dest>
//       packs <out dir>/renderer (a `pnpm build`'s) into <dest>/renderer-<build>-<sha>.bin and writes the unsigned
//       <dest>/payload.json: the version, the contract of <out dir>/main and <out dir>/preload, the archive and every
//       file's SHA-256
//   node scripts/renderer-bundle.ts sign <dest>
//       signs <dest>/payload.json into <dest>/renderer.json with UPDATES_PRIVATE_KEY_PEM (the phone's update key)
//   node scripts/renderer-bundle.ts newer <held renderer.json> <dest>
//       prints true when <dest>'s build is newer than the held one's (none, or unreadable, counts as older)
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { contractOf, filesUnder, pack, parsePayload, sha256, signManifest, type Payload } from "../src/main/renderer-bundle.ts";

const die = (message: string): never => {
  console.error(`renderer-bundle: ${message}`);
  process.exit(1);
};

/** X.Y.Z, compared as numbers; build metadata and pre-release ignored, as release.version-scheme's builds have none. */
const triple = (version: string): Array<number> => (/^(\d+)\.(\d+)\.(\d+)/u.exec(version) ?? []).slice(1).map(Number);

const isNewer = (mine: string, held: string | null): boolean => {
  if (held === null) return true;
  const [a, b] = [triple(mine), triple(held)];
  if (b.length !== 3) return true;
  for (let i = 0; i < 3; i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  return false;
};

const [command, ...args] = process.argv.slice(2);
switch (command) {
  case "pack": {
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
    };
    if (parsePayload(JSON.stringify(payload)) === null) die(`the payload for ${payload.version} doesn't parse as the app reads it`);
    mkdirSync(dest ?? "", { recursive: true });
    writeFileSync(join(dest ?? "", payload.file), archive);
    writeFileSync(join(dest ?? "", "payload.json"), JSON.stringify(payload));
    console.log(`${payload.file}: ${String(paths.length)} files, ${String(archive.length)} bytes, contract ${payload.contract}`);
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
  case "newer": {
    const [heldFile, dest] = args;
    if (heldFile === undefined || dest === undefined) die("usage: newer <held renderer.json> <dest>");
    const mine = parsePayload(readFileSync(join(dest ?? "", "payload.json"), "utf8")) ?? die("payload.json doesn't parse");
    let held: string | null;
    try {
      const body = JSON.parse(readFileSync(heldFile ?? "", "utf8")) as { payload?: unknown };
      held = parsePayload(String(body.payload))?.version ?? null;
    } catch {
      held = null;
    }
    console.log(isNewer(mine.version, held) ? "true" : "false");
    break;
  }
  default:
    die("usage: renderer-bundle.ts pack|sign|newer …");
}
