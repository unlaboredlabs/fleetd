// How a request shows: as its chat item (approvals/mod.rs `chat_item`), and, settled, as the line in its lead's wake
// (usage/wire_approvals.rs `request_outcome`, leads/events.rs `Event::Request`).
import type { Attention, ChatItem, HumanRequest } from "../../shared/contracts.ts";
import { secretSkippedLine, signInDismissedLine, signInFilledLine, signInHeldLine } from "./sign_in_rules.ts";
import { NO_ASK } from "./rules.ts";
import { parseSecretSink, secretEnvName } from "./sink.ts";
import { clip, shownArgv } from "./text.ts";

export { CARD_REPLY } from "../../shared/chat_markers.ts";

/** A purchase's and a secure input's fill window (fleetd-contracts purchase.rs `FILL_WINDOW_MINUTES`). */
export const FILL_WINDOW_MINUTES = 15;

export const closedCommand = (item: ChatItem): string | undefined =>
  item.kind === "command_approval" && item.taskGated && item.state === "denied" && item.by === "hub" ? item.note : undefined;

/** How a stored secret's evidence says its sink's node hasn't taken it yet (its vault fingerprint, then why). */
const UNDELIVERED = "; not delivered: ";

/** A vault-kept secret's evidence while its sink's machine hasn't taken it: the vault's fingerprint and the node's reason. */
export const undeliveredEvidence = (fingerprint: string, why: string) => `fingerprint ${fingerprint}${UNDELIVERED}${clip(why, 300)}`;

/** Why a stored secret hasn't reached its sink yet, as its evidence says; undefined once it has. */
export function undeliveredWhy(r: HumanRequest): string | undefined {
  if (r.state !== "stored" || !r.secret || r.evidence === undefined) return undefined;
  const at = r.evidence.indexOf(UNDELIVERED);
  return at < 0 ? undefined : r.evidence.slice(at + UNDELIVERED.length);
}

/** How a stored record's evidence says its order got the value the person gave the bot before. */
const REUSED = "; given again to ";

/** The evidence of the record of `sink` given a kept answer's value as `name`, with nothing entered again. */
export const reusedEvidence = (fingerprint: string | undefined, sink: string, name: string) => `fingerprint ${fingerprint ?? ""}${REUSED}${sink} as ${name}`;

/**
 * A bot's answer to each key, of its stored secret requests `stored`, the newest number first: the value a person
 * entered last, in the newest record that holds it, the person's own or an order's it was given again since
 * (`reusedEvidence`). A record of an earlier value given again, made while the form for a new one was still open, is
 * not it, though its number is higher.
 */
export function keyAnswers(stored: HumanRequest[]): Map<string, HumanRequest> {
  const when = (r: HumanRequest) => Date.parse(r.answeredAt ?? "") || 0;
  const entered = new Map<string, HumanRequest>();
  for (const r of stored) {
    if (r.state !== "stored" || !r.secret || r.answeredBy === NO_ASK) continue;
    const last = entered.get(r.secret.key);
    if (!last || when(r) > when(last)) entered.set(r.secret.key, r);
  }
  const answers = new Map<string, HumanRequest>();
  for (const r of stored) {
    if (r.state !== "stored" || !r.secret || answers.has(r.secret.key)) continue;
    const last = entered.get(r.secret.key);
    const again = r.answeredBy === NO_ASK && r.secret.fingerprint !== undefined && r.secret.fingerprint === last?.secret?.fingerprint;
    if (!last || r === last || again) answers.set(r.secret.key, r);
  }
  return answers;
}

/** What a lead is told when its request was answered from the vault. */
export const reusedNext = (sink: string) =>
  `The person gave this key before: ${sink} gets that value, and nothing is entered again. Delivery is queued. For a new value, ask again with anyway: true.`;

/** What a person and a lead are told about a secret kept in the vault that its sink's machine hasn't taken. */
export const notDeliveredLine = (machine: string, why: string) => `not delivered to ${machine}: ${why}`;

/** attention/mod.rs `request_attention`: an open request is loud; an open money or irreversible command, urgent. */
export function requestAttention(r: HumanRequest): Attention | undefined {
  if (r.state !== "open") return undefined;
  const command = r.taskGated ?? r.gated;
  return command && (command.class === "money" || command.class === "irreversible") ? "urgent" : "loud";
}

/**
 * How the chat shows a request: the record's fields, in the item's terms. `several`: the workspace has more than one
 * person, so an answered approval names who answered it and stays in the chat (chat/rules.ts `isChatVisible`).
 */
export function chatItem(r: HumanRequest, several = false): ChatItem {
  const line = (s: string, max: number) => {
    const first = clip((s.split(/\r?\n/)[0] ?? s).trim(), max);
    return first.length > 0 ? first : undefined;
  };
  const by = r.answeredBy ? clip(r.answeredBy, 120) || undefined : undefined;
  // Why it is open again, or why it ended without running.
  const closed = r.taskGated && r.state === "denied" && by === "hub";
  const note = (r.state === "open" || r.state === "failed" || closed) && r.evidence ? line(r.evidence, 300) : undefined;
  if (r.secret) {
    const undelivered = undeliveredWhy(r);
    const sinkMachine = parseSecretSink(r.secret.sink)?.machineId ?? r.projectRef.machineId;
    return strip({
      kind: "secret_request",
      requestId: r.requestId,
      name: clip(r.secret.key, 120),
      text: line(r.text, 300) ?? "a secret",
      sink: r.secret.sink,
      // A variable takes its key's name when the lead gave none.
      envName: r.secret.envName ?? (/^(?:env|order):/u.test(r.secret.sink) ? secretEnvName(r.secret.key) : undefined),
      sealTo: r.secret.sealTo,
      secureInput: r.secureInput,
      state: r.state === "stored" ? "stored" : r.state === "withdrawn" ? "withdrawn" : "open",
      fingerprint: r.secret.fingerprint,
      note: undelivered !== undefined ? line(notDeliveredLine(sinkMachine, undelivered), 300) : note,
      answeredAt: r.answeredAt,
      by,
    });
  }
  const state = ["approved", "denied", "ran", "failed"].includes(r.state) ? r.state : "open";
  const byPerson = several && state !== "open" && r.answeredBy?.startsWith("human:") ? r.answeredByPerson : undefined;
  return strip({
    kind: "command_approval",
    requestId: r.requestId,
    machineId: r.taskGated?.machineId ?? r.projectRef.machineId,
    gated: r.gated,
    taskGated: r.taskGated,
    permission: r.permission,
    purchase: r.purchase,
    secureInput: r.secureInput,
    state,
    exitCode: r.exitCode,
    outputTail: r.outputTail,
    note,
    answeredAt: r.answeredAt,
    by,
    byPerson,
    finishedAt: r.finishedAt,
  });
}

function strip<T extends Record<string, unknown>>(o: T): ChatItem {
  for (const k of Object.keys(o)) if (o[k] === undefined) delete o[k];
  return o as unknown as ChatItem;
}

/** What a settled request was and what became of it, for its line in the lead's wake. */
export function requestOutcome(r: HumanRequest): { what: string; outcome: string } {
  const machine = r.projectRef.machineId;
  let what: string;
  if (r.secret) what = `secret ${r.secret.key}`;
  else if (r.taskGated) what = `your command on ${r.taskGated.machineId} \`${clip(shownArgv(r.taskGated.argv), 200)}\``;
  else if (r.gated) what = `your command \`${clip(shownArgv(r.gated.argv), 200)}\``;
  else if (r.permission) what = `tool prompt ${r.permission.toolName} ${clip(r.permission.summary, 120)}`;
  else if (r.purchase) what = `your purchase at ${r.purchase.shop.domain} (${r.purchase.total.amount} ${r.purchase.total.currency})`;
  else if (r.secureInput) what = `your secure input ${r.secureInput.label} on ${r.secureInput.site.domain}`;
  else what = "request";
  // A secure input's secret is its own: it fills a field, never a sink to read.
  if (r.secureInput) what = `your secure input ${r.secureInput.label} on ${r.secureInput.site.domain}`;
  if (r.secureInput?.signIn) what = `your sign-in form ${r.secureInput.label} (${r.secureInput.site.domain})`;
  const evidence = r.evidence ?? "";
  const sink = r.secret ? parseSecretSink(r.secret.sink) : undefined;
  const order = sink?.order;
  const undelivered = undeliveredWhy(r);
  const byWho = r.answeredBy ? ` by ${r.answeredBy}` : "";
  const said = evidence ? `: ${evidence}` : "";
  const byPerson = r.answeredBy?.startsWith("human:") === true;
  let outcome: string;
  if (r.state === "stored" && r.secureInput?.signIn) {
    const notSaved = evidence.startsWith("not saved to the vault: ") ? evidence.slice("not saved to the vault: ".length) : undefined;
    const form = r.secureInput.signIn;
    outcome =
      form.held !== undefined
        ? signInHeldLine(form.fields, r.secureInput.site, form.held, form.saved, notSaved)
        : signInFilledLine(form.fields, r.secureInput.site, form.saved, notSaved);
  } else if (r.state === "withdrawn" && r.secureInput?.signIn) {
    outcome = byPerson ? signInDismissedLine(evidence) : "withdrawn: nothing was filled";
  } else if (r.state === "withdrawn" && byPerson) {
    outcome = secretSkippedLine(evidence);
  } else if (r.state === "stored" && r.secureInput) {
    outcome = "the person entered it and fleetd filled it into that field; you never see it. Carry on with the page";
  } else if (r.state === "approved" && r.secureInput) {
    outcome = `approved: call secure_input_fill with requestId ${r.requestId} within ${FILL_WINDOW_MINUTES} minutes, on that page`;
  } else if ((r.state === "denied" || r.state === "withdrawn") && r.secureInput) {
    outcome = "not given; don't get it another way: say in the chat that you didn't";
  } else if (r.state === "approved" && r.purchase) {
    outcome =
      `approved${byWho}: call purchase_fill with requestId ${r.requestId} within ${FILL_WINDOW_MINUTES} minutes, on that ` +
      "checkout with its card fields showing, then click Pay yourself";
  } else if (r.state === "denied" && r.purchase) {
    outcome =
      `denied${byWho}${said}; don't buy it, nor another way: say in the chat that you didn't, and end the browser ` +
      "session (session_end) once you're done with it";
  } else if (undelivered !== undefined) {
    const fingerprint = evidence.slice(0, evidence.indexOf(";"));
    outcome =
      `kept in fleetd's vault (${fingerprint}) but ${notDeliveredLine(sink?.machineId ?? machine, undelivered)}. ` +
      "fleetd tries again every few minutes and wakes you once it lands; don't ask the person for it again";
  } else if (r.state === "stored" && order !== undefined) {
    outcome =
      `set for ${order}'s agents on ${machine} (${evidence}): each gets it at its next turn, until the order closes; ` +
      "you never see the value";
  } else {
    outcome = {
      stored: `stored on ${sink?.machineId ?? machine} (${evidence}); use it from its sink, you never see the value`,
      withdrawn: "withdrawn",
      denied: `denied${byWho}${said}; don't run it, say in the chat what you do instead`,
      approved: `approved (${evidence})`,
      ran: `ran: ${evidence}`,
      failed: `did not run: ${evidence}`,
      open: `open again: ${evidence}`,
    }[r.state];
  }
  return { what, outcome };
}

/** leads/events.rs `body`: a command's output tail under its line. */
function body(text: string): string[] {
  const t = text.trim();
  if (!t) return ["  > (no final message)"];
  return t.split("\n").map((l) => `  > ${l}`.trimEnd());
}

/** The wake line `Event::Request` renders for a settled request, its output tail under it when it ran. */
export function wakeLine(r: HumanRequest): string {
  const { what, outcome } = requestOutcome(r);
  const tail = r.state === "ran" ? r.outputTail : undefined;
  const rest = tail !== undefined && tail.trim() !== "" ? body(tail) : [];
  return [`- ${r.requestId} ${what}: ${outcome}`, ...rest].join("\n");
}
