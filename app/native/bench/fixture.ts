/**
 * Writes chat.txt: today's app's stream-in-long fixture (app/desktop/perf, `pnpm build:test`) without what the bench
 * window doesn't draw, so the native numbers and today's are of the same bots, the same 1,550 messages and the same
 * streamed reply. Its 1,550 messages are 40 texts, so it stays small. Run by hand when that fixture changes:
 * `bun bench/fixture.ts`.
 *
 * One line each, tab-separated, newlines in a text as \n: `bot <title>`, `text <text>`, `say <h|l> <text's index>`,
 * `delta <text>`.
 */
interface Message {
  seq: number;
  author: string;
  text: string;
  state: string;
}

const dir = new URL(".", import.meta.url).pathname;
const fixture = await Bun.file(`${dir}../../desktop/fixtures/stream-in-long.json`).json();
const line = (kind: string, text: string) => `${kind}\t${text.replaceAll("\\", "\\\\").replaceAll("\n", "\\n")}`;

const first = fixture.calls
  .filter((c: any) => c.tool === "chat_history" && c.input.projectRef.projectId === fixture.frames[0].snapshot.projects[0].projectId)
  .find((c: any) => c.input.before === undefined && c.input.after === undefined);
const arriving: Message[] = fixture.frames.filter((f: any) => f.event?.type === "chat.message").map((f: any) => f.event.data.message);
const messages: Message[] = [...first.outcome.output.messages, ...arriving].filter((m) => m.state === "final");
const texts = [...new Set(messages.map((m) => m.text))];

const out = [
  ...fixture.frames[0].snapshot.projects.map((p: any) => line("bot", p.title)),
  ...texts.map((t) => line("text", t)),
  ...messages.map((m) => line("say", `${m.author === "human" ? "h" : "l"} ${texts.indexOf(m.text)}`)),
  ...fixture.frames.filter((f: any) => f.t === "chat_delta").map((f: any) => line("delta", f.delta.append)),
];
await Bun.write(`${dir}chat.txt`, `${out.join("\n")}\n`);
console.log(`${messages.length} messages of ${texts.length} texts, ${out.length} lines`);
