// A stand-in for Claude Code, for its row of the check while the real program may not run. It speaks the lines Claude
// Code speaks on its input and output, as far as the driver reads them, asks the model as Claude Code does, and does
// what the model's answer says with three tools of its own, as Claude Code would in its own process: Bash (by the
// box's shell), Write and Read. It picks up nothing from a repository by itself, so it shows only that the row's
// whole path works, never that Claude Code keeps its walls. It goes to the machine as a file of the program's home
// and is started by the box's Bun, so it imports nothing of ours.
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

type Block = { type: string; id: string; name: string; text?: string; input: { command: string; file_path: string; content: string } };

const log = join(process.env.HOME!, process.env.STAND_IN_LOG!);
mkdirSync(dirname(log), { recursive: true });
const say = (line: unknown) => console.log(JSON.stringify(line));
const keep = (line: unknown) => appendFileSync(log, `${JSON.stringify(line)}\n`);
const tried = (does: () => string): string => {
  try {
    return does();
  } catch (error) {
    return `Error: ${(error as Error).message}`;
  }
};
const TOOLS = ["Bash", "Write", "Read"].map((name) => ({ name, description: name, input_schema: { type: "object" } }));

for await (const raw of console) {
  const told = JSON.parse(raw) as { type: string; uuid: string; message: { role: string; content: unknown } };
  if (told.type !== "user") continue;
  say({ type: "command_lifecycle", command_uuid: told.uuid, state: "started" });
  keep(told);
  const messages: unknown[] = [told.message];
  for (;;) {
    const answer = (await (
      await fetch(`${process.env.ANTHROPIC_BASE_URL}/v1/messages`, {
        method: "POST",
        headers: { "x-api-key": process.env.ANTHROPIC_API_KEY!, "content-type": "application/json" },
        body: JSON.stringify({ model: "stand-in", max_tokens: 1, tools: TOOLS, messages }),
      })
    ).json()) as { id: string; content: Block[] };
    messages.push({ role: "assistant", content: answer.content });
    keep({ type: "assistant", message: { role: "assistant", content: answer.content } });
    const use = answer.content.find((block) => block.type === "tool_use");
    if (!use) {
      say({ type: "result", subtype: "success", is_error: false, result: answer.content.map((block) => block.text ?? "").join(""), user_message_uuid: told.uuid });
      break;
    }
    say({ type: "assistant", message: { id: answer.id, content: [use] } });
    const content = tried(() => {
      if (use.name === "Write") return writeFileSync(use.input.file_path, use.input.content), "written";
      if (use.name === "Read") return readFileSync(use.input.file_path, "utf8");
      // Every shell in this box is the stand-in shell: the command runs wherever the driver has it run.
      const ran = Bun.spawnSync(["sh", "-c", use.input.command], { stdio: ["ignore", "pipe", "pipe"] });
      return `${ran.stdout}${ran.stderr}`;
    });
    const result = { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: use.id, content }] } };
    say(result);
    keep(result);
    messages.push(result.message);
  }
}
