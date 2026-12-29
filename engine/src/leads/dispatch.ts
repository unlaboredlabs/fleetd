import type { ChatMessage, ProjectRef, ThreadRef } from "fleetd/contracts";
import { modelAccountKey } from "fleetd/hub/claude_accounts/setup";
import type { Clock } from "fleetd/shared/clock";
import { isConnectionModel } from "fleetd/shared/connections";
import { joinsTurn, personGroup, routineGroup } from "fleetd/shared/lead_groups";
import { CAP_ACCOUNT_SLOTS, CAP_MODEL_TURN_ACCOUNT, CAP_ROUTINE_JOINS, CAP_TURN_ACCOUNT } from "fleetd/shared/node_link";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import type { Tx } from "../area.ts";
import { recordActivity } from "../chat/activity.ts";
import { byId, reminderWait, retell, setDelivery } from "../chat/messages.ts";
import { offClaude, providerOfModel } from "../tasks/model_provider.ts";
import { computerRuns, computerSessions } from "../plugs.ts";
import { chatRequestId, machineBack, type SendOpts } from "../tasks/queue/index.ts";
import { held, hold, waitingOnLimit } from "../tasks/usage/usage.ts";
import { setup as claudeSetup, whoseForLead } from "../vault/claude_accounts.ts";
import { continuation, turnAccount } from "../vault/turn_account.ts";
import { setup as modelSetup } from "../vault/model_accounts.ts";
import { workstreamGet } from "../orders/workstreams.ts";
import { active, type Origin, ownRequestId } from "./requester.ts";

export function directPerson(message: ChatMessage): string | undefined {
  if (message.author !== "human" || message.history !== undefined || message.client === "share" || message.client === "shortcuts") return;
  return message.person?.personId;
}

/** Sole active human directly answered by `origin` (direct chat or live human steer — never timed wakes, orders, background news, or relays). */
export async function directTurnPerson(tx: Tx, project: ProjectRef, origin?: Origin): Promise<string | undefined> {
  if (!origin) return;
  if (origin.kind === "steer") return origin.personId ?? undefined;
  if (origin.kind !== "chat" || !origin.messageIds.length) return;
  const numbers = origin.messageIds.map((id) => (/^m[1-9]\d{0,15}$/.test(id) ? Number(id.slice(1)) : 0));
  const messages = await tx<{ data: ChatMessage }[]>`select data from chat_messages
    where machine_id = ${project.machineId} and project_id = ${project.projectId}
      and n = any(${tx.array(numbers, "int8")})`;
  if (messages.length !== numbers.length) return;
  const person = directPerson(messages[0]!.data);
  if (!person) return;
  if (messages.some(({ data }) => !origin.messageIds.includes(data.messageId) || data.turnStopped === true || directPerson(data) !== person)) return;
  return person;
}

export const NO_ASKER = "Waiting for the person who asked: the original sender is unknown.";

export async function payer(tx: Tx, project: ProjectRef, origin?: Origin): Promise<string | null | undefined> {
  if (origin?.kind === "steer" || origin?.kind === "scheduled") return origin.personId ?? undefined;
  if (origin?.kind === "chat" || origin?.kind === "unknown" && origin.asked?.length) {
    const ids = origin.kind === "chat" ? origin.messageIds.filter(id => !origin.carried?.includes(id)) : origin.asked!;
    const [message] = await tx<{ data: ChatMessage }[]>`select data from chat_messages
      where machine_id = ${project.machineId} and project_id = ${project.projectId}
        and n = any(${tx.array(ids.map(id => Number(id.slice(1))), "int8")}) and not (data ? 'history')
        order by (data ->> 'author' = 'human') desc, n limit 1`;
    if (origin.kind === "unknown" && !message) return null;
    if (message?.data.author !== "human") return;
    return message.data.person?.personId;
  }
  if (origin?.kind === "order") return (await workstreamGet(tx, origin.workstreamId))?.startedBy?.personId;
  if (origin?.kind === "background" && origin.payerOrder) return (await workstreamGet(tx, origin.payerOrder))?.startedBy?.personId;
  if (origin?.kind === "background" && origin.continuations?.length) {
    const starters = await tx<{ person: string | null }[]>`select distinct data #>> '{startedBy,personId}' as person from workstreams
      where machine_id = ${project.machineId} and project_id = ${project.projectId} and 'W' || n = any(${tx.array(origin.continuations, "text")})`;
    if (starters.length === 1) return starters[0]!.person ?? undefined;
  }
}

const groupOf = (project: ProjectRef, person: string) =>
  new Bun.CryptoHasher("sha256").update(JSON.stringify([project.machineId, project.projectId, person])).digest("hex");

/** The person whose message or steer `origin` alone is, as the group their runs share; none for anything else. */
export async function leadGroup(tx: Tx, project: ProjectRef, origin?: Origin, launch = false): Promise<string | undefined> {
  let person: string | undefined;
  if (origin?.kind === "steer") person = origin.personId;
  else if (origin?.kind === "chat" && !origin.carried?.length && origin.messageIds.length) {
    const numbers = origin.messageIds.map((id) => /^m[1-9]\d{0,15}$/.test(id) ? Number(id.slice(1)) : 0);
    const messages = await tx<{ data: ChatMessage }[]>`select data from chat_messages
      where machine_id = ${project.machineId} and project_id = ${project.projectId} and held = ${launch ? 1 : 0}
        and n = any(${tx.array(numbers, "int8")})`;
    if (messages.length !== numbers.length) return;
    person = directPerson(messages[0]!.data);
    if (messages.some(({ data }) => !origin.messageIds.includes(data.messageId) || directPerson(data) !== person)) return;
  }
  return person && groupOf(project, person);
}

/**
 * The group a run goes to its session with (fleetd's shared/lead_groups.ts): a person's, or background work's with
 * whose it is, so that person's message may join its turn. None for work of several people, and for a confirmed
 * automation's run where the checker asks: a message in it would end the go-ahead its person gave it. None for work a
 * new mail started: nothing goes out from its turn (requester.ts `fromMail`), so a person's word gets a turn of its own.
 */
export async function wireGroup(tx: Tx, project: ProjectRef, origin?: Origin, launch = false): Promise<string | undefined> {
  if (origin?.kind !== "order" && origin?.kind !== "background") return leadGroup(tx, project, origin, launch);
  const orders = origin.kind === "order" ? [origin.workstreamId] : [...(origin.continuations ?? []), ...(origin.payerOrder ? [origin.payerOrder] : [])];
  const people = new Set(origin.kind === "background" ? origin.funding : []);
  if (orders.length) {
    const rows = await tx<{ person: string | null; confirmed: boolean; mail: boolean }[]>`select w.data #>> '{startedBy,personId}' as person, w.from_mail as mail,
        exists (select 1 from automation_runs ar join automations a on a.automation_id = ar.automation_id
          where ar.run_id = w.client_request_id and ar.state = 'running' and a.data -> 'confirmed' = 'true'::jsonb
            and not exists (select 1 from project_approvals s where s.machine_id = w.machine_id and s.project_id = w.project_id and s.mode in ('ask', 'yolo'))) as confirmed
      from workstreams w where w.machine_id = ${project.machineId} and w.project_id = ${project.projectId}
        and w.n = any(${tx.array(orders.map((id) => Number(id.slice(1))), "int8")})`;
    if (rows.some((row) => row.mail || (origin.kind === "order" && row.confirmed))) return;
    for (const row of rows) people.add(row.person);
  }
  people.delete(null);
  if (people.size > 1) return;
  const [owner] = people;
  return routineGroup(owner ? groupOf(project, owner) : undefined);
}

/** Whether a turn that holds inputs of the groups `turn` takes one of `group`, as its host rules it (the node's
 * runner/host/lead_inputs.ts): a person's plain send, their own turn (./own_turn.ts), never joins background work. */
export const joins = (mode: SendOpts["mode"], group: string | undefined, turn: (string | undefined)[]): boolean =>
  joinsTurn(group, turn) && (mode === "boundary" || !personGroup(group) || turn.every(personGroup));

export async function linkedAccepted(tx: Tx, thread: ThreadRef, run: string): Promise<void> {
  if (thread.machineId === RUNNER_ID) return;
  await tx`update leads set linked_dispatch = case when exists (
      select 1 from threads where machine_id = ${thread.machineId} and thread_id = ${thread.threadId} and tracked ->> 'runId' = ${run}
    ) then null else ${run} end
    where thread_id = ${thread.threadId} and coalesce(thread_machine, machine_id) = ${thread.machineId}`;
}

export async function turnRoute(tx: Tx, thread: ThreadRef, project: ProjectRef, person?: string | null, clock?: Clock): Promise<{ wait?: string; key?: string; moved?: boolean; send?: SendOpts }> {
  if (person === null) return { wait: NO_ASKER };
  const [current] = await tx<{ model: string; account: string | null; capabilities: string[] | null }[]>`
    select coalesce(h.summary ->> 'model', t.data ->> 'model', case when l.profile_launched is json object then l.profile_launched::jsonb ->> 'model' end, '') as model, a.account,
      m.capabilities
    from leads l left join machine_links m on m.machine_id = ${thread.machineId}
    left join threads t on t.machine_id = ${thread.machineId} and t.thread_id = l.thread_id
    left join ${computerSessions(tx)} h on ${thread.machineId} = ${RUNNER_ID} and h.session_id = l.thread_id
    left join thread_accounts a on a.machine_id = ${thread.machineId} and a.thread_id = l.thread_id
    where l.machine_id = ${project.machineId} and l.project_id = ${project.projectId} and l.thread_id = ${thread.threadId}`;
  if (!current) return {};
  // On an added endpoint: its key is the workspace's, so only that endpoint's limit holds a turn.
  if (isConnectionModel(current.model) || current.account?.startsWith("@")) return clock ? { wait: await hold(tx, clock, thread) } : {};
  const stored = current.account?.split(":")[0];
  const provider = current.model ? providerOfModel(current.model) : stored === "openai" || stored === "google" || stored === "xai" ? stored : undefined;
  const setup = provider ? await modelSetup(tx, provider) : await claudeSetup(tx);
  const next = setup.runsOn(whoseForLead(person, setup), thread.machineId, current.account ?? undefined);
  if (next.kind === "refused") return { wait: next.message };
  if (next.kind !== "account") {
    if (current.account?.split(":").at(-1)?.startsWith("p_")) {
      const key = setup.words.account({ kind: "hub" }).replace(/^The/, "the");
      return { wait: `Waiting for ${key} or the owner's sign-in.` };
    }
    if (clock) return { wait: await hold(tx, clock, thread) };
    return {};
  }
  const key = modelAccountKey(provider ?? "claude", next.account);
  const moved = key !== (current.account ?? "");
  if (clock) {
    const pause = moved ? await held(tx, clock, thread.machineId, key) : await hold(tx, clock, thread);
    if (pause) return { wait: await waitingOnLimit(tx, key, pause) };
  }
  if (next.account.kind === "person" && next.account.accountId && !current.capabilities?.includes(CAP_ACCOUNT_SLOTS)) return { wait: "Update fleetd on this computer to run work on this account." };
  if (!current.capabilities?.includes(provider ? CAP_MODEL_TURN_ACCOUNT : CAP_TURN_ACCOUNT)) {
    if (moved) return { wait: "fleetd on this computer is too old to run this turn on the account of who asked for it. Update fleetd on it: the turn goes in once it runs the new one." };
    return {};
  }
  return { key, moved, send: turnAccount(setup, next.account, thread.machineId, current.capabilities) };
}

export async function scheduleSend(tx: Tx, thread: ThreadRef, run: string, opts: SendOpts, capabilities: readonly string[], clock?: Clock, request?: string): Promise<SendOpts | "payer" | undefined> {
  const [bound] = await tx<{ machine_id: string; project_id: string; origin: Origin; model: string | null; busy: boolean; pending: string | null; current: string | null }[]>`
    select l.machine_id, l.project_id, i.input::jsonb as origin, t.data ->> 'model' as model,
      t.data ->> 'status' in ('running','waiting') and not coalesce((t.data ->> 'stale')::boolean, false) as busy,
      case when l.linked_dispatch is distinct from t.tracked ->> 'runId' and not coalesce((t.data ->> 'stale')::boolean, false) then l.linked_dispatch end as pending,
      t.tracked ->> 'activeRunId' as current
    from leads l left join lead_run_inputs i on i.machine_id = l.machine_id and i.project_id = l.project_id
      and i.thread_machine = ${thread.machineId} and i.thread_id = l.thread_id and i.run_id = ${run}
    left join threads t on t.machine_id = ${thread.machineId} and t.thread_id = l.thread_id
    where l.thread_id = ${thread.threadId} and coalesce(l.thread_machine, l.machine_id) = ${thread.machineId}`;
  const retry = request?.startsWith("fleetd-usage:") === true;
  if (!bound || !bound.origin || bound.origin.kind === "unknown" && !bound.origin.asked?.length) {
    const next = await continuation(tx, thread, retry);
    if (next.wait) {
      if (clock) await machineBack(tx, thread.machineId, 30);
      return;
    }
    if (next.send) opts = { ...opts, ...next.send };
    if (!bound) return opts;
  }
  // A person's own turn (./own_turn.ts) goes to their own machine once its session is free and no start is replacing it.
  // Until then it stays in this queue, where the next session finds it: what the machine does with it isn't known here.
  if (thread.machineId !== RUNNER_ID && request?.startsWith(ownRequestId(""))) {
    if (bound.busy || bound.pending && bound.pending !== run) return;
    if ((await tx`select 1 from leases where name = ${`lead:${bound.machine_id}/${bound.project_id}`} and expires_at >= now() limit 1`).length) {
      await machineBack(tx, thread.machineId, 5);
      return;
    }
  }
  const project = { machineId: bound.machine_id, projectId: bound.project_id };
  const origin = bound.origin;
  if (origin && (origin.kind !== "unknown" || origin.asked?.length)) {
    const route = await turnRoute(tx, thread, project, await payer(tx, project, origin), clock);
    if (route.wait) {
      if (clock) {
        const [wake] = request?.startsWith("fleetd-wake:") ? await tx`select n, trigger ->> 'payerWait' as reason from lead_triggers
          where machine_id = ${project.machineId} and project_id = ${project.projectId} and trigger ->> 'payerRequest' = ${request} order by n limit 1` : [];
        if (wake && wake.reason !== route.wait) {
          await tx`update lead_triggers set trigger = trigger || ${{ payerWait: route.wait }}::jsonb where n = ${wake.n}`;
          await retell(tx, clock, project);
        }
        if (!wake && request?.startsWith("fleetd-wake:")) {
          const reminder = origin.kind === "unknown" ? origin.asked?.at(-1) : undefined;
          const followWait = { project, reminder, reason: route.wait };
          const changed = await tx`update queued_writes set send_schedule = coalesce(send_schedule, '{}'::jsonb) || ${{ followWait }}::jsonb
            where client_request_id = ${request} and sent_ms is null and send_schedule -> 'retrySeq' is null
              and send_schedule #>> '{followWait,reason}' is distinct from ${route.wait}
              and (${!!reminder} or exists (select 1 from lead_owed where machine_id = ${project.machineId}
                and project_id = ${project.projectId} and ask_request = ${request})) returning write_id`;
          if (changed.length && reminder) await reminderWait(tx, clock, reminder, route.wait);
          else if (changed.length) await retell(tx, clock, project);
        }
        if (request?.startsWith(chatRequestId(""))) {
          const message = await byId(tx, request.slice(chatRequestId("").length));
          if (message?.delivery === "queued" && message.payerWait !== route.wait) await setDelivery(tx, clock, message, "queued", route.wait);
        }
        await recordActivity(tx, clock, project, { kind: "lead", tone: "warning", label: "Lead waiting", detail: route.wait, text: route.wait, source: `lead_wait:${wake?.n ?? run}` });
        await machineBack(tx, thread.machineId, 30);
      }
      return "payer";
    }
    if (route.moved || origin.kind === "unknown" && origin.asked?.length) {
      if (thread.machineId === RUNNER_ID) {
        if ((await tx`select 1 from ${computerRuns(tx)} r where session_id = ${thread.threadId} and info ->> 'status' in ('queued','starting','running','waiting') limit 1`).length) return;
      } else {
        if (bound.busy || bound.pending && bound.pending !== run) return;
      }
    }
    if (route.send) opts = { ...opts, ...route.send };
  }
  const group = await wireGroup(tx, project, bound.origin);
  const person = personGroup(group);
  const grouped = group && (person || thread.machineId === RUNNER_ID || capabilities.includes(CAP_ROUTINE_JOINS)) ? { ...opts, leadGroup: group } : opts;
  if (thread.machineId === RUNNER_ID || opts.mode === "now") return grouped;
  const groupAt = async (id: string) => {
    const [current] = await tx<{ origin: Origin }[]>`select input::jsonb as origin from lead_run_inputs
      where machine_id = ${project.machineId} and project_id = ${project.projectId} and thread_machine = ${thread.machineId}
        and thread_id = ${thread.threadId} and run_id = ${id}`;
    return wireGroup(tx, project, current?.origin);
  };
  if (!offClaude(bound.model)) {
    // A node that can't join a person's message to background work gets it when that work is done. One that can puts
    // it ahead of background work it hasn't begun.
    const able = capabilities.includes(CAP_ROUTINE_JOINS);
    const takes = (turn: (string | undefined)[]) => able ? joins(opts.mode, group, turn) : turn.every((held) => personGroup(held) === person);
    if (bound.pending && bound.pending !== run) {
      const pending = await groupAt(bound.pending);
      if (!takes([pending]) && !(able && person && !personGroup(pending))) return;
    }
    if (!bound.busy) return grouped;
    if (!person && (!bound.current || !personGroup(await groupAt(bound.current)))) return grouped;
    const turn = await active(tx, project, thread.threadId, thread.machineId);
    if (!turn || turn.latest || !turn.ids.length) return;
    const held: (string | undefined)[] = [];
    for (const id of turn.ids) held.push(await groupAt(id));
    return takes(held) ? grouped : undefined;
  }
  if (!person || opts.mode !== "boundary" || capabilities.includes("lead_group")) return grouped;
  const turn = await active(tx, project, thread.threadId, thread.machineId);
  if (turn && !turn.latest && turn.ids.length === 1 && await groupAt(turn.run) === group) return grouped;
  return { ...grouped, mode: "plain" };
}
