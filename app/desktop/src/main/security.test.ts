import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

const sessionFetch = vi.fn((url: string) => Promise.resolve(new Response(`via the session: ${url}`)));
vi.mock("electron", () => ({ session: { fromPartition: () => ({ fetch: sessionFetch }) } }));
const { appFile } = await import("./security");

const root = mkdtempSync(join(tmpdir(), "fleetd-renderer-"));
mkdirSync(join(root, "assets"));
writeFileSync(join(root, "index.html"), "<!doctype html>");
writeFileSync(join(root, "assets", "index-1.js"), "export {};");
writeFileSync(join(root, "assets", "index-1.js.map"), "{}");
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("appFile", () => {

  it("answers 404 for a file that isn't there or a path outside the build", async () => {
    expect((await appFile("app://fleetd/assets/gone.js", root)).status).toBe(404);
    expect((await appFile("app://fleetd/assets/..%2f..%2fetc%2fpasswd", root)).status).toBe(404);
    expect((await appFile("app://other/index.html", root)).status).toBe(404);
  });
});
