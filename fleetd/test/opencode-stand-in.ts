// The server protocol used by the one-process OpenCode driver. No network, model or account.
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";

const [home, socket, model] = Bun.argv.slice(2);
const note = (line: string) => appendFileSync(join(home!, "seen"), line + "\n");
const config = JSON.parse(readFileSync(join(home!, ".fleetd-opencode/.config/opencode/opencode.json"), "utf8"));
const session = { id: "ses_one" };
const tool = { type: "tool", id: "call_1", state: { status: "running" } };
let history = { info: session, messages: [{ type: "assistant", content: [tool] }] };
let events: ReadableStreamDefaultController<Uint8Array>;
const pending = Promise.withResolvers<void>();
const send = (type: string, fields = {}) => events.enqueue(Buffer.from("data: " + JSON.stringify({ type, data: { sessionID: session.id, ...fields } }) + "\n\n"));
/** Each prompt so far, a steer included: a question to the model has them all. */
const texts: string[] = [];
let failed = false;
async function ask() {
  const content = JSON.stringify({ text: "private-value", login: { user: "sample", key: "demo" }, pin: 486271 });
  const result = fetch("http://localhost/chat/completions", {
    unix: model, method: "POST", headers: { authorization: "Bearer " + config.providers.endpoint.settings.apiKey },
    body: JSON.stringify({ model: "model-1", messages: [{ role: "tool", tool_call_id: tool.id, content }, ...texts.map(content => ({ role: "user", content }))] }),
  });
  await pending.promise;
  if (tool.state.status === "running") {
    Object.assign(tool.state, { status: "completed", content: "private-value" });
    send("session.tool.success", { id: tool.id });
  }
  const answer = await result;
  const said = await answer.text();
  failed = !answer.ok;
  if (failed) {
    // Its message is the one of a JSON error, or else only the status.
    let message = "HTTP " + answer.status;
    try { message = JSON.parse(said).error.message; } catch {}
    send("session.step.failed", { error: { message } });
    return send("session.execution.failed");
  }
  send("session.text.delta", { assistantMessageID: "m", delta: "done" });
  send("session.execution.succeeded");
}
const data = (data: unknown) => Response.json({ data });

const server = Bun.serve({
  unix: socket!,
  async fetch(request) {
    if (request.headers.get("authorization") !== "Basic " + Buffer.from("opencode:" + process.env.OPENCODE_PASSWORD).toString("base64")) return new Response(null, { status: 401 });
    const path = new URL(request.url).pathname;
    const body = request.method === "GET" ? {} : await request.json() as any;
    if (path === "/api/event") return new Response(new ReadableStream({ start(c) { events = c; c.enqueue(Buffer.from(": ready\n\n")); } }));
    if (path.endsWith("/export")) {
      note("export " + history.messages[0]!.content[0]!.state.status);
      const exported = data(history);
      pending.resolve();
      return exported;
    }
    note(path + " " + JSON.stringify(body));
    if (path.endsWith("/import")) history = body;
    if (path.endsWith("/prompt")) texts.push(body.text);
    // After a question that failed, the next prompt asks again. OpenCode takes a moment to, in which another can join it.
    if (path.endsWith("/prompt") && failed) {
      failed = false;
      setTimeout(ask, 100);
    }
    else if (path.endsWith("/prompt") && body.text.startsWith("shell:")) {
      const result = JSON.parse(body.text.slice(6));
      const plugin = (await import(join(home!, ".fleetd-opencode/.config/opencode/fleetd-shell/index.js"))).default;
      const shell = { description: "", execute: async (..._args: unknown[]) => result };
      await plugin.setup({ tool: { transform: (edit: Function) => edit({ update: (_: string, change: Function) => change(shell) }) } });
      send("session.tool.input.started", { id: tool.id, name: "shell" });
      try {
        send("session.tool.success", { id: tool.id, ...await shell.execute({ command: "grep" }, {}) });
      } catch (e) {
        send("session.tool.failed", { id: tool.id, error: { message: (e as Error).message } });
      }
      send("session.execution.succeeded");
    }
    else if (path.endsWith("/prompt") && !body.text.includes("hold")) {
      send("session.tool.input.started", { id: tool.id, name: "write" });
      send("session.tool.called", { id: tool.id, input: { path: "/work/a" } });
      send("permission.asked", { id: "ask", source: { id: tool.id } });
    }
    if (path.endsWith("/interrupt")) send("session.execution.interrupted");
    if (path.endsWith("/reply") && body.decision === "once") await ask();
    return data(session);
  },
});
console.log("ready");
for await (const _ of console) {}
await server.stop(true);
