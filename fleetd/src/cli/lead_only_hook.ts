// `fleetd lead-only-hook <writer|reviewer> <server>...`: the PreToolUse hook of a Claude agent whose bot asks before it
// acts (node/lead_only.ts `hook`). claude gives the call on stdin; the answer, if any, refuses it with the line the
// agent reads. Anything that keeps it from reading the call ends 2, which refuses the call too.
import { HOOK_COMMAND, hookAnswer, parsed } from "../node/lead_only.ts";

/** Prints the hook's answer, if any. */
export async function runHook(argv: string[]): Promise<number> {
  const names = argv.slice(1);
  const held = parsed({
    role: argv[0],
    servers: names.map((s) => s.replace(/^treg:/, "")),
    treg: names.filter((s) => s.startsWith("treg:")).map((s) => s.slice(5)),
  });
  try {
    if (!held) throw new Error(`usage: fleetd ${HOOK_COMMAND} <writer|reviewer> <server>...`);
    const answer = hookAnswer(await Bun.stdin.text(), held);
    if (answer !== undefined) process.stdout.write(`${answer}\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`fleetd couldn't check this call against the bot's "Ask me before it acts", so it wasn't made (${(error as Error).message}). Tell your lead.\n`);
    return 2;
  }
}
