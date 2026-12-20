// `node phoneLab.ts <run dir> <host>`, run by scripts/phone-lab.sh up: a throwaway fleet for the phone app to pair with,
// the factory lab's hub, node and offline claude stand-in (factory/kit.ts) with the hub listening on `host` (the
// tailnet's address, which the agents' Mac reaches), seeded with what the app shows: four projects (two with a
// picture), chats with the person's messages and the lead's replies, one order waiting on an approval, and agents
// that wait (on their own checks, on their PR's merge, for a free slot). It writes
// <run dir>/lab.json once seeded and keeps the fleet up until SIGTERM (`phone-lab.sh down`), then stops every process
// it started by PID. No real claude runs: every lead is the stand-in, which answers new messages `lab-ok`. With
// PHONE_LAB_BUSY set it keeps the workspace busy too (busy, below).
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import zlib from "node:zlib";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { callToolWith, check, descendants, fleetdCommand, ok } from "./harness.ts";
import { seedReviewExamples } from "./factory/reviewExamples.ts";
import { seedFactoryOutput } from "./factory/outputExamples.ts";
import { seedAgentMessages } from "./factory/agentMessages.ts";
import { type Factory, MACHINE, withFactory } from "./factory/kit.ts";

const [runDir, host] = process.argv.slice(2);
if (runDir === undefined || host === undefined) throw new Error("usage: node phoneLab.ts <run dir> <host>");

type Rgb = readonly [number, number, number];

function screenRules(dir: string, ref: Factory["ref"]) {
  const prompts = path.join(dir, "hub/prompts");
  const key = createHash("sha256").update(`${ref.machineId}\0${ref.projectId}`).digest("hex").slice(0, 16);
  const inventory = path.join(prompts, "projects", key);
  fs.mkdirSync(inventory, { recursive: true });
  fs.writeFileSync(path.join(prompts, "instructions.md"), "Use the strongest available model for complex changes.\nAsk two reviewers to check high-risk changes.\n");
  fs.writeFileSync(path.join(inventory, "instructions.md"), "Check low-stock alerts against the warehouse count before shipping.\n");
}

function screenAccounts(dir: string, machineHome: string, personId: string) {
  const folder = path.join(machineHome, ".fleetd/node/claude-accounts");
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  const connectedAt = new Date().toISOString();
  const plans = [personId, `${personId}.${"b".repeat(32)}`].map((account, index) => {
    const value = `lab-offline-${index}`;
    fs.writeFileSync(path.join(folder, `${account}.json`), JSON.stringify({ value }), { mode: 0o600 });
    const fingerprint = createHash("sha256").update(value).digest("hex").slice(0, 8);
    return { account, fingerprint };
  });
  return (project: number) => {
    const db = new DatabaseSync(path.join(dir, "hub/hub.sqlite"));
    try {
      const save = db.prepare("INSERT INTO claude_accounts (account, data) VALUES (?, ?) ON CONFLICT(account) DO UPDATE SET data = excluded.data");
      save.run("openai", JSON.stringify({ updatedAt: connectedAt, sealedOn: [] }));
      plans.forEach(({ account, fingerprint }, index) => {
        const held = project >= plans.length || project === index;
        save.run(account, JSON.stringify({ connectedAt, sealedOn: held ? [{ machineId: MACHINE, fingerprint }] : [] }));
      });
    } finally {
      db.close();
    }
  };
}

/** Each project's chat: the person's messages, each with the lead's reply; `picture`, the two colours of its avatar;
 * `status`, the line its lead wrote on where things stand (checklist's `status`), which the chats list shows. */
const PROJECTS: ReadonlyArray<{ readonly title: string; readonly picture?: readonly [Rgb, Rgb]; readonly status?: string; readonly chat: ReadonlyArray<readonly [string, string]> }> = [
  {
    title: "inventory",
    status: "Need your OK to ship the alert fix",
    chat: [
      [
        "Low-stock alerts fire twice for the same SKU. Can you find out why?",
        "Found it: `Stock.take` sends an alert on every call below the threshold, not only the first time stock crosses it.\n\nThe fix:\n- remember which SKUs already alerted\n- forget that once stock is topped up\n\nShall I give it to a writer?",
      ],
      [
        "Yes, go ahead.",
        ["Here are the stock changes.", ...[23, 24].map((number) => `\`\`\`fleetd-block\n${JSON.stringify({ v: 1, kind: "pr", repo: "acme/inventory", number })}\n\`\`\``)].join("\n\n"),
      ],
    ],
  },
  {
    title: "storefront",
    status: "Checkout up 3.2%; mobile Safari still lags",
    picture: [
      [236, 174, 132],
      [196, 98, 84],
    ],
    chat: [
      [
        "How did checkout conversion do this week?",
        "Up 3.2% on last week. Most of it came from the one-page checkout that landed on Tuesday; mobile Safari is still the weakest at 41%.",
      ],
    ],
  },
  {
    title: "payments",
    picture: [
      [128, 178, 160],
      [52, 102, 110],
    ],
    status: "Stripe secret rotation due Friday",
    chat: [["Rotate the Stripe webhook secret before Friday.", "Noted. I'll ask you for the new secret when it's time; nothing to do yet."]],
  },
  ...(process.argv.includes("--screen-check") ? [
    { title: "exports", chat: [] },
    {
      title: "dashboard",
      status: "Factory dashboard design",
      chat: [["Outline the new Factory dashboard.", [
        "I’ll redesign Factory around three questions: **Are we shipping faster? How much are we shipping? What’s slowing us down?**",
        "- Order-to-merge trend with median and slowest 10% (p90).\n- Throughput and comparisons against the previous period.\n- Time spent in review, fixes, queues and CI.\n- Click any spike to see the individual changes behind it.",
        "One prominent trend chart, restrained supporting visuals and deeper details on demand. No overwhelming wall of metrics.",
      ].map((paragraph) => `[reply:info] ${paragraph}`).join("\n\n")]],
    },
    {
      title: "release",
      status: "Release notes format",
      chat: [["Prepare the release notes.", "[reply:ask] Should I use a short summary or a detailed changelog?\nI recommend a short summary."]],
    },
    {
      title: "QA",
      status: "Test plan",
      chat: [["Plan the dev block.", 'I recommend one run per tool to start.\n\n```fleetd-block\n{"v":1,"kind":"ask","question":"How big should the dev block be?","options":["Lean","Full","Full, run 3 at a time"]}\n```']],
    },
  ] as const : []),
  {
    title: "docs",
    chat: [["Proofread the getting started page.", "Done: two typos and a broken link to the CLI reference. PR #14 is up."]],
  },
];

/** Two bots' leads texting each other (`project_message`), which both chats show folded to a line: inventory hands
 * storefront some work, storefront answers, and each lead then says so in its own chat. */
const HANDOFF = [
  "Hand-off: the restock banner on the product page is yours (the person split it off from inventory). Please open an order for it.",
  "",
  "What you need:",
  "- `GET /stock/:sku` now returns `restockAt` (ISO date) when a SKU is out",
  '- show "Back on <date>" under the price when it is set, nothing otherwise',
  "- the low-stock alert fix stays with me: text me if the banner needs anything from the API",
].join("\n");
const HANDOFF_REPLY = "Got it: the restock banner is mine now. I've opened an order for it and will text you if the API needs to change.";
const HANDOFF_SAID: ReadonlyArray<readonly [string, string]> = [
  ["restock banner on the product page is yours", "Inventory's lead handed me the restock banner. I've opened an order for it."],
  ["the restock banner is mine now", "Storefront has the restock banner now; I'll keep to the alert fix."],
];

/** A burst of separate asks in docs' chat, then one reply that answers each in a bubble of its own: the first two
 * bubbles point at their ask (`[m<id>]`, which the hub turns into a quote over the bubble); the last answers the
 * latest ask, which needs no quote. */
const BURST = ["Add a page on the new webhooks.", "Is the search box broken on mobile?", "Rename “Quickstart” to “Getting started” everywhere."] as const;
const BURST_ACK = "On it.";
const burstReply = ([webhooks, search]: readonly string[]) =>
  [
    `[${webhooks}] The webhooks page is up in PR #16: events, retries and how to check the signature.`,
    `[${search}] Yes: on screens under 400 px the results list opened under the keyboard. Fixed in PR #17.`,
    "Renamed in 9 places, the sidebar and old links included. PR #18.",
  ].join("\n\n");

/**
 * PHONE_LAB_BUSY=<ms>: a busy workspace, for the phone's long-use checks (memory, CPU, frame rate over half an hour).
 * PHONE_LAB_BUSY_BOTS more bots, a message to the next bot every <ms>, each lead running a tool then streaming a
 * reply a word every 60 ms, and a writer started on inventory's order every BUSY_WRITER_EVERY messages, working 90 s.
 */
const BUSY_MS = Number(process.env.PHONE_LAB_BUSY ?? 0);
const BUSY_BOTS = Number(process.env.PHONE_LAB_BUSY_BOTS ?? 8);
const BUSY_WRITER_EVERY = 20;

type Ref = { machineId: string; projectId: string };

/** Keeps the workspace busy until `stopped`: messages round the bots, and writers coming and going. */
const busy = async (f: Parameters<Parameters<typeof withFactory>[1]>[0], must: (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>, refs: readonly Ref[], workstreamId: string, stopped: Promise<unknown>) => {
  let done = false;
  const writers: string[] = [];
  void stopped.then(() => (done = true));
  for (let n = 0; !done; n++) {
    const projectRef = refs[n % refs.length]!;
    await must("chat_send", { projectRef, text: `Where are we? (${String(n)})\nlab-run: sleep 2\nlab-stream: 60`, clientRequestId: randomUUID() }).catch((e: unknown) => console.error(`busy: ${String(e)}`));
    if (n % BUSY_WRITER_EVERY === 0) {
      // Each is new work, though its words are the last one's.
      const spawned = await f.lead("spawn_agent", { workstreamId, title: `Busy writer ${String(n / BUSY_WRITER_EVERY)}`, kind: "write", profile: "medium", prompt: "lab-run: sleep 90", ...(writers.length === 0 ? {} : { notDuplicateOf: writers.slice(-10), notDuplicateWhy: "the phone lab's load: each writer is a new one" }) });
      const taskId = spawned.result?.task?.taskId;
      if (typeof taskId === "string") writers.push(taskId);
      else console.error(`busy: spawn_agent: ${spawned.text}`);
    }
    if (n % 100 === 0) ok(`busy: ${String(n)} messages sent`);
    await Promise.race([stopped, new Promise((r) => setTimeout(r, BUSY_MS))]);
  }
};

/**
 * Inventory's agents that wait, as its Agents tab shows them: two whose turn ended on a Monitor of their own (their
 * checks before a push, their PR's merge), and, with the machine set to one agent at a time, one at work and one queued
 * for the free slot. Not in a busy lab, whose writers need the machine's slots.
 */
const seedWaits = async (f: Parameters<Parameters<typeof withFactory>[1]>[0], must: (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>) => {
  const w = await f.workstream("Show what each agent waits for.");
  const id = (t: Record<string, unknown>) => t.taskId as string;
  for (const [title, watch] of [
    ["Receipts show the order date", "pre-push check"],
    ["Coupons apply before tax", "PR #18 merges"],
  ] as const) {
    await f.waitTask(id(await f.spawnWriter(w, title, `lab-monitor: ${watch}\n`)), ["done"], 60_000);
  }
  if (BUSY_MS > 0) return;
  if (process.env.PHONE_LAB_MERGES !== undefined) {
    // A bot hard at work, for its Info page: four writers at work, long.
    await must("cap_set", { machine: { machineId: MACHINE, maxAgents: 6 } });
    for (const title of ["Low-stock alerts reach Slack", "Barcode scans work offline", "Supplier import keeps SKU order", "Counts sync across warehouses"]) {
      await f.waitTask(id(await f.spawnWriter(w, title, "lab-run: printf 'sleep 86400\\n' > work.sh\nlab-run: sh work.sh\n")), ["running"]);
    }
    ok("inventory: four writers at work");
    return;
  }
  await must("cap_set", { machine: { machineId: MACHINE, maxAgents: 1 } });
  // A script of its own, so its row reads as work ("running export.sh"), where a bare sleep reads "waiting".
  await f.waitTask(id(await f.spawnWriter(w, "Export resumes where it stopped", "lab-run: printf 'sleep 86400\\n' > export.sh\nlab-run: sh export.sh\n")), ["running"]);
  await f.waitTask(id(await f.spawnWriter(w, "Locale tests cover every currency", "lab-run: sleep 60\n")), ["queued"]);
  ok("inventory's agents wait: two on a Monitor of their own, one queued for a free slot");
};

/**
 * Two synthetic queued PRs in inventory's Shipping queue (`acme/inventory` #21 and #22),
 * so screen checks can select a PR waiting behind other work and exercise real `pr_priority` mark/remove.
 * No live GitHub repo is touched.
 */
const seedQueue = (f: Parameters<Parameters<typeof withFactory>[1]>[0], workstreamId: string, projects: Ref[]) => {
  const hubDb = path.join(f.dir, "hub", "hub.sqlite");
  check(fs.existsSync(hubDb), `seedQueue: expected existing hub database at ${hubDb}`);
  const db = new DatabaseSync(hubDb);
  try {
    const now = new Date().toISOString();
    const repo = "acme/inventory";
    db.prepare(
      "INSERT OR REPLACE INTO trains (repo, machine_id, project_id, watch_since_ms) VALUES (?, ?, ?, ?)",
    ).run(repo, f.ref.machineId, f.ref.projectId, Date.now());
    const insert = db.prepare(
      "INSERT INTO changes (repo, pr_number, state, machine_id, project_id, train_order, data) VALUES (?, ?, ?, ?, ?, ?, ?)",
    );
    const items = [
      {
        n: 1,
        prNumber: 21,
        branch: "fleetd/T21-stock-threshold",
        headSha: "1111111111111111111111111111111111111111",
      },
      {
        n: 2,
        prNumber: 22,
        branch: "fleetd/T22-alert-dedupe",
        headSha: "2222222222222222222222222222222222222222",
      },
    ];
    for (const item of items) {
      const data = JSON.stringify({
        changeId: `X${item.n}`,
        projectRef: f.ref,
        repo,
        prNumber: item.prNumber,
        prUrl: `https://github.com/${repo}/pull/${item.prNumber}`,
        branch: item.branch,
        workstreamId,
        headSha: item.headSha,
        patchId: item.headSha,
        state: "ready",
        reviews: [{ taskId: `T${item.n}`, prHeadSha: item.headSha, patchId: item.headSha, blocking: 0, nonBlocking: 0 }],
        createdAt: now,
        updatedAt: now,
      });
      insert.run(repo, item.prNumber, "ready", f.ref.machineId, f.ref.projectId, item.n, data);
    }
    db.exec("BEGIN IMMEDIATE");
    seedReviewExamples(db, f, workstreamId, repo);
    if (process.argv.includes("--screen-check")) {
      db.prepare("UPDATE tasks SET data = json_set(data, '$.placement', 'hosted', '$.size', '8/16') WHERE machine_id = ? AND project_id = ? AND state = 'running'")
        .run(f.ref.machineId, f.ref.projectId);
      projects.forEach((ref, index) => seedFactoryOutput(db, ref, PROJECTS[index]!.title));
    }
    db.exec("COMMIT");
  } finally {
    db.close();
  }
  ok("inventory's Shipping queue seeded with 2 synthetic PRs (acme/inventory #21, #22)");
  ok("inventory: #23 in review, its finished reviewer in History, #24 merged in a batch");
};

/** A square PNG, a diagonal blend of two colours: a project picture with no file to ship. */
const picture = ([from, to]: readonly [Rgb, Rgb], size = 256) => {
  const raw = Buffer.alloc((size * 3 + 1) * size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const t = (x + y) / (2 * size - 2);
      for (let c = 0; c < 3; c++) raw[y * (size * 3 + 1) + 1 + x * 3 + c] = Math.round(from[c]! + (to[c]! - from[c]!) * t);
    }
  }
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const out = Buffer.alloc(8 + data.length + 4);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(zlib.crc32(body), 8 + data.length);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", header), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
};

function personKey(dir: string) {
  const env = { HOME: path.join(dir, "hub-user"), PATH: process.env.PATH ?? "", LANG: "C.UTF-8", USER: process.env.USER ?? "lab", FLEETD_HOME: dir };
  const keyFile = path.join(dir, "person.key");
  execFileSync(...fleetdCommand(["hub", "key", "create", "--human", "--name", "lab person", "--role", "admin", "--machines", "*", "--out", keyFile]), { env, stdio: "ignore" });
  return keyFile;
}

type Workspace = Pick<Factory, "dir" | "hubUrl" | "nodePid">;

const ready = (workspace: Workspace) => {
  const hub = descendants(process.pid).find((p) => p.cmdline.includes("hub") && p.cmdline.includes("start"));
  const lab = { hubUrl: workspace.hubUrl, fleetdHome: workspace.dir, hubPid: hub?.pid, nodePid: workspace.nodePid(), pid: process.pid };
  fs.writeFileSync(path.join(runDir, "lab.json"), `${JSON.stringify(lab, null, 2)}\n`);
  ok(`phone lab up on ${workspace.hubUrl}`);
  return new Promise((resolve) => {
    for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.once(signal, resolve);
  });
};

async function fresh(workspace: Workspace) {
  if (process.argv.includes("--screen-check")) personKey(workspace.dir);
  await ready(workspace);
}

await withFactory(
  path.join(runDir, "fleet"),
  async (f) => {
    fs.writeFileSync(path.join(f.dir, "replies.json"), JSON.stringify([...HANDOFF_SAID, ...PROJECTS.flatMap((p) => p.chat)]));
    // The person: a human admin key, as a paired phone's, so the chats are theirs.
    const keyFile = personKey(f.dir);
    const client = new Client({ name: "fleetd-phone-lab", version: "0" });
    const headers = { authorization: `Bearer ${fs.readFileSync(keyFile, "utf8").trim()}` };
    await client.connect(new StreamableHTTPClientTransport(new URL(`${f.hubUrl}/mcp`), { requestInit: { headers } }) as Transport);
    const person = callToolWith(() => client);
    const must = async (name: string, args: Record<string, unknown>) => {
      const out = await person(name, args);
      check(!out.isError, `${name}: ${JSON.stringify(out.body)}`);
      return out.body;
    };
    /** Waits for the end of the lead's turn that started after `cursor`. */
    const turnEnds = (what: string, threadId: string, cursor: number) =>
      f.waitEvent(what, 120_000, { cursor, types: ["thread.completed", "thread.failed", "thread.interrupted"], match: (e) => e.threadId === threadId });

    try {
      const machineHome = path.dirname(f.project.root);
      const accounts = process.argv.includes("--screen-check") ? screenAccounts(f.dir, machineHome, (await must("hub_info", {})).me.personId) : undefined;
      const seeded: Array<{ machineId: string; projectId: string }> = [];
      const threads = new Map<string, string>();
      for (const p of PROJECTS) {
        if (seeded.length <= 2) accounts?.(seeded.length);
        let projectId = f.ref.projectId;
        if (p.title !== "inventory") {
          const root = path.join(machineHome, p.title);
          fs.mkdirSync(root, { recursive: true });
          fs.writeFileSync(path.join(root, "README.md"), `# ${p.title}\n`);
          const git = (...args: Array<string>) => execFileSync("git", ["-c", "user.name=lab human", "-c", "user.email=human@lab.invalid", ...args], { cwd: root, stdio: "ignore" });
          git("init", "-q", "-b", "main");
          git("add", ".");
          git("commit", "-q", "-m", "start");
          projectId = (await must("project_add", { machineId: MACHINE, path: root, title: p.title, intro: false })).projectId as string;
        }
        const ref = { machineId: MACHINE, projectId };
        if (p.picture !== undefined) {
          const { attachmentId } = await must("attachment_put", { name: `${p.title}.png`, mime: "image/png", dataB64: picture(p.picture).toString("base64") });
          await must("project_avatar_set", { ...ref, attachmentId });
        }
        let cursor = await f.cursor();
        const threadId = (await must("lead_start", ref)).threadId as string;
        await turnEnds(`${p.title}'s lead starts`, threadId, cursor);
        threads.set(p.title, threadId);
        for (const [text] of p.chat) {
          cursor = await f.cursor();
          await must("chat_send", { projectRef: ref, text, clientRequestId: randomUUID() });
          await turnEnds(`${p.title}'s lead answers "${text}"`, threadId, cursor);
        }
        if (p.status !== undefined) {
          const set = f.leadAt(p.title === "inventory" ? f.project.root : path.join(machineHome, p.title))("checklist", { status: p.status });
          check(set.code === 0, `${p.title}'s status: ${set.text}`);
        }
        seeded.push(ref);
        ok(`seeded ${p.title} (${projectId})`);
      }
      // Inventory's lead hands storefront's some work, and storefront's answers: a lead-to-lead text in each chat.
      let cursor = await f.cursor();
      const handoff = await f.lead("project_message", { project: "storefront", text: HANDOFF });
      check(handoff.code === 0, `project_message: ${handoff.text}`);
      await turnEnds("storefront's lead reads the hand-off", threads.get("storefront") ?? "", cursor);
      cursor = await f.cursor();
      const answered = f.leadAt(path.join(machineHome, "storefront"))("project_message", { project: "inventory", text: HANDOFF_REPLY, reply: handoff.result?.handle });
      check(answered.code === 0, `project_message reply: ${answered.text}`);
      await turnEnds("inventory's lead reads storefront's answer", threads.get("inventory") ?? "", cursor);
      ok("inventory and storefront's leads texted each other");
      // Three asks in a row to docs' lead, then its one reply to all three, each bubble pointing at its ask.
      const docs = seeded[seeded.length - 1]!;
      const replies = path.join(f.dir, "replies.json");
      const canned = JSON.parse(fs.readFileSync(replies, "utf8")) as Array<[string, string]>;
      const asked: string[] = [];
      for (const [i, text] of BURST.entries()) {
        if (i === BURST.length - 1) fs.writeFileSync(replies, JSON.stringify([[text, burstReply(asked)], ...canned]));
        else fs.writeFileSync(replies, JSON.stringify([[text, BURST_ACK], ...canned]));
        cursor = await f.cursor();
        asked.push(((await must("chat_send", { projectRef: docs, text, clientRequestId: randomUUID() })).message as { messageId: string }).messageId);
        await turnEnds(`docs' lead answers "${text}"`, threads.get("docs") ?? "", cursor);
      }
      fs.writeFileSync(replies, JSON.stringify(canned));
      ok("docs' lead answered a burst of asks, each bubble pointing at its own");
      if (process.argv.includes("--screen-check")) {
        const storefront = seeded[PROJECTS.findIndex((p) => p.title === "storefront")]!;
        const payments = seeded[PROJECTS.findIndex((p) => p.title === "payments")]!;
        const update = "The checkout layout passed on mobile Safari.";
        const question = "Is checkout ready? @payments did the card tests pass?";
        fs.writeFileSync(replies, JSON.stringify([
          [update, "Thanks, that covers the last browser on the list."],
          ["mentioned this bot from storefront's chat", "Yes, the card tests passed for both new and saved cards."],
          [question, "The checkout page is ready. All browser checks passed."],
          ...canned,
        ]));
        cursor = await f.cursor();
        const sent = await f.callTool("chat_send", { projectRef: storefront, text: update, clientRequestId: randomUUID() });
        check(!sent.isError, "factory agent posts its checkout update");
        await turnEnds("storefront reads the agent update", threads.get("storefront")!, cursor);
        cursor = await f.cursor();
        await must("chat_send", { projectRef: storefront, text: question, mentions: [{ kind: "bot", ...payments }], clientRequestId: randomUUID() });
        await turnEnds("storefront answers about checkout", threads.get("storefront")!, cursor);
        await turnEnds("payments replies directly in storefront", threads.get("payments")!, cursor);
        fs.writeFileSync(replies, JSON.stringify(canned));
        const { messages } = await must("chat_history", { projectRef: storefront });
        check(messages.some((m: { author: string; mentionFrom?: Ref }) => m.author === "agent" && m.mentionFrom?.projectId === payments.projectId), "storefront has a direct reply from payments");
        const projectRef = seeded[PROJECTS.findIndex((project) => project.title === "exports")]!;
        const text = "Export last month's orders to CSV.";
        fs.writeFileSync(replies, JSON.stringify([[text, "lab-fail: Rate limit reached (retry after 2m)"], ...canned]));
        cursor = await f.cursor();
        await must("chat_send", { projectRef, text, clientRequestId: randomUUID() });
        const { event } = await f.waitEvent("exports reaches its rate limit", 60_000, {
          cursor, types: ["thread.usage_limited", "thread.failed", "thread.completed"], match: (event) => event.threadId === threads.get("exports"),
        });
        fs.writeFileSync(replies, JSON.stringify(canned));
        check(event.type === "thread.usage_limited" && event.data.resumeAt, "exports is parked until its retry");
      }
      // An order of inventory's waiting on the person: the lead's gated command, Approve or Deny in its chat.
      const workstreamId = await f.workstream("Ship the low-stock alert fix.");
      const gated = await f.lead("gated_run", {
        workstreamId,
        argv: ["fly", "deploy", "--app", "inventory-prod"],
        class: "irreversible",
        reason: "Ship the low-stock alert fix to production.",
      });
      check(gated.code === 0, `gated_run: ${gated.text}`);
      ok(`approval ${gated.result?.requestId} waits in inventory's chat`);
      // What inventory's agents wrote to each other, with every outcome, for the DM views.
      await seedAgentMessages(f);
      await seedWaits(f, must);
      seedQueue(f, workstreamId, seeded);

      const refs = [...seeded];
      if (BUSY_MS > 0) {
        for (let i = 1; i <= BUSY_BOTS; i++) {
          const root = path.join(machineHome, `busy-${String(i)}`);
          fs.mkdirSync(root, { recursive: true });
          fs.writeFileSync(path.join(root, "README.md"), `# busy ${String(i)}\n`);
          for (const args of [["init", "-q", "-b", "main"], ["add", "."], ["commit", "-q", "-m", "start"]]) execFileSync("git", ["-c", "user.name=lab human", "-c", "user.email=human@lab.invalid", ...args], { cwd: root, stdio: "ignore" });
          const projectId = (await must("project_add", { machineId: MACHINE, path: root, title: `busy ${String(i)}`, intro: false })).projectId as string;
          await must("lead_start", { machineId: MACHINE, projectId });
          refs.push({ machineId: MACHINE, projectId });
        }
        ok(`busy: ${String(BUSY_BOTS)} more bots`);
      }

      if (process.argv.includes("--screen-check")) {
        const { user, files } = await must("memory_get", { projectRef: f.ref });
        check(user.text.includes("strongest available model") && files[0].text.includes("low-stock alerts"), "workspace and inventory rules reached Settings memory");
        const { checks } = await must("doctor_list", { machineId: "mac", rerun: true });
        check(checks.some(({ id }: { id: string }) => id === "mac/mac_screen_lock"), "sample Mac joined and reported its checks");
      }
      const stopped = ready(f);
      if (BUSY_MS > 0) await busy(f, must, refs, workstreamId, stopped);
      await stopped;
    } finally {
      await client.close().catch(() => undefined);
    }
  },
  process.argv.includes("--fresh") ? { host, fresh } : process.argv.includes("--screen-check") ? { host, sampleMac: true, beforeHubRestart: screenRules } : { host },
);
