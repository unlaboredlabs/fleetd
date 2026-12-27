import type { Tx } from "../area.ts";

type Outcome = "accepted" | "accepted_batch" | "stopped" | "stopped_batch" | "uncertain" | "unsent";

export async function finishDraft(tx: Tx, id: string, outcome: Outcome) {
  if (outcome === "stopped" && (await tx`update workstreams set draft_owner = case when draft_owner like 'stop:%' then draft_owner
      else 'stop:' || coalesce(draft_owner, '') end where 'W' || n = ${id} and not draft_retired and draft_event is not null
      and exists (select 1 from queued_writes where draft_id = ${id} and machine_id like 'launch:%') returning 1`).length) return;
  const [draft] = await tx`update workstreams set draft_retired = true, draft_owner = null where 'W' || n = ${id}
    and not draft_retired and draft_event is not null
    returning machine_id, project_id, draft_event`;
  if (!draft) return;
  const label = outcome === "accepted" ? `The lead accepted order ${id}.` : outcome === "stopped" ? `Order ${id} stopped.`
    : outcome === "accepted_batch" ? `The lead accepted order ${id}. The other news in that message was skipped.`
    : outcome === "stopped_batch" ? `Order ${id} stopped. The other news in that message was skipped.`
    : outcome === "uncertain" ? "Delivery unconfirmed" : `Order ${id} wasn't delivered.`;
  const text = outcome === "uncertain" ? `Order ${id} may have reached its lead. Delivery wasn't confirmed.` : label;
  const tone = outcome === "uncertain" || outcome === "unsent" ? "warning" : "quiet";
  const [status] = await tx`update chat_activity set label = ${label}, tone = ${tone}, data = jsonb_set(data, '{text}', to_jsonb(${text}::text))
    where machine_id = ${draft.machine_id} and project_id = ${draft.project_id} and source = ${`draft:${id}`} and kind = 'lead' returning 1`;
  if (status) await tx`update events set data = data || jsonb_build_object('summary', ${label}::text, 'data',
      ((data -> 'data') - 'detail') || ${{ label, tone, ...(text !== label ? { detail: text } : {}) }}::jsonb)
    where seq = ${draft.draft_event} and type = 'chat.activity' and machine_id = ${draft.machine_id} and project_id = ${draft.project_id}`;
}
