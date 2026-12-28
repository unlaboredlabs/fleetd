// A stand-in for a coding program, for ./joined.ts. It speaks the lines Claude Code speaks on its input and output,
// as far as the driver reads them, and whatever it is told it does one job: reads a file of its folder, writes one,
// runs a command, saves its conversation where Claude Code would, and asks the model once. It goes to the machine
// as one of the program's own files and is started by the box's Bun, so it imports nothing of ours.
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** What it runs: says where the edit is seen from, which box that is, and how many of the program's keys are there. */
export const COMMAND = `cat made.txt && { test -e "$HOME/stand-in.ts" && echo in the program box || echo in the command box; } && echo "keys: $(env | grep -c -e ANTHROPIC -e CLAUDE)"`;

if (import.meta.main) {
  // bun <this file> --session-id <id> <the conversation's file, below HOME>
  const log = join(process.env.HOME!, Bun.argv[4]!);
  mkdirSync(dirname(log), { recursive: true });
  const say = (line: unknown) => console.log(JSON.stringify(line));
  const keep = (line: unknown) => appendFileSync(log, `${JSON.stringify(line)}\n`);
  const result = (id: string, content: string) => ({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content }] } });

  for await (const raw of console) {
    const told = JSON.parse(raw) as { type: string; uuid: string; message: unknown };
    if (told.type !== "user") continue;
    say({ type: "command_lifecycle", command_uuid: told.uuid, state: "started" });
    keep(told);

    const read = readFileSync("given.txt", "utf8").trim();
    keep({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: `given.txt says: ${read}` }] } });

    say({ type: "assistant", message: { id: "edit", content: [{ type: "tool_use", id: "write", name: "Write", input: { file_path: join(process.cwd(), "made.txt"), content: `made from: ${read}\n` } }] } });
    writeFileSync("made.txt", `made from: ${read}\n`);
    say(result("write", "ok"));
    keep(result("write", "ok"));

    // Every shell in this box is the stand-in shell: the command runs wherever the driver has it run.
    const ran = Bun.spawnSync(["sh", "-c", COMMAND], { stdio: ["ignore", "pipe", "pipe"] });
    const last = result("bash", ran.stdout.toString());
    keep(last);

    const answer = await fetch(`${process.env.ANTHROPIC_BASE_URL}/v1/messages`, {
      method: "POST",
      headers: { "x-api-key": process.env.ANTHROPIC_API_KEY!, "content-type": "application/json" },
      body: JSON.stringify({ messages: [last.message] }),
    });
    const done = { read, ran: ran.stdout.toString().trim().split("\n"), code: ran.exitCode, err: ran.stderr.toString(), model: [answer.status, await answer.text()] };
    say({ type: "result", subtype: "success", is_error: false, result: JSON.stringify(done), user_message_uuid: told.uuid });
  }
}
