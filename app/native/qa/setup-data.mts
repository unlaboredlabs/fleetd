// The made-up workspaces setup.ts and setup-today.mts both show: today's fixtures, and what they lack for a step.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const fixtures = resolve(import.meta.dirname, "../../desktop/fixtures");
type Answer = { tool: string; input?: unknown; outcome: { ok: true; output: any } | { ok: false; error: { code: string; message: string; fix?: string } } };
type Fixture = { name: string; calls: Answer[] };

const storefront = { machineId: "devbox", projectId: "dcffccea-c5a7-40a6-940d-7f70239ffa22" };
const same = (input: unknown, of: object) => Object.entries(of).every(([k, v]) => (input as Record<string, unknown> | undefined)?.[k] === v);

/** By name: the fixture it is made from, and what is changed. */
const made: Record<string, [from: string, change: (f: Fixture) => void]> = {
  // A bot with a working copy whose changes were never committed.
  "bot-unsaved": [
    "typical",
    (f) => {
      for (const c of f.calls) {
        if (c.tool !== "project_settings_get" || !same(c.input, storefront) || !c.outcome.ok) continue;
        const { settings } = c.outcome.output;
        delete settings.worktreesUnknown;
        const dir = "/home/dev/.fleetd/node/worktrees/storefront";
        const copy = { sessionId: "3f0d3a55-0f5a-4d4e-9d0c-5a4b5b0c7a01", path: `${dir}/receipts`, branch: "receipts-in-local-time", uncommitted: true };
        settings.worktrees = { dir, baseBranch: "main", worktrees: [copy, { ...copy, path: `${dir}/tax`, branch: "tax-lines", uncommitted: false }] };
      }
      f.calls.push({ tool: "project_archive", outcome: { ok: true, output: { ok: true } } });
    },
  ],
};

/** Writes `names` as `<dir>/<name>.json`, which both apps read. */
export const write = (dir: string, names: readonly string[]) => {
  mkdirSync(dir, { recursive: true });
  for (const name of names) {
    const [from, change] = made[name] ?? [name, () => undefined];
    const fixture = JSON.parse(readFileSync(join(fixtures, `${from}.json`), "utf8")) as Fixture;
    fixture.name = name;
    change(fixture);
    writeFileSync(join(dir, `${name}.json`), JSON.stringify(fixture));
  }
};
