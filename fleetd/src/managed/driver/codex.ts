import { AUTH_ENV, TESTED, SPEC_ENV, type CodexSpec } from "../../node/runner/codex_spec.ts";
import { CodexDriver } from "../../node/runner/host/codex.ts";
import { jsonLines } from "./conversation.ts";
import { type Program, shell, type Start } from "./program.ts";

const rollout = /^\.codex\/sessions\/\d{4}\/\d{2}\/\d{2}\/rollout-[\dT-]+-([a-f0-9-]{36})\.jsonl$/;
const output = (item: any) => item?.type?.endsWith("_output") && typeof item.call_id === "string";

export const codex = {
  name: "codex", files: `/data/programs/codex/${TESTED}`, start: "codex", keeps: ["codex", "codex-code-mode-host"],
  shares: [], own: [], memoryMb: 2048, processes: 256,
  prepare: codexApp,
};

function codexApp(options: Start, _attachments: string, modelUrl: string): Program {
  const { sessionId, cwd } = options;
  let thread: string | undefined;
  return {
    conversation: jsonLines({
      accepts: (name) => rollout.test(name),
      async file(home) {
        if (!thread) return;
        for await (const name of new Bun.Glob(".codex/sessions/*/*/*/*.jsonl").scan({ cwd: home })) {
          if (rollout.exec(name)?.[1] === thread) return name;
        }
      },
      results(body: any) {
        const ids: string[] = [];
        const input = body?.input;
        if (Array.isArray(input)) for (let i = input.length - 1; i >= 0 && output(input[i]); i--) ids.push(input[i].call_id);
        return ids;
      },
      recorded: (line: any) => output(line.payload) ? [line.payload.call_id] : [],
    }),
    start(restored) {
      thread = restored && rollout.exec(restored)?.[1];
      const { [SPEC_ENV]: path, ...env } = options.env;
      const file = options.files.find(f => f.path === path);
      if (!file) throw new Error("missing Codex launch settings");
      const spec = JSON.parse(file.text) as CodexSpec;
      if (spec.endpoint !== modelUrl + "/v2") throw new Error("unexpected Codex model door");
      spec.config.model_providers = { fleetd: {
        name: "fleetd", base_url: spec.endpoint, env_key: AUTH_ENV, wire_api: "responses", request_max_retries: 0, stream_max_retries: 0,
      } };
      spec.config.enable_request_compression = false;
      spec.config.projects = { [cwd]: { trust_level: "untrusted" } };
      return {
        args: options.args, env,
        signIn: env[AUTH_ENV] ? { header: "authorization", value: `Bearer ${env[AUTH_ENV]}` } : undefined,
        driver: new CodexDriver(spec, thread, (id) => { thread = id; }, sessionId),
      };
    },
    command(argv) {
      const command = shell(argv);
      return command === undefined ? { by: "program" } : { command };
    },
  };
}
