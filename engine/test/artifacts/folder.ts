// A folder of its own for stored objects (src/artifacts/disk_store.ts), and a server for the addresses it gives out, as
// an instance serves them: what test/artifacts/s3.ts is for a bucket.
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Service } from "../../src/area.ts";
import { serveStored } from "../../src/artifacts/objects.ts";

export type FolderStandIn = {
  readonly dir: string;
  /** Every object's key. */
  keys(): string[];
  /** What is being written, or was left half-way. */
  unfinished(): string[];
  /** The address of a team as `Service.hubUrl` gives it: this server's, which answers `service`'s stored files there. */
  hubUrl(service: () => Service): (team: string) => Promise<string>;
  /** What a service needs in its environment to use this folder, and no bucket. */
  env(): Record<string, string | undefined>;
  stop(): void;
};

export function folderStandIn(): FolderStandIn {
  const dir = mkdtempSync(join(tmpdir(), "stored-"));
  const servers: { stop(closeActive?: boolean): unknown }[] = [];
  return {
    dir,
    keys: () =>
      readdirSync(join(dir, "objects"), { recursive: true, withFileTypes: true })
        .filter((e) => e.isFile())
        .map((e) => join(e.parentPath, e.name).slice(join(dir, "objects").length + 1))
        .sort(),
    unfinished: () => readdirSync(join(dir, "tmp")),
    hubUrl(service) {
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(request) {
          const url = new URL(request.url);
          const [, team = "", files, token = ""] = url.pathname.split("/");
          if (files !== "files") return new Response("not found", { status: 404 });
          return await serveStored({ request, url, team, params: { token }, remote: "" }, service());
        },
      });
      servers.push(server);
      return async (team) => `http://127.0.0.1:${server.port}/${team}`;
    },
    env: () => ({ OBJECTS_DIR: dir, OBJECTS_ENDPOINT: undefined }),
    stop() {
      for (const server of servers) server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
