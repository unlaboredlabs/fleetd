// "Connect a model", which `fleetd init` does itself in the terminal as Settings › AI & models does it: a company's
// sign-in or API key, or an endpoint of the person's own. A key goes through the app's own code
// (app/desktop/src/shared/accountKeys.ts), sealed here to each machine's box key, so it never leaves this terminal in
// the clear.
//
// Only an owner or admin, a person, sets the workspace's keys: the CLI's own key is an agent's. Whoever runs `fleetd
// init` on the hub's machine holds its database, and so its owner's power (`fleetd hub key create --human` mints the
// owner a key from there too): the save goes through a key of the owner's made for it, revoked once it is done
// (`asOwner`).
import { accountKeys, type Seal } from "../../../../app/desktop/src/shared/accountKeys.ts";
import { ANTHROPIC_ENDPOINT, endpointToSave } from "../../../../app/desktop/src/shared/claudeEndpoint.ts";
import { COMPANY, type Company } from "../../../../app/desktop/src/shared/companies.ts";
import { contextOf, nameFor, wholeAddress } from "../../../../app/desktop/src/shared/endpointForm.ts";
import type { CallOutcome } from "../../../../app/desktop/src/shared/hub.ts";
import { seal } from "../../shared/sealed_box.ts";
import { endpointProblem as modelEndpointProblem } from "../../shared/model_endpoint.ts";
import type { Failure } from "../common.ts";
import type { McpClient } from "../mcp_client.ts";
import { createKey, openHub, revokeKey } from "../store.ts";
import { connectWith } from "./doctor.ts";
import type { Checklist } from "./checklist.ts";
import { callFor, isFailure } from "./steps.ts";
import type { Ui } from "./wizard.ts";

const fromBase64 = (b64: string): Uint8Array | undefined => {
  const bytes = new Uint8Array(Buffer.from(b64, "base64"));
  return Buffer.from(bytes).toString("base64") === b64 ? bytes : undefined;
};
const toBase64 = (b: Uint8Array) => Buffer.from(b).toString("base64");

/** A box key the app would seal to: 32 bytes, base64; the agents' Mac takes no secret. */
export function boxesOf(machines: unknown): { machineId: string; boxPubKey: string }[] {
  if (!Array.isArray(machines)) return [];
  return machines
    .flatMap((m: any) => {
      const key = typeof m?.boxPubKey === "string" ? m.boxPubKey : undefined;
      if (key === undefined || m.agentsMac === true || typeof m.machineId !== "string") return [];
      return fromBase64(key)?.length === 32 ? [{ machineId: m.machineId as string, boxPubKey: key }] : [];
    })
    .sort((a, b) => a.machineId.localeCompare(b.machineId));
}

/** `key` sealed to each box, as claude_hub_api_set takes it. */
export const sealTo = (boxes: { machineId: string; boxPubKey: string }[], key: string) =>
  boxes.map((b) => ({ machineId: b.machineId, sealed: toBase64(seal(fromBase64(b.boxPubKey)!, new TextEncoder().encode(key))) }));

/** An endpoint the hub takes: https, or http on the person's own network (../../shared/model_endpoint.ts). */
export const endpointProblem = (typed: string): string | undefined => {
  const problem = typed.trim() === "" ? undefined : modelEndpointProblem(typed.trim());
  return problem === undefined ? undefined : `the endpoint ${problem}`;
};


/** Runs `use` with a client that speaks for a person who administers the hub: in `fleetd init`, its owner (`asOwner`). */
export type AsAdmin = <T>(use: (client: McpClient) => Promise<T>) => Promise<T>;

/**
 * `use` with a client on the hub at `home` speaking for its owner: a human key of the owner's, admin everywhere, made
 * for this and revoked as soon as `use` ends, whatever it ended on. Throws a Failure when the hub can't be reached.
 */
export async function asOwner<T>(home: string, use: (client: McpClient) => Promise<T>): Promise<T> {
  let made: ReturnType<typeof createKey>;
  try {
    const db = openHub(home);
    try {
      made = createKey(db, "fleetd init", [{ role: "admin", machines: "*" }], "human");
    } finally {
      db.conn.close();
    }
  } catch (error) {
    throw { message: `the workspace's owner key wasn't made: ${(error as Error).message}`, fix: "run fleetd init on the workspace's machine, as the user the workspace runs as" } satisfies Failure;
  }
  try {
    return await use(await connectWith(home, undefined, "fleetd-init", made.key));
  } finally {
    const again = openHub(home);
    try {
      revokeKey(again, made.info.keyId);
    } finally {
      again.conn.close();
    }
  }
}

/** Why no key can be saved yet, in plain words: it is kept only on machines that run agents, and there are none. */
export const NO_MACHINE: Failure = {
  message: "no machine runs agents yet, and the key is kept only on those, so it can't be saved yet",
  fix: "add this machine first: fleetd machine add --local (it says if claude needs installing), then fleetd init --step claude",
};

/** The machine may install Claude Code before it gives the page (hub/link/commands.ts). */
const CLAUDE_PAGE_MS = 610_000;

export async function signIn(ui: Ui, list: Checklist, machineId: string, admin: AsAdmin): Promise<boolean> {
  list.start("Starting Claude's sign-in");
  try {
    return await admin(async (owner) => {
      const start = await callFor(owner, "machine_claude_login", { machineId }, CLAUDE_PAGE_MS);
      list.note(`Open this link and sign in to Claude:\n${start.loginUrl}`);
      const code = await ui.secret(list, "Code the page shows (Enter to skip): ");
      if (!code.trim()) return false;
      list.start("Signing in to Claude");
      await callFor(owner, "machine_claude_login", { machineId, code }, 60_000);
      return true;
    });
  } catch (failure) {
    if (!isFailure(failure)) throw failure;
    list.failed("Claude sign-in", failure.message, failure.fix);
    return false;
  }
}

/** The device's seal, as the app has it: the shared saves (`accountKeys`) do the rest. */
const sealHere: Seal = (boxPubKey, value) => Promise.resolve({ ok: true, sealed: sealTo([{ machineId: "", boxPubKey }], value)[0]!.sealed });
const keys = accountKeys(sealHere);

/** A tool call as the shared saves make it. */
const callAs = (client: McpClient, waitMs = 120_000) => async (tool: string, input: unknown): Promise<CallOutcome> => {
  try {
    return { ok: true, output: await callFor(client, tool, input, waitMs) } as CallOutcome;
  } catch (f) {
    if (!isFailure(f)) throw f;
    return { ok: false, error: { code: "failed", message: f.message, fix: f.fix } } as CallOutcome;
  }
};
/** What a save answered; a Failure where it was refused. */
const answered = (out: CallOutcome): any => {
  if (out.ok) return out.output;
  throw { message: out.error.message, fix: out.error.fix ?? "try it again" } satisfies Failure;
};

/** Runs one connection; a Failure is its line. */
async function connecting(list: Checklist, title: string, run: () => Promise<boolean>): Promise<boolean> {
  try {
    return await run();
  } catch (f) {
    if (!isFailure(f)) throw f;
    list.failed(title, f.message, f.fix);
    return false;
  }
}

/** The machines a key can be sealed to. With none to keep it, nothing is asked for. */
async function boxesNow(client: McpClient): Promise<{ machineId: string; boxPubKey: string }[]> {
  const boxes = boxesOf((await callFor(client, "fleetd_status", {}, 30_000))?.machines);
  if (boxes.length === 0) throw NO_MACHINE;
  return boxes;
}

const names = (boxes: { machineId: string }[]) => boxes.map((b) => b.machineId).join(", ");
/** Each company's save, and the Test that has its step read as done; Claude's is the step's own (setup_test). */
const KEYS = {
  claude: { account: "hub_api" },
  google: { account: "gemini", test: "gemini_key_test" },
  openai: { account: "openai", test: "openai_key_test" },
  xai: { account: "xai", test: "xai_key_test" },
} as const;

/** The workspace's key for `company`, typed hidden, sealed to each machine here and saved as an administrator, then
 * tested. Claude's asks for its endpoint first (Anthropic's own prefilled). */
export function companyKey(ui: Ui, list: Checklist, client: McpClient, admin: AsAdmin, company: Company): Promise<boolean> {
  const { name, keysAt, keysUrl } = COMPANY[company];
  const title = `${name} API key`;
  return connecting(list, title, async () => {
    if (!ui.interactive) return false;
    const boxes = await boxesNow(client);
    const typed = company === "claude" ? await ui.input(list, "Claude endpoint", ANTHROPIC_ENDPOINT, "", endpointProblem) : undefined;
    const endpoint = typed === undefined ? undefined : endpointToSave(typed);
    list.note(`Make a key at ${keysAt}: ${keysUrl}`);
    const key = (await ui.secret(list, `${name} API key (hidden): `)).trim();
    if (key === "") {
      list.skipped(title, "none typed; paste one with fleetd init --step claude");
      return false;
    }
    const kind = KEYS[company];
    list.start("Saving the key, sealed to each machine");
    return admin(async (owner) => {
      answered(await keys.submitClaudeAccount({ account: kind.account, key, boxes, ...(endpoint === undefined ? {} : { endpoint }) }, callAs(owner)));
      const saved = `saved on ${names(boxes)}${endpoint === undefined ? "" : `, through ${endpoint}`}`;
      if (!("test" in kind)) {
        // Saved is not working: the step's Test, next, tries it.
        list.done(title, `${saved}; testing it next`);
        return true;
      }
      list.start("Testing the key");
      const { test } = await callFor(owner, kind.test, {}, 120_000);
      if (test?.ok !== true) throw { message: `${saved}, but it doesn't work: ${String(test?.error ?? "no answer").replace(/\.+$/u, "")}`, fix: "try it again with another key" } satisfies Failure;
      list.done(title, `${saved}, and it works`);
      return true;
    });
  });
}

/** How long a sign-in at a company's page is waited for: as long as the hub keeps it. */
const SIGN_IN_MS = 10 * 60_000;
/** How often Grok Build's sign-in, which takes no code, is asked whether it is through. */
const FINISH_EVERY_MS = 2_000;

/** The owner's own sign-in at Google, OpenAI or Grok Build, started on the machine the hub picks: the link, then what
 * its page gives back. */
export function companySignIn(ui: Ui, list: Checklist, admin: AsAdmin, provider: Exclude<Company, "claude">, every = FINISH_EVERY_MS): Promise<boolean> {
  const { name } = COMPANY[provider];
  return connecting(list, `${name} sign-in`, () =>
    admin(async (owner) => {
      const attempt = provider === "xai" ? { attemptId: crypto.randomUUID() } : {};
      const ask = (code?: string) => callFor(owner, "model_signin", { provider, ...attempt, ...(code === undefined ? {} : { code }) }, SIGN_IN_MS / 5);
      list.start(`Starting ${name}'s sign-in`);
      const start = await ask();
      list.note(`Open this link on any device and sign in:\n${start.loginUrl}`);
      if (provider === "openai") list.note("Your browser then ends on a page that won't load. That is expected: copy its whole address.");
      let out: any;
      if (provider === "xai") {
        const until = Date.now() + SIGN_IN_MS;
        let asked = 0;
        let failure: unknown;
        const through = async () => {
          if (Date.now() - asked < every) return false;
          asked = Date.now();
          try {
            out = await ask("finish");
          } catch (error) {
            failure = error;
            return true;
          }
          return out.signedIn !== undefined || Date.now() > until;
        };
        const ended = await ui.lineUntil(list, "Waiting for your sign-in", "Enter to skip", through);
        if (failure !== undefined) throw failure;
        if (ended !== "ended" || out?.signedIn === undefined) {
          await ask("cancel");
          return false;
        }
      } else {
        const code = (await ui.secret(list, provider === "openai" ? "Address your browser ended on (hidden, Enter to skip): " : "Code the page shows (hidden, Enter to skip): ")).trim();
        if (code === "") return false;
        list.start(`Signing in to ${name}`);
        out = await ask(code);
      }
      list.done(`${name} sign-in`, `signed in with ${out.signedIn}`);
      return true;
    }),
  );
}

/** The endpoint's models to choose from in a terminal; a longer list takes the model's ID instead. */
const LISTED = 15;

/** An endpoint of the person's own, added as Settings › AI & models adds one: its address and key, tested before
 * anything is saved, then the one model to switch on, since an endpoint with none on answers nobody. */
export function ownEndpoint(ui: Ui, list: Checklist, client: McpClient, admin: AsAdmin): Promise<boolean> {
  return connecting(list, "your endpoint", async () => {
    if (!ui.interactive) return false;
    const boxes = await boxesNow(client);
    list.note("Any server that speaks OpenAI's or Anthropic's API: a gateway, vLLM, Ollama.");
    const address = wholeAddress(await ui.input(list, "Address", "", "http://localhost:11434/v1", (s) => (s === "" ? "type its address" : endpointProblem(wholeAddress(s)))));
    const name = await ui.input(list, "Name", nameFor(address), "", (s) => (s === "" ? "type a name" : undefined));
    const key = (await ui.secret(list, "API key (hidden, Enter if it takes none): ")).trim();
    return admin(async (owner) => {
      const add = async (model?: { id: string; context: number }) => {
        list.start("Testing the endpoint");
        const out = answered(await keys.submitConnection({ name, address, boxes, ...(key === "" ? {} : { key }), ...(model === undefined ? {} : { model }) }, callAs(owner)));
        if (out.failure !== undefined) throw { message: String(out.failure.text).replace(/\.+$/u, ""), fix: "try it again with what it needs" } satisfies Failure;
        return out;
      };
      const context = async (id: string) => {
        const typed = await ui.input(list, `Context size of ${id}, in tokens`, "", "128000", (s) => {
          const c = contextOf(s);
          return c.ok ? undefined : c.text;
        });
        const read = contextOf(typed);
        if (!read.ok) throw { message: `no context size for ${id}`, fix: "try it again" } satisfies Failure;
        return read.tokens;
      };
      const typeModel = () => ui.input(list, "Model ID", "", "", (s) => (s === "" ? "type the model's ID" : undefined));
      let out = await add();
      if (out.needsModel === true) {
        list.note("It works without a list of its models, so name the one to use.");
        const id = await typeModel();
        out = await add({ id, context: await context(id) });
        if (out.connection === undefined) throw { message: `${name} didn't answer as ${id}`, fix: "try it again with another model" } satisfies Failure;
        list.done(name, `connected, with ${id} on`);
        return true;
      }
      const connectionId = out.connection.id;
      list.done(name, "connected");
      const { models } = (await callFor(owner, "ai_connection_models_get", { connectionId }, 30_000)) as { models: { id: string; name: string; context?: number; tools?: boolean }[] };
      const usable = models.filter((m) => m.tools !== false);
      if (usable.length === 0) throw { message: `none of ${name}'s models can use tools, which agents need`, fix: "Add a model that can to the endpoint, then switch it on in Settings › AI & models" } satisfies Failure;
      const id = usable.length > LISTED
        ? await ui.input(list, `Model to use (it lists ${String(usable.length)}; type an ID)`, "", usable[0]!.id, (s) => (usable.some((m) => m.id === s) ? undefined : "it doesn't list that ID, or that model can't use tools"))
        : await ui.select(list, "Model to use", usable.map((m): [string, string, string] => [m.id, m.name, m.name === m.id ? "" : m.id]), usable[0]!.id);
      const model = usable.find((m) => m.id === id)!;
      const size = model.context === undefined ? { context: await context(id) } : {};
      await callFor(owner, "ai_connection_model_set", { connectionId, id, enabled: true, ...size }, 60_000);
      list.done(model.name, "on. Switch on more in Settings › AI & models");
      return true;
    });
  });
}
