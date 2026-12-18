import { readFileSync, statSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { MAX_INPUT_BYTES, sha256, validateAttemptRef, validateJob } from "../shared/jobs.ts";
import { envDeps, sendCall } from "./agent_mcp/index.ts";
import { at } from "./agent_mcp/json.ts";
import { ArgError, parse, type Parsed } from "./args.ts";
import { eprintln, println } from "./common.ts";
import { sealJobFile } from "./job_secret.ts";
import { McpClient } from "./mcp_client.ts";
import { call, keyAndUrl, Refused, reportAs } from "./steer.ts";
import { JOB_USAGE } from "./usages.ts";

type Send = (op: string, fields: object) => Promise<unknown>;

async function connect(args: Parsed): Promise<Send> {
  const bot = args.str("bot");
  if (bot === undefined) {
    if (args.has("key-file") || args.has("workspace")) throw new ArgError("Give --bot <machine>/<bot> for a workspace call.");
    const deps = envDeps();
    return async (op, fields) => {
      const answer = await sendCall({ op, ...fields }, deps);
      if (!("result" in answer)) throw new Refused(String(at(answer.error, "message") ?? "The node refused this job call."));
      return answer.result;
    };
  }
  const [machineId, projectId, extra] = bot.split("/");
  if (!machineId || !projectId || extra !== undefined) throw new ArgError("Give --bot <machine>/<bot>.");
  const { url, key } = keyAndUrl(args.str("key-file") ?? process.env.FLEETD_KEY_FILE, args.str("workspace"));
  const client = await McpClient.connect(url, key, "fleetd-job", 15_000);
  return async (op, fields) => op === "job_key"
    ? { sealTo: (await call(client, "hub_info", {}, 30_000)).boxPubKey }
    : call(client, op, { projectRef: { machineId, projectId }, ...fields }, 90_000);
}

function read(path: string, limit: number): Buffer {
  const stat = statSync(path);
  if (!stat.isFile() || stat.size > limit) throw new ArgError("Expected a regular file within the job size limits.");
  return readFileSync(path);
}

export async function jobRequest(argv: string[]): Promise<unknown> {
  const [verb, ...rest] = argv;
  const options = { bot: "str", workspace: "str", "key-file": "str" } as const;
  const args = parse(rest, {
    positionals: true,
    options: verb === "run" ? {
      ...options, ref: "str", size: "str", setup: "str", "setup-sha256": "str", command: "str", timeout: "str",
      input: "multi", "secret-file": "str", "secret-name": "str", "setup-secret-file": "str", "setup-secret-name": "str", runtime: "str",
    } : verb === "show" ? { ...options, ref: "str" } : options,
  });
  if (args instanceof ArgError) throw args;
  if (verb !== "run" && verb !== "show" && verb !== "cancel" && verb !== "list") throw new ArgError("Expected run, show, list or cancel.");
  if (verb === "show" && args.has("ref")) {
    if (args.positionals.length) throw new ArgError("Give one job id or --ref, not both.");
    const attemptRef = validateAttemptRef(args.str("ref"));
    return (await connect(args))("job_show", { attemptRef });
  }
  const target = verb === "show" || verb === "cancel";
  if (args.positionals.length !== (target ? 1 : 0)) throw new ArgError(target ? "Give one job id." : "Unexpected positional argument.");
  if (verb !== "run") return (await connect(args))(`job_${verb}`, target ? { jobId: args.positionals[0] } : {});
  const setup = args.str("setup");
  if (!setup || !args.has("setup-sha256")) throw new ArgError("Give --setup and --setup-sha256.");
  const secret = args.str("secret-file");
  const setupSecret = args.str("setup-secret-file");
  if (secret !== undefined && args.has("secret-name")) throw new ArgError("Choose --secret-file or --secret-name, not both.");
  if (setupSecret !== undefined && args.has("setup-secret-name")) throw new ArgError("Choose --setup-secret-file or --setup-secret-name, not both.");
  let remaining = MAX_INPUT_BYTES;
  const files = args.multi("input").map((given) => {
    const [path, digest] = given.split(/:(?=[^/]*$)/);
    if (!path || (digest !== undefined && !/^[a-fA-F0-9]{64}$/.test(digest))) throw new ArgError("Give --input <path>[:sha256].");
    const bytes = read(path, remaining);
    remaining -= bytes.length;
    return { name: basename(path), data: bytes.toString("base64"), sha256: digest ?? sha256(bytes) };
  });
  const input = validateJob({
    size: args.str("size"), setup: read(setup, 1 << 20).toString("utf8"), setupSha256: args.str("setup-sha256"),
    command: args.str("command"), timeoutSec: args.has("timeout") ? Number(args.str("timeout")) : undefined,
    files, secretName: args.str("secret-name"), setupSecretName: args.str("setup-secret-name"), runtime: args.str("runtime"), attemptRef: args.str("ref"),
  });
  const send = await connect(args);
  if (secret !== undefined || setupSecret !== undefined) {
    const sealTo = at(await send("job_key", {}), "sealTo");
    const seal = (file: string) => {
      const path = resolve(file);
      return sealJobFile(path, [dirname(path)], sealTo);
    };
    if (secret !== undefined) input.sealedSecret = seal(secret);
    if (setupSecret !== undefined) input.sealedSetupSecret = seal(setupSecret);
  }
  return send("job_run", input);
}

export async function jobCommand(argv: string[]): Promise<number> {
  try {
    println(JSON.stringify(await jobRequest(argv)));
    return 0;
  } catch (error) {
    if (error instanceof ArgError) {
      eprintln(`${error.message}\n\nusage:\n${JOB_USAGE}`);
      return 2;
    }
    if (error instanceof Refused) return reportAs("job", error);
    eprintln(`fleetd job: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}
