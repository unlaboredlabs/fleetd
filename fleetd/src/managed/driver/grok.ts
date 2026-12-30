import type { ChildProcess } from "node:child_process";
import { join } from "node:path";
import type { AcpSpec } from "../../node/runner/antigravity_spec.ts";
import { ACP_ENV, args, ENDPOINT_ENV, KEY_ENV, spawnEnv, TESTED } from "../../node/runner/grok_spec.ts";
import { acpDriver } from "../../node/runner/host/session.ts";
import type { RunnerEvent } from "../../node/runner/host/events.ts";
import type { Effort } from "../../shared/contracts.ts";
import { BOX_ENV, PROGRAM_IN_BOX } from "../vm/pair.ts";
import { conversation } from "./grok-conversation.ts";
import { Ending, helperLaunch, home, socket } from "./grok-helper.ts";
import { type Program, shell, type Start, wrapToolServers } from "./program.ts";

export const grok = {
  name: "grok", files: `/data/programs/grok/${TESTED}`, start: "grok", keeps: [],
  shares: [], own: [], memoryMb: 1024, processes: 256,
  prepare,
};

function prepare(start: Start, dir: string, modelUrl: string): Program {
  const file = start.files.find(f => f.path === start.env[ACP_ENV]);
  if (!file) throw new Error("missing Grok Build launch settings");
  const spec = JSON.parse(file.text) as AcpSpec;
  const key = start.env[KEY_ENV];
  if (!key || spec.authMethod !== "xai.api_key") throw new Error("Managed Grok Build needs the workspace’s xAI key.");
  const endpoint = modelUrl + "/v1";
  if (start.env[ENDPOINT_ENV] !== endpoint || spec.agent !== "grok" || spec.cwd !== start.cwd || !/^grok-[\w.-]+$/.test(spec.model)) throw new Error("unexpected Grok Build launch settings");
  spec.stateFile = join(dir, "fleetd-session");
  wrapToolServers(spec.mcpServers, "Grok Build");
  const env = {
    ...spawnEnv(BOX_ENV, { kind: "key", key, endpoint }, home), GROK_MODELS_BASE_URL: endpoint,
    GROK_AGENT_HOST_BUNDLE: home + "/helper/bin/host.cjs", GROK_AGENT_HOST_NODE: "/usr/bin/true", GROK_AGENT_HOST_SOCKET: socket, GROK_AGENT_HOST_READY_TIMEOUT_SECS: "60",
  };
  let child: ChildProcess | undefined;
  const ending = new Ending(() => child);
  return {
    conversation: conversation(dir, spec.stateFile, spec.cwd),
    start() {
      const driver = acpDriver(start.sessionId, spec, "", env);
      const { line, exited } = driver;
      // ACP wraps a refusal in "Internal error" and a second JSON error object.
      // The service and the visible error item need the same plain explanation.
      const explain = (events: RunnerEvent[]) => {
        const failure = ending.why;
        for (const e of events) {
          if ("Item" in e && e.Item.kind.type === "error" && failure) {
            e.Item.kind.failure = { class: "other", message: failure };
            e.Item.title = failure;
          }
          if ("RunEnded" in e && failure) e.RunEnded.outcome = { Failed: { class: "other", message: failure } };
        }
      };
      driver.line = (raw, now) => {
        if (raw.includes('"http_status"')) {
          try {
            const rpc = JSON.parse(raw);
            const message = rpc.error?.data?.message;
            if (typeof message === "string") {
              rpc.error = { code: rpc.error.code, message: message.replace(/^API error \(status [^)]+\): /, "") };
              raw = JSON.stringify(rpc);
            }
          } catch {}
        }
        const out = line(raw, now);
        if (out) explain(out.events);
        return out;
      };
      driver.exited = (exit, now) => {
        ending.exited();
        const events = exited(exit, now);
        explain(events);
        return events;
      };
      return {
        cwd: PROGRAM_IN_BOX, args: args(spec.model, spec.effort as Effort).filter(arg => arg !== "--trust"),
        env, signIn: { header: "authorization", value: "Bearer " + key, grok: true }, driver,
        attach(c) { child = c; if (ending.why) ending.end(); return c; },
      };
    },
    helper: helperLaunch(spec.model, endpoint, key, () => child, ending.fail),
    command(argv) {
      const command = shell(argv);
      // At its start it saves what a login shell sets up, for the commands after it.
      const own = /^dump_bash_state\(\) \{$[^]*^ builtin printf '__CURSOR_STATE_MARKER__\\n'; dump_bash_state\s*$(?![^])/m.test(argv.at(-1) ?? "");
      return command === undefined || own ? { by: "program" } : { command };
    },
  };
}
