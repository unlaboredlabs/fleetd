// Before a session's claude resumes, its host takes a turn the model refused out of the conversation
// (shared/refused_turn.ts): claude would send the refused request again, and be refused again, on every later turn. The
// node closes a claude whose turn was refused (sessions/index.ts), so the next message resumes through here. On the
// session's own computer, whichever it is (this machine, a hosted box), as its conversation is there.
import { realpathSync, renameSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { withoutRefusedTurns } from "../../../shared/refused_turn.ts";
import { claudeSessionFile } from "../../sessions/state.ts";

/**
 * `args` for a claude about to start in `cwd`, its conversation without the refused turns at its end. A resume
 * (`--resume <id>`) of a conversation left with nothing once they go starts it afresh under the same id
 * (`--session-id`), its file gone; any other start, or a conversation that can't be read, is left as it is. `log` says
 * what went.
 */
export function withoutRefused(env: Record<string, string | undefined>, args: string[], cwd: string, log: (line: string) => void): string[] {
  const at = args.indexOf("--resume");
  const id = at >= 0 ? args[at + 1] : undefined;
  if (id === undefined) return args;
  let real = cwd;
  try {
    real = realpathSync(cwd);
  } catch {}
  const file = claudeSessionFile(env.CLAUDE_CONFIG_DIR ?? join(env.HOME ?? homedir(), ".claude"), real, id);
  try {
    const cut = withoutRefusedTurns(readFileSync(file, "utf8"));
    if (!cut) return args;
    if (cut.empty) {
      unlinkSync(file);
      log(`the model refused every turn of the session's conversation: it starts afresh {"sessionId":"${id}","turns":${cut.turns}}`);
      const fresh = [...args];
      fresh[at] = "--session-id";
      return fresh;
    }
    const tmp = `${file}.refused`;
    writeFileSync(tmp, cut.text, { mode: statSync(file).mode & 0o777 });
    renameSync(tmp, file);
    log(`turns the model refused came out of the session's conversation before it resumes {"sessionId":"${id}","turns":${cut.turns}}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") log(`the session's conversation wasn't read for refused turns {"sessionId":"${id}","error":${JSON.stringify(String(error))}}`);
  }
  return args;
}
