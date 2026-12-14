import type { ComputerChoice, ComputerImage, ComputerPick } from "../../../shared/contracts";
import { age } from "../live/when";
import { fmtBytes } from "../time/format";
import { sizeWord } from "../../../shared/billing";
import { FLEETD } from "../../../shared/provided";

export type ImageLine = { readonly text: string; readonly tone: "quiet" | "danger" };

const ago = (iso: string | undefined, nowMs: number): string | null => {
  const t = iso === undefined ? Number.NaN : Date.parse(iso);
  if (Number.isNaN(t)) return null;
  const a = age(nowMs - t);
  return a === "<1m" ? "just now" : `${a} ago`;
};

/**
 * A building or failed image may still have an older one serving, built at `builtAt`.
 */
export function imageLine(image: ComputerImage, nowMs: number): ImageLine {
  const built = ago(image.builtAt, nowMs);
  const size = image.bytes === undefined ? null : fmtBytes(image.bytes);
  const last = built === null ? null : `last built ${built}`;
  if (image.state === "building") return { text: ["Building…", last].filter(Boolean).join(" · "), tone: "quiet" };
  if (image.state === "failed") {
    const failed = ago(image.failedAt, nowMs);
    return { text: [failed === null ? "Failed" : `Failed ${failed}`, last].filter(Boolean).join(" · "), tone: "danger" };
  }
  if (built === null) return { text: "Not built yet", tone: "quiet" };
  return { text: [`Built ${built}`, size].filter(Boolean).join(" · "), tone: "quiet" };
}

// Open: a newer hub may keep it somewhere this build has no words for.
const WHERE: Partial<Record<string, string>> = {
  boat: `saved on ${FLEETD}`,
};

/** Where the image is kept, for the row's hover: "a snapshot at fleetd's computers". */
export const whereOf = (image: ComputerImage | undefined): string | null => (image?.where === undefined ? null : (WHERE[image.where] ?? null));

/** The pick's value in the Runs on select: AUTO for none, else `<kind>:<cpu>:<memGb>`. */
export const AUTO = "auto";
/** Runs on's hover: where the agents the lead starts run. Leads run wherever the workspace has room. */
export const runsOnHint = (_machineId?: string, _name?: string, _cloud = false): string =>
  "Where the agents the lead starts run.";

export const pickValue = (p: Pick<ComputerChoice, "kind" | "cpu" | "memGb"> | undefined): string => (p ? `${p.kind}:${p.cpu}:${p.memGb}` : AUTO);

/** Why options can't be used now, said once under the last of them, with the command that fixes it when there is one. */
export type PickNote = { why: string; fix?: string };

/** One option of the Runs on select: each real machine the bot may have, as the hub words it; one that can't be used
 * now is disabled and says why, never greyed out alone. Options side by side that can't for the same reason (a
 * provider's every size) say it once, as the last one's `note`. */
export type PickOption = { value: string; label: string; why?: string; pick?: ComputerPick; note?: PickNote };

/**
 * The Runs on select's options: Automatic (no pick: placed and sized as by default), then the hub's choices in its
 * order. Null when there is nothing to pick and nothing picked (a hub whose bots run on their machine, no provider
 * connected, or a hub too old to say): no row then. On a fleetd cloud team (`cloud`) every choice is one of fleetd's
 * computers, so each reads as its size alone ("4 CPU · 8 GB"), never its provider's name.
 */
export function pickOptions(settings: { computer?: ComputerPick; computers?: ComputerChoice[] }, cloud = false): PickOption[] | null {
  const choices = settings.computers;
  if (choices === undefined || (choices.length === 0 && settings.computer === undefined)) return null;
  return [
    { value: AUTO, label: "Automatic" },
    ...choices.map((c, i) => {
      const why = c.unavailable;
      const last = choices[i + 1]?.unavailable !== why;
      return {
        value: pickValue(c),
        label: cloud ? sizeWord(c) : c.label,
        ...(why ? { why } : {}),
        pick: { kind: c.kind, cpu: c.cpu, memGb: c.memGb },
        ...(why && last ? { note: { why, ...(c.fix ? { fix: c.fix } : {}) } } : {}),
      };
    }),
  ];
}
