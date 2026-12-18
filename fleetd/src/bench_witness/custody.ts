import { lstat, readFile, rmdir } from "node:fs/promises";
import { isDeepStrictEqual as same } from "node:util";
import { privateHash, privatePolicy, type PrivateAssignment, type PrivateGit } from "../bench_git/index.ts";
import { requireBench } from "../hub/train/bench_store.ts";
import type { Ledger } from "./ledger.ts";
import { type Journal, sha256 } from "./store.ts";

const pins = ["image", "config", "storage", "admin", "credentials", "routes", "recipients", "capabilities", "policy",
  "events", "retention", "git", "copies"] as const;
export type Controls = Record<typeof pins[number], string>;
type History = { identitySha256: string; journalSha256: string; serviceSha256: string; controlsSha256: string;
  controlTip: string | null; artifacts: Record<string, string> };
type HeldHistory = { held: true; identitySha256: string; journalSha256: string | null; serviceSha256: string; controlTip: string | null };
type Disposition = { identitySha256: string; copies: Controls["copies"]; credentials: string; routes: string;
  revoked: boolean; routesStopped: boolean; destroyed: boolean; hubStopped: boolean; remaining: string[] };
type Checkpoint = { checkout: "removed" | "retained"; stopped: boolean; empty: boolean; relayDrained: boolean;
  emptyAfterDrain: boolean; terminalSha256: string; observedSha256: string };
type Closeout = { history: History | HeldHistory; checkpoint: Checkpoint; usage: { identitySha256: string; reconciled: boolean; digest: string }; lateEffects: string[] };

export interface Custody {
  signal: AbortSignal;
  measure(): Promise<Controls>;
  export(history: History): Promise<{ history: History; sourcesSha256: string }>;
  revokeAndRemove(identitySha256: string): Promise<Disposition>;
  quarantine(identitySha256: string): Promise<{ identitySha256: string; revoked: boolean; routesStopped: boolean; hubStopped: boolean; copiesIsolated: boolean }>;
  reconcile(history: History | HeldHistory): Promise<Closeout>;
}

const digest = (value: string) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

export async function pin(identity: PrivateAssignment, custody: Custody, journal: Journal) {
  const controls = structuredClone(await custody.measure());
  requireBench(pins.every(key => digest(controls[key])) && controls.git === sha256(await readFile("/usr/bin/git")));
  const inventory = privatePolicy(privateHash(controls));
  requireBench(identity.policySha256 === privateHash(inventory));
  await journal.retain("controls", { identity, controls });
  await journal.record(1, "policy", { inventory });
  return controls;
}

async function absent(path: string) {
  try { await lstat(path); } catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT"; }
  return false;
}

export async function retireTrial(custody: Custody, controls: Controls, service: PrivateGit, ledger: Ledger, journal: Journal,
  submission: number, snapshotSha256: string, directory: string, scratch: string, check: () => Promise<void>,
  captureLedger: (raw: Uint8Array) => Promise<string>) {
  const { identitySha256 } = journal;
  const history = async () => ({ identitySha256, journalSha256: await journal.verify(), serviceSha256: privateHash(ledger.events),
    controlsSha256: privateHash(controls), controlTip: journal.controlTip, artifacts: await journal.inventory() });
  const prefix = await history();
  requireBench(prefix.artifacts[`snapshot-${submission}`] === snapshotSha256);
  const index = await journal.control("export", prefix, check, () => custody.export(structuredClone(prefix)));
  requireBench(same(index.history, prefix) && index.sourcesSha256 === privateHash(prefix));
  const evidenceSha256 = await journal.retain("export", index);
  await journal.record(submission, "export", { evidenceSha256, snapshotSha256 });
  ledger.matches(await service.observer.snapshot());
  await check();
  const copies = await journal.control("revokeAndRemove", { evidenceSha256, snapshotSha256 }, check, async () => {
    await journal.inventory();
    await check();
    ledger.authorize({ actor: "retirement", op: "destroy", args: {} });
    await service.destroy(async bytes => {
      const digest = await journal.retain("raw-ledger", bytes);
      requireBench(await captureLedger(bytes) === digest);
      requireBench((await journal.inventory())["raw-ledger"] === digest);
      await check();
      return digest;
    });
    ledger.complete();
    requireBench(await absent(directory));
    await journal.retain("destruction", { identitySha256, ledgerSha256: (await journal.inventory())["raw-ledger"],
      result: ledger.events.at(-1), removedAtMs: Date.now() });
    await rmdir(scratch);
    requireBench(await absent(scratch));
    return custody.revokeAndRemove(identitySha256);
  });
  const retired = { revoked: true, routesStopped: true, destroyed: true };
  requireBench(same(copies, { ...retired, identitySha256, copies: controls.copies, credentials: controls.credentials,
    routes: controls.routes, hubStopped: true, remaining: [] }));
  const copiesSha256 = await journal.retain("copies", copies);
  await journal.record(submission, "retirement", { ...retired, copiesSha256 });
  const expected = await history();
  const receipt = await custody.reconcile(structuredClone(expected));
  const { checkpoint, usage, lateEffects } = receipt;
  requireBench(same(receipt.history, expected) && same(lateEffects, []) && usage.identitySha256 === identitySha256 &&
    usage.reconciled === true && digest(usage.digest) && ["removed", "retained"].includes(checkpoint.checkout) &&
    checkpoint.stopped === true && checkpoint.empty === true && checkpoint.relayDrained === true && checkpoint.emptyAfterDrain === true &&
    digest(checkpoint.terminalSha256) && checkpoint.observedSha256 === checkpoint.terminalSha256);
  await journal.retain("receipt", receipt);
  await check();
  const tip = await journal.record(submission, "closeout", { checkpointSha256: privateHash(checkpoint), usageSha256: privateHash(usage),
    historySha256: privateHash(expected), lateEffects });
  await journal.retain("terminal", { identitySha256, tip, journalSha256: await journal.verify() });
}
