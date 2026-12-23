// Where a connection stands, as its row says it (rows.tsx) and its page repeats it: nothing while it simply works (its
// switch says it is on), a quiet word for what it is doing, and what is wrong in one plain line with the way to fix it.
import type { McpServer, ProjectRef, TailnetState } from "../../../shared/contracts";
import { webhookTrouble, type Connection } from "../../../shared/connector";
import { accountState, namedOf } from "../settings/namedServers";
import { canConnect, lineOf } from "../settings/tailscaleModel";
import { googleRow, listed } from "./google";
import { failedLine, needsSignIn, testLine, urlOf, isTailnetHost, type Tested } from "./model";

type Titled = ProjectRef & { readonly title: string };

/** What fixes it, and its button's words: signing in, a Test again, the server's page, Tailscale, or its webhook. */
export interface Fix {
  readonly kind: "signin" | "test" | "edit" | "tailscale" | "webhook";
  readonly label: string;
}

export interface Stand {
  /** At the row's end, quiet: "Testing…", "Works, 12 tools". */
  readonly word: string | null;
  /** Its word is something under way. */
  readonly busy?: true;
  readonly trouble: { readonly text: string; readonly tone: "warning" | "danger" } | null;
  readonly fix: Fix | null;
  /** Whether bots have it now, as its switch shows; null while only a sign-in can turn it on. */
  readonly on: boolean | null;
}

const danger = (text: string) => ({ text, tone: "danger" as const });
const warning = (text: string) => ({ text, tone: "warning" as const });
const sentence = (text: string): string => (/[.!?]$/u.test(text) ? text : `${text}.`);

/** A passed Test in a word or two: "Works, 12 tools". */
const passed = (t: Tested): string | null => {
  if ("error" in t || t.result.error !== undefined || t.result.signIn === true) return null;
  const n = (t.result.tools ?? []).length;
  return n === 0 ? null : `Works, ${String(n)} ${n === 1 ? "tool" : "tools"}`;
};

interface Around {
  readonly bots: ReadonlyArray<Titled>;
  readonly tested: Tested | "testing" | undefined;
  /** What the last change of it met (its switch, its bots). */
  readonly problem: string | null;
  readonly machine: (id: string) => string;
  readonly tailnet: TailnetState | undefined;
  readonly admin: boolean;
}

/** Whether a server is reached through Tailscale: by its address, or by a Test that went that way. */
export const throughTailscale = (server: McpServer, tested: Tested | "testing" | undefined): boolean => {
  const url = urlOf(server);
  return (url !== null && isTailnetHost(url)) || (tested !== undefined && tested !== "testing" && !("error" in tested) && tested.result.via === "tailnet");
};

const googleStand = (server: McpServer, at: Around): Stand => {
  const state = googleRow(server);
  const missing = state.kind === "connected" ? (server.oauth?.missing ?? []) : [];
  if (state.kind === "off") return { word: null, trouble: null, fix: null, on: false };
  if (state.kind === "signing") return { word: "Signing in…", busy: true, trouble: null, fix: { kind: "signin", label: "Reconnect" }, on: null };
  if (state.kind === "reconnect") return { word: null, trouble: warning(`Sign in needed. ${state.problem === undefined ? "" : sentence(state.problem)}`.trim()), fix: { kind: "signin", label: "Reconnect" }, on: null };
  if (at.tested === "testing") return { word: "Testing…", busy: true, trouble: null, fix: null, on: true };
  if (at.tested !== undefined) {
    const error = "error" in at.tested ? at.tested.error : at.tested.result.error;
    if (error !== undefined) return { word: null, trouble: danger(sentence(`Test failed: ${error}`)), fix: { kind: "test", label: "Test again" }, on: true };
  }
  if (at.tested === undefined && server.testFailed !== undefined) return { word: null, trouble: danger(sentence(`Last Test failed: ${server.testFailed.error}`)), fix: { kind: "test", label: "Test again" }, on: true };
  if (missing.length > 0) return { word: null, trouble: warning(`${listed(missing)} not allowed.`), fix: { kind: "signin", label: "Sign in again" }, on: true };
  return { word: at.tested === undefined ? null : "Works", trouble: null, fix: null, on: true };
};

/** A server of the team's or a bot's: a Google account, an account of a named service, or a custom MCP. */
export const standOf = (server: McpServer, around: Around): Stand => {
  const stand = server.provider !== undefined ? googleStand(server, around) : serverStand(server, around);
  return around.problem === null ? stand : { ...stand, trouble: danger(around.problem) };
};

/** What a Test just found wrong, with another Test to fix it. */
const testStand = (server: McpServer, result: Tested, at: Around, on: boolean): Stand | null => {
  const said = testLine(result, "machineId" in result ? at.machine(result.machineId) : "", server);
  return said.tone === "success" ? null : { word: null, trouble: { text: said.text, tone: said.tone }, fix: { kind: "test", label: "Test again" }, on };
};

/** One turned off says only what a Test asked of it finds. */
const offStand = (server: McpServer, at: Around): Stand => {
  if (at.tested === "testing") return { word: "Testing…", busy: true, trouble: null, fix: null, on: false };
  const quiet = { word: null, trouble: null, fix: null, on: false };
  if (at.tested === undefined) return quiet;
  if (needsSignIn(server, at.tested)) return { ...quiet, trouble: warning("Not signed in yet."), fix: { kind: "signin", label: "Sign in" } };
  return testStand(server, at.tested, at, false) ?? { ...quiet, word: passed(at.tested) };
};

const serverStand = (server: McpServer, at: Around): Stand => {
  if (!server.enabled) return offStand(server, at);
  const result = at.tested === "testing" ? undefined : at.tested;
  const named = namedOf(server) !== undefined;
  if (server.oauth?.signingIn === true) return { word: "Signing in…", busy: true, trouble: null, fix: null, on: null };
  if (needsSignIn(server, result) || (named && accountState(server).kind === "signin")) {
    const why = server.oauth?.problem;
    return { word: null, trouble: why === undefined ? warning("Not signed in yet.") : warning(sentence(why)), fix: { kind: "signin", label: "Sign in" }, on: null };
  }
  if (at.tested === "testing") return { word: "Testing…", busy: true, trouble: null, fix: null, on: true };
  if (result !== undefined) {
    const wrong = testStand(server, result, at, true);
    if (wrong !== null) return wrong;
  }
  const gone = [...(server.headers ?? []), ...(server.env ?? [])].find((v) => v.kind === "vault" && v.problem !== undefined);
  if (gone !== undefined) return { word: null, trouble: warning(`Its ${gone.name} is missing.`), fix: { kind: "edit", label: "Fix" }, on: true };
  if (server.testFailed !== undefined && result === undefined) {
    const failed = failedLine(server, at.machine(server.testFailed.machineId));
    if (failed !== null) return { word: null, trouble: failed, fix: { kind: "test", label: "Test again" }, on: true };
  }
  if (throughTailscale(server, at.tested) && at.tailnet !== undefined && at.tailnet.status !== "connected") {
    const may = at.admin && canConnect(at.tailnet);
    return { word: null, trouble: warning(at.admin ? "It needs Tailscale, which isn't connected." : "It needs Tailscale. An admin connects it."), fix: may ? { kind: "tailscale", label: "Connect Tailscale" } : null, on: true };
  }
  return { word: result === undefined ? null : passed(result), trouble: null, fix: null, on: true };
};

/** An app or key that messages the bots: only its webhook can fail, said in what it means for it. */
export const appStand = (conn: Connection): Pick<Stand, "trouble" | "fix"> => {
  const said = webhookTrouble(conn);
  if (said === null) return { trouble: null, fix: null };
  const text = conn.webhook?.stopped !== undefined ? sentence(conn.webhook.stopped) : `It isn't getting your bots' replies. ${sentence(conn.webhook?.lastError ?? "")}`;
  return { trouble: { text, tone: said.tone }, fix: { kind: "webhook", label: "Fix" } };
};

/** Tailscale once it is more than a tile to add: connected, or waiting on the person, or not working. */
export const tailscaleStand = (state: TailnetState, admin: boolean, problem: string | null): Pick<Stand, "word" | "busy" | "trouble"> => {
  if (problem !== null) return { word: null, trouble: danger(sentence(problem)) };
  const line = lineOf(state, admin);
  const trouble = line === null ? null : line.tone === "danger" ? danger(line.text) : warning(line.text);
  switch (state.status) {
    case "login":
      return { word: null, trouble: warning("Waiting for you to sign in to Tailscale.") };
    case "starting":
      return { word: "Connecting…", busy: true, trouble: null };
    default:
      return { word: null, trouble };
  }
};
