// `bot_secrets_reseal`: a bot's agent runs on fleetd's computers, and some of the bot's secrets are sealed only to this
// machine's key: its variables saved here before the vault, and the keys typed into the app for its MCP servers. The
// workspace asks (over this node's signed link, the only way a session call arrives) for the named ones sealed to the
// hosted box's key; the box opens them with its own, and the workspace takes them back when the agent's run there ends.
//
// All or nothing: a name this node doesn't hold, or a server key of another bot's, refuses the whole call and seals
// nothing. A value is opened only in memory, sealed straight to the box key and never logged or put in an error: the
// log line names the delivery, the bot, each item and the box key's fingerprint.
import type { BotSecretsReseal, BotSecretsResealed } from "../../shared/sessions.ts";
import type { NodeBoxKey } from "../identity.ts";
import { heldProjectVars } from "../secrets/env.ts";
import { fingerprintOf } from "../secrets/files.ts";
import { seal } from "../../shared/sealed_box.ts";
import { nowIso } from "../util.ts";
import { heldSecret } from "./mcp.ts";
import { invalid, notFound } from "./refusal.ts";

/** At most this many items in one call: a bot holds at most 100 variables, and its servers a few keys each. */
const ITEMS_MAX = 500;
/** A delivery's id as the workspace makes it: printable ASCII, no spaces or quotes, so it goes in a log line as is. */
const DELIVERY_ID = /^[A-Za-z0-9._:+/=-]{1,200}$/;
/** A variable's or a server's key's name, as they are saved. */
const NAME = /^[A-Za-z0-9_.-]{1,200}$/;
const SERVER = /^[A-Za-z0-9_.-]{1,64}$/;

/** `value` sealed to `to`, base64, with its fingerprint; its bytes are wiped. */
function sealTo(to: Uint8Array, value: string): { sealed: string; fingerprint: string } {
  const plain = Buffer.from(value, "utf8");
  try {
    return { sealed: Buffer.from(seal(to, plain)).toString("base64"), fingerprint: fingerprintOf(plain) };
  } finally {
    plain.fill(0);
  }
}

/** The call checked as it came, before anything is read. Throws `invalid` naming what is wrong. */
function checked(call: BotSecretsReseal): { to: Uint8Array; env: string[]; mcp: NonNullable<BotSecretsReseal["mcp"]> } {
  if (typeof call.deliveryId !== "string" || !DELIVERY_ID.test(call.deliveryId)) throw invalid("the delivery id is not 1 to 200 characters of A-Z, a-z, 0-9 and ._:+/=-");
  const to = typeof call.to === "string" ? Buffer.from(call.to, "base64") : Buffer.alloc(0);
  if (to.length !== 32) throw invalid("the box key to seal to is not 32 bytes");
  const env = [...new Set(call.env ?? [])];
  const mcp = call.mcp ?? [];
  if (!env.length && !mcp.length) throw invalid("name at least one variable or MCP server key to seal");
  if (env.length + mcp.length > ITEMS_MAX) throw invalid(`at most ${ITEMS_MAX} items in one call`);
  for (const name of env) if (typeof name !== "string" || !NAME.test(name)) throw invalid(`variable name ${JSON.stringify(String(name).slice(0, 64))} is not a variable's name`);
  for (const m of mcp) {
    if (typeof m?.server !== "string" || !SERVER.test(m.server)) throw invalid("an MCP server's name is not a server's name");
    if (typeof m.name !== "string" || !NAME.test(m.name)) throw invalid(`${m.server}'s key name is not a key's name`);
    if (m.field !== "env" && m.field !== "header") throw invalid(`${m.server}'s ${m.name} is neither an env nor a header key`);
    if (m.scope?.kind === "project") {
      if (m.scope.projectId !== call.projectId) throw invalid(`${m.server}'s ${m.name} belongs to another bot: this call reseals only bot ${call.projectId}'s`);
    } else if (m.scope?.kind !== "global") throw invalid(`${m.server}'s ${m.name} has no scope: global or this bot's`);
  }
  return { to, env, mcp };
}

/** Reseals the named items of bot `call.projectId` to `call.to`. The caller has checked this node has the bot. */
export function resealBotSecrets(home: string, call: BotSecretsReseal, boxKey: NodeBoxKey | undefined): BotSecretsResealed {
  const { to, env, mcp } = checked(call);
  const fail = (error: unknown) => invalid((error as Error).message);
  const missing: string[] = [];
  const out: BotSecretsResealed = { deliveryId: call.deliveryId, env: [], mcp: [] };
  if (env.length) {
    let held: ReturnType<typeof heldProjectVars>;
    try {
      held = heldProjectVars(home, call.projectId, boxKey);
    } catch (error) {
      throw fail(error);
    }
    for (const name of env) {
      const v = held.get(name);
      if (!v) missing.push(`variable ${name}`);
      else out.env.push({ name, kind: v.secret ? "secret" : "plain", ...sealTo(to, v.value) });
    }
  }
  for (const m of mcp) {
    let value: string | undefined;
    try {
      value = heldSecret(home, m.scope, m.server, m.field, m.name);
    } catch (error) {
      throw fail(error);
    }
    if (value === undefined) missing.push(`${m.server}'s ${m.field === "env" ? "variable" : "header"} ${m.name}`);
    else out.mcp.push({ scope: m.scope, server: m.server, field: m.field, name: m.name, ...sealTo(to, value) });
  }
  if (missing.length) {
    out.env.length = 0;
    out.mcp.length = 0;
    throw notFound(`this machine doesn't hold bot ${call.projectId}'s ${missing.join(", ")}: save it again in the app`);
  }
  const items = [...out.env.map((e) => `env/${e.name}`), ...out.mcp.map((m) => `mcp/${m.scope.kind}/${m.server}/${m.field}/${m.name}`)];
  console.log(
    `${nowIso()} INFO sealed a bot's saved keys to a hosted box ${JSON.stringify({ deliveryId: call.deliveryId, projectId: call.projectId, box: fingerprintOf(to), items })}`,
  );
  return out;
}
