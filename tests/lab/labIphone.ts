// `node tests/lab/labIphone.ts <hub url> <key file> <machine id>`, run by `scripts/phone-lab.sh iphone`: turns on the
// lab's Mac's switch "Agents may use an iPhone plugged into this Mac" (machine_roles_set phone) as the lab's admin, so
// the lab Mac's stand-in iPhone (screen-lab.ts --phone) shows in the apps' Phone tab and sheet. The lab hub only.
import fs from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";

const [hubUrl, keyFile, machineId] = process.argv.slice(2);
if (hubUrl === undefined || keyFile === undefined || machineId === undefined) throw new Error("usage: labIphone.ts <hub url> <key file> <machine id>");
const client = new Client({ name: "fleetd-phone-lab", version: "0" });
const headers = { authorization: `Bearer ${fs.readFileSync(keyFile, "utf8").trim()}` };
await client.connect(new StreamableHTTPClientTransport(new URL(`${hubUrl}/mcp`), { requestInit: { headers } }) as Transport);
const result = await client.callTool({ name: "machine_roles_set", arguments: { machineId, phone: true } });
const text = (result.content as Array<{ text: string }>)[0]?.text ?? "";
await client.close();
if (result.isError === true) throw new Error(`machine_roles_set: ${text}`);
console.log(`phone-lab: ${(JSON.parse(text) as { next?: string }).next ?? "the iPhone is turned on for agents"}`);
