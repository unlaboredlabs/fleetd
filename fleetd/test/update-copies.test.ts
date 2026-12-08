// `fleetd update` on a machine that runs no hub or node (a laptop of a cloud workspace) installs the newer build into
// the binary it runs as and the installer's copy, and names an older `fleetd` ahead of them on PATH: it once printed
// "old -> new" there and replaced nothing.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { run } from "../src/cli/update.ts";
import { cliAsset, pinnedName, sha256Hex } from "../src/update/index.ts";
import { tempHome } from "./helpers.ts";

const home = tempHome();
const build = new TextEncoder().encode("#!/bin/sh\necho fleetd 9.9.9\n");
const sha = sha256Hex(build);
const release = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch(req) {
    const path = new URL(req.url).pathname;
    if (path === "/edge/release.json") return Response.json({ cliVersion: "9.9.9", sha256: { [cliAsset()]: sha } });
    if (path === `/edge/${pinnedName(cliAsset(), sha)}`) return new Response(build);
    return new Response("not found", { status: 404 });
  },
});
const saved = { ...process.env };

beforeAll(() => {
  // No unit files, so no hub or node service runs any copy.
  Object.assign(process.env, {
    FLEETD_BASE_URL: `http://127.0.0.1:${release.port}/edge`,
    FLEETD_VERSION: "0.9.1",
    FLEETD_HOME: join(home.dir, "fleetd"),
    HOME: join(home.dir, "home"),
    XDG_CONFIG_HOME: join(home.dir, "config"),
  });
  delete process.env.FLEETD_CHANNEL;
});

afterAll(() => {
  release.stop(true);
  process.env = saved;
  home.done();
});

const old = (file: string) => {
  writeFileSync(file, "#!/bin/sh\necho fleetd 0.9.1\n", { mode: 0o755 });
  return file;
};

test("with no services it replaces the binary it runs as and the installer's copy, and names an older fleetd ahead on PATH", async () => {
  const bins = ["installed", "elsewhere", "shadow", "linked"].map((d) => join(home.dir, d));
  for (const d of bins) mkdirSync(d, { recursive: true });
  const [installedDir, elsewhereDir, shadowDir, linkedDir] = bins as [string, string, string, string];
  const installer = old(join(installedDir, "fleetd"));
  const exe = old(join(elsewhereDir, "fleetd"));
  const shadow = old(join(shadowDir, "fleetd"));
  symlinkSync(installer, join(linkedDir, "fleetd"));
  process.env.PATH = `${shadowDir}:${linkedDir}:/usr/bin:/bin`;
  const said: string[] = [];
  const [log, error] = [console.log, console.error];
  console.log = (line: string) => void said.push(line);
  console.error = (line: string) => void said.push(line);
  try {
    await run({ check: false, now: true }, { exe, installer });
  } finally {
    [console.log, console.error] = [log, error];
  }
  expect(readFileSync(exe)).toEqual(Buffer.from(build));
  expect(readFileSync(installer)).toEqual(Buffer.from(build));
  expect(readFileSync(shadow, "utf8")).toContain("0.9.1");
  expect(said.join("\n")).toContain(`ln -sf ${installer} ${shadow}`);

  // The shadow gone, the shell runs the installer's copy through its link: nothing more to say.
  process.env.PATH = `${linkedDir}:/usr/bin:/bin`;
  said.length = 0;
  console.log = (line: string) => void said.push(line);
  console.error = (line: string) => void said.push(line);
  try {
    await run({ check: false, now: true }, { exe, installer });
  } finally {
    [console.log, console.error] = [log, error];
  }
  expect(said.join("\n")).not.toContain("ln -sf");
});
