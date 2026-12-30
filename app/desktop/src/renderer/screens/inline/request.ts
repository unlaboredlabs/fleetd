// What the two inline chat items say, as pure functions: where a secret lands and whether it can be sealed now, the
// exact command an approval runs, and the one result line under it.
import type { ChatItem, CommandApprovalItem, HumanRequest, Machine, SecretRequestItem } from "../../../shared/contracts";
import { shellWord } from "../../../shared/hidden";
import type { HubError } from "../../../shared/hub";
import { plain } from "./outcome";
import { answeredWords, previewNeedsConfirm } from "./toolPreview";

export { approvalOutcome, secretOutcome, secretTitle, type Outcome } from "./outcome";

/**
 * The item as the hub's request says it is now. A request's changes arrive as request.updated events (and a fresh
 * requests_list), not as a new chat message, so the request wins over the item it was posted as: its state, the
 * secret's fingerprint, an approval's exit code, output and the one-line evidence (why it is open again, or failed).
 */
export const withRequest = (item: ChatItem, request: HumanRequest | undefined): ChatItem => {
  if (request === undefined || request.requestId !== item.requestId) return item;
  // As the hub's own item (approvals::chat_item): the evidence is a note only while it explains why the request is
  // open again or failed. Otherwise it is bookkeeping, a fingerprint or "exit 0 …", which the item already says.
  // A sign-in form that filled but wasn't saved to the vault says why.
  const explains = request.state === "open" || request.state === "failed" || (request.secureInput?.signIn !== undefined && request.evidence?.startsWith("not saved") === true);
  const firstLine = request.evidence?.split("\n")[0]?.trim();
  const note = explains && firstLine !== undefined && firstLine !== "" ? { note: firstLine } : {};
  if (item.kind === "secret_request") {
    const fingerprint = request.secret?.fingerprint;
    return {
      ...item,
      state: request.state,
      ...note,
      ...(fingerprint === undefined ? {} : { fingerprint }),
      // Who settled it: a person's dismissal reads as theirs.
      ...(request.answeredBy === undefined ? {} : { by: request.answeredBy }),
      // A sign-in form's vault login, once it was saved.
      ...(request.secureInput === undefined ? {} : { secureInput: request.secureInput }),
    };
  }
  return {
    ...item,
    state: request.state,
    ...note,
    ...(request.taskGated === undefined ? {} : { taskGated: request.taskGated }),
    ...(request.exitCode === undefined ? {} : { exitCode: request.exitCode }),
    ...(request.outputTail === undefined ? {} : { outputTail: request.outputTail }),
    ...(request.answeredAt === undefined ? {} : { answeredAt: request.answeredAt }),
    ...(request.answeredBy === undefined ? {} : { by: request.answeredBy }),
    ...(request.finishedAt === undefined ? {} : { finishedAt: request.finishedAt }),
  };
};

export type SecretTarget =
  | { readonly ok: true; readonly machine: string; readonly boxPubKey: string; readonly where: string }
  | { readonly ok: false; readonly message: string; readonly fix: string }
  /** No fresh connection: the machines aren't known now (a launch from the disk cache holds none), so none is checked. */
  | { readonly ok: false; readonly offline: true };

/** The one line an open item says while there is no fresh connection: nothing can be answered now. */
const OFFLINE_LINE = { secret: "Offline: save it once the workspace is back.", approval: "Offline: approve once the workspace is back." } as const;

/** The same on fleetd cloud, which is only reconnecting. */
const CLOUD_LINE = { secret: "Reconnecting: save it in a moment.", approval: "Reconnecting: approve in a moment." } as const;

export const offlineLine = (of: keyof typeof OFFLINE_LINE, cloud: boolean): string => (cloud ? CLOUD_LINE : OFFLINE_LINE)[of];

/** Why an open approval can't be answered now, or undefined when it can. */
export const approvalOffline = (state: string, live: boolean, cloud = false): string | undefined =>
  state === "open" && !live ? offlineLine("approval", cloud) : undefined;

/** secrets.rs parse_secret_sink, as far as the item needs it: the machine and the path, or an order sink's order. */
const SINK = /^(env|file):([a-z0-9-]{1,32}):(\/[^\n\r]*)$/u;
const ORDER_SINK = /^(order):([a-z0-9-]{1,32}):(W[1-9][0-9]{0,9})$/u;
const FILL_SINK = /^(fill):([a-z0-9-]{1,32}):(B[0-9a-f]{32})$/u;

/** Where a secret goes and the key to seal it to, or why it can't be sent now and what to do. */
export const secretTarget = (machines: Readonly<Record<string, Machine>>, item: SecretRequestItem, live = true): SecretTarget => {
  const [, kind, machineId, path] = SINK.exec(item.sink) ?? ORDER_SINK.exec(item.sink) ?? FILL_SINK.exec(item.sink) ?? [];
  if (kind === undefined || machineId === undefined || path === undefined) {
    return { ok: false, message: "The lead didn't say where this secret goes.", fix: "Tell the lead in the chat; it can ask again with a destination." };
  }
  if (!live) return { ok: false, offline: true };
  const machine = machines[machineId];
  if (machine === undefined) {
    return { ok: false, message: `fleetd doesn't know the machine ${machineId}.`, fix: "Add that machine first, or tell the lead in the chat." };
  }
  if (machine.agentsMac === true) {
    return {
      ok: false,
      message: `${machine.name} is the agents' Mac, which takes no secret.`,
      fix: "Tell the lead in the chat: a secret goes to the machine its agents run on, never to the Mac.",
    };
  }
  if (machine.boxPubKey === undefined) {
    return { ok: false, message: `${machine.name} can't store secrets yet: its fleetd has no encryption key.`, fix: `Update fleetd on ${machine.name}, then save it.` };
  }
  if (machine.status === "offline") {
    return { ok: false, message: `${machine.name} is offline.`, fix: `Save it once ${machine.name} is back online.` };
  }
  const input = item.secureInput;
  const where =
    kind === "fill" && input !== undefined
      ? `into the ${input.label} field for ${input.site.name}, in the bot's browser on ${machine.name}`
      : kind === "order"
      ? `${item.envName === undefined ? "" : `as ${item.envName} `}for ${path}'s agents on ${machine.name}, until the order closes`
      : kind === "env"
        ? `${item.envName === undefined ? "" : `as ${item.envName} `}in ${path} on ${machine.name}`
        : `to ${path} on ${machine.name}`;
  return { ok: true, machine: machine.name, boxPubKey: machine.boxPubKey, where };
};

/** argv as one line a person can read and paste, quoting only the arguments that need it. */
export const shellLine = (argv: readonly string[]): string => argv.map(shellWord).join(" ");
export { shellWord };

/** The stored secret an entry reads, as a card names it: the bot's Vault variable by its own name, else the secret's key. */
export const secretSource = (e: { secretKey: string; envName?: string }): string =>
  e.secretKey === "vault.env" && e.envName !== undefined ? e.envName : e.secretKey;

/** A sign-in form the workspace refused before anything reached the page: what happened, and what became of it. */
export const SIGN_IN_NOT_TAKEN = "Not filled in: the workspace couldn't pass this on, so nothing was typed and nothing was kept. Try again, or dismiss it and the agent is told.";

/** A command that can't be undone, a delete or a spend ask once more before they run. */
export const needsConfirm = (item: CommandApprovalItem): boolean =>
  item.taskGated !== undefined ||
  item.gated?.class === "irreversible" ||
  (item.permission?.preview !== undefined && previewNeedsConfirm(item.permission.preview));

/** What an answered approval was about, as one plain line for its folded row. A tool prompt is always the lead's: no
 * other session runs with prompts. */
export const approvalTitle = (item: CommandApprovalItem): string =>
  plain(
    item.taskGated?.reason ?? item.gated?.reason ??
      (item.permission === undefined
        ? "The lead's request"
        : item.permission.preview !== undefined
          ? `· ${answeredWords(item)}`
          : item.permission.site !== undefined
            ? item.permission.site
            : `The lead wanted to use ${item.permission.toolName}`),
  );

/** A first visit's buttons: approving allows the site from then on. */
export const siteWords = { yes: "Allow this site", no: "Not now" } as const;

/**
 * Why an authenticator secret typed in a sign-in form won't make codes, in the person's words; undefined when it will,
 * or when nothing was typed. The workspace checks it again (fleetd/src/hub/vault/fields.ts totpParams): this says why
 * before it is sent, where the workspace's refusal would only say "Not filled in". The setup key a site shows (base32,
 * at least 16 letters) or the otpauth://totp/ link its QR code holds.
 */
export const authenticatorProblem = (text: string): string | undefined => {
  const s = text.replace(/\s/gu, "");
  if (s === "") return undefined;
  let key = s;
  if (/^otpauth:/iu.test(s)) {
    let url: URL;
    try {
      url = new URL(s);
    } catch {
      return "That isn't an otpauth:// link.";
    }
    const kind = url.host.toLowerCase();
    if (kind !== "totp") return kind === "hotp" ? "That link is for counted codes, not timed ones: fleetd makes timed codes." : "That isn't an otpauth:// link.";
    const algorithm = (url.searchParams.get("algorithm") ?? "SHA1").toLowerCase();
    if (!["sha1", "sha256", "sha512"].includes(algorithm)) return "That link's codes use an algorithm other than SHA1, SHA256 or SHA512.";
    const digits = Number(url.searchParams.get("digits") ?? 6);
    const period = Number(url.searchParams.get("period") ?? 30);
    if (![6, 7, 8].includes(digits) || !(period >= 10 && period <= 120)) return "That link's codes have a length or period fleetd can't make.";
    key = url.searchParams.get("secret") ?? "";
  }
  const clean = key.toUpperCase().replace(/[=-]/gu, "");
  if (!/^[A-Z2-7]*$/u.test(clean)) return "A setup key has letters A to Z and digits 2 to 7 only. Copy it again from the site.";
  if (Math.floor((clean.length * 5) / 8) < 10) return "That setup key is too short: a site's has at least 16 letters and digits.";
  return undefined;
};

export type Action = "approve" | "deny" | "save" | "fill" | "dismiss" | "skip";
export type Failure = { readonly text: string; readonly retry: boolean };

/**
 * A failed answer as one plain sentence, by the error's code. The hub's own message never shows: it names request
 * ids and tools, and a fixture's or a newer hub's can be anything. Retry only where trying again can help.
 */
export const failureLine = (action: Action, error: Pick<HubError, "code">, machine: string, words?: string): Failure => {
  const not = words ?? (action === "save" ? "Not saved" : action === "fill" ? "Not filled in" : action === "dismiss" ? "Not dismissed" : action === "skip" ? "Not skipped" : action === "approve" ? "Not approved" : "Not denied");
  switch (error.code) {
    case "offline":
    case "disconnected":
      return { text: `${not}: you're offline.`, retry: true };
    case "timeout":
      return { text: `${not}: no answer in time.`, retry: true };
    case "machine_offline":
      return { text: `${not}: ${machine} is offline.`, retry: true };
    case "forbidden":
      return { text: `${not}: this computer can't answer for ${machine}.`, retry: false };
    case "not_found":
      return { text: `${not}: it's no longer open.`, retry: false };
    case "invalid":
      // A page that isn't showing the field no longer ends here: that one is kept for the agent (`signIn.held`).
      if (action === "fill") return { text: SIGN_IN_NOT_TAKEN, retry: true };
      return action === "save" ? { text: "Not saved: check the value and try again.", retry: true } : { text: `${not}: it was already answered.`, retry: false };
    default:
      return { text: `${not}: something went wrong.`, retry: true };
  }
};
