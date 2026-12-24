// Today's own hub client (app/desktop/src/main/hub/client.ts) as a program of its own, for bench.ts to measure beside
// `fleetd-link`: it connects, opens a chat, reads its first page and every bot's newest line, and then listens. It
// keeps nothing and draws nothing: in the real app its window does that on top.
//
//   bun build app/native/qa/today.ts --target=node --outfile today.mjs && node today.mjs <hub> <key file> <project>
import { readFileSync } from "node:fs";
import { HubClient } from "../../desktop/src/main/hub/client.ts";
import { webSocketTransport } from "../../desktop/src/main/hub/transport.ts";

const [hub, keyFile, projectId] = process.argv.slice(2) as [string, string, string];
const projectRef = { machineId: "lab-a", projectId };
let deltas = 0;
let bytes = 0;
const client = new HubClient({
  hub,
  key: readFileSync(keyFile, "utf8").trim(),
  transport: webSocketTransport,
  emit: (frame) => {
    if (frame.t === "chat_delta") {
      deltas++;
      bytes += frame.delta.append.length;
    }
    if (frame.t !== "snapshot") return;
    client.chat(projectRef);
    void client.call({ tool: "chat_history", input: { projectRef, limit: 50 } }).then(() => { console.log("ready"); });
  },
});
client.start();
process.stdin.on("data", () => { console.log(`deltas ${String(deltas)} ${String(bytes)}`); });
