// Shared test rig for personal computer tests (hub, `/personal/link`, client connection, and stub macOS screen transport).
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Registry } from "../src/hub/api/registry.ts";
import type { chat } from "../src/hub/chat/index.ts";
import { serve, stop } from "../src/hub/http/index.ts";
import { leadCalls, type LeadCall } from "../src/hub/lead_calls/index.ts";
import { LeadRecords } from "../src/hub/leads/records.ts";
import { personalComputerLinkArea, wirePersonalComputers } from "../src/hub/personal_computers/index.ts";
import { register as registerPersonalComputers } from "../src/hub/personal_computers/tools.ts";
import { events } from "../src/hub/store/events.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { PersonalComputerClient } from "../src/personal_computer/client.ts";
import { generatePersonalComputerKey } from "../src/personal_computer/key.ts";
import {
  MacScreenController,
  type MacScreenHelperRequest,
  type MacScreenHelperResponse,
  type MacScreenTransport,
} from "../src/personal_computer/mac_screen.ts";
import type { PersonRef, ProjectRef } from "../src/shared/contracts.ts";
import type {
  PcActiveWork,
  PcMacPermission,
  PersonalComputerPlatform,
  PersonalComputerScreenAction,
} from "../src/shared/personal_computer.ts";
import { waitFor } from "./helpers.ts";
import { caller, testHub } from "./hub-helpers.ts";
import { answering } from "./lead-input.ts";

export class StubMacTransport implements MacScreenTransport {
  readonly requests: MacScreenHelperRequest[] = [];
  releaseCalls: boolean[] = [];
  closed = false;
  handler: (req: MacScreenHelperRequest) => Promise<MacScreenHelperResponse> | MacScreenHelperResponse = (req) => ({
    id: req.id,
    ok: true,
  });

  constructor(private readonly released = { releasedButtons: 1, releasedKeys: 1 }) {}

  async send(req: MacScreenHelperRequest): Promise<MacScreenHelperResponse> {
    this.requests.push(req);
    return await this.handler(req);
  }

  async releaseAndReset(inFlight: boolean): Promise<{ releasedButtons: number; releasedKeys: number }> {
    this.releaseCalls.push(inFlight);
    return this.released;
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

export interface PersonalComputerRigOpts {
  bot: ProjectRef;
  threadId: string;
  title: string;
  workspaceName: string;
  tempPrefix: string;
  people: readonly { person: PersonRef; role: "owner" | "member" }[];
}

export function setupPersonalComputerRig(
  cleanups: (() => Promise<void> | void)[],
  opts: PersonalComputerRigOpts,
) {
  const th = testHub(Date.now());
  const { hub } = th;
  const tools = new Registry();
  const root = mkdtempSync(join(tmpdir(), opts.tempPrefix));
  const workspaceRoot = join(root, opts.workspaceName);
  registerPersonalComputers(tools);
  wirePersonalComputers(hub);

  opts.people.forEach(({ person, role }, i) => {
    hub.db.conn
      .query("INSERT OR REPLACE INTO people (person_id, name, role, created_ms) VALUES (?1, ?2, ?3, ?4)")
      .run(person.personId, person.name, role, i + 1);
  });

  store(hub).projectsUpsertMany(opts.bot.machineId, [
    {
      ...opts.bot,
      title: opts.title,
      workspaceRoot,
      lastActivityAt: new Date(hub.clock.now()).toISOString(),
      threads: { failed: 0, idle: 0, running: 0, waiting: 0 },
    } as never,
  ]);
  new LeadRecords(hub.db).leadPut({
    projectRef: opts.bot,
    threadId: opts.threadId,
    sessionGeneration: 1,
    startedAt: new Date(hub.clock.now()).toISOString(),
  });

  const server = serve(hub, tools, 0);
  const hubUrl = `http://127.0.0.1:${server.port}`;

  cleanups.push(async () => {
    hub.shutdown.abort();
    await stop(server);
    th.done();
    rmSync(root, { recursive: true, force: true });
  });

  const callTool = async <T,>(
    c: ReturnType<typeof caller>,
    name: string,
    args: Record<string, unknown>,
  ): Promise<T> => {
    const out = await tools.call(hub, c, name, args);
    if ("error" in out) throw new Error(`Tool ${name} failed: ${JSON.stringify(out.error)}`);
    return out.output as T;
  };

  const enableComputer = async (person: PersonRef, name: string, platform: PersonalComputerPlatform = "linux") => {
    const keys = generatePersonalComputerKey();
    const res = await callTool<{
      computer: { computerId: string; name: string; platform: PersonalComputerPlatform; online: boolean };
    }>(caller("operate", true, person), "personal_computer_enable", {
      name,
      platform,
      pubKey: keys.pubKey,
    });
    const homeDir = join(root, `home-${res.computer.computerId}`);
    const dataDir = join(root, `data-${res.computer.computerId}`);
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    return { ...res.computer, ...keys, homeDir, dataDir };
  };

  const connectComputer = async (
    comp: {
      computerId: string;
      name: string;
      platform: PersonalComputerPlatform;
      privateKeyB64: string;
      pubKey: string;
      homeDir: string;
      dataDir: string;
    },
    transport?: StubMacTransport,
  ) => {
    const permissionPrompts: { missing: PcMacPermission[]; botTitle: string; action: PersonalComputerScreenAction }[] = [];
    const activeStates: (PcActiveWork | null)[] = [];
    const macScreen = transport
      ? new MacScreenController({
          platform: comp.platform,
          computerName: comp.name,
          transport,
          onPermissionNeeded: (missing, botTitle, action) => {
            permissionPrompts.push({ missing, botTitle, action });
          },
        })
      : undefined;
    const client = new PersonalComputerClient(
      {
        hubUrl,
        computerId: comp.computerId,
        name: comp.name,
        platform: comp.platform,
        dataDir: comp.dataDir,
        privateKeyB64: comp.privateKeyB64,
        pubKey: comp.pubKey,
        parentPid: process.pid,
      },
      {
        homeDir: comp.homeDir,
        reconnectBaseMs: 50,
        reconnectMaxMs: 200,
        ...(macScreen ? { macScreen } : {}),
        onState: (s) => activeStates.push(s.runs[0] ?? null),
        onPermissionNeeded: (info) => permissionPrompts.push(info),
      },
    );
    cleanups.push(async () => {
      await client.shutdown(false);
    });
    client.start();
    await waitFor(() => personalComputerLinkArea(hub).isOnline(comp.computerId), 4000, "computer online", 20);
    return { client, permissionPrompts, activeStates };
  };

  const callAsLead = async (
    args: Record<string, unknown>,
    threadId: string | null = opts.threadId,
  ): Promise<{ id: string; result?: Record<string, unknown>; error?: { code: string; message: string } }> =>
    (await leadCalls(hub).answer(opts.bot.machineId, {
      id: crypto.randomUUID(),
      cwd: workspaceRoot,
      ...(threadId !== null ? { threadId } : {}),
      call: { op: "personal_computer", ...args } as LeadCall,
    })) as { id: string; result?: Record<string, unknown>; error?: { code: string; message: string } };

  const setChatTurn = (...messages: ReturnType<typeof chat>["add"] extends (...a: never[]) => infer R ? R extends { message: infer M } ? M[] : never : never) => {
    answering(hub, opts.bot, ...messages);
  };

  const activityEntries = () =>
    events(hub)
      .page(0)
      .events.filter((e) => e.type === "chat.activity" && e.projectId === opts.bot.projectId)
      .map((e) => {
        const data = (e.data ?? {}) as { label?: string; detail?: string };
        return { label: data.label ?? "", detail: data.detail ?? "", summary: e.summary ?? "" };
      });

  return {
    hub,
    tools,
    server,
    callTool,
    root,
    hubUrl,
    enableComputer,
    connectComputer,
    callAsLead,
    setChatTurn,
    activityEntries,
  };
}
