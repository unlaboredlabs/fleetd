// The automation and push tools (the hub's automations/tools.ts and push/tools.ts), with the hub's checks and words.
// Automation reads need read on the project's machine, writes operate there; an automation on a machine the key can't
// read is as unknown as one that doesn't exist. Phones are a person's own.
import type { Automation, Role } from "fleetd/contracts";
import { ToolError } from "fleetd/shared/errors";
import { type Call, type Caller, isHuman, type Outside, outside, projectExists, requireRole, type Tool } from "../area.ts";
import { type Ctx, create, type Edit, get, list, open, pause, remove, rotate, runs, update } from "./automations.ts";
import { isBase64, PUSH_DEVICES_MAX, RUNS_KEPT, webhookUrl } from "./hub.ts";
import { badge } from "./badge.ts";
import { mailAccounts, mailAsked, mailThere } from "./mail.ts";
import { devices, person, queueBadges, register, relay, relaySet, removeDevice } from "./push.ts";
import type { Seams } from "./seams.ts";
import { deploysRefusal, reposRefusal, watchable, watchedRepo } from "./watchers.ts";

const by = (caller: Caller) => (isHuman(caller) ? "human" : caller.keyId);
const URL_ONCE = "The webhook URL holds its secret and is shown only now: copy it. automation_rotate makes a new one.";

/** What a new-mail automation's next is, made and switched, for the app's keys and the lead alike. */
export const MAIL_NEXT = "It hears about mail that comes from now on, a few minutes after it comes. A reader sees each mail first, and only what needs the person opens an order; nothing is sent until the person says so.";
export const mailPauseNext = (paused: boolean) => (paused ? "Off: it hears about no mail until it is switched on again." : "On: it hears about mail that comes from now on.");

async function granted(c: Ctx, caller: Caller, id: string, role: Role): Promise<Automation> {
  const unknown = () => new ToolError("not_found", `There is no automation ${id}.`, "automation_list with the bot's projectRef shows its automations.");
  const a = await get(c, id);
  if (!a) throw unknown();
  try {
    requireRole(caller, "read", a.projectRef.machineId);
  } catch {
    throw unknown();
  }
  requireRole(caller, role, a.projectRef.machineId);
  return a;
}

const url = async (call: Call, a: Automation, secret: string | undefined) => (secret === undefined ? undefined : webhookUrl(await call.service.hubUrl(call.team), a.automationId, secret));

type Tools = {
  automation_list: Outside<"automation_list">;
  automation_create: Outside<"automation_create">;
  automation_update: Tool<"automation_update">;
  automation_pause: Tool<"automation_pause">;
  automation_rotate: Tool<"automation_rotate">;
  automation_delete: Tool<"automation_delete">;
  automation_run: Tool<"automation_run">;
  automation_runs: Tool<"automation_runs">;
  push_device_register: Tool<"push_device_register">;
  push_devices_list: Tool<"push_devices_list">;
  push_badge: Tool<"push_badge">;
  push_device_remove: Tool<"push_device_remove">;
  push_relay_set: Outside<"push_relay_set">;
};

export function tools(seams: Seams): Tools {
  const ctx = (call: Call): Ctx => ({ tx: call.tx, clock: call.clock, seams });
  return {
    // Outside a transaction: what the bot can watch is GitHub's answer, read with none held. A person's app lists again
    // on `automation.watchable`, so it opens with the last answer; a bot or an agent waits for a fresh one.
    automation_list: outside(async (call, input) => {
      requireRole(call.caller, "read", input.projectRef.machineId);
      const r = input.projectRef;
      const [automations, known, refresh, gh, mail] = await call.service.db.transaction(call.team, async (tx) => {
        const c: Ctx = { tx, clock: call.clock, seams };
        const [known, automations, refresh, gh] = await Promise.all([
          projectExists(tx, r),
          list(c, r),
          seams.memoryRefresh(tx, call.clock, r),
          watchedRepo(tx, r),
        ]);
        return [automations, known, known ? refresh : undefined, gh, known ? await mailAccounts(tx, call.service, call.team, r) : undefined] as const;
      });
      // A project the service doesn't know has nothing to watch.
      const watch = known ? await watchable(call.service, call.team, seams, r, !isHuman(call.caller), gh) : undefined;
      const next = [automations.length === 0 ? "No automations yet; automation_create makes one." : undefined, watch?.deploysWhy].filter(Boolean).join(" ");
      return {
        automations,
        ...(refresh === undefined ? {} : { memoryRefresh: refresh }),
        ...(watch === undefined ? {} : { watchable: watch.kinds }),
        ...(mail === undefined ? {} : { mailAccounts: mail }),
        ...(next === "" ? {} : { next }),
      };
    }),

    automation_create: outside(async (call, input) => {
      requireRole(call.caller, "operate", input.projectRef.machineId);
      if (input.watch?.kind === "deploys") await deploysRefusal(call.service, call.team, seams, input.projectRef);
      if (input.watch?.kind === "other") await reposRefusal(call.service, call.team, seams, input.prompt);
      const [automation, secret] = await call.service.db.transaction(call.team, async (tx) =>
        create(
          { tx, clock: call.clock, seams },
          {
            projectRef: input.projectRef,
            name: input.name,
            prompt: input.prompt,
            ...(input.schedule === undefined ? {} : { schedule: input.schedule }),
            webhook: input.webhook === true,
            ...(input.watch === undefined ? {} : { watch: input.watch }),
            ...(input.mail === undefined ? {} : { mail: await mailAsked(tx, call.service, call.team, input.projectRef, input.mail) }),
            by: by(call.caller),
            askedBy: call.caller.person,
            // Made in the app, the person wrote it.
            confirmed: isHuman(call.caller),
            clientRequestId: input.clientRequestId,
          },
        ),
      );
      const webhook = secret === undefined ? undefined : webhookUrl(await call.service.hubUrl(call.team), automation.automationId, secret);
      const next =
        webhook !== undefined
          ? URL_ONCE
          : automation.webhook
            ? "Already made by this request; automation_rotate shows a new webhook URL."
            : automation.watch !== undefined
              ? "It looks on its schedule and says one line in the chat only when something is off; automation_run looks now."
              : automation.mail !== undefined
                ? MAIL_NEXT
              : "Its runs open orders for the bot's lead; automation_run runs it now.";
      return { automation, ...(webhook === undefined ? {} : { webhookUrl: webhook }), next };
    }),

    async automation_update(call, input) {
      const c = ctx(call);
      const a = await granted(c, call.caller, input.automationId, "operate");
      const schedule: Edit["schedule"] = input.removeSchedule === true ? null : input.schedule;
      // Edited in the app, the person stands behind what they saw; another key's change to what it runs or when unsets it.
      const confirmed = isHuman(call.caller) ? true : input.prompt !== undefined || schedule !== undefined || input.mail !== undefined ? false : undefined;
      const [automation, secret] = await update(
        c,
        a.automationId,
        {
          ...(input.name === undefined ? {} : { name: input.name }),
          ...(input.prompt === undefined ? {} : { prompt: input.prompt }),
          ...(schedule === undefined ? {} : { schedule }),
          ...(input.webhook === undefined ? {} : { webhook: input.webhook }),
          ...(input.watch === undefined ? {} : { watch: input.watch }),
          ...(input.mail === undefined ? {} : { mail: await mailAsked(call.tx, call.service, call.team, a.projectRef, input.mail) }),
          ...(confirmed === undefined ? {} : { confirmed }),
        },
        by(call.caller),
      );
      const webhook = await url(call, automation, secret);
      return { ...(webhook === undefined ? {} : { next: URL_ONCE }), automation, ...(webhook === undefined ? {} : { webhookUrl: webhook }) };
    },

    async automation_pause(call, input) {
      const c = ctx(call);
      const a = await granted(c, call.caller, input.automationId, "operate");
      if (a.mail !== undefined && !input.paused) await mailThere(call.tx, call.service, call.team);
      const automation = await pause(c, a.automationId, input.paused, by(call.caller));
      const next = automation.mail !== undefined ? mailPauseNext(input.paused) : input.paused ? "Paused: its schedule and webhook start nothing; Run now still runs it." : "Resumed: its schedule goes on from now.";
      return { automation, next };
    },

    async automation_rotate(call, input) {
      const c = ctx(call);
      const a = await granted(c, call.caller, input.automationId, "operate");
      const [automation, secret] = await rotate(c, a.automationId, by(call.caller));
      return { webhookUrl: (await url(call, automation, secret)) as string, automation, next: `${URL_ONCE} The old URL no longer works.` };
    },

    async automation_delete(call, input) {
      const c = ctx(call);
      const a = await granted(c, call.caller, input.automationId, "operate");
      await remove(c, a.automationId, by(call.caller));
      return { ok: true, next: "Deleted with its run history; orders its runs opened stay." };
    },

    async automation_run(call, input) {
      const c = ctx(call);
      const a = await granted(c, call.caller, input.automationId, "operate");
      const [, run] = await open(c, a.automationId, { kind: "manual", by: by(call.caller) });
      const next =
        run.workstreamId !== undefined
          ? `It opened ${run.workstreamId} for the lead; watch it with order_get.`
          : a.watch !== undefined && run.state === "running"
            ? "Looking now: it says one line in the chat only if something is off."
            : a.mail !== undefined && run.state === "running"
              ? "Looking for new mail now; what needs the person comes as an order for the lead."
            : run.why !== undefined
              ? `Not run: ${run.why}.`
              : "";
      return { run, next };
    },

    async automation_runs(call, input) {
      const c = ctx(call);
      const a = await granted(c, call.caller, input.automationId, "read");
      return { runs: await runs(c, a.automationId, Math.min(input.limit, RUNS_KEPT)) };
    },

    async push_device_register(call, input) {
      const me = person(call.caller);
      const raw = input.publicKey.trim();
      const publicKey = isBase64(raw) ? new Uint8Array(Buffer.from(raw, "base64")) : undefined;
      if (!publicKey || publicKey.length !== 32) throw new ToolError("invalid", "publicKey isn't an X25519 public key.", "Send the device's 32-byte public key in standard base64.");
      const token = input.token.trim();
      if (token === "" || /\s/u.test(token)) throw new ToolError("invalid", "token isn't a push token.", "Send the APNs device token or the FCM registration token as the OS gave it.");
      const out = await register(call.tx, seams, { person: me, keyId: call.caller.keyId, platform: input.platform, token, publicKey, name: input.name, notify: input.notify, chats: input.chats }, call.clock.now());
      if (!out) throw new ToolError("invalid", `You have ${PUSH_DEVICES_MAX} phones registered already.`, "Remove one with push_device_remove, then register this one.");
      return {
        device: out.device,
        ...(out.relay ? {} : { next: "Phone notifications are off in this workspace: an owner or admin turns them on with push_relay_set." }),
        relay: out.relay,
      };
    },

    async push_devices_list(call) {
      const me = person(call.caller);
      return { devices: await devices(call.tx, me), relay: (await relay(call.tx, seams.defaultRelay)) !== undefined };
    },

    async push_badge({ tx, clock, caller }, { chats }) {
      const who = person(caller);
      if (!chats) return { badge: await seams.badge(tx, clock, who) };
      const count = (await badge(tx, who))({ chats, grants: caller.grants });
      const json = JSON.stringify(chats);
      // The OS may suspend the app before it applies the reply. If it differs from
      // the last push, we no longer know which number the phone displays.
      const changed = await tx`update push_devices set chats = ${json},
          badge = case when badge = ${count} then badge end
        where person_id = ${who} and key_id = ${caller.keyId} returning 1`;
      if (changed.length) await queueBadges(tx, { [who]: true });
      return { badge: count };
    },

    async push_device_remove(call, input) {
      const device = await removeDevice(call.tx, person(call.caller), input.deviceId);
      if (!device) throw new ToolError("not_found", `You have no phone ${input.deviceId}.`, "Call push_devices_list to see your phones.");
      return { device };
    },

    push_relay_set: outside((call, input) => relaySet(call, seams, input)),
  };
}
