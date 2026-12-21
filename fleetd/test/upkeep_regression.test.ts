import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hub } from "../src/hub/api/hub.ts";
import { auditLog } from "../src/hub/audit/store.ts";
import { notesByTopic, notesForTarget, putMemoryChange } from "../src/hub/memory/changes_store.ts";
import { Memory, projectTarget, userTarget } from "../src/hub/memory/index.ts";
import { authors, authorsByTopic, taught } from "../src/hub/memory/lines.ts";
import { DOWN_AFTER_MS, sweep as outageSweep } from "../src/hub/outage/index.ts";
import { HubDb } from "../src/hub/store/db.ts";
import { events } from "../src/hub/store/events.ts";
import { isoMs } from "../src/hub/store/time.ts";
import { exportHub } from "../src/hub/transfer/export.ts";
import { checkExport, importHub } from "../src/hub/transfer/import.ts";
import { CHAT_KEPT, MOVE_HISTORY } from "../src/hub/transfer/tables.ts";

function fakeClock(initial: number) {
  let t = initial;
  return {
    now: () => t,
    set: (next: number) => {
      t = next;
    },
  };
}

function makeHub(db: HubDb, home: string, clock: { now: () => number }) {
  return new Hub({ home, listen: { host: "127.0.0.1", port: 4790 } }, db, clock);
}

describe("upkeep regressions", () => {
  test("outage.sweep incremental cache emits machine.down once, machine.back with outage duration, and recovers after log reset", () => {
    const clock = fakeClock(1_700_000_000_000);
    const hub = makeHub(HubDb.memory(), tmpdir(), clock);
    const putMachine = (row: { machineId: string; name: string; status: "online" | "offline"; lastSeenAt: string }) =>
      hub.db.conn.query("INSERT OR REPLACE INTO machines (machine_id, data) VALUES (?, ?)").run(row.machineId, JSON.stringify(row));
    try {
      const m = { machineId: "devbox-1", name: "Devbox 1", status: "online" as const, lastSeenAt: isoMs(clock.now()) };
      putMachine(m);
      events(hub).append({ at: isoMs(clock.now()), type: "machine.online", machineId: m.machineId, summary: "online" });
      outageSweep(hub);
      expect(hub.db.all("SELECT type FROM events WHERE type IN ('machine.down', 'machine.back')")).toHaveLength(0);

      // Goes offline; before DOWN_AFTER_MS no page, after DOWN_AFTER_MS pages once.
      const offAt = clock.now() + 1_000;
      clock.set(offAt);
      putMachine({ ...m, status: "offline", lastSeenAt: isoMs(offAt) });
      events(hub).append({ at: isoMs(offAt), type: "machine.offline", machineId: m.machineId, summary: "offline" });
      outageSweep(hub);
      expect(hub.db.all("SELECT type FROM events WHERE type = 'machine.down'")).toHaveLength(0);

      clock.set(offAt + DOWN_AFTER_MS + 5_000);
      outageSweep(hub);
      outageSweep(hub); // cached seq unchanged: must not page a second time
      expect(hub.db.all("SELECT type FROM events WHERE type = 'machine.down'")).toHaveLength(1);

      // Comes back online: emits machine.back once with exact offlineMs.
      const backAt = offAt + DOWN_AFTER_MS + 10_000;
      clock.set(backAt);
      putMachine({ ...m, status: "online", lastSeenAt: isoMs(backAt) });
      events(hub).append({ at: isoMs(backAt), type: "machine.online", machineId: m.machineId, summary: "online" });
      outageSweep(hub);
      outageSweep(hub);
      const backs = hub.db.all<{ data: string }>("SELECT data FROM events WHERE type = 'machine.back'");
      expect(backs).toHaveLength(1);
      expect((JSON.parse(backs[0]!.data) as { data: { offlineMs: number } }).data.offlineMs).toBe(backAt - offAt);

      // Event table reset (maxSeq drops below cached lastSeq): cache rebuilds cleanly.
      hub.db.conn.run("DELETE FROM events");
      putMachine({ ...m, status: "offline", lastSeenAt: isoMs(backAt) });
      clock.set(backAt + DOWN_AFTER_MS + 1_000);
      outageSweep(hub);
      expect(hub.db.all("SELECT type FROM events WHERE type = 'machine.down'")).toHaveLength(1);
    } finally {
      hub.db.close();
    }
  });

  test("audit.list group filter with personId + projectId matches exact expected rows in descending order", () => {
    const clock = fakeClock(1_700_000_000_000);
    const hub = makeHub(HubDb.memory(), tmpdir(), clock);
    try {
      const log = auditLog(hub);
      for (let i = 0; i < 40; i++) {
        clock.set(1_700_000_000_000 + i * 1_000);
        const kind = i % 4 === 0 ? "vault.filled" : i % 4 === 1 ? "vault.revealed" : i % 4 === 2 ? "bot.settings" : "vault.created";
        const personId = i % 2 === 0 ? "p_alice" : "p_bob";
        const projectId = i % 3 === 0 ? "bot-1" : "bot-2";
        log.record({
          kind,
          actor: { kind: "person", personId, name: personId },
          bot: { machineId: "devbox-1", projectId, name: projectId },
          summary: `ev-${i}`,
        });
      }
      const filtered = log.list({ kind: "vault", personId: "p_alice", projectId: "bot-1", limit: 20 });
      const all = log.list({ limit: 100 }).events.filter(
        (e) => e.kind.startsWith("vault.") && e.actor.personId === "p_alice" && e.bot?.projectId === "bot-1",
      );
      expect(filtered.events.map((e) => e.n)).toEqual(all.map((e) => e.n));
      expect(filtered.events.length).toBeGreaterThan(0);
    } finally {
      hub.db.close();
    }
  });

  test("memory notesByTopic and authorsByTopic match single-target queries across core and topics", () => {
    const dir = mkdtempSync(join(tmpdir(), "fleetd-upkeep-mem-"));
    const clock = fakeClock(1_700_000_000_000);
    const hub = makeHub(HubDb.open(dir), dir, clock);
    try {
      const r = { machineId: "devbox-1", projectId: "bot-1" };
      hub.db.conn
        .query("INSERT INTO people (person_id, name, role, created_ms) VALUES (?, ?, ?, ?)")
        .run("p_alice", "Alice", "owner", clock.now());
      const mem = Memory.of(hub);
      mem.remember(r, undefined, { scope: "project", text: "Always run check" });
      mem.remember(r, undefined, { scope: "project", topic: "ci", text: "Keep tests fast" });
      mem.remember(r, "p_alice", { scope: "user", text: "Prefer concise replies" });
      mem.remember(r, "p_alice", { scope: "user", topic: "style", text: "Use markdown" });

      taught(hub.db, r, undefined, "Always run check", "p_alice", clock.now());
      taught(hub.db, r, "ci", "Keep tests fast", "p_alice", clock.now() + 1_000);

      putMemoryChange(
        hub.db,
        {
          messageId: "m1",
          projectRef: r,
          createdAt: isoMs(clock.now()),
          text: "Remembered",
          remembered: { scope: "project", text: "Always run check" },
        },
        clock.now(),
      );
      putMemoryChange(
        hub.db,
        {
          messageId: "m2",
          projectRef: r,
          createdAt: isoMs(clock.now() + 1_000),
          text: "Remembered",
          remembered: { scope: "project", topic: "ci", text: "Keep tests fast" },
        },
        clock.now() + 1_000,
      );
      putMemoryChange(
        hub.db,
        {
          messageId: "m3",
          projectRef: r,
          createdAt: isoMs(clock.now() + 2_000),
          text: "Remembered",
          remembered: { scope: "user", person: "p_alice", text: "Prefer concise replies" },
        },
        clock.now() + 2_000,
        "p_alice",
      );

      const projNotes = notesByTopic(hub.db, "project", r, undefined);
      expect(projNotes.get(undefined) ?? []).toEqual(notesForTarget(hub.db, projectTarget(r)));
      expect(projNotes.get("ci") ?? []).toEqual(notesForTarget(hub.db, projectTarget(r, "ci")));

      const usrNotes = notesByTopic(hub.db, "user", undefined, "p_alice");
      expect(usrNotes.get(undefined) ?? []).toEqual(notesForTarget(hub.db, userTarget("p_alice")));
      expect(usrNotes.get("style") ?? []).toEqual(notesForTarget(hub.db, userTarget("p_alice", "style")));

      const authorsFor = authorsByTopic(hub.db, r);
      const coreText = mem.read(projectTarget(r));
      const ciText = mem.read(projectTarget(r, "ci"));
      expect(authorsFor(undefined, coreText)).toEqual(authors(hub.db, r, undefined, coreText));
      expect(authorsFor("ci", ciText)).toEqual(authors(hub.db, r, "ci", ciText));
    } finally {
      hub.db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("transfer MOVE_HISTORY.chat_messages UNION ALL partition is disjoint and complete", () => {
    const db = HubDb.memory();
    try {
      const cut = 1_700_000_000_000;
      const ins = db.conn.query(
        "INSERT INTO chat_messages (machine_id, project_id, seq, created_ms, held, data) VALUES (?, ?, ?, ?, ?, ?)",
      );
      db.conn.transaction(() => {
        for (let seq = 1; seq <= CHAT_KEPT + 50; seq++) {
          const old = seq <= 50;
          const created = old ? cut - 10_000 : cut + seq * 10;
          const held = seq === 1 ? 1 : 0;
          const data =
            seq === 2
              ? JSON.stringify({ author: "system", nudge: { text: "ping" } })
              : seq === 3
                ? JSON.stringify({ author: "system", item: { state: "open" } })
                : seq === 4
                  ? JSON.stringify({ author: "system", remembered: { hold: "waiting" } })
                  : JSON.stringify({ author: "human", text: `msg-${seq}` });
          ins.run("devbox-1", "bot-1", seq, created, held, data);
        }
        // Pin seq 5 (old plain message)
        const n5 = db.conn.query<{ n: number }, []>("SELECT n FROM chat_messages WHERE seq = 5").get()!.n;
        db.conn
          .query(
            "INSERT INTO chat_message_pins (machine_id, project_id, message_n, pinned_ms, person_id, person_name) VALUES (?, ?, ?, ?, ?, ?)",
          )
          .run("devbox-1", "bot-1", n5, cut, "p_owner", "Owner");
      })();

      const recent = MOVE_HISTORY.chat_messages!.recent;
      const coreRows = db.conn.query<{ seq: number }, [number]>(`SELECT seq FROM chat_messages WHERE (${recent}) ORDER BY seq`).all(cut).map((r) => r.seq);
      const histRows = db.conn.query<{ seq: number }, [number]>(`SELECT seq FROM chat_messages WHERE NOT coalesce((${recent}), 0) ORDER BY seq`).all(cut).map((r) => r.seq);

      const coreSet = new Set(coreRows);
      const histSet = new Set(histRows);
      expect(coreSet.size + histSet.size).toBe(CHAT_KEPT + 50);
      for (const s of coreSet) expect(histSet.has(s)).toBe(false);
      // Old special rows (1=held, 2=nudge, 3=open item, 4=waiting hold, 5=pinned) must stay in core.
      for (const special of [1, 2, 3, 4, 5]) expect(coreSet.has(special)).toBe(true);
      // Old plain row 10 must be in history.
      expect(histSet.has(10)).toBe(true);
    } finally {
      db.close();
    }
  });

  test("transfer importHub stage-swap preserves pre-import agent_keys and prompt_renames", async () => {
    const srcDir = mkdtempSync(join(tmpdir(), "fleetd-upkeep-src-"));
    const dstDir = mkdtempSync(join(tmpdir(), "fleetd-upkeep-dst-"));
    const tarPath = join(tmpdir(), `fleetd-upkeep-exp-${Date.now()}.tar`);
    try {
      const src = HubDb.open(srcDir);
      src.conn.query("INSERT INTO people (person_id, name, role, created_ms) VALUES (?, ?, ?, ?)").run("p_owner", "Owner", "owner", 1_700_000_000_000);
      src.conn
        .query("INSERT INTO projects (machine_id, project_id, search, last_activity_at, data) VALUES (?, ?, ?, ?, ?)")
        .run("devbox-1", "bot-1", "bot 1", isoMs(1_700_000_000_000), JSON.stringify({ machineId: "devbox-1", projectId: "bot-1", title: "Bot 1" }));
      src.close();

      const chunks: Uint8Array[] = [];
      await exportHub({
        home: srcDir,
        write: (c) => {
          chunks.push(new Uint8Array(c));
        },
        fleetd: "0.9.999",
        now: () => 1_700_000_000_000,
      });
      writeFileSync(tarPath, Buffer.concat(chunks));

      // Fresh target hub with a pre-paired device key for its self-made owner.
      const dst = HubDb.open(dstDir);
      dst.conn.query("INSERT INTO people (person_id, name, role, created_ms) VALUES (?, ?, ?, ?)").run("p_temp", "Temp", "owner", 1_700_000_000_000);
      dst.conn
        .query("INSERT INTO agent_keys (key_id, hash, prefix, name, grants, created_ms, kind, person_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .run("k_pre", "hash_pre", "flk_", "My Laptop", "[]", 1_700_000_000_000, "human", "p_temp");
      const renamesBefore = dst.conn.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM prompt_renames").get()!.n;
      dst.close();

      const checked = await checkExport(tarPath);
      const summary = await importHub({ file: tarPath, home: dstDir, checked });
      expect(summary.people.map((p) => p.personId)).toEqual(["p_owner"]);

      const reopened = HubDb.open(dstDir);
      try {
        const keys = reopened.conn.query<{ key_id: string; person_id: string | null }, []>("SELECT key_id, person_id FROM agent_keys").all();
        expect(keys).toEqual([{ key_id: "k_pre", person_id: null }]);
        const renamesAfter = reopened.conn.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM prompt_renames").get()!.n;
        expect(renamesAfter).toBe(renamesBefore);
      } finally {
        reopened.close();
      }
    } finally {
      rmSync(srcDir, { recursive: true, force: true });
      rmSync(dstDir, { recursive: true, force: true });
      rmSync(tarPath, { force: true });
    }
  });
});
