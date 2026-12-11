import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionService } from "../../src/node/sessions/index.ts";
import { NodeStore } from "../../src/node/sessions/store.ts";
import { gitRepo, hubCalls, sessionConfig } from "./session-kit.ts";

describe("held-Monitor stale thread stop on reconnect", () => {
  test("stopping a held-Monitor stale thread before subscribe prevents Monitor-lost wake and clears its monitors", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fleetd-held-stop-"));
    try {
      const repo = join(dir, "repo");
      gitRepo(repo);
      const cfg = sessionConfig(dir, { heldWakeMs: 50 });
      mkdirSync(cfg.home, { recursive: true });
      const store = new NodeStore(join(cfg.home, "sessions.sqlite"));
      const now = new Date().toISOString();
      store.upsertProject({ projectId: "p1", title: "Shop", workspaceRoot: repo, updatedAt: now });
      store.commit(
        {
          summary: {
            sessionId: "old-1",
            projectId: "p1",
            title: "T1",
            status: "idle",
            model: "claude-sonnet-4-6",
            effort: "high",
            runtimeMode: "full-access",
            createdAt: now,
            updatedAt: now,
          },
          local: {
            cwd: repo,
            addDirs: [],
            workspaceRoot: repo,
            configDir: join(dir, "claude"),
            role: "worker",
            started: true,
            monitors: [{ id: "m1", description: "build", untilMs: Date.now() + 60_000 }],
          },
        },
        [],
        false,
      );
      store.close();

      const service = await SessionService.start(cfg);
      try {
        const hub = hubCalls(() => service);
        service.attach(() => {});
        // Even if heldWakeMs elapses before subscribe, the unsubscribed node must not wake old-1.
        await Bun.sleep(100);
        expect(service.store.runs("old-1")).toEqual([]);

        // Hub's beforeSubscribe stops the stale thread before sending subscribe.
        await hub.ok("stop", { sessionId: "old-1", removeWorktree: false, superseded: true });
        expect(service.store.session("old-1")?.local.monitors).toBeUndefined();
        expect(service.store.session("old-1")?.local.superseded).toBe(true);

        await hub.ok("subscribe", { caughtUp: true });
        await Bun.sleep(150);
        expect(service.store.runs("old-1")).toEqual([]);

        // The old node refuses to run a superseded thread even if a send arrives for it.
        await expect(hub.ok("send", { sessionId: "old-1", runId: "r-stale", text: "do not run" })).rejects.toThrow("superseded");
        expect(service.store.runs("old-1")).toEqual([]);
      } finally {
        await service.shutdown();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
