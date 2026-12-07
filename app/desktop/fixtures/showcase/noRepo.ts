// Projects with no repo (a chat with a lead in a folder) for the showcase: Ada and Home, their rows in the snapshot,
// and Ada's tool approval card.
import { type Ref } from "../kit/chat.ts";
import type { Fixture } from "../kit/fixture.ts";
import { at, uuid } from "../kit/ids.ts";
import { type JsonObject } from "../kit/json.ts";

export const ADA = { machineId: "devbox", projectId: "6dd9376b-4709-44a8-869e-fb5645046d52" } as const;
export const HOME = { machineId: "devbox", projectId: "b9c1435a-fb02-4e0a-87ce-9d5e779c55a2" } as const;

const CREATOR = { keyId: "k-laptop", name: "laptop" };

/** A project with no repo, as the snapshot lists it beside the others (the showcase's too). */
export const ownProject = (f: Fixture, ref: Ref, title: string, folder: string, archivedAgoMs?: number): JsonObject => ({
  machineId: ref.machineId,
  projectId: ref.projectId,
  title,
  workspaceRoot: `/home/dev/projects/${folder}`,
  lastActivityAt: at(f.now, -600_000),
  threads: { failed: 0, idle: 1, running: 0, waiting: 0 },
  createdBy: CREATOR,
  ...(archivedAgoMs === undefined ? {} : { archivedAt: at(f.now, -archivedAgoMs) }),
});

/** A call a lead makes through one of its MCP servers: the server, the tool, what it says it does, and its input. */
export interface ToolCall {
  readonly server: string;
  readonly tool: string;
  readonly action: "send" | "write";
  readonly summary: string;
  readonly input: JsonObject;
}

const BOOKING: ToolCall = {
  server: "tables",
  tool: "book_table",
  action: "write",
  summary: "Book a table for two on Tuesday at 12:30",
  input: { restaurant: "Casa Lina", date: "2026-11-03", time: "12:30", people: 2, name: "Sam" },
};

/**
 * A lead's ask through one of its MCP servers, as the hub files it: the tool's input, and the card the integrations
 * policy makes of it. Ada's table for lunch here; the showcase's lease renewal.
 */
export const toolApproval = (project: Ref, name: string, call: ToolCall = BOOKING): JsonObject => ({
  kind: "command_approval",
  machineId: project.machineId,
  state: "open",
  permission: {
    requestId: `perm-${name}-1`,
    threadId: uuid(`inbox ${name} thread`),
    toolName: `mcp__${call.server}__${call.tool}`,
    summary: call.summary,
    input: call.input,
    preview: {
      server: call.server,
      tool: call.tool,
      action: call.action,
      title: `Use ${call.tool} on ${call.server}`,
      input: JSON.stringify(call.input, null, 2),
    },
  },
});

