// A sign-in form (the hub's vault/sign_in.ts): a login page the vault can't fill becomes a secure form in the
// chat instead of a browser takeover.
// - `sign_in_open`, from the node hosting the session (a lead's or a task's): a team vault login on the site holding
//   every asked field answers `vault`, and the node fills it the usual way (`vault_fill`, ./fills.ts), with no ask;
//   else, on a page of a service fleetd connects itself (Google, Notion, Paper, Context.dev, treg), none opens and the agent is told of
//   the Connect card or the connection's tools; else the form opens as a secret request with a `fill:` sink, sealed to the team's box key. Asked again for the
//   same fields while it is open, it is the same card.
// - the person's box (chat's `secret_submit`, through its vault seam, ./chat.ts): opened with the team's key,
//   checked, sealed again to the node for its fill; once that filled, "Save to Vault" keeps the login in the team
//   vault for that site, as the person's, through saveItem (its audit row and event), so the next sign-in there fills
//   with no ask. A save that fails never fails the submit: the request says why. The box may add the login's
//   authenticator secret (`totp`): it stays here (an asked code left blank is made from it, `signInFill`), and "Save
//   to Vault" keeps it in the login, so the next code fills with no ask too.
//
// The rules and words (which fields, the card's line, the box's checks, which login fills, which one a save updates)
// are the hub's, imported (fleetd/hub/approvals/sign_in_rules).
import type { HumanRequest, ProjectRef, SignInField } from "fleetd/contracts";
import { connectFor } from "fleetd/contracts/connect";
import {
  fieldsOf,
  loginSpec,
  loginTarget,
  pickedItemId,
  pickedLogin,
  pickedValues,
  type SaveCandidate,
  saves,
  secretOnly,
  secretTarget,
  SIGN_IN_KEY,
  type SignInBox,
  signInCallerRefusal,
  signInCallRefusal,
  signInConnectRefusal,
  type SignInInput,
  signInFill,
  signInLabel,
  signInText,
  signInValues,
  vaultLogin,
  vaultTried,
} from "fleetd/hub/approvals/sign_in_rules";
import { kindText, projectKey } from "fleetd/hub/approvals/request";
import { clip } from "fleetd/hub/approvals/text";
import { onSite } from "fleetd/hub/vault/fill";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import { seal } from "fleetd/shared/sealed_box_core";
import { ToolError } from "fleetd/shared/errors";
import type { Service, Tx } from "../area.ts";
import { ports, type SignInRelay } from "../chat/ports.ts";
import { create, list } from "../chat/requests.ts";
import { ownGoogle } from "../plugs/own.ts";
import { googleOpen } from "../plugs/sign_in.ts";
import { connectedNames } from "../leads/connects.ts";
import { canEdit, viewer } from "./access.ts";
import { sessionContext, usable } from "./fills.ts";
import { openToHub, saveItem } from "./items.ts";
import { open, select, vaultOf } from "./store.ts";

type LeadCallHandler = (service: Service, team: string, caller: LeadCaller, call: Record<string, unknown>) => Promise<Record<string, unknown>>;

/** A project that is there and not archived. */
async function live(tx: Tx, caller: LeadCaller): Promise<boolean> {
  const r = caller.projectRef;
  const rows = await tx`select 1 from projects p where p.machine_id = ${r.machineId} and p.project_id = ${r.projectId} and not exists (
    select 1 from project_settings s where s.machine_id = ${r.machineId} and s.project_id = ${r.projectId} and s.archived_ms is not null)`;
  return rows.length > 0;
}

/**
 * The login fields this browser session was given for `domain` already (the hub's `loginGivenIn`): a vault fill of a
 * username or password there, and the username and password of its settled sign-in forms there. A second ask for one
 * of them is the site refusing it, and the form opens rather than the vault filling the same login again; a two-page
 * sign-in's next field still fills from the vault.
 */
async function loginGivenIn(tx: Tx, r: ProjectRef, sessionId: string, domain: string): Promise<Set<SignInField>> {
  const given = new Set<SignInField>();
  const fills = await tx<{ site: string | null; field: string | null }[]>`select distinct data ->> 'site' as site, data -> 'fields' ->> 0 as field from vault_audit
    where action = 'fill' and outcome in ('pending', 'ok') and login_session = left(${sessionId}, 33)
      and data ->> 'sessionId' = ${sessionId} and data -> 'fields' ->> 0 in ('username', 'password')`;
  for (const f of fills) if (typeof f.site === "string" && onSite(f.site, domain)) given.add(f.field as SignInField);
  const forms = await tx<{ data: HumanRequest }[]>`select data from requests where project_key = ${projectKey(r)} and kind = ${kindText("secret")} and state = 'stored'
    and login_session = left(${sessionId}, 33) and data -> 'secureInput' ->> 'sessionId' = ${sessionId} and data -> 'secureInput' -> 'signIn' is not null`;
  for (const { data } of forms) {
    if (data.secureInput?.site.domain !== domain) continue;
    for (const f of data.secureInput.signIn?.fields ?? []) if (f !== "otp") given.add(f);
  }
  return given;
}

/** The logins browser session `sessionId` signed in to `domain` with, newest first (the hub's `loginsUsedIn`): filled
 * there from the vault, or saved from a sign-in form the person filled for it. */
async function loginsUsedIn(tx: Tx, r: ProjectRef, sessionId: string, domain: string): Promise<string[]> {
  const used: { itemId: string; atMs: number }[] = [];
  const fills = await tx<{ item_id: string; site: string | null; at_ms: string }[]>`select item_id, data ->> 'site' as site, max(at_ms) as at_ms from vault_audit
    where action = 'fill' and outcome in ('pending', 'ok') and login_session = left(${sessionId}, 33)
      and data ->> 'sessionId' = ${sessionId} and data -> 'fields' ->> 0 in ('username', 'password')
    group by item_id, data ->> 'site'`;
  for (const f of fills) if (typeof f.site === "string" && onSite(f.site, domain)) used.push({ itemId: f.item_id, atMs: Number(f.at_ms) });
  const forms = await tx<{ data: HumanRequest }[]>`select data from requests where project_key = ${projectKey(r)} and kind = ${kindText("secret")} and state = 'stored'
    and login_session = left(${sessionId}, 33) and data -> 'secureInput' ->> 'sessionId' = ${sessionId} and data -> 'secureInput' -> 'signIn' -> 'saved' is not null`;
  for (const { data } of forms) {
    const saved = data.secureInput?.signIn?.saved;
    if (!saved || data.secureInput?.site.domain !== domain) continue;
    used.push({ itemId: saved.itemId, atMs: Date.parse(data.answeredAt ?? data.createdAt) || 0 });
  }
  return used.sort((a, b) => b.atMs - a.atMs).map((u) => u.itemId);
}

/** Why no form opens on a page of a service fleetd connects itself; none on Google's while the workspace can't connect it, as one that only has to add its key can. */
async function connectInstead(tx: Tx, service: Service, team: string, caller: LeadCaller, domain: string): Promise<ToolError | undefined> {
  const about = connectFor(domain);
  if (about === undefined || (about === "google" && !ownGoogle() && !(await googleOpen(service, team, tx)))) return undefined;
  return signInConnectRefusal(domain, caller.agent.kind, await connectedNames(tx, caller.projectRef));
}

/** `sign_in_open`: the vault's login for the site, or the form opened as a request. */
const openSignIn: LeadCallHandler = (service, team, caller, call) =>
  service.db.transaction(team, async (tx) => {
    const who = signInCallerRefusal(caller.agent.kind, await live(tx, caller));
    if (who) throw who;
    const { ctx, host, sessionId } = await sessionContext(tx, caller, call.sessionId);
    const input = (call.input ?? {}) as SignInInput;
    const bad = signInCallRefusal(input);
    if (bad) throw bad;
    const fields = fieldsOf(input);
    const site = { domain: String(input.site?.domain ?? "").toLowerCase(), name: String(input.site?.name ?? "") };
    // A login this session was given there already, asked for again: the site refused it, so the person types it.
    const r = caller.projectRef;
    const given = await loginGivenIn(tx, r, sessionId, site.domain);
    const hit = vaultTried(fields, given) ? undefined : vaultLogin(await usable(tx), site.domain, fields);
    if (hit) return { vault: { itemId: hit.itemId, label: hit.label } };
    // Past a login given there, its code or a corrected password is still the person's to type.
    const instead = given.size > 0 ? undefined : await connectInstead(tx, service, team, caller, site.domain);
    if (instead) throw instead;
    const same = (q: HumanRequest) =>
      q.secureInput?.signIn !== undefined && q.secureInput.sessionId === sessionId && q.secureInput.site.domain === site.domain && q.secureInput.signIn.fields.join() === fields.join();
    const already = (await list(tx, { projectRef: r, states: ["open"], kind: "secret", limit: 100 })).find(same);
    if (already) return { requestId: already.requestId, state: already.state };
    const p = ports(service);
    const opened = await create(tx, service.clock, p, {
      projectRef: r,
      ...(ctx.workstreamId !== undefined ? { workstreamId: ctx.workstreamId } : {}),
      kind: "secret",
      text: clip(signInText({ site, why: String(input.why ?? "") }, fields), 500),
      secret: { key: SIGN_IN_KEY, sink: `fill:${host}:${sessionId}`, sealTo: await p.vault.sealTo({ tx, service }) },
      secureInput: { site, target: input[fields[0] as SignInField] ?? "", label: signInLabel(site, fields), why: String(input.why ?? ""), sessionId, signIn: { fields } },
    });
    return { requestId: opened.requestId, state: opened.state };
  });

export const LEAD_CALLS: Readonly<Record<"sign_in_open", LeadCallHandler>> = { sign_in_open: openSignIn };

/**
 * The person's box, sealed to the team's key: opened and checked, the same fields sealed again to `nodeBox` for the
 * node hosting the form's page. Never logs or answers a value.
 */
export async function relaySignIn(at: { tx: Tx; service: Service }, r: HumanRequest, sealed: string, nodeBox: string): Promise<SignInRelay> {
  const input = r.secureInput;
  if (!input?.signIn) throw new ToolError("invalid", `${r.requestId} is no sign-in form.`);
  const { fields } = input.signIn;
  const raw = await openToHub(at, sealed);
  const itemId = pickedItemId(raw);
  let values: SignInBox;
  let picked: { itemId: string; label: string } | undefined;
  if (itemId === undefined) values = signInValues(raw, fields);
  else {
    const vault = await vaultOf(at);
    const rows = await select(at.tx, "scope = 'hub' and item_id = $1", [itemId]);
    const login = pickedLogin(raw, rows, input.site.domain, fields);
    values = pickedValues(raw, open(vault, login), fields);
    picked = { itemId: login.itemId, label: login.label };
  }
  // The page's fields alone go to the node, never the authenticator secret.
  const plain = Buffer.from(JSON.stringify(signInFill(values, fields, at.service.clock.now())), "utf8");
  let forNode: string;
  try {
    forNode = Buffer.from(seal(new Uint8Array(Buffer.from(nodeBox, "base64")), new Uint8Array(plain.buffer, plain.byteOffset, plain.length))).toString("base64");
  } finally {
    plain.fill(0);
  }
  const site = input.site;
  return {
    forNode,
    // In the transaction that stores the request, under a savepoint: a save that fails leaves nothing of itself.
    async save({ tx, caller, clock, service }, save) {
      if (picked) return { saved: picked };
      if (!saves(save, values)) return {};
      try {
        await tx`savepoint sign_in_save`;
        const on = { ...(await vaultOf({ tx, service })), clock, v: await viewer(tx, caller) };
        const candidates: SaveCandidate[] = (await usable(tx))
          .filter((row) => row.kind === "login" && (row.meta.sites ?? []).some((s) => s.toLowerCase() === site.domain))
          .map((row) => ({ row, username: open(on, row).username, canEdit: canEdit(on.v, row) }));
        const spec = loginSpec(site, values);
        let target: string | undefined;
        if (secretOnly(values)) {
          // Into the login this browser session signed in with, never another account's on the same site.
          const to = secretTarget(candidates, site.domain, await loginsUsedIn(tx, r.projectRef, input.sessionId, site.domain));
          if ("refuse" in to) {
            await tx`release savepoint sign_in_save`;
            return { notSaved: to.refuse };
          }
          target = "itemId" in to ? to.itemId : undefined;
        } else target = loginTarget(candidates, site.domain, values.username);
        const row = target !== undefined ? await saveItem(on, { itemId: target, fields: spec.fields }) : await saveItem(on, spec);
        await tx`release savepoint sign_in_save`;
        return { saved: { itemId: row.itemId, label: row.label } };
      } catch (error) {
        await tx`rollback to savepoint sign_in_save`;
        const why = (error instanceof Error ? error.message : String(error)).replace(/\.+$/, "");
        console.warn(`vault: sign-in ${r.requestId} not saved to the vault: ${why}`);
        return { notSaved: why };
      }
    },
  };
}
