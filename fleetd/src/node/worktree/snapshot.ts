import snapshotScript from "./snapshot.sh" with { type: "text" };

/** A tree id on stdout, also usable inside the box's sh script. */
export const SNAPSHOT_TREE = `bash -s <<'SNAPSHOT'\n${snapshotScript}\nSNAPSHOT\n`;

/** Run the same script locally for a box's first copy or a push to the Mac. */
export async function snapshotTree(cwd: string, scratch?: string): Promise<string> {
  const child = Bun.spawn(["bash", "-c", snapshotScript], {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...(scratch && { TMPDIR: scratch }) },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
  if (code !== 0) throw new Error(`git snapshot failed: ${err.trim().slice(-600)}`);
  return out.trim();
}
