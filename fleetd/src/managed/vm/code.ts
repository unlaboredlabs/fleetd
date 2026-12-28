// The machine's program as the machine takes it: one bundled file on a small read-only disk (./image/init reads
// the whole disk as that file), so the image stays the same bytes while the program changes with fleetd.

/** Bundles `entry` and all it imports into the disk file at `path`. */
export async function codeDisk(entry: string, path: string): Promise<void> {
  const built = await Bun.build({ entrypoints: [entry], target: "bun" });
  // The program is the one file that is started; what a bundle may carry beside it isn't taken along.
  const text = built.success ? await built.outputs.find((output) => output.kind === "entry-point")!.text() : "";
  if (!text) throw new AggregateError(built.logs, `the machine's program didn't bundle: ${entry}`);
  // A disk is whole blocks: the rest of the last one is blank lines.
  await Bun.write(path, text + "\n".repeat((512 - (Buffer.byteLength(text) % 512)) % 512));
}
