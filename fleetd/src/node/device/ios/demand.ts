// Which simulators the warm pool keeps booted: the device types agents actually start (`mac sim start`, `--device`),
// weighed by how recently, so the pool learns that the agents' Mac's agents mostly ask for an "iPhone Duo" and keeps
// one booted rather than only the golden's plain iPhone. Kept in `<ios dir>/demand.json` through node restarts.
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeAtomic } from "../../secrets/files.ts";
import { iosDir } from "./wrapper.ts";

/** A device type on a runtime: what a pool member is, and what a start asks for. */
export type Kind = {
  deviceType: string;
  runtime: string;
  /** "iPhone Duo". */
  deviceTypeName: string;
  /** "iOS 27.2". */
  runtimeName: string;
  /** The screen's pixels per point. */
  scale: number;
};

/** A kind's key: its runtime and device type's identifiers. */
export const kindKey = (k: { deviceType: string; runtime: string }) => `${k.runtime} ${k.deviceType}`;

/** What a simulator of the kind is called to its agent: "iPhone Duo on iOS 27.2". */
export const kindName = (k: Kind) => `${k.deviceTypeName} on ${k.runtimeName}`;

/** A start a day ago weighs half a start now. */
export const HALF_LIFE = 24 * 3_600_000;
/** The starts kept; older ones weigh next to nothing anyway. */
const KEPT = 200;
/** A kind gets a warm simulator of its own once it is this share of recent starts. */
export const MIN_SHARE = 0.15;

type Start = Kind & { at: number };

export const demandPath = (home: string) => join(iosDir(home), "demand.json");

/** The kinds agents started, newest last, read from and written to `demand.json`. */
export class Demand {
  private starts: Start[] = [];

  constructor(private readonly path: string | undefined) {
    if (!path) return;
    try {
      const read = JSON.parse(readFileSync(path, "utf8")) as Start[];
      if (Array.isArray(read)) this.starts = read.filter((s) => typeof s?.deviceType === "string" && typeof s.runtime === "string" && Number.isFinite(s.at));
    } catch {
      // None yet.
    }
  }

  /** A start of `kind` at `now`. */
  record(kind: Kind, now: number): void {
    this.starts.push({ ...kind, at: now });
    if (this.starts.length > KEPT) this.starts.splice(0, this.starts.length - KEPT);
    if (!this.path) return;
    try {
      mkdirSync(dirname(this.path), { recursive: true });
      writeAtomic(this.path, JSON.stringify(this.starts));
    } catch (e) {
      console.warn(`${new Date().toISOString()} WARN the iOS simulators' demand was not written {"error":${JSON.stringify(String(e))}}`);
    }
  }

  /** Each kind started, its newest description, and its weight at `now`: heaviest first. */
  weights(now: number): { kind: Kind; weight: number }[] {
    const by = new Map<string, { kind: Kind; weight: number }>();
    for (const s of this.starts) {
      const { at: _at, ...kind } = s;
      const weight = 0.5 ** (Math.max(now - s.at, 0) / HALF_LIFE);
      const had = by.get(kindKey(s));
      by.set(kindKey(s), { kind, weight: (had?.weight ?? 0) + weight });
    }
    return [...by.values()].sort((a, b) => b.weight - a.weight);
  }
}

/**
 * The kinds the pool keeps warm, `slots` of them, in the order it boots them: one of each kind that is at least
 * MIN_SHARE of the weight (the heaviest first), then the rest of the slots by weight, each to the kind with most weight
 * per warm simulator it would have (D'Hondt). With no starts yet, `fallback` (the golden's kind) in every slot.
 */
export function plan(weights: { kind: Kind; weight: number }[], slots: number, fallback: Kind): Kind[] {
  if (slots <= 0) return [];
  const total = weights.reduce((sum, w) => sum + w.weight, 0);
  const eligible = total > 0 ? weights.filter((w, i) => i === 0 || w.weight / total >= MIN_SHARE) : [];
  if (eligible.length === 0) return Array.from({ length: slots }, () => fallback);
  const out = eligible.slice(0, slots).map((w) => w.kind);
  const seats = new Map(out.map((k) => [kindKey(k), 1]));
  while (out.length < slots) {
    let best = eligible[0]!;
    let bestQuotient = -1;
    for (const w of eligible) {
      const q = w.weight / ((seats.get(kindKey(w.kind)) ?? 0) + 1);
      if (q > bestQuotient) {
        best = w;
        bestQuotient = q;
      }
    }
    out.push(best.kind);
    seats.set(kindKey(best.kind), (seats.get(kindKey(best.kind)) ?? 0) + 1);
  }
  return out;
}

/** What `plan` asks for that `warm` (kind keys, booting ones too) lacks, in plan order; and the warm keys over plan. */
export function gaps(planned: Kind[], warm: string[]): { missing: Kind[]; surplus: string[] } {
  const left = [...warm];
  const missing: Kind[] = [];
  for (const k of planned) {
    const i = left.indexOf(kindKey(k));
    if (i >= 0) left.splice(i, 1);
    else missing.push(k);
  }
  return { missing, surplus: left };
}
