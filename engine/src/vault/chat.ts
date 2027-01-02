// Chat's `vault` seam (src/chat/ports.ts), as the hub's vault/loops.ts sets its approvals' hooks and its
// vault/aliases.ts `takeSecret` keeps a request's secret:
// - a new secret request is sealed to the team's box key (`sealTo`): a team's vault is always open here, as an open
//   hub's is;
// - a value sealed to it is kept as a sink's or an order's variable (`keep`) and goes to its machine from the vault
//   (./deliver.ts), queued by the write and sent once it commits: a machine that is away gets it when it links. A
//   sink's request is told what its delivery came to by the pass, and a command that misses it why (`undelivered`);
// - a value an older app sealed to the node's own key, and a secure input's, go to the node as they came
//   (`deliver`, `secret_deliver` over the link to whichever instance holds it), never stored;
// - a key the bot was given before goes to its next order from the vault, and nobody enters it again (`reuseSecret`);
//   the sweep keeps that answer's value once its order closed (./loops.ts `dropClosed`);
// - a variable a lead asks the person for that other bots already have: whom to ask instead (`holders`, ./share.ts);
// - a sign-in form's box is opened, sealed again to the node and its login saved once it filled (`signIn`,
//   ./sign_in.ts).
import type { HumanRequest } from "fleetd/contracts";
import { parseContractSink, secretEnvName } from "fleetd/hub/approvals/sink";
import { answerVar, type ItemRow } from "fleetd/hub/vault/item";
import { CAP_PROJECT_SETTINGS } from "fleetd/shared/node_link";
import type { Service, Tx } from "../area.ts";
import { ports as chatPorts, type Kept, type Vault as ChatVault } from "../chat/ports.ts";
import { machineBoxKey, machineLink } from "../link/area.ts";
import { viewer } from "./access.ts";
import { deliverSecret, reconcileSoon, sinkHeld } from "./deliver.ts";
import { moveSecret, reuseSecret, saveItem } from "./items.ts";
import { keptHint, sentWithRun } from "./approved.ts";
import { hint, holders, namedInstead } from "./share.ts";
import { relaySignIn } from "./sign_in.ts";
import { select, vaultOf } from "./store.ts";
import { boxPublicKey, openBox } from "./team_keys.ts";

/**
 * A value sealed to the team's box key, as text; undefined when it isn't one (sealed to a node's key, or no sealed box
 * at all: `openSealed` answers null for those). The team's key that won't open (a master key rotation under way) or
 * a database that doesn't answer fails as itself: the person is told to try again, not that they sealed it wrong.
 */
async function opened(at: Parameters<typeof openBox>[0], sealed: string): Promise<string | undefined> {
  const bytes = await openBox(at, new Uint8Array(Buffer.from(sealed, "base64")));
  if (!bytes) return undefined;
  const text = Buffer.from(bytes).toString("utf8");
  bytes.fill(0);
  return text;
}

/**
 * Why sink machine `m` doesn't hold a value just kept for it: on its way when a pass can take it there now (that pass
 * tells the lead), else what it waits for.
 */
async function onItsWay(tx: Tx, m: string): Promise<NonNullable<Kept["undelivered"]>> {
  const link = await machineLink(tx, m);
  if (!link?.linked) return { why: `${m} is offline; it gets it once it links`, soon: false };
  if ((await machineBoxKey(tx, m)) === undefined) return { why: `${m}'s node takes no secrets: it publishes no box key; update fleetd there`, soon: false };
  if (!link.capabilities.includes(CAP_PROJECT_SETTINGS)) return { why: `${m}'s node is too old to take it; update fleetd there`, soon: false };
  return { why: "on its way", soon: true };
}

/** The env: or file: sink item on machine `m` that keeps `secretKey`, the newest one written. Only what the asker sees: it is the secret of a request they answered. */
async function sinkItem(tx: Tx, m: string, secretKey: string): Promise<ItemRow | undefined> {
  const rows = await select(tx, "kind = 'env' and meta::jsonb #>> '{sink,machineId}' = $1 and meta::jsonb #>> '{sink,secretKey}' = $2", [m, secretKey]);
  return rows.filter((x) => x.meta.sink?.kind === "env" || x.meta.sink?.kind === "file").sort((a, b) => b.updatedMs - a.updatedMs)[0];
}

async function answerItem(tx: Tx, answer: HumanRequest): Promise<ItemRow | undefined> {
  const { machineId, projectId } = answer.projectRef;
  const secret = answer.secret;
  if (!secret) return undefined;
  const rows = await select(tx, "kind = 'env' and scope = 'project' and machine_id = $1 and project_id = $2 and meta::jsonb #>> '{sink,secretKey}' = $3", [machineId, projectId, secret.key]);
  return rows.find(({ meta: { sink } }) => sink && `${sink.kind}:${sink.machineId}:${sink.path}` === secret.sink);
}

export const chatVault: ChatVault = {
  deliver: (service, team, machineId, input) => deliverSecret(service, team, machineId, input),
  sealTo: (at) => boxPublicKey(at),
  signIn: (at, r, sealed, nodeBox) => relaySignIn(at, r, sealed, nodeBox),
  holders: async (tx, r, name) => {
    const elsewhere = await holders(tx, r, name);
    return elsewhere.length > 0 ? { elsewhere, next: hint(name, elsewhere) } : undefined;
  },
  named: (at, caller, name, order) => namedInstead(at.tx, at.service.clock, caller, name, order),
  sentWithRun: (at, run, env, capabilities) => sentWithRun(at, run, env, capabilities),
  sentHint: (tx, r, env, error) => keptHint(tx, r, env, error),
  async moveSecret(at, answer, order, name) {
    const vault = await vaultOf(at);
    const row = await answerItem(at.tx, answer);
    return row ? moveSecret(vault, answer, row, order, name) : false;
  },
  async reuseSecret(at, answer, order, name) {
    const { machineId, projectId } = answer.projectRef;
    const kept = answerVar(answer);
    const row = kept
      ? (await select(at.tx, "kind = 'env' and scope = 'order' and machine_id = $1 and project_id = $2 and workstream_id = $3 and env_name = $4", [machineId, projectId, kept.order, kept.name]))[0]
      : await answerItem(at.tx, answer);
    return row ? reuseSecret(await vaultOf(at), answer, row, order, name) : false;
  },
  async keep(call, r, sealed) {
    const { tx, service, caller, clock } = call;
    const secret = r.secret;
    const sink = secret ? parseContractSink(secret.sink) : undefined;
    if (!secret || !sink || sink.kind === "fill") return undefined;
    const value = await opened({ tx, service }, sealed);
    if (value === undefined) return undefined;
    const on = { ...(await vaultOf({ tx, service })), clock, v: await viewer(tx, caller) };
    const project = { machineId: r.projectRef.machineId, projectId: r.projectRef.projectId };
    const name = secret.envName ?? secretEnvName(secret.key) ?? "SECRET";
    if (sink.kind === "order") {
      // The order's own variable, under its name: its pass delivers it and records it on the order (./deliver.ts).
      const [have] = await select(tx, "kind = 'env' and scope = 'order' and machine_id = $1 and project_id = $2 and workstream_id = $3 and env_name = $4", [
        project.machineId,
        project.projectId,
        sink.path,
        name,
      ]);
      const row = have
        ? await saveItem(on, { itemId: have.itemId, fields: { value }, secret: true })
        : await saveItem(on, { kind: "env", scope: "order", ...project, workstreamId: sink.path, envName: name, secret: true, fields: { value } });
      return { fingerprint: row.meta.fingerprint ?? "" };
    }
    const have = await answerItem(tx, r);
    const row: ItemRow = have
      ? await saveItem(on, { itemId: have.itemId, fields: { value }, secret: true })
      : await saveItem(on, {
          kind: "env",
          scope: "project",
          ...project,
          envName: name,
          secret: true,
          fields: { value },
          sink: { kind: sink.kind, machineId: sink.machineId, path: sink.path, ...(secret.envName !== undefined ? { envName: secret.envName } : {}), secretKey: secret.key },
        });
    // A new version: no machine holds it until a pass takes it there.
    return { fingerprint: row.meta.fingerprint ?? "", undelivered: await onItsWay(tx, sink.machineId) };
  },
  async undelivered(tx, m, secretKey) {
    const row = await sinkItem(tx, m, secretKey);
    if (!row) return undefined;
    const held = await sinkHeld(tx, row);
    if ("held" in held) return undefined;
    await reconcileSoon(tx, [m]);
    return held;
  },
};

/** Chat goes through the vault for a request's secret from the instance's start. */
export function chatSeam(service: Service): void {
  chatPorts(service).vault = chatVault;
}
