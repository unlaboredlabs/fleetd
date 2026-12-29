// What Composio tells of new mail, for every workspace, at one address:
//
//   POST https://accounts.<base>/composio/webhook   the webhook subscription of the service's Composio project
//
// A delivery is taken only when it is Composio's own and new: its signature over the raw body, with the subscription's
// secret (COMPOSIO_WEBHOOK_SECRET), and its time within 5 minutes of now, both checked before anything in the body is
// read. Without the secret there is no such address.
//
// It says only that mail came: the account it names says which workspace it is for (`googleAccountTeam`, noted by
// the workspace's own connect), and in that workspace's transaction the trigger says which watches hear of it. What
// it does is note the mail's id, once, and move the watch's next look to a minute from then (./mail.ts `told`): nothing
// of the mail is kept or acted on, and Composio, which waits 3 seconds for an answer, gets one without Google or a model
// being asked. One that comes again changes nothing.
import { DELIVERY_MAX, ENDED_EVENT, verifyDelivery } from "fleetd/hub/google/deliveries";
import type { Asked, Route, Service } from "../area.ts";
import { countGoogleMail as countDelivery } from "../plugs/sign_in.ts";
import { googleAccountTeam } from "../plugs/train.ts";
import { told, triggerEnded } from "./mail.ts";
import type { Seams } from "./seams.ts";
import { bodyOf } from "./webhook.ts";

const ACCOUNTS_HOST = "accounts";
export const MAIL_HOOK_PATH = "/composio/webhook";

const answer = (status: number, message: string) => Response.json({ message }, { status });
/** 200, never 204: Composio counts a 204 as failed and retries that delivery three times more. */
const taken = () => Response.json({ ok: true });

export function mailHook(seams: Seams): Route {
  return {
    host: ACCOUNTS_HOST,
    method: "POST",
    path: MAIL_HOOK_PATH,
    auth: "none",
    async handle({ request }: Asked, service: Service): Promise<Response> {
      const secret = service.config.composio?.webhookSecret;
      return secret === undefined ? answer(404, "Nothing is here.") : await takeDelivery(seams, service, secret, request);
    },
  };
}

/** One delivery to the address of the subscription whose secret is `secret`. */
export async function takeDelivery(seams: Seams, service: Service, secret: string, request: Request): Promise<Response> {
  if (Number(request.headers.get("content-length") ?? "0") > DELIVERY_MAX) return answer(413, "The delivery is too large.");
  const bytes = await bodyOf(request, DELIVERY_MAX);
  if (bytes === undefined) return answer(413, "The delivery is too large.");
  const raw = new TextDecoder().decode(bytes);
  const delivery = verifyDelivery(secret, request.headers, raw, service.clock.now());
  if (delivery === undefined) return answer(401, "The signature or the time isn't right.");
  if (delivery.kind === "other") return taken();
  const accountId = delivery.kind === "mail" ? delivery.accountId : accountOf(raw);
  if (accountId === undefined) return taken();
  const teamId = await googleAccountTeam(service, accountId);
  if (teamId === undefined) return taken();
  await service.db.transaction(teamId, async (tx) => {
    if (delivery.kind === "ended") return await triggerEnded(tx, delivery.triggerId, accountId);
    if (await told({ tx, clock: service.clock, seams }, delivery.triggerId, accountId, delivery.mail.messageId)) await countDelivery(tx, service, teamId);
  });
  return taken();
}

/** Whose trigger ended, from a body whose signature was right: `Delivery` doesn't say. */
function accountOf(raw: string): string | undefined {
  const body = JSON.parse(raw) as { type?: unknown; metadata?: { connected_account_id?: unknown }; data?: { connected_account_id?: unknown } };
  const id = body.metadata?.connected_account_id ?? body.data?.connected_account_id;
  return body.type === ENDED_EVENT && typeof id === "string" ? id : undefined;
}
