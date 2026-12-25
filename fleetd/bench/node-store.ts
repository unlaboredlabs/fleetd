// How long a node's one thread stands still on its database, with a made-up one of a busy machine's size and shape:
// 12 sessions at work, now and then an old one opened. The longest hold is the number to watch (under 250 ms).
//   bun bench/node-store.ts seed <db> [--gb 7]
//   bun bench/node-store.ts run <db> [--seconds 60] [--src <another checkout's fleetd/src>]
// It means something only on a disk that is slow and busy, and the machine's own must not be made so: do it in a
// throwaway VM with a throttled disk (qemu -drive …,throttling.bps-total=120000000,throttling.iops-total=3000), on a
// fresh copy of the seeded file, after `echo 3 > /proc/sys/vm/drop_caches` and `cat $(which bun) > /dev/null` (else
// what is cold is Bun's own program as well, a hold of its own), beside
//   fio --directory=<dir> --time_based --runtime=90 --group_reporting --ioengine=psync \
//     --name=build --rw=write --bs=256k --size=1500m --numjobs=3 --end_fsync=1 \
//     --name=git --rw=randwrite --bs=8k --size=200m --numjobs=6 --fsync=4 \
//     --name=read --rw=randread --bs=32k --size=2g --numjobs=4 --invalidate=1
import { Database } from "bun:sqlite";
import { statSync } from "node:fs";
import { join, resolve } from "node:path";
import { SCHEMA } from "../src/node/sessions/disk-ops.ts";

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i < 0 ? undefined : process.argv[i + 1];
};
const [mode, path] = process.argv.slice(2);
if (!path || (mode !== "seed" && mode !== "run")) throw new Error("bun bench/node-store.ts seed|run <db>");
const DAY = 864e5;
const words = Buffer.from(crypto.getRandomValues(new Uint8Array(400_000))).toString("base64").replaceAll("/", " ");
const text = (n: number) => {
  const at = Math.floor(Math.random() * (words.length - n));
  return words.slice(at, at + n);
};

function seed(gb: number): void {
  const db = new Database(path!, { create: true });
  // As the old ones are: never told to give pages back.
  db.run("PRAGMA auto_vacuum = NONE");
  db.run("PRAGMA journal_mode = WAL");
  db.run("PRAGMA synchronous = OFF");
  db.run(SCHEMA);
  const now = Date.now();
  const sessions = Math.ceil(gb * 2500);
  const id = (i: number) => `${((i * 2654435761) % 2 ** 32).toString(16).padStart(8, "0")}-0000-4000-8000-${String(i).padStart(12, "0")}`;
  const fill = (count: number, insert: string, row: (i: number) => (string | number)[]) => {
    const query = db.query(insert);
    for (let from = 0; from < count; from += 5000) db.transaction(() => {
      for (let i = from; i < Math.min(count, from + 5000); i++) query.run(...row(i));
    })();
  };
  const at = (i: number, count: number, days: number) => new Date(now - ((count - i) / count) * days * DAY).toISOString();
  fill(sessions, "INSERT INTO sessions VALUES (?, ?, ?, ?)", (i) => [id(i), `p${i % 30}`,
    JSON.stringify({ sessionId: id(i), projectId: `p${i % 30}`, status: "idle", model: "claude-made-up", title: text(60), updatedAt: at(i, sessions, 60) }),
    JSON.stringify({ cwd: `/w/${i}`, addDirs: [], configDir: "/c", workspaceRoot: "/r", started: true, systemPrompt: text(12_500) })]);
  fill(sessions * 6, "INSERT INTO runs VALUES (?, ?, ?, ?)", (i) => [id(Math.floor(i / 6)), `r${i}`, (i % 6) + 1,
    JSON.stringify({ id: `r${i}`, ordinal: (i % 6) + 1, status: "completed", queuedAt: at(i, sessions * 6, 60), carriedRunIds: [] })]);
  const messages = sessions * 19;
  fill(messages, "INSERT INTO messages (session_id, id, json) VALUES (?, ?, ?)", (i) => [id(Math.floor(i / 19)), `m${i}`,
    JSON.stringify({ id: `m${i}`, role: "assistant", createdAt: at(i, messages, 60), text: text(1250) })]);
  const items = sessions * 80;
  // A step's rows lie among those of the sessions that ran beside it, as they do in a real one.
  fill(items, "INSERT INTO items (session_id, id, json) VALUES (?, ?, ?)", (i) => [id(Math.floor(((i + Math.random() * 400) / (items + 400)) * sessions)), `i${i}`,
    JSON.stringify({ id: `i${i}`, kind: "command", status: "completed", startedAt: at(i, items, 30), updatedAt: at(i, items, 30), title: "made up", output: text(Math.round(400 + Math.random() ** 3 * 14_000)) })]);
  db.run("PRAGMA wal_checkpoint(TRUNCATE)");
  db.close();
  console.log(`${path}: ${(statSync(path!).size / 1e9).toFixed(2)} GB, ${sessions} sessions, ${items} steps, ${messages} messages`);
}

async function run(seconds: number, src: string): Promise<void> {
  const { NodeStore } = await import(join(src, "node/sessions/store.ts"));
  const took: Record<string, number[]> = {};
  const note = (name: string, since: number) => void (took[name] ??= []).push(performance.now() - since);
  let last = performance.now();
  const tick = setInterval(() => {
    note("the thread held", last + 10);
    last = performance.now();
  }, 10);
  let since = performance.now();
  // Before it had threads of its own, the store was opened by its constructor and had every session at hand.
  const store = NodeStore.open ? await NodeStore.open(path) : new NodeStore(path);
  note("opened", since);
  const ids: string[] = (store.sessionIds ? await store.sessionIds() : store.db.query("SELECT id FROM sessions").values().flat()).sort();
  const live = ids.slice(-12);
  for (const id of live) await store.load?.(id);
  let ended = false;
  const every = async (ms: number, work: () => unknown) => {
    while (!ended) {
      await Bun.sleep(ms);
      await work();
    }
  };
  let n = 0;
  const step = () => {
    const id = live[n++ % live.length]!;
    const at = new Date().toISOString();
    since = performance.now();
    store.tx(() => {
      const session = store.session(id);
      store.runs(id);
      session.summary.updatedAt = at;
      store.putItem(id, { id: `b${since}`, kind: "command", status: "completed", startedAt: at, updatedAt: at, output: text(n % 2 ? 300 : 5500) });
      store.commit(session, [], true);
    });
    note("a step kept", since);
  };
  const open = async () => {
    const id = ids[Math.floor(Math.random() * ids.length)]!;
    const from = performance.now();
    await store.load?.(id);
    store.session(id);
    store.runs(id);
    if (!store.load) {
      store.newestMessages(id, 200);
      store.newestItems(id, 200);
    }
    note("an old session opened", from);
  };
  const flushed = async () => {
    const from = performance.now();
    await store.flushed?.();
    note("on the disk after", from);
  };
  const work = [every(25, step), every(2000, open), every(200, flushed), every(5000, () => store.unload?.((id: string) => live.includes(id), Date.now() - 20_000))];
  await Bun.sleep(seconds * 1000);
  ended = true;
  await Promise.all(work);
  clearInterval(tick);
  console.log(`waits on the file: ${store.misses ?? "every read"}`);
  for (const [name, all] of Object.entries(took)) {
    all.sort((a, b) => a - b);
    const ms = (p: number) => all[Math.min(all.length - 1, Math.floor(all.length * p))]!.toFixed(1);
    console.log(`${name}: ${all.length} times, p50 ${ms(0.5)}, p99 ${ms(0.99)}, longest ${ms(1)} ms, ${all.filter((x) => x > 250).length} over 250 ms`);
  }
  await store.close();
}

if (mode === "seed") seed(Number(arg("gb") ?? 7));
else await run(Number(arg("seconds") ?? 60), resolve(arg("src") ?? join(import.meta.dir, "../src")));
