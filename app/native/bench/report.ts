/**
 * A long report full of every block, as a fixture both apps read: the scenes' own report twelve times over, in place
 * of today's app's "dependency-sweep". `bun bench/report.ts <folder>` writes `artifacts-published.json` there; the
 * scene `files-report` reads the file in `FLEETD_FIXTURE`, today's app the folder in `FLEETD_FIXTURE_DIR`.
 */
const TIMES = 12;

export const report = async (to: string): Promise<void> => {
  const native = `${import.meta.dir}/..`;
  const fixture = await Bun.file(`${native}/../desktop/fixtures/artifacts-published.json`).json();
  const once = await Bun.file(`${native}/crates/ui/examples/scenes/report.md`).text();
  const content = Array.from({ length: TIMES }, () => once).join("\n\n");
  for (const { outcome } of fixture.calls) if (outcome?.output?.name === "dependency-sweep") outcome.output.content = content;
  await Bun.write(`${to}/artifacts-published.json`, JSON.stringify(fixture));
};

if (import.meta.main) await report(process.argv[2] ?? ".");
