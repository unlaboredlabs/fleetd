// A person's thread holds a change until resolved, even when it arrives after the gate last looked.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { prUrl } from "fleetd/shared/git_host";
import type { Caller } from "../../src/area.ts";
import * as own from "../../src/train/own.ts";
import { openOf } from "../../src/train/people.ts";
import { defaultThreads, prComment, prThreadResolve, threadsFor } from "../../src/train/threads.ts";
import { bySystem, viewing } from "../../src/viewer.ts";
import { database, instance, project, team, type TestDb } from "../harness.ts";

let db: TestDb;
beforeAll(async () => void (db = await database()));
afterAll(async () => await db?.drop());

const agent: Caller = { keyId: "writer", name: "Writer", grants: [], prefix: "", createdAt: new Date(0).toISOString() };
const human: Caller = { ...agent, kind: "human", keyId: "ada", person: { name: "Ada", personId: "p_234567ab" } };
const repo = "acme/shop";

test("a person's open thread is a live finding and prevents the last step, across services and concurrent replies", () => viewing(bySystem("train test"), async () => {
  const one = await instance(db, "one");
  const two = await instance(db, "two");
  try {
    const a = await team(db, "a");
    const b = await team(db, "b");
    const made = { sha: "s", tip: "t", base: "m" };
    const prepare = (id: string, branch: string) => one.service.db.transaction(id, async (tx) => {
      const { change } = await own.handIn(tx, { repo, branch, title: "title", body: "", base: "main", draft: false }, 0);
      await own.pushed(tx, repo, change.number, made.tip);
      await own.landing(tx, repo, change.number, "main", made);
      return change.number;
    });
    const n = await prepare(a, "a");
    expect(await prepare(b, "a")).toBe(n);
    const other = await prepare(a, "b");
    const threads = threadsFor(defaultThreads(), n);
    const open = () => two.service.db.transaction(a, async (tx) => (await openOf(tx, prUrl(repo, n)))?.open);
    const attempt = () => two.service.db.transaction(a, (tx) => own.trying(tx, repo, n, made.sha, ["hold"]));
    const { thread } = await threads.comment(one.service, a, repo.toUpperCase(), n, human, { text: "Why?", headSha: made.sha, path: "a.ts", line: 4, startLine: 3, side: "old" });
    expect(thread).toMatchObject({ path: "a.ts", line: 4, startLine: 3, side: "old", comments: [{ text: "Why?", by: { person: human.person } }] });
    expect((await threads.list(two.service, a, repo, n))[0]?.outdated).toBeUndefined();
    expect(await threads.list(two.service, b, repo, n)).toEqual([]);
    await expect(threads.comment(one.service, a, repo, other, agent, { text: "No", replyTo: thread.id })).rejects.toThrow("thread");
    await expect(threads.resolve(two.service, b, repo, n, human, thread.id, true)).rejects.toThrow("thread");
    await Promise.all([one, two].map(({ service }) => threads.comment(service, a, repo, n, agent, { text: "Fixed", replyTo: thread.id })));
    expect((await threads.list(two.service, a, repo, n))[0]?.comments).toHaveLength(3);
    expect(await open()).toMatchObject([{ kind: "thread", threadId: thread.id, by: "Ada", said: [{ by: "Ada", text: "Why?" }] }]);
    expect(await attempt()).toBeUndefined();
    await threads.comment(one.service, a, repo, n, agent, { text: "Update" });
    const resolved = await threads.resolve(two.service, a, repo, n, human, thread.id, true);
    expect(resolved.resolved?.by).toEqual({ person: human.person });
    expect(await open()).toEqual([]);
    expect((await attempt())?.tried).toEqual([made.sha]);
    await threads.resolve(one.service, a, repo, n, human, thread.id, false);
    expect(await attempt()).toBeUndefined();
    await one.service.db.transaction(a, (tx) => own.pushed(tx, repo, n, "new"));
    expect((await threads.list(two.service, a, repo, n)).find((t) => t.id === thread.id)?.outdated).toBe(true);
    expect((await threads.resolve(two.service, a, repo, n, human, thread.id, true)).outdated).toBe(true);
  } finally {
    await two.stop();
    await one.stop();
  }
}));

test("an interrupted keyed comment retries by id, even with identical text from another person", () => viewing(bySystem("train test"), async () => {
  const one = await instance(db, "retry");
  const { service } = one;
  try {
    const id = await team(db, "retry");
    await project(db, id, "devbox", "shop");
    const number = await service.db.transaction(id, async (tx) => {
      await tx`insert into trains (repo, machine_id, project_id, watch_since_ms) values (${repo}, 'devbox', 'shop', 0)`;
      return (await own.handIn(tx, { repo, branch: "cart", title: "title", body: "", base: "main", draft: false }, 0)).change.number;
    });
    const call = (caller: Caller) => ({ service, team: id, clock: service.clock, caller: { ...caller, grants: [{ machines: "*" as const, role: "operate" as const }] } });
    const input = { repo, number, text: "Why?", clientRequestId: "retry" };
    const threads = defaultThreads();
    const first = await prComment(threads, call(human), input);
    const second = await prComment(threads, call({ ...human, person: { name: "Bo", personId: "p_234567cd" } }), input);
    expect(second.comment.id).not.toBe(first.comment.id);
    // Simulate the write committed, but only the in-flight marker survived on the service.
    await service.db.transaction(id, (tx) => tx`update github_reads set data = '{"status":"pending","startedAt":0}'::jsonb where subject like 'comment:%'`);
    expect((await prComment(threads, call(human), input)).comment).toEqual(first.comment);
    expect(await threads.own!.list(service, id, repo, number)).toHaveLength(2);
    const headSha = "a".repeat(40);
    await service.db.transaction(id, (tx) => own.pushed(tx, repo, number, headSha));
    const draft = { repo, number, text: "Why here?", path: "a.ts", line: 4, headSha, clientRequestId: "line" };
    await service.db.transaction(id, (tx) => own.pushed(tx, repo, number, "e".repeat(40)));
    const posted = await prComment(threads, call(human), draft);
    expect(posted.thread.outdated).toBe(true);
    expect((await threads.own!.list(service, id, repo, number)).find((t) => t.id === posted.thread.id)?.outdated).toBe(true);
    const [anchor] = await service.db.transaction(id, (tx) => tx`select revision from change_threads where thread_id = ${posted.thread.id}`);
    expect(anchor?.revision).toBe(headSha);
    const unanchored = await prComment(threads, call(human), { repo, number, text: "Older client", path: "a.ts", line: 4 });
    expect(unanchored.thread.outdated).toBe(true);
    const resolve = { repo, number, thread: first.thread.id, resolved: true };
    await expect(prThreadResolve(threads, call(agent), resolve)).rejects.toThrow("Only a person");
    const bo = { ...human, person: { name: "Bo", personId: "p_234567cd" } };
    await expect(prThreadResolve(threads, call(bo), resolve)).rejects.toThrow("writer");
    expect((await prThreadResolve(threads, call(human), resolve)).thread.resolved?.by).toEqual({ person: human.person });
    await service.db.transaction(id, (tx) => tx`update own_changes set task_id = 'T12' where number = ${number}`);
    await prThreadResolve(threads, call(human), { ...resolve, resolved: false });
    expect((await prThreadResolve(threads, call(human), resolve)).thread.resolved?.by).toEqual({ person: human.person });
    const other = { ...resolve, thread: second.thread.id };
    const reply = { repo, number, text: "Fixed", replyTo: other.thread };
    await prComment(threads, call(agent), reply);
    await threads.own!.comment(service, id, repo, number, agent, { text: "Seen", replyTo: other.thread }, "T13");
    await expect(prThreadResolve(threads, call(human), other)).rejects.toThrow("writer");
    await threads.own!.comment(service, id, repo, number, agent, { text: "Done", replyTo: other.thread }, "T12");
    expect((await prThreadResolve(threads, call(human), other)).thread.resolved?.by).toEqual({ person: human.person });
  } finally {
    await one.stop();
  }
}));
