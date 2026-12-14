// A request_secret env: or file: sink's value is kept in the vault and delivered from there (deliver.ts `toSink`).
// Its lead hears "stored" only once the sink's node holds it: until then, why not, and again when a retry lands.
import type { Hub } from "../api/hub.ts";
import { approvals } from "../approvals/index.ts";
import { undeliveredEvidence, undeliveredWhy } from "../approvals/outcome.ts";
import { isFingerprint } from "../approvals/sink.ts";
import type { ItemRow } from "./index.ts";

export const sinkTarget = (itemId: string) => `sink:${itemId}`;

/** What a sink's node did with a delivery: holds it (its fingerprint), or why it doesn't. */
export type SinkOutcome = { fingerprint: string } | { why: string };

/** Whether `row`'s sink machine holds it at its current version, as the hub last recorded its delivery. */
export function sinkHeld(hub: Hub, row: ItemRow): SinkOutcome {
  const m = row.meta.sink?.machineId ?? "";
  const d = hub.db.conn
    .query<{ version: number; fingerprint: string | null; error: string | null }, [string, string, string]>(
      "SELECT version, fingerprint, error FROM vault_deliveries WHERE item_id = ? AND machine_id = ? AND target = ?",
    )
    .get(row.itemId, m, sinkTarget(row.itemId));
  if (d?.version === row.version) {
    if (d.error !== null) return { why: d.error };
    if (d.fingerprint !== null) return { fingerprint: d.fingerprint };
  }
  return { why: `fleetd could not reach ${m} to deliver it` };
}

/**
 * The newest request for `row`'s sink, once stored, told what its delivery came to when that changes what its lead
 * was told: why it isn't on the machine (a new reason), or that it is now. A request still open is its submit's to tell.
 */
export async function sinkSettled(hub: Hub, row: ItemRow, outcome: SinkOutcome): Promise<void> {
  const sink = row.meta.sink;
  if (!sink) return;
  const a = approvals(hub);
  const name = `${sink.kind}:${sink.machineId}:${sink.path}`;
  const r = a.listQuiet({ kind: "secret", projectRef: { machineId: row.machineId!, projectId: row.projectId! } }).find((x) => x.secret?.sink === name && x.secret.key === sink.secretKey);
  if (r?.state !== "stored") return;
  const evidence = "fingerprint" in outcome ? `fingerprint ${outcome.fingerprint}` : undeliveredEvidence(row.meta.fingerprint ?? "", outcome.why);
  // Delivered as it already said, or refused for the reason it already gave: no news.
  if ("fingerprint" in outcome ? undeliveredWhy(r) === undefined : r.evidence === evidence) return;
  const told = a.quietly(() =>
    a.changeFrom(r.requestId, "stored", (x) => {
      x.evidence = evidence;
      if (x.secret && "fingerprint" in outcome && isFingerprint(outcome.fingerprint)) x.secret.fingerprint = outcome.fingerprint;
    }),
  );
  if (told) await a.deps.hub.wakeRequest(told);
}
