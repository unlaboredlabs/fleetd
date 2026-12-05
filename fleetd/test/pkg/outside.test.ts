import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SDK_VERSION } from "../../src/node/actions/onepassword.ts";
import { KEPT } from "../../src/node/place/hosted.ts";
import { exported, ROOT } from "./purity.ts";

// The package as another repository gets it (docs/CONTRIBUTING.md "The package"): a throwaway project outside this
// repo installs the repo's root package from a tarball, as `bun add github:unlaboredlabs/fleetd#<commit>` would lay
// it out in node_modules, then imports every entry point and typechecks. Nothing here reaches the network.
const dir = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "fleetd-pkg-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const project = join(dir, "project");
const run = (cmd: string[], cwd: string) => {
  const proc = Bun.spawnSync(cmd, { cwd, env: { ...process.env, BUN_INSTALL_CACHE_DIR: join(dir, "cache") }, stdout: "pipe", stderr: "pipe" });
  return { code: proc.exitCode, out: `${proc.stdout}${proc.stderr}`.trim() };
};
const bun = (args: string[], cwd = project) => run([process.execPath, ...args], cwd);
const typecheck = (file: string) => {
  // fleetd's own compiler options: the importer's typecheck reads the package's sources under its options.
  const { compilerOptions } = JSON.parse(readFileSync(join(ROOT, "fleetd/tsconfig.json"), "utf8")) as { compilerOptions: object };
  writeFileSync(join(project, "tsconfig.json"), JSON.stringify({ compilerOptions, files: [file] }));
  return run([join(ROOT, "fleetd/node_modules/.bin/tsc-rs"), "-p", "tsconfig.json"], project);
};

/** Each entry as an importer names it; the schemas' pattern becomes one name per file. */
function entries(): string[] {
  return exported().flatMap(({ name, path }) => {
    if (!name.includes("*")) return [`fleetd${name.slice(1)}`];
    const [before, after] = path.split("*") as [string, string];
    const files = readdirSync(join(ROOT, before)).filter((f) => f.endsWith(after));
    return files.sort().map((f) => `fleetd${name.slice(1).replace("*", f.slice(0, f.length - after.length))}`);
  });
}

test("a project outside the repo installs the package, imports every entry point and typechecks", () => {
  mkdirSync(join(dir, "pack"));
  expect(bun(["pm", "pack", "--destination", join(dir, "pack")], ROOT).code).toBe(0);
  const [tarball] = readdirSync(join(dir, "pack"));
  mkdirSync(project);
  writeFileSync(
    join(project, "package.json"),
    JSON.stringify({ name: "outside", private: true, type: "module", dependencies: { fleetd: join(dir, "pack", tarball!) } }),
  );
  expect(bun(["install"])).toMatchObject({ code: 0 });
  // What the project has besides the package: Bun's types, and the package's peer dependency (acorn, which the
  // browser's guard reads scripts with), fleetd's own copies.
  mkdirSync(join(project, "node_modules/@types"));
  symlinkSync(join(ROOT, "fleetd/node_modules/@types/bun"), join(project, "node_modules/@types/bun"));
  symlinkSync(join(ROOT, "fleetd/node_modules/acorn"), join(project, "node_modules/acorn"));

  const names = entries();
  expect(names.length).toBeGreaterThan(90);
  // The schemas the package's own modules read as text load as text here too: one loader per file.
  const asText = (name: string) => /\/(McpTools|LeadCall|ChatBlock|HubExport|defs)\.json$/.test(name);
  writeFileSync(
    join(project, "main.ts"),
    [
      ...names.map((name, i) => `import ${name.endsWith(".json") ? `m${i}` : `* as m${i}`} from "${name}"${asText(name) ? ` with { type: "text" }` : ""};`),
      `const all: unknown[] = [${names.map((_, i) => `m${i}`).join(", ")}];`,
      `console.log(all.filter((m) => m !== undefined).length);`,
    ].join("\n"),
  );
  expect(bun(["main.ts"])).toEqual({ code: 0, out: String(names.length) });
  expect(typecheck("main.ts")).toEqual({ code: 0, out: "" });

  // The tool prompt relay runs outside the hub, on the importer's own requests: a prompt files a card, a prompt gone
  // closes it, and an approval answers the tool with exactly the input shown.
  writeFileSync(join(project, "prompts.ts"), PROMPTS);
  expect(bun(["prompts.ts"])).toEqual({
    code: 0,
    out: JSON.stringify({
      filed: [["Q1", "denied", "expired: the run ended"], ["Q2", "approved", "allowed on devbox, answered by human:desk"]],
      answers: [{ behavior: "allow", updatedInput: { file_path: "notes.md" } }],
      project: { machineId: "devbox", projectId: "P1" },
      confirmPays: true,
      personOnly: false,
      alwaysAsks: true,
      plainVisit: false,
      said: "Let through without asking you: `Bash`: ls. The checker's reason: asked for",
      logged: "`Bash`: ls",
    }),
  });
  expect(typecheck("prompts.ts")).toEqual({ code: 0, out: "" });

  // A notification as fleetd cloud makes one, sealed with the hub's code, read by the phone's own reader: it opens
  // whole and tapping it goes to that hub's Devices.
  writeFileSync(join(project, "push.ts"), PUSH);
  expect(bun(["push.ts"])).toEqual({
    code: 0,
    out: JSON.stringify({
      route: "devices",
      shown: { title: "New sign-in", channel: "other", route: { t: "devices", hub: "https://acme.fleetd.test" } },
      stranger: null,
    }),
  });
  expect(typecheck("push.ts")).toEqual({ code: 0, out: "" });

  // A box's 1Password helper and kept boxes as fleetd cloud runs them: the node's script, pin and lines, its questions
  // over the importer's own exchange (a stand-in for the helper in a box: no SDK, no account), and the kept timings.
  writeFileSync(join(project, "box.ts"), BOX);
  expect(bun(["box.ts"])).toEqual({
    code: 0,
    out: JSON.stringify({
      helper: true,
      sdk: `@1password/sdk@${SDK_VERSION}`,
      lines: ['{"token":"t"}\n', '{"ref":"op://v/i/password"}\n'],
      asked: { value: "pw", urls: ["https://a.example"] },
      vaults: ["Shared"],
      refused: ["1Password: no item i", true],
      kept: [KEPT.forMs, KEPT.everyMs],
    }),
  });
  expect(typecheck("box.ts")).toEqual({ code: 0, out: "" });

  // A 1Password item a box's helper read, as the vault's fields before fleetd cloud seals them to the hub: one item of
  // each kind the vault imports, one it doesn't, and a card's expiry as 1Password keeps it. Made-up values only.
  writeFileSync(join(project, "fields.ts"), FIELDS);
  expect(JSON.parse(bun(["fields.ts"]).out)).toEqual({
    kinds: ["login", "login", "card", "address", null],
    login: {
      title: "Example",
      sites: ["login.example.com"],
      login: { username: "ada", password: "made-up-pw", totp: "otpauth://totp/x?secret=MADEUP", notes: "a note" },
    },
    card: { title: "Card", card: { number: "4242424242424242", month: "12", year: "2028", cvc: "123", name: "Ada L" } },
    address: {
      title: "Home",
      address: {
        name: "Ada Lovelace",
        line1: "1 Main St",
        line2: "Flat 2, Back",
        city: "Town",
        region: "TS",
        postalCode: "12345",
        country: "GB",
        phone: "+44 1",
        email: "ada@example.com",
      },
    },
    note: { title: "Note" },
    empty: { title: "Empty" },
    expiry: [["12", "2028"], ["03", "2028"], ["12", "2028"], ["12", "2028"], ["12", "2028"], null, null, null, null],
  });
  expect(typecheck("fields.ts")).toEqual({ code: 0, out: "" });

  // An MCP server's Test as fleetd cloud runs it with no node: over its own fetch (a stand-in here, so nothing reaches
  // the network), a server that lists its tools and one that echoes its made-up key back, masked; a command, with no
  // spawn given, isn't started.
  writeFileSync(join(project, "probe.ts"), PROBE);
  expect(JSON.parse(bun(["probe.ts"]).out)).toEqual({
    listed: { server: "stand-in 1.0.0", tools: [{ name: "search", description: "Searches.", readOnly: true }] },
    echoed: { tools: [], error: "Error POSTing to endpoint (HTTP 500): bad key ***crm.Authorization***" },
    command: { tools: [], error: "nothing here can start some-server: a stdio server is tested where its agents run" },
    sent: ["initialize", "notifications/initialized", "tools/list"],
    timeout: 30000,
  });
  expect(typecheck("probe.ts")).toEqual({ code: 0, out: "" });

  // A type the package exports is the real one, not `any`: a wrong use fails.
  writeFileSync(join(project, "wrong.ts"), `import { TOOL_LIST } from "fleetd/tools";\nexport const n: number = TOOL_LIST[0]!.name;\n`);
  expect(typecheck("wrong.ts").out).toContain("wrong.ts(2,14): error TS2322");

  // `exports` is the whole list: a file of the repo it doesn't name can't be imported.
  writeFileSync(join(project, "deep.ts"), `import { Hub } from "fleetd/fleetd/src/hub/api/hub.ts";\nconsole.log(Hub);\n`);
  expect(bun(["deep.ts"]).code).not.toBe(0);
  expect(typecheck("deep.ts").out).toContain("error TS2307");
}, 120_000);

/** The prompt relay and the project's prompt rules through the package, as fleetd cloud drives them over its own store. */
const PROMPTS = `
import type { HubEvent, HumanRequest } from "fleetd/contracts";
import { projectOf } from "fleetd/hub/approvals/names";
import { answerPrompt, onThreadEvent } from "fleetd/hub/approvals/permissions";
import { personOnly } from "fleetd/hub/approvals/person_only";
import { defaultHooks, type PermissionDecision, type PromptApprovals } from "fleetd/hub/approvals/ports";
import { alwaysAsks, autoApprovedEntry, autoApprovedText } from "fleetd/hub/project_lead/checker_rules";
import { TOOL } from "fleetd/hub/project_lead/confirm_rules";
import { promptVerdict, visitCarriesData } from "fleetd/hub/project_lead/prompt_rules";

const at = "2026-01-01T00:00:00.000Z";
const rows: HumanRequest[] = [];
const answers: PermissionDecision[] = [];
// A tool that asks: a shell command never does (D311).
let pending = { requestId: "r1", toolName: "Write", summary: "notes.md", input: { file_path: "notes.md" } as unknown };
const row = (id: string) => rows.find((r) => r.requestId === id)!;
const a: PromptApprovals = {
  deps: {
    hooks: { ...defaultHooks(), isLead: async () => true },
    hub: { mcpServers: async () => [], wakeRequest: async () => {} },
    nodes: { answerPermission: async (_m, _t, _r, d) => void answers.push(d), pendingPermission: async () => pending },
    clock: { now: () => 0 },
    events: { append: () => {}, head: () => 0, wait: async () => ({ events: [], cursor: 0 }) },
  },
  checking: new Set(),
  idle: new Set(),
  now: () => at,
  listQuiet: (f) => rows.filter((r) => (!f.states || f.states.includes(r.state)) && (!f.kind || r.kind === f.kind)),
  create: (add) => {
    const r: HumanRequest = { requestId: "Q" + (rows.length + 1), projectRef: add.projectRef, kind: add.kind, text: add.text, state: "open", createdAt: add.at, permission: add.permission };
    rows.push(r);
    return r;
  },
  changeFrom: (id, from, f) => {
    if (row(id).state !== from) throw new Error(id + " is not " + from);
    f(row(id));
    return row(id);
  },
  reopen: (id) => a.changeFrom(id, "approved", (r) => void (r.state = "open")),
  note: (id, evidence) => Object.assign(row(id), { evidence }),
  quietly: (f) => {
    try {
      return f();
    } catch {
      return undefined;
    }
  },
};
const event = (seq: number, type: string, requestId?: string): HubEvent => ({
  seq, at, type, summary: type, machineId: "devbox", projectId: "P1", threadId: "T1",
  ...(requestId ? { data: { permission: { requestId, toolName: "Write", summary: "notes.md" } } } : {}),
});
await onThreadEvent(a, event(1, "thread.waiting", "r1"));
await onThreadEvent(a, event(2, "thread.completed"));
pending = { ...pending, requestId: "r2" };
await onThreadEvent(a, event(3, "thread.waiting", "r2"));
Object.assign(row("Q2"), { state: "approved", answeredBy: "human:desk" });
await answerPrompt(a, row("Q2"), undefined);
const pay = promptVerdict(TOOL, { site: "a.example", button: "Pay now", does: "Pays" }, undefined);
const spend = { server: "shop", tool: "buy", action: "spend", title: "Buy", input: "{}" } as const;
console.log(JSON.stringify({
  filed: rows.map((r) => [r.requestId, r.state, r.evidence]),
  answers,
  project: projectOf(row("Q1")),
  confirmPays: pay !== undefined && "deny" in pay,
  personOnly: personOnly(row("Q2")),
  alwaysAsks: alwaysAsks({ tool: "mcp__shop__buy", summary: "", input: {}, preview: spend }),
  plainVisit: visitCarriesData({ url: "https://a.example/" }),
  said: autoApprovedText({ tool: "Bash", summary: "ls", input: {} }, "checker", "asked for"),
  logged: autoApprovedEntry({ tool: "Bash", summary: "ls", input: {} }, "yolo", undefined, 0).what,
}));
`;

/** The 1Password helper's questions and the kept timings through the package, over a stand-in exchange. */
const BOX = `
import { answerOf, HELPER, type HelperAnswer, HelperAsks, type HelperRequest, OnePasswordError, requestLine, SDK_PACKAGE, SDK_VERSION, tokenLine } from "fleetd/box/onepassword";
import { KEPT_EVERY_MS, KEPT_FOR_MS } from "fleetd/box/kept";

const said: Record<string, string> = {
  '{"ref":"op://v/i/password"}': '{"value":"pw","urls":["https://a.example"]}',
  '{"vaults":true}': '{"vaults":["Shared",7]}',
  '{"read":"op://v/i"}': '{"error":"no item i","rateLimited":true}',
};
class InBox extends HelperAsks {
  async exchange(request: HelperRequest): Promise<HelperAnswer> {
    return answerOf(said[requestLine(request).trim()] ?? "?");
  }
}
const box = new InBox();
const refused = await box.read("op://v/i").catch((e: OnePasswordError) => [e.message, e.rateLimited]);
console.log(JSON.stringify({
  helper: HELPER.includes(\`from "\${SDK_PACKAGE}"\`),
  sdk: \`\${SDK_PACKAGE}@\${SDK_VERSION}\`,
  lines: [tokenLine("t"), requestLine({ ref: "op://v/i/password" })],
  asked: await box.ask("op://v/i/password"),
  vaults: await box.vaultNames(),
  refused,
  kept: [KEPT_FOR_MS, KEPT_EVERY_MS],
}));
`;

/** A 1Password item of each kind as the vault's fields, and cards' expiries, through the package. */
const FIELDS = `
import { expiry, importedFields, importKind, type ReadItem, type VaultImportedFields } from "fleetd/box/onepassword_fields";

const login: ReadItem = {
  title: "Example",
  category: "Login",
  sites: ["https://Login.Example.com/x", "login.example.com", "not a url ::"],
  notes: "a note",
  fields: [
    { id: "username", value: "ada" },
    { id: "password", value: "made-up-pw" },
    { type: "Totp", title: "one-time password", value: "otpauth://totp/x?secret=MADEUP" },
  ],
};
const card: ReadItem = {
  title: "Card",
  category: "CreditCard",
  sites: [],
  fields: [
    { id: "ccnum", value: "4242 4242 4242 4242" },
    { type: "MonthYear", title: "expiry date", value: "202812" },
    { id: "cvv", value: "123" },
    { id: "cardholder", value: "Ada L" },
  ],
};
const address: ReadItem = {
  title: "Home",
  category: "Identity",
  sites: [],
  fields: [
    { id: "firstname", value: "Ada" },
    { id: "lastname", value: "Lovelace" },
    { type: "Address", details: { street: "1 Main St\\nFlat 2\\nBack", city: "Town", state: "TS", zip: "12345", country: "gb" } },
    { type: "Phone", title: "cell", value: "+44 1" },
    { title: "E-mail", value: "ada@example.com" },
  ],
};
const note: ReadItem = { title: "Note", category: "SecureNote", sites: [], fields: [{ id: "notesPlain", value: "x" }] };
const empty: ReadItem = { title: "Empty", category: "Password", sites: [], fields: [] };
const all: Record<string, VaultImportedFields> = { login: importedFields(login), card: importedFields(card), address: importedFields(address), note: importedFields(note), empty: importedFields(empty) };
console.log(JSON.stringify({
  kinds: ["Login", "Password", "CreditCard", "Identity", "SecureNote"].map((c) => importKind(c) ?? null),
  ...all,
  expiry: ["12/2028", "3/28", "202812", "122028", "1228", "13/2028", "12/028", "", "ab/cd"].map((v) => expiry(v) ?? null),
}));
`;

/** An MCP server's Test through the package, over a stand-in fetch that answers as a streamable HTTP server. */
const PROBE = `
import { type Fetch, probe, type Resolved, TIMEOUT_MS } from "fleetd/box/mcp_probe";

const sent: string[] = [];
const stand: Fetch = async (_url, init) => {
  const body = JSON.parse(String(init.body)) as { id?: number; method: string };
  sent.push(body.method);
  const key = new Headers(init.headers).get("authorization");
  if (key !== "Bearer made-up-key") return new Response(\`bad key \${key}\`, { status: 500 });
  if (body.id === undefined) return new Response(null, { status: 202 });
  const result =
    body.method === "initialize"
      ? { protocolVersion: "2025-06-18", serverInfo: { name: "stand-in", version: "1.0.0" } }
      : { tools: [{ name: "search", description: "Searches.\\nMore.", annotations: { readOnlyHint: true } }] };
  return Response.json({ jsonrpc: "2.0", id: body.id, result });
};
const crm = (key: string): Resolved => ({
  name: "crm",
  transport: { type: "http", url: "https://mcp.example.test/mcp" },
  values: [["Authorization", key]],
  secrets: [["crm.Authorization", key]],
});
const listed = await probe(crm("Bearer made-up-key"), { fetch: stand, version: "1.2.3" });
const seen = [...sent];
const echoed = await probe(crm("Bearer made-up-wrong-key"), { fetch: stand });
const command = await probe({ name: "x", transport: { type: "stdio", command: "some-server" }, values: [], secrets: [] }, { fetch: stand });
console.log(JSON.stringify({ listed, echoed, command, sent: seen, timeout: TIMEOUT_MS }));
`;

/** A "New sign-in" notice sealed as fleetd cloud seals one, opened and shown by the phone's reader through the package. */
const PUSH = `
import { openPayload, shownOf } from "fleetd/apps/push";
import { payloadJson, type PushPayload } from "fleetd/hub/push/payload";
import { openSealed, publicKeyOf, seal } from "fleetd/shared/sealed_box_core";

const secret = new Uint8Array(32).fill(7);
const p: PushPayload = { v: 1, kind: "alert", title: "New sign-in", body: "MacBook signed in to acme as you.", hub: "https://acme.fleetd.test", route: "devices", at: "2026-01-01T00:00:00.000Z" };
const c = Buffer.from(seal(publicKeyOf(secret), payloadJson(p))).toString("base64");
const opened = openPayload(c, (box) => openSealed(secret, box));
const shown = opened === null ? undefined : shownOf(opened);
console.log(JSON.stringify({
  route: opened?.route,
  shown: { title: shown?.title, channel: shown?.channel, route: shown?.route },
  stranger: openPayload(c, (box) => openSealed(new Uint8Array(32).fill(8), box)),
}));
`;
