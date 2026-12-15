import { lstat, readFile, unlink } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { storageAt } from "../storage.ts";
import { exec } from "../util.ts";

type Receipt = Map<string, string>;

async function ignored(root: string): Promise<string[]> {
  const result = await exec(["git", "-C", root, "ls-files", "--others", "--ignored", "--exclude-standard", "-z"], 30_000);
  if (result.error || result.stdout.includes("\ufffd")) throw new Error(`Could not verify ignored files in ${root}`);
  return result.stdout.split("\0").filter(Boolean);
}

async function stamp(path: string): Promise<string> {
  const info = await lstat(path, { bigint: true });
  return `${info.dev}:${info.ino}:${info.ctimeNs}:${info.size}`;
}

function receipts(root: string): Receipt {
  const row = storageAt(root)?.db.query<{ files: Uint8Array<ArrayBuffer> }, [string]>("SELECT files FROM storage_outputs WHERE root = ?").get(root);
  return new Map(row ? JSON.parse(new TextDecoder().decode(Bun.gunzipSync(row.files))) : []);
}

async function batches(paths: string[], visit: (path: string) => Promise<void>): Promise<void> {
  for (let offset = 0; offset < paths.length; offset += 64) await Promise.all(paths.slice(offset, offset + 64).map(visit));
}

export async function beforeSetup(root: string): Promise<Set<string> | undefined> {
  if (storageAt(root)?.entry(root)?.kind === "worktree") return new Set(await ignored(root));
}

export async function recordOutputs(root: string, before?: Set<string>): Promise<void> {
  const storage = storageAt(root);
  if (!storage) return;
  const files = receipts(root);
  const created = (await ignored(root)).filter((path) => before ? !before.has(path) : path.startsWith("target/"));
  await batches(created, async (path) => { files.set(path, await stamp(join(root, path))); });
  storage.db.run("INSERT OR REPLACE INTO storage_outputs VALUES (?, ?)", [root, Bun.gzipSync(Buffer.from(JSON.stringify([...files])))]);
}

async function localPackageCopy(root: string, path: string): Promise<boolean> {
  const match = /^(.*?)(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)\/(.+)$/.exec(path);
  if (!match) return false;
  const dir = join(root, match[1]!);
  const pkg = JSON.parse(await readFile(join(dir, "package.json"), "utf8"));
  const dependency = pkg.dependencies?.[match[2]!] ?? pkg.devDependencies?.[match[2]!];
  if (typeof dependency !== "string" || !dependency.startsWith("file:")) return false;
  const source = resolve(dir, dependency.slice(5), match[3]!);
  if (!source.startsWith(`${root}/`) || relative(root, source).split("/").includes("node_modules")) return false;
  if ((await exec(["git", "-C", root, "--literal-pathspecs", "ls-files", "--error-unmatch", "--", relative(root, source)], 30_000)).error) return false;
  const installed = join(root, path);
  if (!(await lstat(installed)).isFile() || !(await lstat(source)).isFile()) return false;
  return (await readFile(installed)).equals(await readFile(source));
}

export async function checkOutputs(root: string, ownerPath = root): Promise<{ held: boolean; warm: boolean; paths: string[] }> {
  const paths = await ignored(root);
  const storage = storageAt(ownerPath);
  const entry = storage?.entry(ownerPath);
  const files = receipts(root);
  const known = new Set<string>();
  await batches(paths, async (path) => {
    if (files.has(path) && files.get(path) === await stamp(join(root, path))) known.add(path);
  });
  const packages = paths.filter((path) => !known.has(path) && path.split("/").includes("node_modules"));
  for (const path of packages) {
    if (!await localPackageCopy(root, path).catch(() => false)) break;
    known.add(path);
  }
  const unknown = paths.filter((path) => !known.has(path));
  const held = unknown.length > 0 && !(entry && storage?.releaseIgnored(entry.owner));
  if (held && entry && !storage?.held(entry.owner)) {
    await batches([...known], async (path) => {
      const file = join(root, path);
      await unlink(file);
      console.info(`Storage freed ${file}`);
    });
  }
  return { held, warm: !unknown.some((path) => path.startsWith("target/")), paths: unknown.map((path) => join(root, path)) };
}
