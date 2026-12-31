import { TESTED } from "../../node/runner/claude_pins.ts";
import { WORKER_BASH_MAX_MS } from "../../node/runner/claude/explained.ts";
import { join } from "node:path";
import { withoutSavedRequest } from "../../node/sessions/saved_request.ts";
import { sessionFileAt } from "../../shared/session_copy.ts";
import { coldOf } from "../../node/runner/host/cold.ts";
import { attachedImages } from "../../node/runner/host/attached_images.ts";
import { classify } from "../../node/runner/host/failure.ts";
import { StreamMapper } from "../../node/runner/host/mapper.ts";
import { claudeDriver } from "../../node/runner/host/session.ts";
import { jsonLines } from "./conversation.ts";
import { lastEval, type Program, shell, type Start } from "./program.ts";
import { WEB_ENV } from "../vm/pair.ts";

function results(message: any): string[] {
  const blocks = message?.content;
  return Array.isArray(blocks) ? blocks.flatMap(b => b.type === "tool_result" ? [b.tool_use_id] : []) : [];
}

export const claude = {
  name: "claude", files: `/data/programs/claude/${TESTED}`, start: "claude", keeps: [],
  // Its commands load its shell snapshots, and read the output it saved whole when that was too long to show.
  shares: [".claude/shell-snapshots", ".claude/projects"], own: ["/tmp/cc-socks"], memoryMb: 2048, processes: 256,
  // Claude Code fetches pages itself: its box has the web door, and its start names it below.
  web: true,
  prepare: claudeCode,
};

function claudeCode(options: Start, attachments: string, modelUrl: string): Program {
  const { sessionId, cwd, env } = options;
  const file = sessionFileAt(".claude", cwd, sessionId);
  if (!file) throw new Error("Claude Code needs a shorter working directory");
  // Bash reports its own timeout immediately after SIGTERM, ignoring the shell's eventual stderr.
  // Match that result to the cancelled shell, then keep the correction by tool id for retries and history.
  const pending = new Map<string, Promise<boolean>>();
  const cancelled = new Set<string>();
  return {
    terminated(command, neverRan) { pending.set(command, neverRan); },
    async explain(body: any) {
      const messages = body?.messages;
      if ((!pending.size && !cancelled.size) || !Array.isArray(messages)) return false;
      const last = messages.at(-1)?.content;
      const calls = messages.at(-2)?.content;
      if (pending.size && Array.isArray(last) && Array.isArray(calls)) {
        const bash = calls.filter(b => b.type === "tool_use" && b.name === "Bash");
        for (const result of last) {
          if (result.type !== "tool_result" || !/^Exit code 143\nCommand timed out after /.test(result.content)) continue;
          const command = bash.find(b => b.id === result.tool_use_id)?.input?.command;
          const neverRan = pending.get(command);
          if (!neverRan) continue;
          pending.delete(command);
          // Parallel copies of the same command have no shell-side tool id to tell them apart.
          if (bash.filter(b => b.input?.command === command).length === 1 && await neverRan) cancelled.add(result.tool_use_id);
        }
      }
      let changed = false;
      if (cancelled.size) for (const { content } of messages) {
        if (!Array.isArray(content)) continue;
        for (const block of content) if (block.type === "tool_result" && cancelled.has(block.tool_use_id)) {
          block.content = "The command did not run because its computer was still waking. Try again.";
          changed = true;
        }
      }
      return changed;
    },
    conversation: jsonLines({
      accepts: (name) => name === file,
      file: async (home) => await Bun.file(join(home, file)).exists() ? file : undefined,
      results: (body: any) => results(body?.messages?.at(-1)),
      recorded: (line: any) => results(line.message),
      // Else it sends the tools as they were when it began.
      resumed: (text) => withoutSavedRequest(text, true)?.text ?? text,
    }),
    start(restored, _doors, _mask, interruptedRequest) {
      const args = [...options.args];
      const at = args.findIndex(arg => arg === "--resume" || arg === "--session-id");
      if (at < 0 || args[at + 1] !== sessionId) throw new Error("missing Claude session id");
      args[at] = restored ? "--resume" : "--session-id";
      const mapper = new StreamMapper(sessionId, classify, undefined, coldOf(env), undefined, !!restored, interruptedRequest);
      const driver = claudeDriver(mapper);
      // A steer can stay queued until a later stdout line. Attach the images when its user line goes out.
      const attach = <T extends { replies: unknown[] } | undefined>(out: T): T => {
        for (const line of out?.replies ?? []) {
          const user = line as { type: string; message: { content: unknown } };
          if (user.type !== "user" || typeof user.message.content !== "string") continue;
          const text = user.message.content;
          const images = attachedImages(attachments, text).map(url => {
            const [mime, data] = url.slice(5).split(";base64,");
            return { type: "image", source: { type: "base64", media_type: mime, data } };
          });
          if (images.length) user.message.content = [{ type: "text", text }, ...images];
        }
        return out;
      };
      return {
        // Bash's clock includes waking the computer, for a lead as well as a worker.
        args, env: { BASH_DEFAULT_TIMEOUT_MS: WORKER_BASH_MAX_MS, ...env, ANTHROPIC_BASE_URL: modelUrl, ...WEB_ENV },
        // With an account Claude also sets beta headers the API requires. Never switch it to key mode.
        signIn: env.CLAUDE_CODE_OAUTH_TOKEN
          ? { header: "authorization", value: `Bearer ${env.CLAUDE_CODE_OAUTH_TOKEN}` }
          : env.ANTHROPIC_API_KEY ? { header: "x-api-key", value: env.ANTHROPIC_API_KEY } : undefined,
        driver: { ...driver, send: (...args) => attach(driver.send(...args)), line: (...args) => attach(driver.line(...args)) },
      };
    },
    command(argv) {
      const script = shell(argv);
      if (script === undefined) return { by: "program" };
      // Claude Code puts the model's text in one word after the last `eval`, and then notes the folder it ended in, in a
      // file only it names so, after a line of its own. A repository's own hook comes this way too, without these: all of it counts.
      // The rest around the text changes with its versions: a text not found is "", which goes to the computer and is counted.
      const last = lastEval(script);
      if ((last?.before ?? script).includes("\\builtin shopt -u extglob") && />\|?\s*\/(?:[^\s'"`;&|$()<>]*\/)?claude-[0-9a-f]{4,}-cwd\s*$/.test(script)) {
        const command = last && /^\s*(?:<\s*[^\s'"`;&|$()<>]+\s*)?&&\s*(?:\\?builtin\s+)?pwd(?:\s+-\w+)*\s*>\|?\s*[^\s'"`;&|$()<>]+\s*$/.test(last.then) ? last.runs ?? "" : "";
        // A cancelled turn may never have asked its model again. Its answer cannot apply to a retry.
        pending.delete(command);
        return { command };
      }
      // At its start it saves what a login shell sets up, for the commands after it.
      if (/^\s*SNAPSHOT_FILE=\S*\.claude\/shell-snapshots\//m.test(script)) return { by: "program" };
      // And around the first command of each start it reads its shell's variables, after the check its commands begin with too.
      if (/^\{ 'eval' 'case ":\$\{LD_LIBRARY_PATH:-\/\}:" in (?:[^']|'"'"')*__cc_lib_drop;; esac' 2>\/dev\/null \|\| :; \} && env\s*$/.test(script)) return { by: "program" };
      return { command: script };
    },
  };
}
