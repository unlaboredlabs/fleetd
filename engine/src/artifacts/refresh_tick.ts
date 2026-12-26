import { addJob, type Tx } from "../area.ts";

export const TICK = "artifacts.memory_refresh";
export const TICK_SECONDS = 60;

export async function wakeRefresh(tx: Tx): Promise<void> {
  const [timer] = await tx<{ job_id: string; parked: boolean }[]>`
    select job_id, due_at > now() + make_interval(secs => ${TICK_SECONDS}) as parked
    from jobs where kind = ${TICK} and leased_until is null order by due_at limit 1 for update skip locked`;
  if (!timer) await addJob(tx, TICK, {}, TICK_SECONDS);
  else if (timer.parked) await tx`update jobs set due_at = now() + make_interval(secs => ${TICK_SECONDS}) where job_id = ${timer.job_id}`;
}
