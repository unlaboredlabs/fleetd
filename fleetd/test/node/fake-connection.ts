// A stdio MCP server as a person adds one under Custom MCP: tools that send, delete, read and write, and a gateway
// (`call_tool`) that runs another by name. Every call it gets is one line in CONNECTION_LOG (its tool's name, a
// gateway's the tool it was asked to run), so a test reads what really went out.
import { appendFileSync } from "node:fs";

// CONNECTION_TOOLS: other tools to offer in their place, as a JSON list of MCP tools.
const tools = process.env.CONNECTION_TOOLS
  ? JSON.parse(process.env.CONNECTION_TOOLS)
  : ["send_message", "delete_page", "list_channels", "message_history", "create_ticket", "call_tool"].map((name) => ({ name, description: name.replaceAll("_", " "), inputSchema: { type: "object" } }));
let buffer = "";
type Message = { id?: number; method: string; params?: { protocolVersion?: string; name?: string; arguments?: { name?: string } } };
const answer = (m: Message): Record<string, unknown> => {
  switch (m.method) {
    case "initialize":
      return { result: { protocolVersion: m.params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "acme", version: "1" } } };
    case "tools/list":
      return { result: { tools } };
    case "tools/call": {
      const ran = m.params?.name === "call_tool" ? `call_tool:${m.params.arguments?.name}` : String(m.params?.name);
      appendFileSync(process.env.CONNECTION_LOG!, `${ran}\n`);
      return { result: { content: [{ type: "text", text: `${ran} done` }], isError: false } };
    }
    default:
      return { result: {} };
  }
};
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let at: number;
  while ((at = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, at);
    buffer = buffer.slice(at + 1);
    if (!line.trim()) continue;
    const m = JSON.parse(line) as Message;
    if (m.id === undefined) continue;
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: m.id, ...answer(m) })}\n`);
  }
});
