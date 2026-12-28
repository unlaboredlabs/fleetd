// `POST /hooks/{automation_id}/{secret}` (the hub's automations/webhook.ts): a webhook run, with the request body as
// its context. No key: the team is the address's, and the URL's secret is the credential, compared with the stored
// hash in constant time. An unknown automation (deleted, or its project removed) and a wrong secret get the same 404,
// and neither is logged: nothing here writes the path, the secret or the body anywhere but the run it starts.
//
// Wrong URLs count per remote address as wrong pairing codes do (rows every instance counts,
// `automation_hook_failures`): past MAX_FAILURES in a minute, the address's wrong URLs are answered 429. The secret is long, so it is checked first: a right URL always starts its run, whoever shares the
// address. A 500 says only that the hub failed; the error itself goes to the log.
// The hash is read again in the transaction that starts the run, so a rotated secret stops at once on every instance.
import type { Asked, Route, Service, Tx } from "../area.ts";
import { bucket, FAILURE_WINDOW_MS, MAX_FAILURES } from "../pair/limiter.ts";
import { open, webhookTarget } from "./automations.ts";
import { WEBHOOK_BODY_MAX } from "./hub.ts";
import type { Seams } from "./seams.ts";
import { byBot, viewing } from "../viewer.ts";

const refused = (status: number, error: string) => Response.json({ ok: false, error }, { status });
const invalidUrl = () => refused(404, "This webhook URL is not valid.");

async function blocked(tx: Tx, address: string, now: number): Promise<boolean> {
  const [row] = await tx<{ n: string }[]>`select count(*) as n from automation_hook_failures where bucket = ${bucket(address)} and at_ms > ${now - FAILURE_WINDOW_MS}`;
  return Number(row?.n ?? 0) >= MAX_FAILURES;
}

/** A wrong URL from an address not blocked yet: an address holds at most MAX_FAILURES rows a minute. */
async function failed(tx: Tx, address: string, now: number): Promise<void> {
  await tx`delete from automation_hook_failures where at_ms <= ${now - FAILURE_WINDOW_MS}`;
  await tx`insert into automation_hook_failures (bucket, at_ms) values (${bucket(address)}, ${now})`;
}

const failedToAnswer = (where: string, e: unknown) => {
  console.error(`automations: webhook ${where}: ${e instanceof Error ? e.message : String(e)}`);
  return refused(500, "fleetd failed to answer.");
};

/** The body, or undefined once it runs past `max` bytes. */
export async function bodyOf(req: Request, max: number): Promise<Uint8Array | undefined> {
  if (!req.body) return new Uint8Array();
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const part of req.body) {
    size += part.byteLength;
    if (size > max) return undefined;
    parts.push(part);
  }
  return Buffer.concat(parts);
}

export function hook(seams: Seams): Route {
  return {
    method: "POST",
    path: "/hooks/{automation_id}/{secret}",
    auth: "team",
    async handle(asked: Asked, service: Service): Promise<Response> {
      const { db, clock } = service;
      const id = asked.params.automation_id ?? "";
      const secret = asked.params.secret ?? "";
      const now = clock.now();
      let verdict: "blocked" | "wrong" | NonNullable<Awaited<ReturnType<typeof webhookTarget>>>;
      try {
        verdict = await db.transaction(asked.team, async (tx) => {
          const target = await webhookTarget({ tx, clock, seams }, id, secret);
          if (target) return target;
          if (await blocked(tx, asked.remote, now)) return "blocked";
          await failed(tx, asked.remote, now);
          return "wrong";
        });
      } catch (e) {
        return failedToAnswer("check", e);
      }
      if (verdict === "blocked") return refused(429, "Too many wrong webhook URLs from this address: wait a minute, then try again.");
      if (verdict === "wrong") return invalidUrl();
      const bytes = await bodyOf(asked.request, WEBHOOK_BODY_MAX);
      if (bytes === undefined) return refused(413, `The body is over ${WEBHOOK_BODY_MAX} bytes.`);
      const payload = new TextDecoder().decode(bytes);
      // Its URL named the automation: from here on it is its bot's.
      const bot = byBot(verdict.projectRef);
      let run: Awaited<ReturnType<typeof open>>[1] | undefined;
      try {
        run = await viewing(bot, () => db.transaction(asked.team, async (tx) => {
          const c = { tx, clock, seams };
          // Rotated or deleted while the body came in: the URL no longer opens it.
          if (!(await webhookTarget(c, id, secret))) return undefined;
          return (await open(c, id, { kind: "webhook", payload }))[1];
        }));
      } catch (e) {
        return failedToAnswer("run", e);
      }
      if (!run) return invalidUrl();
      const status = run.state === "running" || run.state === "queued" ? 202 : run.state === "failed" ? 500 : 200;
      return Response.json({ ok: run.state !== "failed", runId: run.runId, state: run.state, workstreamId: run.workstreamId ?? null, why: run.why ?? null }, { status });
    },
  };
}
