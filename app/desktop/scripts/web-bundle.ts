// The web app's bundle for fleetd cloud, published per merge (web-bundle.yml; the library is src/main/web-bundle.ts,
// the cloud's side its own repo's). Node's own modules only, so signing runs with no npm install and its key is never
// near npm's packages.
//
//   node scripts/web-bundle.ts contract <app/desktop dir>
//       prints the web contract of that tree
//   node scripts/web-bundle.ts pack <out/web dir> <app/desktop dir> <commit> <at> <dest>
//       adds a brotli copy (.br) beside each script, style, HTML, SVG and manifest it makes smaller, as the cloud serves
//       them, packs the folder into <dest>/web-<commit7>-<sum16>.bin and writes the unsigned <dest>/payload.json
//   node scripts/web-bundle.ts sign <dest>
//       signs <dest>/payload.json into <dest>/web-<contract>.json and <dest>/web.json (the same manifest: the newest of
//       any contract, which fleetd cloud's guard compares with) with UPDATES_PRIVATE_KEY_PEM
//   node scripts/web-bundle.ts newer <held manifest> <dest>
//       prints true when <dest>'s build is newer than the held one's (none, or unreadable, counts as older)
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { brotliCompressSync, constants } from "node:zlib";
import { filesUnder, pack, sha256 } from "../src/main/renderer-bundle.ts";
import { manifestName, parseWebPayload, signWebManifest, webContractOf, type WebPayload } from "../src/main/web-bundle.ts";

const die = (message: string): never => {
  console.error(`web-bundle: ${message}`);
  process.exit(1);
};

const COMPRESSED = /\.(m?js|css|html|svg|webmanifest)$/u;

const heldPayload = (file: string): WebPayload | null => {
  try {
    const body = JSON.parse(readFileSync(file, "utf8")) as { payload?: unknown };
    return parseWebPayload(String(body.payload));
  } catch {
    return null;
  }
};

const [command, ...args] = process.argv.slice(2);
switch (command) {
  case "contract": {
    const [desktop] = args;
    if (desktop === undefined) die("usage: contract <app/desktop dir>");
    console.log(webContractOf(desktop ?? ""));
    break;
  }
  case "pack": {
    const [out = "", desktop = "", commit = "", at = "", dest = ""] = args;
    if (dest === "") die("usage: pack <out/web dir> <app/desktop dir> <commit> <at> <dest>");
    const plain = filesUnder(out).filter((path) => !path.endsWith(".br"));
    const entries: Array<readonly [string, Buffer]> = [];
    for (const path of plain) {
      const data = readFileSync(join(out, path));
      entries.push([path, data]);
      if (!COMPRESSED.test(path)) continue;
      const packed = brotliCompressSync(data, { params: { [constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_SIZE_HINT]: data.length } });
      if (packed.length < data.length) entries.push([`${path}.br`, packed]);
    }
    const archive = pack(entries);
    const sum = sha256(archive);
    const payload: WebPayload = {
      commit,
      at: Number(at),
      contract: webContractOf(desktop),
      file: `web-${commit.slice(0, 7)}-${sum.slice(0, 16)}.bin`,
      sha256: sum,
      size: archive.length,
      files: Object.fromEntries(entries.map(([path, data]) => [path, sha256(data)])),
    };
    if (parseWebPayload(JSON.stringify(payload)) === null) die(`the payload for ${commit} doesn't parse as the cloud reads it`);
    const index = readFileSync(join(out, "index.html"), "utf8");
    if (!index.includes(`<meta name="fleetd-build" content="${at}.${commit}">`)) die(`index.html isn't stamped ${at}.${commit}: build with FLEETD_WEB_BUILD`);
    mkdirSync(dest, { recursive: true });
    writeFileSync(join(dest, payload.file), archive);
    writeFileSync(join(dest, "payload.json"), JSON.stringify(payload));
    console.log(`${payload.file}: ${String(entries.length)} files, ${String(archive.length)} bytes, contract ${payload.contract}`);
    break;
  }
  case "sign": {
    const [dest] = args;
    const key = process.env["UPDATES_PRIVATE_KEY_PEM"] ?? "";
    if (dest === undefined) die("usage: sign <dest>");
    if (key.trim() === "") die("UPDATES_PRIVATE_KEY_PEM isn't set");
    const payload = parseWebPayload(readFileSync(join(dest ?? "", "payload.json"), "utf8")) ?? die("payload.json doesn't parse");
    const manifest = `${JSON.stringify(signWebManifest(payload, key))}\n`;
    writeFileSync(join(dest ?? "", manifestName(payload.contract)), manifest);
    writeFileSync(join(dest ?? "", "web.json"), manifest);
    console.log(`signed ${manifestName(payload.contract)} for ${payload.commit}`);
    break;
  }
  case "newer": {
    const [held, dest] = args;
    if (held === undefined || dest === undefined) die("usage: newer <held manifest> <dest>");
    const mine = parseWebPayload(readFileSync(join(dest ?? "", "payload.json"), "utf8")) ?? die("payload.json doesn't parse");
    const theirs = heldPayload(held ?? "");
    const newer = theirs === null || mine.at > theirs.at || (mine.at === theirs.at && mine.commit > theirs.commit);
    console.log(newer ? "true" : "false");
    break;
  }
  default:
    die("usage: web-bundle.ts contract|pack|sign|newer …");
}
