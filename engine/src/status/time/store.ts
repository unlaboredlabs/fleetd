// The time tables (the hub's hub/time/store.ts): span writes, idempotent on `(src, src_key)`, labels, per-day
// roll-ups, cursors, retention and reads, each inside the caller's team transaction, so a batch's spans, labels,
// roll-ups and cursor commit together.
//
// What the hub leans on that an instance doesn't have:
// - One writer. Here each writer of a team's time rows (a machine's batch, the projector, the upkeep, a hub span)
//   first takes the team's writer lock (`lockWriter`), so they take turns: without it two machines' batches could take
//   the counters, labels and hours rows in different orders and block each other. A span's row is still taken with
//   INSERT … ON CONFLICT and a closing write with UPDATE … WHERE end_ms IS NULL, so a resend counts nothing.
// - SQLite's `dbstat` for the bytes stored. Here the team's share of the table's size, by its share of the rows.
// - A disk of its own as the only bound on its spans. Here a team keeps TEAM_SPANS_MAX (`span_rows`, see `stored`).
//
// A span's shape, its label rules (program, family, normalize) and how long spans are kept are the hub's
// (fleetd/hub/time/spans), imported.
import type { Category, HubEvent, SpanExtra, SpanKind } from "fleetd/contracts";
import { categoryCode, categoryOf, categoryOfCode, kindCode, kindOf, statusCode, statusOf } from "fleetd/hub/time/kinds";
import { isDetail, type Row } from "fleetd/hub/time/model";
import {
  DAY,
  DEFAULT_RETENTION_DAYS,
  family,
  type Filter as SpanFilter,
  headUtf16,
  HOUR,
  type Ids,
  type Meta,
  type NewSpan,
  normalize,
  PRUNE_BATCH,
  ROLLUP_DAYS,
  type Share,
  type Wrote,
} from "fleetd/hub/time/spans";
import { perInstance, type Service, together, type Tx } from "../../area.ts";

export { DAY, headUtf16, type Ids, type Meta, type NewSpan, ROLLUP_DAYS, type Share };

/**
 * The most spans a team keeps, a bound on what one team stores. At it a node batch is still acked, its spans counted
 * into one `gap` span instead (ingest.ts), so a node's outbox still drains.
 */
export const TEAM_SPANS_MAX = 4_000_000;

/** A bigint column as Bun hands it (a string), as a number; null stays undefined. */
export const num = (v: string | number | null | undefined): number | undefined => (v === null || v === undefined ? undefined : Number(v));

async function setting(tx: Tx, key: string): Promise<number | undefined> {
  const [row] = await tx<{ value: string }[]>`select value from time_settings where key = ${key}`;
  return num(row?.value);
}

async function putSetting(tx: Tx, key: string, value: number): Promise<void> {
  await tx`insert into time_settings (key, value) values (${key}, ${value}) on conflict (team_id, key) do update set value = excluded.value`;
}

/** How many days spans are kept. */
export async function retentionDays(tx: Tx): Promise<number> {
  return (await setting(tx, "retention_days")) ?? DEFAULT_RETENTION_DAYS;
}

/** The spans the team keeps, as counted on every write and again after a move's import: what TEAM_SPANS_MAX holds. */
export async function spanCount(tx: Tx): Promise<number> {
  return (await setting(tx, "span_rows")) ?? 0;
}

/** Adds `n` to the team's span count. */
export async function countSpans(tx: Tx, n: number): Promise<void> {
  await tx`insert into time_settings (key, value) values ('span_rows', ${n}) on conflict (team_id, key) do update set value = greatest(time_settings.value + excluded.value, 0)`;
}

export async function cursor(tx: Tx, source: string): Promise<number | undefined> {
  const [row] = await tx<{ value: string }[]>`select value from time_cursors where source = ${source}`;
  return num(row?.value);
}

/**
 * The team's writer lock, until the transaction ends: every writer of the time tables takes it before any of their
 * rows, so a team's writes run one after another and never wait on each other in a circle.
 */
export async function lockWriter(tx: Tx): Promise<void> {
  await lockCursor(tx, "writer");
}

/**
 * The cursor's row, locked until the transaction ends (made at 0 when missing): whoever moves a cursor holds it, so
 * two instances on one source take turns and each starts where the other stopped. A row deleted while this waited on
 * it (a workspace's import empties the table, holding the writer lock) is made again and taken: the waiter never goes
 * on without it.
 */
export async function lockCursor(tx: Tx, source: string): Promise<number> {
  for (let tries = 0; tries < 3; tries++) {
    await tx`insert into time_cursors (source, value) values (${source}, 0) on conflict do nothing`;
    const [row] = await tx<{ value: string }[]>`select value from time_cursors where source = ${source} for update`;
    if (row) return num(row.value) ?? 0;
  }
  throw new Error(`time: the cursor ${source} was deleted under each of 3 tries to lock it`);
}

/**
 * The page's writer and cursor together: the cursor's value with both rows locked, or undefined while another transaction
 * holds either (they are made at 0 when missing). A projector told of new events goes on its way rather than hold a
 * database connection while another walks.
 */
export async function tryLockPage(tx: Tx, writer: string, source: string): Promise<number | undefined> {
  for (let tries = 0; tries < 3; tries++) {
    const rows = await tx<{ source: string; value: string }[]>`
      select source, value from time_cursors where source in (${writer}, ${source})
      order by source = ${writer} desc for update skip locked`;
    if (rows.length === 2) return num(rows[1]?.value) ?? 0;
    const present = await tx`select source from time_cursors where source in (${writer}, ${source})`;
    if (present.length > rows.length) return undefined;
    await tx`insert into time_cursors (source, value) values (${writer}, 0), (${source}, 0) on conflict do nothing`;
  }
  throw new Error(`time: the cursor ${source} was deleted under each of 3 tries to lock it`);
}

/** Tries of a walk that found the writer held, and the wait between them. */
const BUSY_TRIES = 5;
const BUSY_WAIT_MS = 1_000;

/**
 * A projector's walk of a team's log, told of new events: `page` (one transaction each) until it says the log is
 * done. A page that found the writer or the cursor held ("busy") is tried again a second later with no connection
 * held, BUSY_TRIES times: the holder was told of the same events and walks again for them, and the hourly upkeep
 * catches up whatever is left.
 */
async function walkLog(page: () => Promise<boolean | "busy">): Promise<void> {
  for (let busy = 0; ; ) {
    const more = await page();
    if (more === true) continue;
    if (more === false || ++busy > BUSY_TRIES) return;
    await Bun.sleep(BUSY_WAIT_MS);
  }
}

/** Tries of a log walk that threw, a second apart; after them the team's next event, or its upkeep, catches up. */
const TRIES = 2;

/** Projects the team's log up to its end by `page`; returns when it is there. A call while one runs makes that one go again. */
export function projector(name: string, page: (tx: Tx) => Promise<boolean | "busy">): (service: Service, team: string) => Promise<void> {
  /** Per team: a walk under way on this instance, and whether events came in since it read its page. */
  const walking = perInstance(() => new Map<string, { again: boolean }>());
  return async (service, team) => {
    const running = walking(service);
    const held = running.get(team);
    if (held) {
      held.again = true;
      return;
    }
    const state = { again: true };
    running.set(team, state);
    try {
      for (let tries = 1; state.again; tries++) {
        state.again = false;
        try {
          await walkLog(() => service.db.transaction(team, page));
        } catch (error) {
          console.error(`${name}: events not projected: ${error instanceof Error ? error.message : String(error)}`);
          if (tries >= TRIES) return;
          state.again = true;
          await Bun.sleep(1_000);
        }
      }
    } finally {
      running.delete(team);
    }
  };
}

export function eventPage(tx: Tx, at: number, types: ReadonlySet<string>, limit: number) {
  const skipUntil = at + 1_000;
  return tx<{ seq: string; data: Omit<HubEvent, "seq"> }[]>`
    select seq, data from events where seq > ${at}::bigint
      and (seq >= least((select max(seq) from events), ${skipUntil}::bigint) or data ->> 'type' = any(${tx.array([...types], "text")}))
    order by seq limit ${limit}`;
}

export async function setCursor(tx: Tx, source: string, value: number): Promise<void> {
  await tx`insert into time_cursors (source, value) values (${source}, ${value})
    on conflict (team_id, source) do update set value = greatest(time_cursors.value, excluded.value)`;
}

/** A label's key: the first 16 bytes of the SHA-256 of its family, a NUL and its text. */
const labelHash = (fam: string, text: string) => new Bun.CryptoHasher("sha256").update(fam).update(new Uint8Array([0])).update(text).digest().subarray(0, 16);

async function labelId(tx: Tx, fam: string, text: string): Promise<number> {
  const hash = labelHash(fam, text);
  // Two writers of one new label: the second's insert does nothing and its select finds the first's.
  const [made] = await tx<{ id: string }[]>`insert into time_labels (hash, family, text) values (${hash}, ${fam}, ${text}) on conflict do nothing returning id`;
  if (made) return Number(made.id);
  const [found] = await tx<{ id: string }[]>`select id from time_labels where hash = ${hash}`;
  return Number(found?.id);
}

/** A span was written into its hour: what the hourly summaries build again. */
async function touch(tx: Tx, startMs: number): Promise<void> {
  await tx`insert into time_hours (hour, version) values (${Math.floor(startMs / HOUR)}, 1) on conflict (team_id, hour) do update set version = time_hours.version + 1`;
}

/** Writes one span; counts it in the roll-ups when it is new and closed, or when this write closes it. */
export async function write(tx: Tx, span: NewSpan, shares: Share[] = []): Promise<Wrote> {
  let label: number | null = null;
  if (span.label !== undefined) {
    const text = normalize(span.label);
    label = await labelId(tx, family(span.kind, span.extra?.tool, text), text);
  }
  const excl =
    span.endMs === undefined
      ? null
      : isDetail(span.kind)
        ? 0
        : Math.min(Math.max(span.exclMs ?? span.endMs - span.startMs, 0), Math.max(span.endMs - span.startMs, 0));
  const extra = span.extra === undefined ? null : JSON.stringify(span.extra);
  let parent: number | null = null;
  if (span.parentKey !== undefined) {
    const [p] = await tx<{ id: string }[]>`select id from time_spans where src = ${span.src} and src_key = ${span.parentKey}`;
    parent = num(p?.id) ?? null;
  }
  const i = span.ids;
  const [made] = await tx<{ id: string }[]>`
    insert into time_spans (src, src_key, kind, cat, start_ms, end_ms, excl_ms, machine_id, project_id, workstream_id, task_id, thread_id,
      run_id, role, lane, parent_id, label_id, exit_code, out_bytes, status, extra, profile)
    values (${span.src}, ${span.srcKey}, ${kindCode(span.kind)}, ${categoryCode(categoryOf(span.kind))}, ${span.startMs}, ${span.endMs ?? null}, ${excl},
      ${i.machineId ?? null}, ${i.projectId ?? null}, ${i.workstreamId ?? null}, ${i.taskId ?? null}, ${i.threadId ?? null}, ${i.runId ?? null},
      ${i.role ?? null}, ${span.lane}, ${parent}, ${label}, ${span.exitCode ?? null}, ${span.outBytes ?? null}, ${statusCode(span.status)}, ${extra}, ${i.profile ?? null})
    on conflict (team_id, src, src_key) do nothing
    returning id`;
  let id: number;
  if (made) {
    id = Number(made.id);
    await touch(tx, span.startMs);
    await countSpans(tx, 1);
    if (span.endMs === undefined) return { kind: "opened", id };
  } else {
    if (span.endMs === undefined) return { kind: "unchanged" };
    // Closes it only while it is open: a resend of the close, or another instance's, finds it closed.
    const [closed] = await tx<{ id: string; start_ms: string }[]>`
      update time_spans set end_ms = ${span.endMs}, excl_ms = ${excl}, status = ${statusCode(span.status)},
        extra = coalesce(${extra}, extra), label_id = coalesce(${label}::bigint, label_id), exit_code = coalesce(${span.exitCode ?? null}::bigint, exit_code),
        workstream_id = coalesce(workstream_id, ${i.workstreamId ?? null}), task_id = coalesce(task_id, ${i.taskId ?? null}),
        profile = coalesce(profile, ${i.profile ?? null})
      where src = ${span.src} and src_key = ${span.srcKey} and end_ms is null
      returning id, start_ms`;
    if (!closed) return { kind: "unchanged" };
    id = Number(closed.id);
    await touch(tx, Number(closed.start_ms));
  }
  await rollUp(tx, id, span, excl ?? 0, shares);
  return { kind: "counted", id };
}

/** A span's row as stored: whom its roll-ups count it for. */
type Owners = { machine_id: string | null; project_id: string | null; workstream_id: string | null; task_id: string | null; role: string | null };

/** The roll-ups a span counts in, as (scope, scope id, the share it splits by): its row's owners, then its shares. */
function targetsOf(owners: Owners | undefined, shares: Share[], projectHome?: string): [string, string, number][] {
  const targets: [string, string, number][] = [["fleet", "", 1]];
  if (owners?.machine_id) {
    const m = owners.machine_id;
    targets.push(["machine", m, 1]);
    if (owners.project_id) {
      // The machine owns the execution. The bot can live on another machine.
      const bot = `${projectHome ?? m}/${owners.project_id}`;
      targets.push(["project", bot, 1]);
      if (owners.role === "lead") targets.push(["lead", bot, 1]);
    }
  }
  if (owners?.workstream_id) targets.push(["order", owners.workstream_id, 1]);
  if (owners?.task_id) targets.push(["task", owners.task_id, 1]);
  for (const s of shares) targets.push([s.scope, s.id, Math.max(s.of, 1)]);
  return targets;
}

async function rollUp(tx: Tx, id: number, span: NewSpan, ms: number, shares: Share[]): Promise<void> {
  const [owners] = await tx<Owners[]>`select machine_id, project_id, workstream_id, task_id, role from time_spans where id = ${id}`;
  const day = Math.floor(span.startMs / DAY);
  const targets = targetsOf(owners, shares);
  const cat = categoryCode(categoryOf(span.kind));
  const kind = kindCode(span.kind);
  for (const [scope, scopeId, of] of targets) {
    // Integer division, so roll-ups stay whole milliseconds.
    await tx`insert into time_rollups (day, scope, scope_id, cat, kind, ms, n) values (${day}, ${scope}, ${scopeId}, ${cat}, ${kind}, ${Math.trunc(ms / of)}, 1)
      on conflict (team_id, day, scope, scope_id, cat, kind) do update set ms = time_rollups.ms + excluded.ms, n = time_rollups.n + 1`;
  }
}

/** Resolves parents written later in the same batch, in one statement: a child named twice takes its first parent. */
export async function linkParents(tx: Tx, src: string, pairs: [child: string, parent: string][]): Promise<void> {
  const first = new Map<string, string>();
  for (const [child, parent] of pairs) if (!first.has(child)) first.set(child, parent);
  if (first.size === 0) return;
  const rows = JSON.stringify([...first].map(([c, p]) => ({ c, p })));
  // Seek both full keys. With a new source and stale statistics the planner otherwise
  // scans every span of that source for each parent, holding the team's writer lock.
  await tx`update time_spans s set parent_id = p.id
    from jsonb_to_recordset(${rows}::text::jsonb) as v(c text, p text)
    cross join lateral (select id from time_spans where src = ${src} and src_key = v.p limit 1) p
    cross join lateral (select id from time_spans where src = ${src} and src_key = v.c limit 1) c
    where s.id = c.id and s.parent_id is null`;
}

/** A closed span to write in a batch (`writeClosed`), and the shares its roll-ups split by. */
export type Closed = { span: NewSpan & { endMs: number }; shares: Share[]; projectHome?: string };

/** What `writeClosed` reads back of a row it wrote. */
type Written = Owners & { id: string; src: string; src_key: string; start_ms: string };

/**
 * `write` for a batch of closed spans, in the same few statements whatever its size: the labels in one, the new rows
 * in one, the rows a resend closes in one (only when the batch held spans already stored), then the hours, the count
 * and the roll-ups together. Each table is written once, so a batch holds the team's writer lock and its connection
 * for a few round trips, not ten a span. What it counts is what `write` would count span by span: a span the batch
 * holds twice is written once, as `write` would find the second unchanged, and the roll-ups are summed per row first,
 * as a statement updates a row only once.
 */
export async function writeClosed(tx: Tx, batch: Closed[]): Promise<void> {
  const byKey = new Map<string, Closed>();
  for (const c of batch) {
    const key = `${c.span.src}\u0000${c.span.srcKey}`;
    if (!byKey.has(key)) byKey.set(key, c);
  }
  if (byKey.size === 0) return;
  const items = [...byKey.values()];
  // Labels: each distinct one taken once, made where missing.
  const labelOf = new Map<Closed, string>();
  const wanted = new Map<string, { f: string; t: string }>();
  for (const c of items) {
    if (c.span.label === undefined) continue;
    const t = normalize(c.span.label);
    const f = family(c.span.kind, c.span.extra?.tool, t);
    const h = Buffer.from(labelHash(f, t)).toString("hex");
    wanted.set(h, { f, t });
    labelOf.set(c, h);
  }
  const labels = await labelIds(tx, wanted);
  const rows = items.map((c, o) => {
    const s = c.span;
    const i = s.ids;
    const label = labelOf.get(c);
    return {
      o,
      src: s.src,
      k: s.srcKey,
      pk: s.parentKey ?? null,
      kind: kindCode(s.kind),
      cat: categoryCode(categoryOf(s.kind)),
      s: s.startMs,
      e: s.endMs,
      x: isDetail(s.kind) ? 0 : Math.min(Math.max(s.exclMs ?? s.endMs - s.startMs, 0), Math.max(s.endMs - s.startMs, 0)),
      m: i.machineId ?? null,
      p: i.projectId ?? null,
      w: i.workstreamId ?? null,
      t: i.taskId ?? null,
      th: i.threadId ?? null,
      r: i.runId ?? null,
      role: i.role ?? null,
      lane: s.lane,
      l: label === undefined ? null : (labels.get(label) ?? null),
      ec: s.exitCode ?? null,
      ob: s.outBytes ?? null,
      st: statusCode(s.status),
      ex: s.extra === undefined ? null : JSON.stringify(s.extra),
      pr: i.profile ?? null,
    };
  });
  const made = await tx<Written[]>`
    insert into time_spans (src, src_key, kind, cat, start_ms, end_ms, excl_ms, machine_id, project_id, workstream_id, task_id, thread_id,
      run_id, role, lane, parent_id, label_id, exit_code, out_bytes, status, extra, profile)
    select v.src, v.k, v.kind, v.cat, v.s, v.e, v.x, v.m, v.p, v.w, v.t, v.th, v.r, v.role, v.lane,
      (select q.id from time_spans q where q.src = v.src and q.src_key = v.pk), v.l, v.ec, v.ob, v.st, v.ex, v.pr
    from jsonb_to_recordset(${JSON.stringify(rows)}::text::jsonb) as v(o int, src text, k text, pk text, kind bigint, cat bigint, s bigint, e bigint, x bigint, m text, p text, w text, t text, th text,
      r text, role text, lane text, l bigint, ec bigint, ob bigint, st bigint, ex text, pr text) order by v.o
    on conflict (team_id, src, src_key) do nothing
    returning id, src, src_key, start_ms, machine_id, project_id, workstream_id, task_id, role`;
  const key = (r: { src: string; src_key: string }) => `${r.src}\u0000${r.src_key}`;
  const isNew = new Set(made.map(key));
  const stored = rows.filter((r) => !isNew.has(`${r.src}\u0000${r.k}`));
  // Spans already stored: closed only while open, so a resend of the close, or another instance's, finds them closed.
  const closed =
    stored.length === 0
      ? []
      : await tx<Written[]>`
    update time_spans s set end_ms = v.e, excl_ms = v.x, status = v.st, extra = coalesce(v.ex, s.extra), label_id = coalesce(v.l, s.label_id),
      exit_code = coalesce(v.ec, s.exit_code), workstream_id = coalesce(s.workstream_id, v.w), task_id = coalesce(s.task_id, v.t),
      profile = coalesce(s.profile, v.pr)
    from jsonb_to_recordset(${JSON.stringify(stored)}::text::jsonb) as v(o int, src text, k text, pk text, kind bigint, cat bigint, s bigint, e bigint, x bigint, m text, p text, w text, t text, th text,
      r text, role text, lane text, l bigint, ec bigint, ob bigint, st bigint, ex text, pr text)
    where s.src = v.src and s.src_key = v.k and s.end_ms is null
    returning s.id, s.src, s.src_key, s.start_ms, s.machine_id, s.project_id, s.workstream_id, s.task_id, s.role`;
  const counted = [...made, ...closed];
  if (counted.length === 0) return;
  const hours = new Map<number, number>();
  const rolled = new Map<string, { day: number; scope: string; id: string; cat: number; kind: number; ms: number; n: number }>();
  const excl = new Map(rows.map((r) => [`${r.src}\u0000${r.k}`, r.x]));
  for (const row of counted) {
    const c = byKey.get(key(row)) as Closed;
    const hour = Math.floor(Number(row.start_ms) / HOUR);
    hours.set(hour, (hours.get(hour) ?? 0) + 1);
    const day = Math.floor(c.span.startMs / DAY);
    const cat = categoryCode(categoryOf(c.span.kind));
    const kind = kindCode(c.span.kind);
    const ms = excl.get(key(row)) ?? 0;
    for (const [scope, id, of] of targetsOf(row, c.shares, c.projectHome)) {
      const k = JSON.stringify([day, scope, id, cat, kind]);
      const was = rolled.get(k) ?? { day, scope, id, cat, kind, ms: 0, n: 0 };
      // Integer division a span at a time, so roll-ups stay whole milliseconds.
      was.ms += Math.trunc(ms / of);
      was.n += 1;
      rolled.set(k, was);
    }
  }
  await together(
    tx`insert into time_hours (hour, version)
      select v.h, v.n from jsonb_to_recordset(${JSON.stringify([...hours].map(([h, n]) => ({ h, n })))}::text::jsonb) as v(h bigint, n bigint) order by v.h
      on conflict (team_id, hour) do update set version = time_hours.version + excluded.version`,
    made.length === 0 ? Promise.resolve() : countSpans(tx, made.length),
    tx`insert into time_rollups (day, scope, scope_id, cat, kind, ms, n)
      select v.day, v.scope, v.id, v.cat, v.kind, v.ms, v.n
      from jsonb_to_recordset(${JSON.stringify([...rolled.values()])}::text::jsonb) as v(day bigint, scope text, id text, cat bigint, kind bigint, ms bigint, n bigint)
      order by v.day, v.scope, v.id, v.cat, v.kind
      on conflict (team_id, day, scope, scope_id, cat, kind) do update set ms = time_rollups.ms + excluded.ms, n = time_rollups.n + excluded.n`,
  );
}

/**
 * The ids of these labels (by their hash, in hex), made where missing, in one statement. Its read of the labels
 * already there sees what was committed when it began: every writer of a team's labels holds the team's writer lock,
 * so none is made under it; one that still is (a writer that took no lock) is read again.
 */
async function labelIds(tx: Tx, wanted: Map<string, { f: string; t: string }>): Promise<Map<string, number>> {
  if (wanted.size === 0) return new Map();
  const rows = JSON.stringify([...wanted].map(([h, l]) => ({ h, f: l.f, t: l.t })));
  const got = await tx<{ h: string; id: string }[]>`
    with v as (select decode(x.h, 'hex') as hash, x.f, x.t, x.h from jsonb_to_recordset(${rows}::text::jsonb) as x(h text, f text, t text)),
      made as (insert into time_labels (hash, family, text) select hash, f, t from v on conflict do nothing returning hash, id)
    select encode(hash, 'hex') as h, id from made
    union all select v.h, l.id from time_labels l join v on l.hash = v.hash`;
  const ids = new Map(got.map((r) => [r.h, Number(r.id)]));
  for (const [h, l] of wanted) if (!ids.has(h)) ids.set(h, await labelId(tx, l.f, l.t));
  return ids;
}

export type StoredSpan = Owners & {
  id: string;
  kind: string;
  cat: string;
  start_ms: string;
  excl_ms: string;
  machine_id: string;
  project_id: string;
  home: string | null;
  orders: string[];
};
export type SpanChange = { span: StoredSpan; kind: number; role: string | null; project: string; home: string; order?: string };

/** Under the writer lock, relabel recovered spans and move only their own
 * shares. Daily totals can outlive the detail, so never rebuild from scratch. */
export async function relabelSpans(tx: Tx, changes: SpanChange[]) {
  const hours = new Set<number>();
  const moves = [];
  const orders = [];
  for (const { span, kind, project, home, order } of changes) {
    // A worker whose task never acquired its thread had no order roll-up.
    if (order && !span.workstream_id) {
      orders.push({ day: Math.floor(Number(span.start_ms) / DAY), scope: "order", dest: order, cat: Number(span.cat), next: kind, ms: Number(span.excl_ms) });
    }
    hours.add(Math.floor(Number(span.start_ms) / HOUR));
    const shares = span.orders.map((id) => ({ scope: "order", id, of: span.orders.length }));
    for (const [scope, id, of] of targetsOf(span, shares, span.home ?? undefined)) {
      const dest = scope === "project" ? `${home}/${project}` : id;
      if (id === dest && kind === Number(span.kind)) continue;
      moves.push({ day: Math.floor(Number(span.start_ms) / DAY), scope, id, cat: Number(span.cat), kind: Number(span.kind),
        dest, next: kind, ms: Math.trunc(Number(span.excl_ms) / of) });
    }
  }
  if (moves.length || orders.length) {
    // Debit before credit: one project's destination can itself contain an
    // elapsed leaf moving to another kind. Skip absent or inconsistent totals.
    const taken = await tx<{ parts: unknown[] }[]>`
      with debit as (
        select day, scope, id, cat, kind, sum(ms) as ms, count(*) as n, jsonb_agg(v) as parts
        from jsonb_to_recordset(${JSON.stringify(moves)}::text::jsonb)
          as v(day bigint, scope text, id text, cat bigint, kind bigint, dest text, next bigint, ms bigint)
        group by 1,2,3,4,5
      )
      update time_rollups t set ms = t.ms - d.ms, n = t.n - d.n from debit d
      where (t.day,t.scope,t.scope_id,t.cat,t.kind) = (d.day,d.scope,d.id,d.cat,d.kind)
        and t.ms >= d.ms and t.n >= d.n and (t.n > d.n or t.ms = d.ms)
      returning d.parts`;
    const rows = JSON.stringify(taken.flatMap((r) => r.parts));
    await tx`delete from time_rollups t using jsonb_to_recordset(${rows}::text::jsonb)
      as v(day bigint, scope text, id text, cat bigint, kind bigint)
      where (t.day,t.scope,t.scope_id,t.cat,t.kind) = (v.day,v.scope,v.id,v.cat,v.kind) and t.n = 0`;
    const credits = JSON.stringify([...orders, ...taken.flatMap((r) => r.parts)]);
    await tx`insert into time_rollups (day, scope, scope_id, cat, kind, ms, n)
      select day, scope, dest, cat, next, sum(ms), count(*) from jsonb_to_recordset(${credits}::text::jsonb)
        as v(day bigint, scope text, dest text, cat bigint, next bigint, ms bigint)
      group by 1,2,3,4,5
      on conflict (team_id,day,scope,scope_id,cat,kind) do update set ms = time_rollups.ms + excluded.ms, n = time_rollups.n + excluded.n`;
  }
  const spans = changes.map(({ span, kind, role, project, order }) => ({ id: span.id, kind, role, project, workstream: order }));
  await tx`update time_spans s set kind = v.kind, role = v.role, project_id = v.project, workstream_id = coalesce(s.workstream_id, v.workstream)
    from jsonb_to_recordset(${JSON.stringify(spans)}::text::jsonb) as v(id bigint, kind bigint, role text, project text, workstream text)
    where s.id = v.id`;
  await resetHours(tx, [...hours]);
}

/**
 * Spans already digested changed in place (a task named its early spans): the hours are marked for building again.
 */
export async function resetHours(tx: Tx, hours: number[]): Promise<void> {
  if (!hours.length) return;
  await tx`insert into time_hours (hour, version, reset)
    select distinct h, 1, 1 from unnest(${tx.array(hours, "bigint")}) h order by h
    on conflict (team_id, hour) do update set built_version = null, reset = time_hours.reset + 1, version = time_hours.version + 1`;
  await tx`delete from time_digests where hour = any(${tx.array(hours, "bigint")})`;
}

export async function changedHours(tx: Tx, starts: number[]): Promise<void> {
  const hours = [...new Set(starts.map((start) => Math.floor(start / HOUR)))];
  await tx`update time_hours set version = version + 1 where hour = any(${tx.array(hours, "bigint")})`;
}

/** Deletes spans past retention and roll-ups past ROLLUP_DAYS, one batch per call; true while more remain. */
export async function prune(tx: Tx, nowMs: number): Promise<boolean> {
  const cutoff = nowMs - (await retentionDays(tx)) * DAY;
  const cutHour = Math.floor(cutoff / HOUR);
  await tx`delete from time_digests where hour < ${cutHour}`;
  await tx`delete from time_hours where hour < ${cutHour}`;
  await tx`delete from time_days where day < ${Math.floor(cutHour / 24)}`;
  const gone = await tx`delete from time_spans where id in (select id from time_spans where start_ms < ${cutoff} order by start_ms limit ${PRUNE_BATCH}) returning 1`;
  if (gone.length > 0) {
    await countSpans(tx, -gone.length);
    await tx`update time_hours set version = version + 1 where hour = ${cutHour}`;
  }
  await tx`delete from time_rollups where day < ${Math.floor((nowMs - ROLLUP_DAYS * DAY) / DAY)}`;
  await tx`delete from time_paths where computed_ms < ${nowMs - ROLLUP_DAYS * DAY}`;
  await tx`delete from time_wakes where at_ms < ${cutoff}`;
  await tx`delete from time_lead_runs where at_ms < ${cutoff}`;
  // An order's bounds give its wall time, read with its roll-ups, so they last as long.
  await tx`delete from time_orders where coalesce(end_ms, start_ms) < ${nowMs - ROLLUP_DAYS * DAY}`;
  return gone.length === PRUNE_BATCH;
}

/** Labels `sweepLabels` looks at a run, by id from where the last stopped. */
export const LABELS_SWEPT = 5_000;

/**
 * Deletes the labels no span names among the next LABELS_SWEPT by id, from where the last sweep stopped (cursor
 * `labels`), starting again at the first once it reaches the last. Each label needs a probe of its spans, so a run
 * looks at a bounded number rather than at every label in one upkeep pass. None go while a move's import began within
 * the day: its history, which may follow for that long, brings older spans that name labels its import already brought.
 * `restart` starts at the first label. True while the walk hasn't come to the last one.
 */
export async function sweepLabels(tx: Tx, nowMs: number, restart = false): Promise<boolean> {
  const [moved] = await tx`select 1 from transfer_runs where kind = 'import' and created_ms > ${nowMs - DAY} limit 1`;
  if (moved) return false;
  const after = restart ? 0 : ((await cursor(tx, "labels")) ?? 0);
  // A probe of each label's spans, its first found by index: as a join, Postgres may hash every span of the team.
  const [row] = await tx<{ last: string | null; n: number }[]>`
    with looked as (select id from time_labels where id > ${after} order by id limit ${LABELS_SWEPT}),
    gone as (delete from time_labels where id in (select l.id from looked l where (select 1 from time_spans s where s.label_id = l.id limit 1) is null) returning 1)
    select (select max(id) from looked) as last, (select count(*)::int from looked) as n`;
  // Short of a window, the walk reached the last label: the next starts again at the first.
  const looked = row?.last == null ? 0 : Number(row.last);
  await tx`insert into time_cursors (source, value) values ('labels', ${looked}) on conflict (team_id, source) do update set value = excluded.value`;
  return row?.n === LABELS_SWEPT;
}

/**
 * Counts the team's spans again when a move's import brought some since the last count, and takes its share of the
 * time tables' bytes: their size on disk times its share of the spans. Both kept for the reads and TEAM_SPANS_MAX.
 * Every other write of spans counts what it adds or deletes (`countSpans`), in its transaction, avoiding an hourly
 * full scan of every span just to recompute the cached count.
 */
export async function recount(tx: Tx, nowMs: number): Promise<{ spans: number; bytes: number }> {
  const since = await setting(tx, "recounted_ms");
  const [imported] =
    since === undefined ? [true] : await tx`select 1 from transfer_runs where kind = 'import' and greatest(created_ms, coalesce(ended_ms, 0)) >= ${since} limit 1`;
  let spans = await spanCount(tx);
  if (imported) {
    const [row] = await tx<{ n: string }[]>`select count(*) as n from time_spans`;
    spans = Number(row?.n ?? 0);
    await putSetting(tx, "span_rows", spans);
    await putSetting(tx, "recounted_ms", nowMs);
  }
  // The catalogue is no team's: its sizes and row estimates are the table's, every team's.
  const [size] = await tx<{ bytes: string | null; rows: number | null }[]>`
    select sum(pg_total_relation_size(c.oid)) as bytes, max(case when c.relname = 'time_spans' then c.reltuples end) as rows
    from pg_class c where c.relkind = 'r' and left(c.relname, 5) = 'time_'`;
  const all = Number(size?.bytes ?? 0);
  const rows = Math.max(Number(size?.rows ?? 0), spans, 1);
  const bytes = Math.round((all * spans) / rows);
  await putSetting(tx, "stored_bytes", bytes);
  return { spans, bytes };
}

/** The team's retention days and stored bytes in one query. */
export async function retentionAndBytes(tx: Tx): Promise<{ retentionDays: number; storedBytes: number }> {
  const rows = await tx<{ key: string; value: string }[]>`select key, value from time_settings where key in ('retention_days', 'stored_bytes')`;
  let ret = DEFAULT_RETENTION_DAYS;
  let bytes = 0;
  for (const r of rows) {
    if (r.key === "retention_days") ret = Number(r.value);
    else if (r.key === "stored_bytes") bytes = Number(r.value);
  }
  return { retentionDays: ret, storedBytes: bytes };
}

/** Which spans a read covers: the hub's filter, without the two narrowings nothing here asks for. */
export type Filter = Omit<SpanFilter, "threadId" | "startBefore"> & {
  /** Skip reading and JSON-parsing `extra` (used by `time_insights` which only inspects kinds, labels, threads and tasks). */
  noExtra?: boolean;
};

/** An order's own spans and its share of lead turns (runs whose wake served it); `$3` is the order. */
const ORDER_SPANS = `(select team_id, id, src, src_key, kind, cat, start_ms, end_ms, excl_ms, machine_id, project_id, workstream_id, task_id, thread_id, run_id, role, lane, parent_id, label_id, exit_code, out_bytes, status, extra, profile from time_spans where workstream_id = $3
          union all
          select t.team_id, t.id, t.src, t.src_key, t.kind, t.cat, t.start_ms, t.end_ms, t.excl_ms, t.machine_id, t.project_id, t.workstream_id, t.task_id, t.thread_id, t.run_id, t.role, t.lane, t.parent_id, t.label_id, t.exit_code, t.out_bytes, t.status, t.extra, t.profile from time_lead_runs lr join time_spans t on t.run_id = lr.run_id
            and t.machine_id = lr.machine_id and t.thread_id = lr.thread_id
          where lr.workstream_id = $3 and t.role = 'lead' and t.workstream_id is distinct from $3)`;

type SpanRow = {
  id: string;
  kind: string;
  start_ms: string;
  end_ms: string | null;
  excl_ms: string | null;
  lane: string;
  parent_id: string | null;
  label_id: string | null;
  text: string | null;
  family: string | null;
  exit_code: string | null;
  out_bytes: string | null;
  status: string;
  machine_id: string | null;
  project_id: string | null;
  workstream_id: string | null;
  task_id: string | null;
  thread_id: string | null;
  extra: string | null;
  src_key: string;
  role: string | null;
  run_id: string | null;
  profile: string | null;
};

const opt = <T>(v: T | null): T | undefined => (v === null ? undefined : v);
/** A list as one text parameter, which passes any pooler: `= any(string_to_array($n, ','))`. */
const list = (values: readonly (string | number)[]) => values.join(",");

export const read = async (tx: Tx, f: Filter, limit: number): Promise<Row[]> => (await readMeta(tx, f, limit)).map(([r]) => r);

/** The statement `readMeta` sends, and its parameters: the plan test explains it. */
export function readQuery(f: Filter, limit: number, throughId?: number): [string, (string | number)[]] {
  const args: (string | number)[] = [f.untilMs, f.sinceMs];
  let from = "time_spans";
  let boundedOverlap = false;
  if (f.workstreamId !== undefined) {
    args.push(f.workstreamId);
    from = ORDER_SPANS;
  } else if (
    throughId === undefined &&
    f.startFrom === undefined &&
    !f.newest &&
    f.labelIds === undefined &&
    f.ids === undefined &&
    f.taskIds === undefined &&
    f.thread === undefined &&
    f.kind === undefined
  ) {
    // Disjoint split lets Postgres use `time_spans_by_end` (and `time_spans_open` for non-empty windows)
    // instead of scanning full history through `time_spans_pkey` on `coalesce(s.end_ms, $1) >= $2`.
    const cols = "id, kind, machine_id, project_id, role";
    from =
      f.untilMs >= f.sinceMs
        ? `(select ${cols} from time_spans where start_ms < $1 and end_ms is not null and end_ms >= $2
            union all
            select ${cols} from time_spans where start_ms < $1 and end_ms is null)`
        : `(select ${cols} from time_spans where start_ms < $1 and end_ms is not null and end_ms >= $2)`;
    boundedOverlap = true;
  }
  const columns = `select s.id, s.kind, s.start_ms, s.end_ms, s.excl_ms, s.lane, s.parent_id, s.label_id, l.text, l.family,
       s.exit_code, s.out_bytes, s.status, s.machine_id, s.project_id, s.workstream_id, s.task_id, s.thread_id,
       ${f.noExtra ? "null::text as extra" : "s.extra"}, s.src_key, s.role, s.run_id, s.profile`;
  const labels = "left join time_labels l on l.id = s.label_id";
  let sql = boundedOverlap
    ? `select s.id from ${from} s where true`
    : `${columns} from ${from} s ${labels} where s.start_ms < $1 and coalesce(s.end_ms, $1) >= $2`;
  const add = (clause: string, values: (string | number)[]) => {
    const parts = clause.split("?");
    let out = parts[0] as string;
    for (let i = 1; i < parts.length; i++) {
      args.push(values[i - 1] as string | number);
      out += `$${args.length}${parts[i]}`;
    }
    sql += ` and ${out}`;
  };
  if (f.machineId !== undefined) add("s.machine_id = ?", [f.machineId]);
  if (f.project) add("s.machine_id = ? and s.project_id = ?", f.project);
  if (f.lead) add("s.machine_id = ? and s.project_id = ? and s.role = 'lead'", f.lead);
  if (f.startFrom !== undefined) add("s.start_ms >= ?", [f.startFrom]);
  if (f.labelIds) add("s.label_id = any(string_to_array(?, ',')::bigint[])", [list(f.labelIds)]);
  if (f.ids) add("s.id = any(string_to_array(?, ',')::bigint[])", [list(f.ids)]);
  if (f.kind !== undefined) sql += ` and s.kind = ${kindCode(f.kind)}`;
  if (f.taskIds) add("s.task_id = any(string_to_array(?, ','))", [list(f.taskIds)]);
  if (f.thread) add("s.machine_id = ? and s.thread_id = ?", f.thread);
  if (f.role !== undefined) add("s.role = ?", [f.role]);
  if (f.kinds) add("s.kind = any(string_to_array(?, ',')::bigint[])", [list(f.kinds.map(kindCode))]);
  if (f.check !== undefined) add("case when pg_input_is_valid(s.extra, 'jsonb') then s.extra::jsonb ->> 'check' end = ?", [f.check]);
  if (f.afterId !== undefined) add("s.id > ?", [f.afterId]);
  if (throughId !== undefined) add("s.id <= ?", [throughId]);
  const order = f.newest ? (f.kinds ? "s.start_ms desc, s.id desc" : "s.id desc") : boundedOverlap ? "s.id + 0" : "s.id";
  sql += ` order by ${order} limit ${Math.trunc(limit)}`;
  if (boundedOverlap) sql = `${columns} from (${sql}) page join time_spans s on s.id = page.id ${labels} order by s.id`;
  return [sql, args];
}

/** The labels that read exactly `text`: one per program it was run by. */
export async function labelIdsOf(tx: Tx, text: string): Promise<number[]> {
  return (await tx<{ id: string }[]>`select id from time_labels where text = ${text}`).map((r) => Number(r.id));
}

/**
 * Spans overlapping `[since, until)` that match, by id after `afterId`, at most `limit`. Open spans are cut at `until`.
 * Only what the asker sees: a filter without a bot asks for the work of every bot its reader sees.
 */
export async function readMeta(tx: Tx, f: Filter, limit: number, tryThroughId?: number): Promise<[Row, Meta][]> {
  const until = f.untilMs;
  let rows = await tx.unsafe<SpanRow[]>(...readQuery(f, limit, tryThroughId));
  if (tryThroughId !== undefined && rows.length < limit) rows = await tx.unsafe<SpanRow[]>(...readQuery(f, limit));
  const out = rows.map((r): [Row, Meta] => {
    const kind = kindOf(Number(r.kind)) ?? "runner.other";
    let extra: SpanExtra = {};
    if (r.extra !== null) {
      try {
        extra = JSON.parse(r.extra) as SpanExtra;
      } catch {
        extra = {};
      }
    }
    const start = Number(r.start_ms);
    const row: Row = {
      id: Number(r.id),
      kind,
      startMs: start,
      endMs: num(r.end_ms) ?? Math.max(until, start),
      exclMs: num(r.excl_ms) ?? (isDetail(kind) ? 0 : Math.max(until, start) - start),
      lane: r.lane,
      parentId: num(r.parent_id),
      labelId: num(r.label_id),
      label: opt(r.text),
      family: opt(r.family),
      exitCode: num(r.exit_code),
      outBytes: num(r.out_bytes),
      status: statusOf(Number(r.status)),
      machineId: opt(r.machine_id),
      projectId: opt(r.project_id),
      workstreamId: opt(r.workstream_id),
      taskId: opt(r.task_id),
      threadId: opt(r.thread_id),
      role: opt(r.role),
      profile: opt(r.profile),
      extra,
    };
    return [row, { srcKey: r.src_key, role: opt(r.role), runId: opt(r.run_id), open: r.end_ms === null }];
  });
  if (f.newest) out.reverse();
  return out;
}

/**
 * Per category and kind, exclusive ms and count, from the roll-ups for whole UTC days in `[fromDay, toDay)`. The
 * workspace's are of every bot: who doesn't see them all gets the sum of those they see, which each has of its own.
 * Only what the asker sees: who misses a bot gets the sums of each bot they see.
 */
export async function rollupTotals(tx: Tx, scope: string, scopeId: string, fromDay: number, toDay: number): Promise<[Category, SpanKind, number, number][]> {
  const out: [Category, SpanKind, number, number][] = [];
  type Row = { cat: string; kind: string; ms: string; n: string };
  const rows =
    scope === "fleet"
      ? await tx<Row[]>`
        select cat, kind, sum(ms) as ms, sum(n) as n from time_rollups
        where day >= ${fromDay} and day < ${toDay} and scope = (select case when fleetd_none_hidden() then 'fleet' else 'project' end)
        group by cat, kind`
      : await tx<Row[]>`
        select cat, kind, sum(ms) as ms, sum(n) as n from time_rollups
        where day >= ${fromDay} and day < ${toDay} and scope = ${scope} and scope_id = ${scopeId}
        group by cat, kind`;
  for (const r of rows) {
    const cat = categoryOfCode(Number(r.cat));
    const kind = kindOf(Number(r.kind));
    if (cat && kind) out.push([cat, kind, Number(r.ms), Number(r.n)]);
  }
  return out;
}
