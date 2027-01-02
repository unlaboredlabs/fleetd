// A task whose run ended signed out: the person's own Google or ChatGPT sign-in it ran on was removed, and the
// workspace's key isn't theirs to go on on (the failure class `signed_out` on fleetd's computers, or a node's
// `#signedOut` on the team's own). It never fails for that: it waits queued, saying
// what it needs, until a sign-in or the workspace's key is there for it on its machine, then restarts in a fresh thread,
// whose launch takes the account as any launch does. None of its recoveries is used. The hub does the same (its
// hub/tasks/recovery.ts `SignedOut`, index.ts `reserve`); fleetd's own recovery doesn't know the class, so
// its decision is made here.
// - ./follow.ts `died` queues it with `recover` (`recovery.signature` "SignedOut").
// - ./tasks.ts `attempt` holds it queued while `waitsFor` says why (the queue is tried again every RETRY_SECONDS, so a
//   sign-in or the key saved, or members let use the key, starts it within a minute).
import type { Task, TaskRecovery } from "fleetd/contracts";
import { accountKey } from "fleetd/hub/claude_accounts/setup";
import { oneLine } from "fleetd/hub/tasks/render";
import * as recovery from "fleetd/hub/tasks/recovery";
import { isConnectionModel } from "fleetd/shared/connections";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { addJob, type Tx } from "../area.ts";
import { forEveryBot } from "../hidden.ts";
import { signinThere } from "../plugs/tasks.ts";
import { SIGNED_OUT_CLASS } from "../vault/signed_out_words.ts";

/** A sign-in, a key or the members' switch saved: the queue is tried now, so a task that waits for one goes on at
 * once, not at its next minute's try, and so are the messages held for want of a model on fleetd's computers
 * (src/leads/no_model.ts). Read lazily: the vault's tools that call it load before the tasks' starts. */
export const signinsChanged = (tx: Tx): Promise<void> => forEveryBot(tx, "a sign-in or key saved may start what waits for one in any bot", () => startWaiting(tx));

async function startWaiting(tx: Tx): Promise<void> {
  const [{ retryDue }, { sendHeldLater }, { leadProfileChanged }] = await Promise.all([import("./tasks.ts"), import("../chat/follow.ts"), import("../leads/fresh.ts")]);
  // Auto may resolve to another model. A failed switch can also proceed now.
  await leadProfileChanged(tx);
  await retryDue(tx);
  await sendHeldLater(tx, RUNNER_ID);
  // Held on a machine of the team's own, too, while an endpoint's models were all off.
  const own = await tx<{ on: string }[]>`select distinct coalesce(l.thread_machine, l.machine_id) as on from chat_messages c
    join leads l on l.machine_id = c.machine_id and l.project_id = c.project_id
    join machine_links k on k.machine_id = coalesce(l.thread_machine, l.machine_id) and k.connection_id is not null
    where c.held = 1 and coalesce(l.thread_machine, l.machine_id) <> ${RUNNER_ID}`;
  for (const { on } of own) await sendHeldLater(tx, on);
  const drafts = await tx`select distinct w.machine_id, w.project_id from workstreams w
    where w.state = 'open' and not (w.data ? 'brief') and not w.draft_retired
      and not exists (select 1 from leads l where l.machine_id = w.machine_id and l.project_id = w.project_id)
      and (exists (select 1 from lead_triggers t where t.machine_id = w.machine_id and t.project_id = w.project_id
        and t.trigger ->> 'kind' = 'intent' and t.trigger ->> 'workstreamId' = 'W' || w.n)
        or exists (select 1 from chat_activity a where a.machine_id = w.machine_id and a.project_id = w.project_id and a.source = 'lead_wait:W' || w.n))`;
  if (drafts.length) {
    const { START_WAITING_JOB } = await import("../leads/follow.ts");
    for (const draft of drafts) await addJob(tx, START_WAITING_JOB, { machineId: draft.machine_id, projectRef: { machineId: draft.machine_id, projectId: draft.project_id }, signIn: true });
  }
}

/** The recovery signature of a run ended signed out: however it is worded, the same twice in a row is the same death. */
export const SIGNED_OUT = "SignedOut";

/** Whether a thread's end event says signed out (its `error.class`). */
export const isSignedOut = (data: Record<string, unknown> | undefined): boolean => (data?.error as { class?: unknown } | undefined)?.class === SIGNED_OUT_CLASS;

/**
 * What a run ended signed out does (`decide` of a `SignedOut` death): queued at once to restart in a fresh
 * thread, using none of the budget, its start waiting for a sign-in or the key; the same a third time in a row is a
 * loop its lead decides on.
 */
export function decide(text: string, prior: TaskRecovery | undefined, nowMs: number): recovery.Action {
  const said = oneLine(text.trim() || "the sign-in it ran on was removed", 200);
  const streak = prior?.signature === SIGNED_OUT ? prior.streak + 1 : 1;
  if (streak > 2) return { kind: "escalate", why: `${said.replace(/\.$/, "")}, again in a fresh thread` };
  return {
    kind: "resume",
    recovery: {
      count: prior?.count ?? 0,
      max: prior?.max ?? recovery.RECOVERY_MAX,
      nodeLost: prior?.nodeLost ?? 0,
      lastCause: "failed",
      lastCauseText: said,
      signature: SIGNED_OUT,
      streak,
      nextAt: new Date(nowMs).toISOString(),
      ...(prior?.resumedAt !== undefined ? { resumedAt: prior.resumedAt } : {}),
      mode: "fresh",
    },
  };
}

/**
 * Why a task its sign-in's removal stopped still can't start on `machine`, in plain words with what to do; undefined
 * once it can: the order's starter's own sign-in is there, or the workspace's key is theirs to use there (the members'
 * switch included; a launch decides the same: src/vault/model_accounts.ts and claude_accounts.ts `forTask`). Read in
 * the start's transaction.
 */
export async function waitsFor(tx: Tx, task: Task, machine: string): Promise<string | undefined> {
  // Read lazily, as all below: ./tasks.ts reads this module's signature, and the placement and the vault's accounts
  // import the link area, which imports the tasks' starts (an import cycle at start).
  const { providerOf, taskModel } = await import("./model_provider.ts");
  // Moved to an added endpoint's model since: it needs no one's sign-in.
  if (isConnectionModel(await taskModel(tx, task))) return undefined;
  const other = await providerOf(tx, task);
  const provider = other ?? "claude";
  const got =
    other !== undefined
      ? await (await import("../vault/model_accounts.ts")).forTask(tx, other, task.workstreamId, machine)
      : await (await import("../vault/claude_accounts.ts")).forTask(tx, task.projectRef, task.workstreamId, machine);
  const gone = `waits for a sign-in: ${task.recovery?.lastCauseText ?? "the sign-in it ran on was removed"}`;
  if (got !== undefined && "message" in got) return `waits for a sign-in: ${got.message} ${got.fix}`;
  // On fleetd's computers a person's sign-in runs only while its copy there is kept (`signinThere`).
  if (got?.kind === "person" && machine === RUNNER_ID && !(await signinThere(tx, provider, accountKey(got)))) return gone;
  // None set up at all: a machine of the team's runs it on its own sign-in; fleetd's computers have none of Google's or
  // ChatGPT's (Claude's with none set up is the launch's own to refuse).
  if (got === undefined && machine === RUNNER_ID && other !== undefined) return gone;
  return undefined;
}
