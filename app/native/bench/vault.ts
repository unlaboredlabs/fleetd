/**
 * Writes a fixture for today's app with the vault of the native app's scenes in it (`crates/ui/examples/scenes/vault.json`),
 * so that both show the same made-up items: `bun bench/vault.ts OUT.json`, then today's app with `FLEETD_FIXTURE`.
 * `bun bench/vault.ts OUT.json 2000` adds as many more to the team's list as the scene `vault-many` does.
 */
const here = import.meta.dir;
const [to, more = "0"] = process.argv.slice(2);
if (to === undefined) throw new Error("bun bench/vault.ts OUT.json [MORE]");
const fixture = await Bun.file(`${here}/../../desktop/fixtures/typical.json`).json();
const vault = await Bun.file(`${here}/../crates/ui/examples/scenes/vault.json`).json();
const { items } = vault.find((c: { tool: string; input: object }) => c.tool === "vault_list" && Object.keys(c.input).length === 0).outcome.output;
const few = items.length;
for (let i = 0; i < Number(more); i++) {
  const item = items[i % few];
  items.push({ ...item, itemId: `V${(0xa0000000 + i).toString(16).padStart(32, "0")}`, label: `${item.label} ${i}` });
}
const tools = new Set(vault.map((c: { tool: string }) => c.tool));
fixture.name = "vault";
fixture.state.features = [...(fixture.state.features ?? []), "vault", "vault_team"];
fixture.calls = [...vault, ...fixture.calls.filter((c: { tool: string }) => !tools.has(c.tool))];
await Bun.write(to, JSON.stringify(fixture));
