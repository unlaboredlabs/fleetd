// A change's conversations live here when it has no pull request. A person's open thread is a finding at the gate
// and is checked again by own.trying, under the same change lock that serializes replies and resolutions.
import { randomUUID } from "node:crypto";
import type { ChangeComment, ChangeThread, ChangeWho } from "fleetd/contracts";
import { type PersonFinding, said } from "fleetd/hub/reviews/people_rules";
import { ToolError } from "fleetd/shared/errors";
import { changeLabel, prUrl } from "fleetd/shared/git_host";
import { redact } from "fleetd/shared/redact";
import { type Caller, isHuman, type Tx } from "../area.ts";
import { pending } from "./own.ts";
import { schedulePeople } from "./people.ts";
import type { ChangeThreadsBackend } from "./threads.ts";

const who = (caller: Caller): ChangeWho =>
  isHuman(caller) && caller.person ? { person: caller.person } : { agent: { title: caller.name } };

async function list(tx: Tx, repo: string, number: number): Promise<ChangeThread[]> {
  const rows = await tx<{ data: ChangeThread }[]>`select data from change_threads where repo = ${repo.toLowerCase()} and number = ${number}
    order by data #>> '{comments,0,at}', thread_id`;
  return rows.map((r) => r.data);
}

export async function ownFindings(tx: Tx, repo: string, number: number): Promise<PersonFinding[]> {
  const findings: PersonFinding[] = [];
  for (const t of await list(tx, repo, number)) {
    const person = t.comments[0]?.by.person;
    if (!person || t.resolved) continue;
    const people = t.comments.filter((c) => c.by.person);
    findings.push({
      kind: "thread", threadId: t.id, by: person.name, url: prUrl(repo, number),
      ...(t.path ? { path: t.path, line: t.line } : {}),
      said: people.map((c) => said(c.by.person!.name, c.text)),
      keys: people.map((c) => `comment:${c.id}`),
    });
  }
  return findings;
}

async function lock(tx: Tx, repo: string, number: number) {
  const row = await tx`select 1 from own_changes where repo = ${repo.toLowerCase()} and number = ${number} for update`;
  if (!row.length) throw new ToolError("not_found", `No change ${changeLabel(number)} in ${repo}.`);
  if ((await pending(tx, repo, number)).length) throw new ToolError("failed", "This change may be landing. Refresh it and try again.");
}

function find(threads: ChangeThread[], id: string): ChangeThread {
  const thread = threads.find((t) => t.id === id);
  if (!thread) throw new ToolError("not_found", "No such thread on this change.");
  return thread;
}

async function save(tx: Tx, repo: string, number: number, thread: ChangeThread, now: number) {
  await tx`insert into change_threads (repo, number, thread_id, data)
    values (${repo.toLowerCase()}, ${number}, ${thread.id}, ${JSON.stringify(thread)}::text::jsonb)
    on conflict (team_id, repo, number, thread_id) do update set data = excluded.data`;
  await schedulePeople(tx, repo, now);
}

export const ownThreads: ChangeThreadsBackend = {
  list: (service, team, repo, n) => service.db.transaction(team, (tx) => list(tx, repo, n)),
  comment: (service, team, repo, n, caller, input) => service.db.transaction(team, async (tx) => {
    await lock(tx, repo, n);
    const threads = await list(tx, repo, n);
    const { text, replyTo, commentId, ...location } = input;
    if (commentId) {
      for (const thread of threads) {
        const comment = thread.comments.find((c) => c.id === commentId);
        if (comment) return { thread, comment };
      }
    }
    const now = service.clock.now();
    const comment: ChangeComment = { id: commentId ?? randomUUID(), at: new Date(now).toISOString(), by: who(caller), text: redact(text) };
    const thread: ChangeThread = replyTo ? find(threads, replyTo) : { id: randomUUID(), ...location, comments: [] };
    thread.comments.push(comment);
    await save(tx, repo, n, thread, now);
    return { thread, comment };
  }),
  resolve: (service, team, repo, n, caller, id, resolved) => service.db.transaction(team, async (tx) => {
    await lock(tx, repo, n);
    const thread = find(await list(tx, repo, n), id);
    if (!!thread.resolved === resolved) return thread;
    const now = service.clock.now();
    if (resolved && thread.comments[0]?.by.person && !thread.comments.some((c) => c.by.agent)) {
      throw new ToolError("invalid", "Wait for the writer’s reply before resolving this thread.");
    }
    if (resolved) thread.resolved = { at: new Date(now).toISOString(), by: who(caller) };
    else delete thread.resolved;
    await save(tx, repo, n, thread, now);
    return thread;
  }),
};
