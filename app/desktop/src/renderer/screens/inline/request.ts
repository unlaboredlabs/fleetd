// What the two inline chat items say, as pure functions: where a secret lands and whether it can be sealed now, the
// exact command an approval runs, and the one result line under it.
import type { ChatItem, CommandApprovalItem, GatedClass, GatedRunSpec, HumanRequest, Machine, SecretRequestItem, SignInField } from "../../../shared/contracts";
import { shellWord } from "../../../shared/hidden";
import type { HubError } from "../../../shared/hub";
import { shortElapsed } from "../chat/format";
import { answeredWords, previewNeedsConfirm, previewOutcome } from "./toolPreview";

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

/** The secrets a command is started with, by name: the variable and the stored secret it comes from, never a value. */
export const secretEnvLines = (gated: GatedRunSpec): string[] =>
  (gated.secretEnv ?? []).map((e) => `\`${e.name}\` gets the secret \`${secretSource(e)}\``);

/** The class in plain words; every gated command raises the stakes, so it always has one. */
export const classWords = (c: GatedClass): string =>
  c === "irreversible" ? "Can't be undone" : c === "money" ? "Costs money" : "Uses a credential";

export type Outcome = { readonly tone: "quiet" | "success" | "danger" | "warning"; readonly text: string };

/** A state from a newer hub: no raw word, just what to do. */
const NEWER: Outcome = { tone: "quiet", text: "Changed in a newer fleetd. Update the app to see it." };

/** From the approval to the result, when the hub recorded both. */
const took = (item: CommandApprovalItem): string | undefined => {
  const from = item.answeredAt === undefined ? Number.NaN : Date.parse(item.answeredAt);
  const to = item.finishedAt === undefined ? Number.NaN : Date.parse(item.finishedAt);
  return Number.isNaN(from) || Number.isNaN(to) || to < from ? undefined : shortElapsed(to - from);
};

/** The one line an answered approval folds to, or undefined while it waits for Approve / Deny. */
export const approvalOutcome = (item: CommandApprovalItem): Outcome | undefined => {
  // Closed by the workspace: what asked had stopped, and no person said no.
  if (item.state === "denied" && item.by === "hub") return { tone: "quiet", text: "Expired" };
  if (item.permission?.preview !== undefined) return previewOutcome(item.permission.preview, item);
  // A first visit folds to the site it was about: "Allowed duckduckgo.com".
  // On a workspace of several, who said so: "Approved by Ada".
  const who = item.byPerson === undefined ? "" : ` by ${item.byPerson.name}`;
  if (item.permission?.site !== undefined && item.permission.checker?.verdict !== "block") {
    if (item.state === "approved" || item.state === "ran") return { tone: "quiet", text: `Allowed${who}` };
    if (item.state === "denied") return { tone: "quiet", text: who === "" ? "Not allowed" : `Denied${who}` };
  }
  const time = took(item);
  switch (item.state) {
    case "open":
      return undefined;
    case "approved":
      // A session's tool prompt runs in the session, which shows how it went: the hub never hears it finish.
      return { tone: "quiet", text: item.permission === undefined ? `Approved${who}, running…` : `Approved${who}` };
    case "ran": {
      // No exit code: a signal or the timeout ended it.
      if (item.exitCode === undefined) return { tone: "warning", text: time === undefined ? `Approved${who}, stopped before it finished` : `Approved${who}, stopped after ${time}` };
      const ran = time === undefined ? `Approved${who} and ran` : `Approved${who}, ran in ${time}`;
      return item.exitCode === 0 ? { tone: "success", text: ran } : { tone: "danger", text: `${ran}, exit ${String(item.exitCode)}` };
    }
    case "failed":
      return { tone: "danger", text: `Approved${who}, didn't run` };
    case "denied":
      return { tone: "quiet", text: who === "" ? "Denied, nothing ran" : `Denied${who}` };
    default:
      return NEWER;
  }
};

/** A sign-in form the workspace refused before anything reached the page: what happened, and what became of it. */
export const SIGN_IN_NOT_TAKEN = "Not filled in: the workspace couldn't pass this on, so nothing was typed and nothing was kept. Try again, or dismiss it and the agent is told.";

/** The one line an answered secret folds to, or undefined while it waits. */
export const secretOutcome = (item: SecretRequestItem): Outcome | undefined => {
  // The fingerprint stays in the data: a raw hash is never UI text.
  const signIn = item.secureInput?.signIn;
  if (item.state === "stored" && signIn !== undefined) {
    // Given, but its page couldn't be typed in then: fleetd keeps it sealed and its agent, woken, has it filled.
    if (signIn.held !== undefined) return { tone: "success", text: codeOnly(signIn.fields) ? "Code passed to the agent, sealed" : "Passed to the agent, sealed" };
    // A code's form saves only the authenticator secret.
    if (codeOnly(signIn.fields)) return { tone: "success", text: signIn.saved === undefined ? "Code filled in" : "Code filled in, secret saved to Vault" };
    return { tone: "success", text: signIn.saved === undefined ? "Filled in" : "Filled in, saved to Vault" };
  }
  if (item.state === "stored") return { tone: "success", text: item.secureInput === undefined ? "Secret saved" : "Entered and filled in" };
  // Withdrawn by a person (sign_in_dismiss), else by its agent or the workspace once nobody needed it.
  if (item.state === "withdrawn") return { tone: "quiet", text: item.by?.startsWith("human:") !== true ? "Request withdrawn" : signIn === undefined ? "Skipped" : "Dismissed" };
  if (item.state === "open") return undefined;
  return NEWER;
};

/** A command that can't be undone, a delete or a spend ask once more before they run. */
export const needsConfirm = (item: CommandApprovalItem): boolean =>
  item.taskGated !== undefined ||
  item.gated?.class === "irreversible" ||
  (item.permission?.preview !== undefined && previewNeedsConfirm(item.permission.preview));

/** The lead's line without its code marks, for a folded row's plain text. */
const plain = (text: string): string => text.replace(/`/gu, "");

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

/** What an answered secret was for, in the lead's words: its key is a slug, never row text. */
export const secretTitle = (item: SecretRequestItem): string =>
  item.secureInput === undefined
    ? plain(item.text)
    : item.secureInput.signIn !== undefined
      ? item.secureInput.label
      : `${item.secureInput.label} for ${item.secureInput.site.name}`;

/** A sign-in form that asks only for a one-time code: the step after a password. */
export const codeOnly = (fields: readonly SignInField[]): boolean => fields.length === 1 && fields[0] === "otp";

/** What a sign-in form asks for: a login is the username and password together (so the vault keeps it whole), and the
 * code when the page shows one. */
export const signInAsks = (fields: readonly SignInField[]): SignInField[] =>
  codeOnly(fields) ? ["otp"] : fields.includes("otp") ? ["username", "password", "otp"] : ["username", "password"];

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

/** What a sign-in form holds as it is typed: the page's fields, and the login's authenticator secret. */
export type SignInDraft = Partial<Record<SignInField | "totp", string>>;

/** Whether a sign-in form may be sent: each asked field typed (the code may be left out when the authenticator secret
 * is there to make it), and a secret, when typed, that makes codes. */
export const signInReady = (asks: readonly SignInField[], d: SignInDraft): boolean => {
  const secret = (d.totp ?? "").trim() !== "";
  return authenticatorProblem(d.totp ?? "") === undefined && asks.every((f) => (d[f] ?? "").trim() !== "" || (f === "otp" && secret));
};

/** What a sign-in form sends: the asked fields and the secret, when typed; and whether to save. A code's form saves
 * nothing but the secret, so it saves exactly when one is given. */
export const signInSend = (asks: readonly SignInField[], d: SignInDraft, save: boolean, code: boolean): { values: SignInDraft; save: boolean } => {
  const secret = (d.totp ?? "").trim();
  return {
    values: { ...Object.fromEntries(asks.map((f) => [f, d[f] ?? ""])), ...(secret === "" ? {} : { totp: secret }) },
    save: code ? secret !== "" : save,
  };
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
