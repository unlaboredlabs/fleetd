// agent-mcp's tools: which role sees each, the lead or browser call it makes, and what tools/list shows. tools.json
// holds each tool's description and input schema, the call's contract as LeadCall.json has it, and how a bad value at
// each field is refused; it is kept by hand, in step with AGENT_MCP_TOOLS (agent_mcp.test.ts checks both). A running
// agent-mcp serves the node's tools.json rather than its own once the node gives it (`useSnapshot`): the node may run a
// newer build than the one the session started from.
import { type GitTools, gitWords } from "../../shared/git_agent.ts";
import { createHash } from "node:crypto";
import snapshotJson from "./tools.json" with { type: "json" };

export type Role = "lead" | "worker";

/** How agent-mcp refuses a bad value at one field. */
export interface Probe {
  /** serde's "invalid type: …, expected <this>". */
  expected?: string;
  /** Every variant the field takes, in the contract's order (the schema may list fewer: `ios` left session_start). */
  variants?: string[];
  /** A brand's refusal of a value its pattern doesn't match, with `{got}` for the value's `{:?}`. */
  pattern?: string;
  /** Refusal for a field whose maxLength counts UTF-16 units, as the hub does. */
  maxUtf16?: string;
  /** An integer field's refusal of a fraction, and of a value below its minimum. */
  fraction?: string;
  range?: string;
  /** A struct's fields in the contract's order, which it takes them in when given as a sequence. */
  fields?: string[];
}

export interface ToolSpec {
  name: string;
  /** The lead call's `op`, or the browser call's. */
  op: string;
  lead: boolean;
  worker: boolean;
  /** A browser call (`browser_call`), which the node answers itself: its broker runs the session's browser. */
  browser: boolean;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface Snapshot {
  /** `fleetd version` of the Rust binary it came from. */
  rust: string;
  tools: ToolSpec[];
  /** By tool, then by field path (`/items/*\/id`). */
  probes: Record<string, Record<string, Probe>>;
}

/** This build's tools.json. */
const all = snapshotJson as Snapshot;
/** Tools offered only when enabled for a session or workspace. */
const OPT_IN = new Set(["pull_request", "personal_computer"]);
export const BUILT_IN: Snapshot = { ...all, tools: all.tools.filter((t) => !OPT_IN.has(t.name)) };
const PERSONAL_COMPUTER_SPEC = all.tools.find((t) => t.name === "personal_computer");

/** Includes `personal_computer` in a snapshot only when anyone in the workspace has a personal computer, switched on or off again. */
export function withPersonalComputer(snapshot: Snapshot, enabled: boolean): Snapshot {
  if (!enabled || !PERSONAL_COMPUTER_SPEC) {
    return snapshot.tools.some((t) => t.name === "personal_computer")
      ? { ...snapshot, tools: snapshot.tools.filter((t) => t.name !== "personal_computer") }
      : snapshot;
  }
  if (snapshot.tools.some((t) => t.name === "personal_computer")) return snapshot;
  return { ...snapshot, tools: [...snapshot.tools, PERSONAL_COMPUTER_SPEC] };
}

export function forGitHost(git: GitTools, personalComputer = false): Snapshot {
  const words = gitWords(git.host);
  const tools = all.tools.flatMap((t): ToolSpec[] => {
    if (t.name === "personal_computer") return personalComputer ? [t] : [];
    if (t.name === "pull_request") {
      if (git.access === "lead") return [];
      if (git.access === "write") return [{ ...t, description: t.description.replace("{{open}}", words.open) }];
      const { url, job } = t.inputSchema.properties as Record<string, unknown>;
      const properties = { action: { type: "string", enum: ["view", "log"] }, url, job };
      return [{ ...t, description: words.view, inputSchema: { ...t.inputSchema, properties, required: ["action", "url"] } }];
    }
    if (t.name === "wait_ci") return [{
      ...t, description: `Pass the PR URL on ${words.name} to wake when checks finish, or merged: true to wake on merge, train failure or closure. End your turn after calling. The train sends your own PR's failures back automatically.`,
      inputSchema: { ...t.inputSchema, properties: { ...t.inputSchema.properties as object, url: { type: "string", description: "The PR URL." } } },
    }];
    if (t.name === "monitor" || t.name === "close") return [{ ...t, description: t.description.replaceAll("GitHub", words.name) }];
    return [t];
  });
  return { ...all, tools };
}

/** The tools served now: this build's, or the node's since it gave them. */
export let SNAPSHOT = BUILT_IN;

export function useSnapshot(snapshot: Snapshot): void {
  SNAPSHOT = snapshot;
}

/** What a node and an agent-mcp compare to tell whether their tools differ. */
export const snapshotHash = (snapshot: Snapshot) => createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");

/** The server's name in a session's `--mcp-config`; claude shows its tools as `mcp__fleetd__<name>`. */
export const SERVER_NAME = "fleetd";

/** What a person must do before a tool's call takes effect, by tool; a tool missing here needs nothing. */
export const HUMAN: Record<string, string> = {
  request_secret: "The human enters the value in chat; you see only its fingerprint.",
  gated_task_run: "A human approves the exact command, computer and folder in chat.",
  gated_run: "A human approves the exact command in chat before the node runs it.",
  request_secure_input: "The person enters the value in a sealed field; a 1Password field fills with no ask.",
  request_sign_in: "The person signs in through a secure form in chat; a login in the vault fills with no ask.",
  vault_import_propose: "The person taps Import on the card in chat.",
};

export const toolsFor = (role: Role) => SNAPSHOT.tools.filter((t) => (role === "lead" ? t.lead : t.worker));

/** The `tools/list` answer for `role`. */
export const toolList = (role: Role) => ({
  tools: toolsFor(role).map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
});

/** Each of `role`'s tools in this build, by name: a hash of what claude takes of it. */
export const toolMarks = (role: Role): Record<string, string> =>
  Object.fromEntries(
    toolList(role).tools.map((t) => [t.name, createHash("sha256").update(JSON.stringify([t.description, t.inputSchema])).digest("hex")]),
  );

/** Whether a tool claude started with (`started`, its toolMarks) is gone or changed in `now`. claude keeps the
 * definition of a tool it has, whatever a later tools/list says, so only its next start shows the change; a new tool
 * alone reaches it through tools/list_changed. */
export const toolsChanged = (started: Record<string, string>, now: Record<string, string>) =>
  Object.entries(started).some(([name, mark]) => now[name] !== mark);

type Call = Record<string, unknown>;
const some = (value: unknown) => value !== undefined && value !== null;

/** The contracts' `checked!` rules on these calls, by tool and the path of the struct they check (`""` the call
 * itself): each runs once its struct's fields have decoded, as the Rust impl does. */
export const RULES: Record<string, Record<string, (call: Call) => string | undefined>> = {
  // lead_calls.rs TaskSpawnCall, tasks.rs task_spawn_rule.
  spawn_agent: {
    "": (call) => {
      const kind = call.kind ?? "write";
      if (kind === "review" && !some(call.pr)) return "a review task needs --pr <PR URL>";
      if (call.qa === true && kind !== "review") return "--qa applies only to --kind review";
      if (some(call.notDuplicateOf) && !some(call.notDuplicateWhy)) {
        return "notDuplicateOf needs notDuplicateWhy: one line on why it is different work";
      }
    },
  },
  // lead_calls.rs BriefCreateCall.
  brief: {
    "": (call) => {
      if (!some(call.workstreamId) && !some(call.text)) {
        return "give workstreamId to brief an open workstream, or text to open one";
      }
      if (some(call.workstreamId) && some(call.text)) return "text opens a workstream; leave it out with workstreamId";
    },
  },
  // lead_calls.rs RequestSecretCall.
  request_secret: {
    "": (call) => {
      const sink = String(call.sink);
      if (some(call.envName) && !sink.startsWith("env:") && !sink.startsWith("order:")) {
        return "only an env: or order: sink has an env name";
      }
    },
  },
  // checklist.rs TodoEdit, ChecklistCall.
  checklist: {
    "/items/*": (edit) => {
      const removing = edit.remove === true;
      if (!some(edit.id)) {
        if (removing) return "remove needs the item's id";
        if (!some(edit.text)) return "a new item needs text";
        return;
      }
      if (removing && (some(edit.text) || some(edit.state) || some(edit.link))) return "remove takes only the id";
      if (!removing && !some(edit.text) && !some(edit.state) && !some(edit.link)) {
        return "give text, state, link or remove with an id";
      }
    },
    "": (call) => {
      const items = (call.items ?? []) as Call[];
      if (call.replace === true) {
        if (items.some((edit) => some(edit.id))) return "replace sets the whole list: leave ids out";
      } else if (items.length === 0 && !some(call.status)) {
        // A status line alone leaves the list as it is (hub/checklist/calls.ts).
        return "give items to change, replace to set the whole list, or status";
      }
    },
  },
};

