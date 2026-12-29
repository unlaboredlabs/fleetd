import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkUpload } from "../../src/transfer/import.ts";
import { exportOf, open, place, rewritten } from "./kit.ts";

const GiB = 1024 ** 3;

test("memory, skills and prompts together use the measured disk space when supplied", async () => {
  const hub = place();
  try {
    (await open(hub)).close();
    const text = "Example text.\n".repeat(35_000);
    for (let i = 0; i < 140; i++) {
      const dir = join(hub.home, "skills", "global", `manual-${i}`);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "SKILL.md"), `---\nname: manual-${i}\ndescription: A manual.\n---\nRead manual.txt.\n`);
      writeFileSync(join(dir, "manual.txt"), text);
    }
    await exportOf(hub, { secrets: false });
    const check = (disk?: number) => checkUpload(Bun.file(hub.file).stream(), GiB, disk);
    await expect(check()).rejects.toThrow("bytes of memory, skills and prompts");
    await expect(check(64 * 1024 ** 2)).rejects.toThrow("free disk space");
    expect((await check(GiB)).manifest.files.find((a) => a.area === "skills")?.files).toHaveLength(280);
  } finally {
    hub.done();
  }
});

test("a start with its own disk reads manifests up to the hub's limit", async () => {
  const hub = place();
  try {
    (await open(hub)).close();
    await exportOf(hub, { secrets: false });
    const file = join(hub.dir, "large.tar");
    // Cross the shared manifest limit without writing hundreds of thousands of files.
    await rewritten(hub.file, file, { manifest: (m) => { m.incomplete = ["x".repeat(64 * 1024 ** 2)]; } });
    await expect(checkUpload(Bun.file(file).stream())).rejects.toThrow("manifest.json is larger");
    expect((await checkUpload(Bun.file(file).stream(), GiB, GiB)).manifest.incomplete).toHaveLength(1);
  } finally {
    hub.done();
  }
});
