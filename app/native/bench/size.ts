/**
 * What each step does to the bench window's size: `bun bench/size.ts [steps|features|<name>…] [--json FILE]`, from
 * app/native. Every build is this commit's window with one thing changed, in a target folder of one of three workers,
 * so a step reuses what it shares with the one before. Sizes are the program as cargo leaves it, and that file as xz
 * and zstd at their hardest: what a download holds.
 */
import { parseArgs } from "node:util";

interface Build {
  readonly name: string;
  /** Over Cargo.toml's release profile. */
  readonly profile?: Record<string, string>;
  /** Features of bench/window: its default list when absent. */
  readonly features?: ReadonlyArray<string>;
  readonly rustflags?: string;
  /** The standard library built with the rest, from the pinned toolchain's own source. */
  readonly std?: "size" | "size, no panic words";
}

const root = new URL("..", import.meta.url).pathname;
const { values, positionals } = parseArgs({ allowPositionals: true, options: { json: { type: "string" } } });

const manifest = Bun.TOML.parse(await Bun.file(`${root}bench/window/Cargo.toml`).text()) as { features: Record<string, string[]> };
const app = manifest.features["default"] ?? [];

const plain = { OPT_LEVEL: "3", LTO: "off", CODEGEN_UNITS: "16", PANIC: "unwind", STRIP: "none" };
const linux = process.platform === "linux";
const packed = linux ? "-Clink-arg=-Wl,-z,pack-relative-relocs" : "";
const folded = linux ? "-Clink-arg=-Wl,--icf=all" : "";
const untabled = "-Cforce-unwind-tables=no";
/** Each one is the one before with one thing more. */
const steps: Build[] = [
  { name: "cargo's release", profile: plain },
  { name: "+ strip", profile: { ...plain, STRIP: "symbols" } },
  { name: "+ fat LTO, one unit", profile: { ...plain, STRIP: "symbols", LTO: "fat", CODEGEN_UNITS: "1" } },
  { name: "+ opt-level s", profile: { PANIC: "unwind", OPT_LEVEL: "s" } },
  { name: "+ opt-level z", profile: { PANIC: "unwind" } },
  { name: "+ panic abort", profile: {} },
  { name: "+ no unwind tables", rustflags: untabled },
  ...(linux ? [{ name: "+ packed relocations", rustflags: `${untabled} ${packed}` }, { name: "+ same code folded", rustflags: `${untabled} ${packed} ${folded}` }] : []),
  { name: "+ std for size", rustflags: `${untabled} ${packed} ${folded}`, std: "size" },
  { name: "+ std without panic words", rustflags: `${untabled} ${packed} ${folded}`, std: "size, no panic words" },
];
/** The app's list less one, then with what Rune would have added. */
const features: Build[] = [
  ...app.map((f) => ({ name: `without ${f}`, features: app.filter((g) => g !== f) })),
  { name: "with embedded-fonts", features: [...app, "embedded-fonts"] },
  { name: "with Rune's defaults", features: [...app, "rune-default"] },
];

const all = [...steps, ...features];
const wanted = positionals.length === 0 ? all : positionals.flatMap((p) => (p === "steps" ? steps : p === "features" ? features : all.filter((b) => b.name === p)));

const compressed = async (tool: string[], file: string) => (await new Response(Bun.spawn([...tool, file], { stdout: "pipe" }).stdout).arrayBuffer()).byteLength;

const build = async (b: Build, worker: number) => {
  const target = `${root}target/size-${worker}`;
  const env: Record<string, string | undefined> = { ...process.env, CARGO_TARGET_DIR: target, RUSTFLAGS: (b.rustflags ?? "").trim() };
  for (const [key, value] of Object.entries(b.profile ?? {})) env[`CARGO_PROFILE_RELEASE_${key}`] = value;
  const args = ["build", "--release", "--locked", "-p", "bench-window", "--no-default-features", "--features", (b.features ?? app).join(",")];
  let out = `${target}/release/bench-window`;
  if (b.std !== undefined) {
    // -Z needs the nightly switch; the compiler stays the pinned stable one.
    env["RUSTC_BOOTSTRAP"] = "1";
    const triple = /host: (\S+)/u.exec(await new Response(Bun.spawn(["rustc", "-vV"], { cwd: root, stdout: "pipe" }).stdout).text())?.[1] ?? "";
    const silent = b.std !== "size";
    if (silent) env["RUSTFLAGS"] += " -Zunstable-options -Cpanic=immediate-abort";
    args.push("--target", triple, `-Zbuild-std=std${silent ? "" : ",panic_abort"}`, "-Zbuild-std-features=optimize_for_size");
    out = `${target}/${triple}/release/bench-window`;
  }
  const began = Date.now();
  const cargo = Bun.spawn(["cargo", ...args], { cwd: root, env, stdout: "ignore", stderr: "pipe" });
  const said = await new Response(cargo.stderr).text();
  if ((await cargo.exited) !== 0) return { name: b.name, failed: said.split("\n").filter((l) => l.startsWith("error")).slice(0, 3).join(" ") };
  const kept = `${target}/${b.name.replaceAll(/[^a-z0-9]+/giu, "-")}`;
  await Bun.write(kept, Bun.file(out));
  const [xz, zst] = await Promise.all([compressed(["xz", "-9e", "-kc"], kept), compressed(["zstd", "--ultra", "-22", "-kcq"], kept)]);
  return { name: b.name, bytes: Bun.file(kept).size, xz, zst, seconds: Math.round((Date.now() - began) / 1000) };
};

type Row = Awaited<ReturnType<typeof build>>;
const rows: Row[] = [];
const queue = [...wanted];
const worker = async (n: number) => {
  for (let b = queue.shift(); b !== undefined; b = queue.shift()) {
    const row = await build(b, n);
    rows.push(row);
    console.log(JSON.stringify(row));
    if (values.json !== undefined) await Bun.write(values.json, `${JSON.stringify(rows, null, 2)}\n`);
  }
};
await Promise.all([0, 1, 2].map(worker));
