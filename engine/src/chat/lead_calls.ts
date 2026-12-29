// The lead's calls into chat and requests (the hub's chat/calls.ts and approvals/lead_calls.ts): `nudge`,
// `chat_search` and `chat_read` on its own chat, and `gated_run`, `request_secret` and `request_withdraw` on its
// project's requests. The leads area's dispatcher decodes the `lead_call` frame, decides who calls and runs these:
// each opens its own transaction, answers the result without its `op`, and throws the hub's ToolError to refuse.
//
// What the hub reads from memory, and what does here: a lead's `nudge` flags the message its turn ends with, which
// lands as the turn ends. The leads area's dispatcher names the lead's thread (`call.source`, `lead:<thread>:`); its
// next message to land takes the nudge (`chat_pending_nudges`). Without one the bot has no lead session to flag.
import type { ChatAuthor, ChatMessage, HumanRequest, ProjectRef, SecretEnvEntry, Workstream } from "fleetd/contracts";
import { GATED_DEFAULT_TIMEOUT_SEC, type GatedRunInput, gatedRefusal } from "fleetd/hub/approvals/rules";
import { envNameReserved, parseSecretSink, secretEnvName } from "fleetd/hub/approvals/sink";
import { CARD_REPLY, keyAnswers, reusedEvidence, reusedNext, undeliveredWhy } from "fleetd/hub/approvals/outcome";
import { kindText, nOf, projectKey } from "fleetd/hub/approvals/request";
import { clip, shownArgv } from "fleetd/hub/approvals/text";
import { tokensOf } from "fleetd/hub/chat/find_rules";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import { parseMs } from "fleetd/hub/store/time";
import { NodeCommandError } from "fleetd/hub/link/commands";
import { ToolError } from "fleetd/shared/errors";
import { CAP_SECRET_SINK_CHECK } from "fleetd/shared/node_link";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { addJob, type Service, type Tx } from "../area.ts";
import { requireOrderAccount } from "../leads/requester.ts";
import { homeRun } from "../leads/runs_on.ts";
import { requireHome } from "../machines/own.ts";
import { find } from "./find.ts";
import { around, nudgeOnLanding, seqIn } from "./messages.ts";
import { ports } from "./ports.ts";
import { stamp, taskLocation, unavailable } from "./task_target.ts";
import { change, create, notEntering, PROMPT_ANSWER_JOB, projectOf, settled } from "./requests.ts";

/** Hits `chat_search` returns per page, newest first. */
export const CHAT_SEARCH_PAGE = 20;
/** The characters of a hit `chat_search` shows, around the first of its words. */
const HIT_CHARS = 300;
/** The characters of each message `chat_read` shows, unless it reads one message alone. */
const READ_CHARS = 2000;
const SIDE = 5;
const SIDE_MAX = 10;

type Result = Record<string, unknown>;
export type LeadCallHandler = (service: Service, team: string, caller: LeadCaller, call: Record<string, unknown>) => Promise<Result>;

const str = (v: unknown) => (typeof v === "string" ? v : undefined);
const resultOf = (r: HumanRequest, next: string) => ({
  requestId: r.requestId,
  state: r.state,
  next: r.state === "open" ? `${next} ${CARD_REPLY}` : next,
});

/** The workstream a call names must be its caller's project's. */
async function checkWorkstream(tx: Tx, caller: LeadCaller, workstreamId: string | undefined): Promise<void> {
  if (workstreamId === undefined) return;
  const n = /^W([1-9][0-9]{0,9})$/.exec(workstreamId)?.[1];
  const [row] = n === undefined ? [] : await tx<{ machine_id: string; project_id: string; data: Workstream }[]>`select machine_id, project_id, data from workstreams where n = ${Number(n)}`;
  if (!row || row.machine_id !== caller.projectRef.machineId || row.project_id !== caller.projectRef.projectId) {
    throw new ToolError("not_found", `There is no workstream ${workstreamId} in your bot.`, "Use a workstream id from the digest at the top of your last wake.");
  }
  // Nothing is asked for an order whose starter has left the workspace (the hub's `requireOrderAccount`).
  await requireOrderAccount(tx, row.data);
}

/** `gated_run`: opens the approval holding exactly the lead's command, run in the project's workspace by default. */
const gatedRun: LeadCallHandler = async (service, team, caller, call) =>
  await service.db.transaction(team, async (tx) => {
    const input: GatedRunInput = {
      argv: Array.isArray(call.argv) ? (call.argv as string[]) : [],
      ...(str(call.cwd) !== undefined ? { cwd: str(call.cwd) } : {}),
      class: str(call.class) ?? "",
      reason: str(call.reason) ?? "",
      ...(Array.isArray(call.secretEnv) ? { secretEnv: call.secretEnv as SecretEnvEntry[] } : {}),
      timeoutSec: typeof call.timeoutSec === "number" ? call.timeoutSec : GATED_DEFAULT_TIMEOUT_SEC,
      ...(str(call.workstreamId) !== undefined ? { workstreamId: str(call.workstreamId) } : {}),
    };
    await checkWorkstream(tx, caller, input.workstreamId);
    const project = caller.projectRef;
    const [row] = await tx<{ root: string | null }[]>`select data ->> 'workspaceRoot' as root from projects where machine_id = ${project.machineId} and project_id = ${project.projectId}`;
    if (!row) throw new ToolError("not_found", `The workspace has no record of bot ${project.projectId} on ${project.machineId}.`, "Check fleetd_status, then run it again.");
    // The bot's own machine, in its workspace there, wherever the lead's session runs (on fleetd's computers too).
    const target = await homeRun(tx, project);
    await requireHome(tx, project, target.machineId);
    if (target.machineId !== RUNNER_ID && !(await tx`select 1 from machines where machine_id = ${target.machineId}`).length) {
      throw new ToolError("not_found", `The bot's machine ${target.machineId} is not in this workspace, so nothing can run there.`, "Link it again, or move the bot to a machine of the workspace.");
    }
    // Stored resolved, so the person approves the exact directory too.
    const cwd = input.cwd ?? target.workspaceRoot ?? "";
    const why = gatedRefusal(input, cwd);
    if (why) throw new ToolError("invalid", `The command is not one fleetd can store: ${why}.`);
    const onComputers = target.machineId === RUNNER_ID;
    const r = await create(tx, service.clock, ports(service), {
      projectRef: project,
      ...(input.workstreamId !== undefined ? { workstreamId: input.workstreamId } : {}),
      kind: "approval",
      text: clip(`Run ${shownArgv(input.argv)} on ${onComputers ? "fleetd's computers" : target.machineId} in ${cwd}: ${input.reason}`, 500),
      gated: {
        argv: input.argv,
        cwd,
        class: input.class as never,
        reason: input.reason,
        timeoutSec: input.timeoutSec,
        ...(input.secretEnv !== undefined ? { secretEnv: input.secretEnv } : {}),
      },
    });
    // Where its card says it runs: approved after the bot moved on, it isn't run there in this folder.
    await tx`insert into chat_gated_asked (request_n, asked_on) values (${nOf(r.requestId) ?? 0}, ${target.machineId})`;
    return resultOf(r, "carry on with other work: the person approves or denies it in chat, and the exit code and output tail arrive in a wake.");
  });

/** A linked writer's folder is the node's to establish, never a path the caller supplies. No
 * transaction is held during the read; re-check the entire placement before publishing its card. */
const gatedTaskRun: LeadCallHandler = async (service, team, caller, call) => {
  const taskId = str(call.taskId);
  const orderId = str(call.workstreamId);
  if (caller.agent.kind !== "lead" || !caller.threadId || !caller.via || !taskId || !orderId) throw unavailable("a lead names the writer and its order");
  const bot = caller.projectRef;
  const input = {
    argv: call.argv as string[], class: str(call.class) ?? "", reason: str(call.reason) ?? "",
    timeoutSec: typeof call.timeoutSec === "number" ? call.timeoutSec : GATED_DEFAULT_TIMEOUT_SEC,
  };
  const before = await service.db.transaction(team, (tx) => taskLocation(tx, bot, orderId, taskId, caller));
  const { machineId, machineName, projectId, threadId } = before;
  const p = ports(service);
  let failed: string | undefined;
  const probe = await p.link.request(service, team, machineId, {
    t: "gated_task_target", id: "", machineId, projectId, threadId, orderId,
  }, { waitSec: 5, linkId: before.linkId }).catch((error: unknown) => {
    failed = error instanceof NodeCommandError ? error.message : "no answer";
    return undefined;
  });
  if (!probe) throw unavailable(`${machineName} didn't answer for the writer's folder: ${clip(failed ?? "no answer", 200)}`);
  if (probe.t !== "gated_result" || probe.exitCode !== null || probe.timedOut !== false || probe.outputTail !== "" ||
      probe.error !== undefined || probe.unknown !== undefined || typeof probe.cwd !== "string" ||
      typeof probe.binding !== "string" || !probe.binding || probe.binding.length > 512) {
    throw unavailable(`${machineName} refused the writer's folder${typeof probe.error === "string" ? `: ${clip(probe.error, 200)}` : ""}`);
  }
  const { cwd, binding } = probe;
  const why = gatedRefusal(input, cwd);
  if (why) throw new ToolError("invalid", `The command is not one fleetd can store: ${why}.`);
  return service.db.transaction(team, async (tx) => {
    const at = await taskLocation(tx, bot, orderId, taskId, caller);
    if (at.identity !== before.identity || at.linkId !== before.linkId) throw unavailable(`the writer's placement or ${machineName}'s link changed while its folder was read`);
    const taskGated: NonNullable<HumanRequest["taskGated"]> = {
      ...input, class: input.class as NonNullable<HumanRequest["taskGated"]>["class"], taskId, machineId, machineName,
      cwd, confirmationId: crypto.randomUUID(),
    };
    const r = await create(tx, service.clock, p, {
      projectRef: bot, workstreamId: orderId, kind: "approval", taskGated,
      text: clip(`Run ${shownArgv(input.argv)} on ${machineName} (${machineId}) in ${cwd}: ${input.reason}`, 500),
    });
    await tx`insert into chat_gated_asked (request_n, asked_on, target_stamp, target_binding)
      values (${nOf(r.requestId) ?? 0}, ${machineId}, ${stamp(at, taskGated, binding)}, ${binding})`;
    return resultOf(r, "The person approves or denies this command in chat. It gets no bot or order variables from Vault. Do not retry on another computer.");
  });
};

/** `request_secret`: a secret the person enters in the project's chat. */
const requestSecret: LeadCallHandler = async (service, team, caller, call) => {
  const key = str(call.key) ?? "";
  const sinkText = str(call.sink) ?? "";
  const text = str(call.text) ?? "";
  const envName = str(call.envName);
  if (!(key.length <= 80 && /^[a-z0-9]+(\.[a-z0-9_-]+)*$/.test(key)) || text.length === 0) throw new ToolError("invalid", "request_secret takes a key (a dotted slug), a sink and a text.");
  const sink = parseSecretSink(sinkText);
  if (!sink) throw new ToolError("invalid", `${sinkText} is not a sink fleetd can write.`, "Use env:<machine>:<absolute path> or file:<machine>:<absolute path>.");
  if (sink.fill !== undefined) {
    throw new ToolError("invalid", "A fill: sink is a bot's secure input, which its browser session asks for.", "The lead calls request_secure_input on the page with the field instead.");
  }
  if (envName !== undefined && !sinkText.startsWith("env:") && !sinkText.startsWith("order:")) throw new ToolError("invalid", "only an env: or order: sink has an env name");
  if (sinkText.startsWith("env:") && envName === undefined && secretEnvName(key) === undefined) throw new ToolError("invalid", `${key} names no valid variable.`, "Ask again with envName.");
  const { machineId } = sink;
  const link = ports(service).link;
  const offline = () => new ToolError("machine_offline", `${machineId} is offline, so this path can't be checked: ask again once it's back, or use an order variable.`);
  const pathLink = async (tx: Tx) => {
    const [machine] = await tx`select data from machines where machine_id = ${machineId}`;
    if (!machine) throw new ToolError("not_found", `No machine ${machineId}.`, "Name a machine from fleetd_status in the sink.");
    if (machine.data.agentsMac) throw new ToolError("invalid", `${machineId} is the agents' Mac and takes no secrets.`);
    if (machineId === RUNNER_ID) throw new ToolError("invalid", "Use an order variable on fleetd's computers, not a file or env sink.");
    const state = await link.state(tx, machineId);
    if (!state?.linked) throw offline();
    return state;
  };
  const before = sink.order === undefined ? await service.db.transaction(team, pathLink) : undefined;
  if (before?.capabilities.includes(CAP_SECRET_SINK_CHECK)) {
    const result = await link.request(service, team, machineId, { t: "node_action", action: "secret_sink_check", id: "", sink: sinkText }, { waitSec: 5, linkId: before.linkId }).catch(() => undefined);
    if (!result) throw offline();
    if (result.ok !== true) throw new ToolError("invalid", str(result.message) || `Could not check the sink on ${machineId}.`, "Use a path the machine can write, or an order sink.");
  }
  return service.db.transaction(team, async (tx) => {
    let workstreamId = str(call.workstreamId);
    await checkWorkstream(tx, caller, workstreamId);
    // A variable other bots of the team have already: their lead shares it (vault_share), nobody pastes it again. An
    // order's is asked only once the bot's own kept answer to the key didn't serve (below): that one needs nobody.
    const wanted = sinkText.startsWith("env:") || sinkText.startsWith("order:") ? (envName ?? secretEnvName(key)) : undefined;
    const shared = async () => (wanted !== undefined && call.anyway !== true ? await ports(service).vault.holders(tx, caller.projectRef, wanted) : undefined);
    const elsewhere = sink.order === undefined ? await shared() : undefined;
    if (elsewhere) return elsewhere;
    if (sink.order !== undefined) {
      const [machine] = await tx`select 1 from machines where machine_id = ${machineId}`;
      if (!machine) throw new ToolError("not_found", `No machine ${machineId}.`, "Name a machine from fleetd_status in the sink.");
      const project = caller.projectRef;
      if (sink.machineId !== project.machineId) {
        throw new ToolError("invalid", `An order's variable goes to the machine its agents run on, ${project.machineId}, not ${sink.machineId}.`, `Use order:${project.machineId}:${sink.order}.`);
      }
      if (workstreamId !== undefined && workstreamId !== sink.order) throw new ToolError("invalid", "The sink names " + sink.order + " but workstreamId is another order.", "Leave workstreamId out, or name the same order.");
      const why = await ports(service).orderVars.refusal(tx, project, sink.order);
      if (why !== undefined) throw new ToolError("invalid", why, "Name an open order of this bot in the sink.");
      // The order the sink names alone is held to the same as one named in workstreamId.
      if (workstreamId === undefined) await checkWorkstream(tx, caller, sink.order);
      const name = envName ?? secretEnvName(key);
      if (name === undefined) throw new ToolError("invalid", `${key} names no valid variable.`, "Ask again with envName.");
      if (envNameReserved(name)) throw new ToolError("invalid", `${name} is reserved for fleetd itself: an order can't set it.`, "Ask for it under another envName.");
      workstreamId = sink.order;
      // `anyway` has the person enter a new value: nothing kept is moved or given again.
      // The bot's answer to the key: the value a person last entered for it, in its newest record (`keyAnswers`).
      const answered =
        call.anyway === true
          ? []
          : await tx<{ data: HumanRequest }[]>`select data from requests where project_key = ${projectKey(project)} and kind = ${kindText("secret")}
        and state = 'stored' and data #>> '{secret,key}' = ${key} order by n desc`;
      const answer = keyAnswers(answered.map((x) => x.data)).get(key);
      const prior = answer && { data: answer };
      if (prior && undeliveredWhy(prior.data) !== undefined && (await ports(service).vault.moveSecret({ tx, service }, prior.data, sink.order, name))) {
        const again = await change(tx, service.clock, ports(service), prior.data.requestId, "stored", (request) => {
          request.workstreamId = sink.order;
          request.secret = { ...request.secret!, sink: sinkText, envName: name };
          request.evidence = `fingerprint ${request.secret.fingerprint}; moved to ${sinkText} as ${name}`;
        });
        return resultOf(again, `Moved the kept answer to ${sinkText}. Delivery is queued; no new entry is needed.`);
      }
      // A key the bot was given before, which the vault still keeps: this order gets that value, and nobody enters it
      // again. The order gets a record of its own, stored as it opens: the answer's order, still open, keeps the name
      // it has the key under (`orderNames`). Asked again for the order and name the answer is for, the answer itself.
      if (prior && (await ports(service).vault.reuseSecret({ tx, service }, prior.data, sink.order, name))) {
        const was = prior.data.secret!;
        const again =
          was.sink === sinkText && (was.envName ?? secretEnvName(key)) === name
            ? prior.data
            : await create(
                tx,
                service.clock,
                ports(service),
                { projectRef: project, workstreamId: sink.order, kind: "secret", text, secret: { key, sink: sinkText, envName: name } },
                false,
                { ...(was.fingerprint !== undefined ? { fingerprint: was.fingerprint } : {}), evidence: reusedEvidence(was.fingerprint, sinkText, name) },
              );
        return resultOf(again, reusedNext(sinkText));
      }
      // One the bot's Vault keeps for the orders that name it: this order names it, and nobody is asked.
      const named = call.anyway === true ? undefined : await ports(service).vault.named({ tx, service }, caller, name, sink.order);
      if (named) return named;
      const others = await shared();
      if (others) return others;
    } else if ((await pathLink(tx)).linkId !== before?.linkId) {
      throw new ToolError("machine_offline", `${machineId} reconnected while checking this path. Ask again.`);
    }
    const sealTo = await ports(service).vault.sealTo({ tx, service });
    const r = await create(tx, service.clock, ports(service), {
      projectRef: caller.projectRef,
      ...(workstreamId !== undefined ? { workstreamId } : {}),
      kind: "secret",
      text,
      secret: { key, sink: sinkText, ...(envName !== undefined ? { envName } : {}), ...(sealTo !== undefined ? { sealTo } : {}) },
    });
    return resultOf(r, "carry on: the person enters it in chat, and only its fingerprint arrives in a wake.");
  });
};

const same = (a: ProjectRef, b: ProjectRef) => a.machineId === b.machineId && a.projectId === b.projectId;

/** `request_withdraw`: the lead takes back an open request of its own project. A secret is withdrawn; an approval denied. */
const requestWithdraw: LeadCallHandler = async (service, team, caller, call) =>
  await service.db.transaction(team, async (tx) => {
    const id = str(call.requestId) ?? "";
    const n = /^Q[1-9][0-9]{0,15}$/.test(id) ? Number(id.slice(1)) : undefined;
    const [row] = n === undefined ? [] : await tx<{ data: HumanRequest }[]>`select data from requests where n = ${n}`;
    if (!row || !same(projectOf(row.data), caller.projectRef)) {
      throw new ToolError("not_found", `There is no request ${id} in your bot.`, "Use a requestId your own request_secret or gated_run returned.");
    }
    if (row.data.state !== "open") throw new ToolError("invalid", `${settled(id, row.data.state)}.`, "Nothing to withdraw.");
    await notEntering(tx, service.clock, id, "Withdraw it if that fails.");
    const at = new Date(service.clock.now()).toISOString();
    const done = await change(tx, service.clock, ports(service), id, "open", (q) => {
      q.state = q.kind === "secret" ? "withdrawn" : "denied";
      q.evidence = "withdrawn by the lead";
      q.answeredAt = at;
      q.answeredBy = caller.by;
    });
    // A waiting tool prompt hears it was refused.
    if (done.permission) await addJob(tx, PROMPT_ANSWER_JOB, { requestId: done.requestId });
    return resultOf(done, "withdrawn.");
  });

/**
 * `nudge`: the lead flags the message its turn ends with for the person's look. The leads area's dispatcher names its
 * thread (`call.source`, `lead:<thread>:`): that thread's next message to land takes it, and a turn that ends quiet
 * drops it (src/leads/mirror.ts).
 */
const nudge: LeadCallHandler = async (service, team, caller, call) => {
  if (caller.agent.kind !== "lead") throw new ToolError("forbidden", "Only a bot's lead nudges, and only its own messages.");
  const reason = typeof call.reason === "string" ? call.reason : "";
  if ([...reason].length < 1 || [...reason].length > 200 || /[\r\n]/.test(reason)) {
    throw new ToolError("invalid", "reason: give what to look at in a few words, on one line, at most 200 characters.");
  }
  const source = str(call.source);
  if (source === undefined) throw new ToolError("invalid", "Your bot has no lead session to flag a message of.");
  await service.db.transaction(team, (tx) => nudgeOnLanding(tx, service.clock, source, reason));
  return { next: "Flagged: the message you end this turn with shows as something to look at once it is in the chat. Write it last, after every tool call." };
};

type Recalled = { messageId: string; at: string; author: ChatAuthor; by?: string; text: string; cut?: true };

/** At most `max` characters of `text`, starting a little before the first of `words` it holds, and whether it was cut. */
export function excerpt(text: string, words: string[], max: number): [string, boolean] {
  const chars = [...text];
  const total = chars.length;
  if (total <= max) return [text, false];
  const lower = text.toLowerCase();
  let hit = 0;
  if (lower.length === text.length) {
    const found = words.map((w) => lower.indexOf(w.toLowerCase())).filter((i) => i >= 0);
    if (found.length > 0) hit = [...text.slice(0, Math.min(...found))].length;
  }
  const start = Math.min(Math.max(0, hit - Math.floor(max / 3)), Math.max(0, total - max));
  let out = chars.slice(start, start + max).join("");
  if (start > 0) out = `…${out}`;
  if (start + max < total) out += "…";
  return [out, true];
}

function recalled(m: ChatMessage, words: string[], max: number): Recalled {
  const [text, cut] = excerpt(m.text, words, max);
  return { messageId: m.messageId, at: m.createdAt, author: m.author, ...(m.by !== undefined ? { by: m.by } : {}), text, ...(cut ? { cut: true } : {}) };
}

/** A date (2026-10-20, in UTC: its start, or with `end` its last moment) or a time, as ms. */
export function when(text: string, end: boolean): number {
  const t = text.trim();
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(t);
  if (day) {
    const start = Date.UTC(Number(day[1]), Number(day[2]) - 1, Number(day[3]));
    if (new Date(start).toISOString().slice(0, 10) === t) return end ? start + 86_400_000 - 1 : start;
  }
  const ms = parseMs(t);
  if (ms === undefined) throw new ToolError("invalid", `${t} is not a date or a time.`, "Give a day, 2026-10-20, or a time, 2026-10-20T09:00:00Z.");
  return ms;
}

/** Only the lead itself reads back through its chat: the chat is always the caller's own project's. */
function recallCaller(caller: LeadCaller): void {
  if (caller.agent.kind !== "lead") throw new ToolError("forbidden", "Only the lead itself reads back through its chat.", "The person reads the chat in the app.");
}

/** The seq of message `id` in the caller's own chat; any other chat's message is refused as unknown. */
async function ownSeq(tx: Tx, r: ProjectRef, id: string): Promise<number> {
  const seq = await seqIn(tx, r, id);
  if (seq === undefined) throw new ToolError("not_found", `${id} is not a message of this chat.`, "Use a messageId chat_search returned.");
  return seq;
}

/** `chat_search`: the lead's own chat, by words, newest first, a page at a time. */
const chatSearch: LeadCallHandler = async (service, team, caller, call) =>
  await service.db.transaction(team, async (tx) => {
    recallCaller(caller);
    const r = caller.projectRef;
    const words = (str(call.words) ?? "").split(/\s+/u).filter(Boolean);
    if (words.length === 0) throw new ToolError("invalid", "Give at least one word to look for.");
    const from = str(call.from) === undefined ? undefined : when(str(call.from) as string, false);
    const to = str(call.to) === undefined ? undefined : when(str(call.to) as string, true);
    const before = str(call.before) === undefined ? undefined : await ownSeq(tx, r, str(call.before) as string);
    // The engine people's search reads (./find.ts): each word is the start of a word, all of them in any order.
    const terms = words.map((w) => ({ tokens: tokensOf(w), prefix: true })).filter((t) => t.tokens.length > 0);
    // Words with no letters or numbers find nothing.
    const { messages: found, more } = terms.length === 0 ? { messages: [], more: false } : await find({ tx, team, clock: service.clock }, r, {
      terms,
      filters: {},
      ...(from !== undefined ? { since: from } : {}),
      ...(to !== undefined ? { until: to + 1 } : {}),
      ...(before !== undefined ? { before } : {}),
      limit: CHAT_SEARCH_PAGE,
    });
    const messages = found.map((m) => recalled(m, words, HIT_CHARS));
    const last = messages[messages.length - 1];
    const next = !last
      ? before !== undefined
        ? "No older messages hold all of those words."
        : "Nothing in the chat holds all of those words. Try fewer or other words, or a wider date range."
      : more
        ? `Older hits are left: call chat_search again with before: "${last.messageId}". chat_read with a messageId reads the messages around one.`
        : "chat_read with a messageId reads the messages around one.";
    return { messages, ...(more ? { more: true } : {}), next };
  });

function side(v: unknown, name: string): number {
  if (v === undefined || v === null) return SIDE;
  if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > SIDE_MAX) throw new ToolError("invalid", `${name}: expected a whole number from 0 to ${SIDE_MAX}`);
  return v;
}

/** `chat_read`: the messages around one of the lead's own chat. */
const chatRead: LeadCallHandler = async (service, team, caller, call) =>
  await service.db.transaction(team, async (tx) => {
    recallCaller(caller);
    const r = caller.projectRef;
    const seq = await ownSeq(tx, r, str(call.messageId) ?? "");
    const before = side(call.before, "before");
    const after = side(call.after, "after");
    const { messages: found, moreBefore, moreAfter } = await around(tx, r, seq, before, after);
    // One message alone reads whole.
    const max = before === 0 && after === 0 ? Number.POSITIVE_INFINITY : READ_CHARS;
    return {
      messages: found.map((m) => recalled(m, [], max)),
      moreBefore,
      moreAfter,
      ...(moreBefore || moreAfter ? { next: "chat_read again with the first message's id and before, or the last one's and after, reads further." } : {}),
    };
  });

/** The lead calls this area answers, by op: the leads area's dispatcher runs them. */
export const LEAD_CALLS: Readonly<Record<string, LeadCallHandler>> = {
  nudge,
  chat_search: chatSearch,
  chat_read: chatRead,
  gated_run: gatedRun,
  gated_task_run: gatedTaskRun,
  request_secret: requestSecret,
  request_withdraw: requestWithdraw,
};
