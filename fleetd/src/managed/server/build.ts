// Builds `fleetd-server`, all a server needs of fleetd, as one file for Linux on x64:
//
//   bun src/managed/server/build.ts <folder>
//
// writes <folder>/fleetd-server and prints `fleetd-server <its SHA-256> <its bytes>`. The machine's own program
// (../vm/guest/main.ts, bundled as the disk a machine reads it from) goes into the file, so it is of the same commit
// as the server's program and no server fetches it.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { codeDisk } from "../vm/code.ts";

const folder = process.argv[2];
if (!folder) {
  console.error("usage: bun src/managed/server/build.ts <folder>");
  process.exit(2);
}
const out = join(resolve(folder), "fleetd-server");
const scratch = mkdtempSync(join(tmpdir(), "fleetd-server-"));
try {
  const code = join(scratch, "machine.code");
  await codeDisk(join(import.meta.dir, "../vm/guest/main.ts"), code);
  mkdirSync(resolve(folder), { recursive: true });
  // The one file given beside the entry is the one ./main.ts finds inside itself.
  const built = Bun.spawnSync([process.execPath, "build", "--compile", "--target=bun-linux-x64", "--asset-naming=[name].[ext]", join(import.meta.dir, "main.ts"), code, "--outfile", out], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  if (built.exitCode !== 0) throw new Error(`fleetd-server didn't build: ${built.stderr.toString().trim() || built.stdout.toString().trim()}`);
  const bytes = await Bun.file(out).bytes();
  console.log(`fleetd-server ${new Bun.CryptoHasher("sha256").update(bytes).digest("hex")} ${bytes.length}`);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
