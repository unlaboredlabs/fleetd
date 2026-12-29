// `fleetd refused-hook <role>`: the PreToolUse hook of a Claude agent's Bash calls, which tells it when one of fleetd's
// rules refuses the command (../node/runner/claude/refused.ts). It never fails the call.
import { hookAnswer } from "../node/runner/claude/refused.ts";

export async function runHook(role: string): Promise<number> {
  try {
    const answer = hookAnswer(await Bun.stdin.text(), role);
    if (answer !== undefined) process.stdout.write(`${answer}\n`);
  } catch {}
  return 0;
}
