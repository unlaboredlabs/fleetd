import { loadOrCreateBoxKey } from "../identity.ts";
import { writeAtomic } from "../secrets/files.ts";
import { runGated, type SecretsContext } from "../secrets/index.ts";
import type { GatedRun } from "../wire.ts";

export type Job = {
  path: string;
  hubId: string;
  frame: GatedRun;
  context: Pick<SecretsContext, "home" | "machineId" | "roots">;
  useBoxKey: boolean;
};

export async function main(): Promise<number> {
  const { path, hubId, frame, context, useBoxKey } = (await Bun.stdin.json()) as Job;
  const boxKey = useBoxKey ? loadOrCreateBoxKey(context.home) : undefined;
  const result = await runGated(frame, { ...context, boxKey });
  writeAtomic(path, JSON.stringify({ hubId, result }));
  return 0;
}
