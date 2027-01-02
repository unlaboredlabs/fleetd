// The folder's store (src/artifacts/disk_store.ts) beyond what both stores do: a kill or a full
// disk in the middle of a write, keys that would leave the folder, writes over a version, and the addresses the
// workspace serves itself, through an instance too.
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AttachmentLinkOutput, AttachmentPutOutput } from "fleetd/contracts";
import type { Service } from "../../src/area.ts";
import { diskStore } from "../../src/artifacts/disk_store.ts";
import { openStore } from "../../src/artifacts/objects.ts";
import { Overtaken } from "../../src/artifacts/store.ts";
import type { Instance } from "../../src/instance.ts";
import { close, stop, tell } from "../../src/transfer/moving.ts";
import { testEnv } from "../env.ts";
import { envPatch, key, mcpClient, PEER_KEY, project, startTeamPair, stopCluster, team, type TestDb, waitUntil } from "../harness.ts";
import { folderStandIn } from "./folder.ts";

const TEAM = "6f1c2d3e-0000-4000-8000-000000000001";
const OTHER = "6f1c2d3e-0000-4000-8000-000000000002";
const at = (name: string) => `t/${TEAM}/${name}`;
const TYPE = "text/plain";
const text = (bytes: Uint8Array | undefined) => bytes && new TextDecoder().decode(bytes);
const dirs: string[] = [];
const newDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "stored-"));
  dirs.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
const files = (dir: string) => readdirSync(join(dir, "objects"), { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name);
const streamOf = (chunks: AsyncIterable<Uint8Array> | Iterable<Uint8Array>) => {
  const from = Symbol.asyncIterator in chunks ? chunks[Symbol.asyncIterator]() : chunks[Symbol.iterator]();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = await from.next();
      if (next.done) controller.close();
      else controller.enqueue(next.value);
    },
  });
};
const streamed = (chunks: AsyncIterable<Uint8Array>) => ({ body: streamOf(chunks), failure: () => undefined });

test("a service killed in the middle of a write leaves the object as it was, and what it left goes as the folder is opened again", async () => {
  const dir = newDir();
  await diskStore(dir, PEER_KEY).put(at("kept"), "the version before", TYPE);
  const writer = join(dir, "writer.ts");
  writeFileSync(
    writer,
    `import { diskStore } from ${JSON.stringify(join(import.meta.dir, "../../src/artifacts/disk_store.ts"))};
     async function* slowly() { for (;;) { yield new Uint8Array(1024 * 1024); await Bun.sleep(5); } }
     await diskStore(${JSON.stringify(dir)}, ${JSON.stringify(PEER_KEY)}).putStream(${JSON.stringify(at("kept"))}, { body: new Response(slowly()).body, failure: () => undefined }, "");`,
  );
  const child = Bun.spawn([process.execPath, writer], { env: testEnv(), stdout: "ignore", stderr: "inherit" });
  const left = () => readdirSync(join(dir, "tmp"));
  try {
    await waitUntil(async () => left().some((name) => statSync(join(dir, "tmp", name)).size > 3 * 1024 * 1024), "a write under way");
  } finally {
    child.kill("SIGKILL");
    await child.exited;
  }
  expect(left().length).toBe(1);
  expect(readFileSync(join(dir, "objects", at("kept")), "utf8")).toBe("the version before");
  const again = diskStore(dir, PEER_KEY);
  expect(left()).toEqual([]);
  expect(text(await again.get(at("kept")))).toBe("the version before");
});

test("a folder opened again in the same process leaves alone what is still being written there", async () => {
  const dir = newDir();
  const store = diskStore(dir, PEER_KEY);
  const gate = Promise.withResolvers<void>();
  async function* held() {
    yield new Uint8Array([1]);
    await gate.promise;
    yield new Uint8Array([2]);
  }
  const put = store.putStream(at("x"), streamed(held()), TYPE);
  await waitUntil(async () => readdirSync(join(dir, "tmp")).length === 1, "a write under way");
  diskStore(dir, PEER_KEY);
  gate.resolve();
  await put;
  expect(await store.get(at("x"))).toEqual(new Uint8Array([1, 2]));
});

test("a full disk refuses a write in words of its own, however it comes, and leaves nothing of it", async () => {
  const dir = newDir();
  const store = diskStore(dir, PEER_KEY);
  await store.put(at("kept"), "the version before", TYPE);
  const some = await fs.open(join(dir, "some"), "w");
  await some.close();
  const handles = Object.getPrototypeOf(some) as { write(...args: unknown[]): Promise<unknown> };
  const real = handles.write;
  let writes = 0;
  // The first chunk fits; there is no room for the next.
  const full = spyOn(handles, "write").mockImplementation(function (this: unknown, ...args: unknown[]) {
    if (++writes % 2 === 0) return Promise.reject(Object.assign(new Error("no space left on device"), { code: "ENOSPC" }));
    return real.apply(this, args);
  });
  const said = spyOn(console, "error").mockImplementation(() => {});
  try {
    async function* chunks() {
      yield new Uint8Array(1000);
      yield new Uint8Array(1000);
    }
    const refused = { code: "failed", message: "The workspace's disk is full, so this can't be saved.", fix: "Free space on the workspace's machine, then try again." };
    await expect(store.putStream(at("kept"), streamed(chunks()), TYPE)).rejects.toMatchObject(refused);
    writes = 1;
    await expect(store.put(at("kept"), "new", TYPE)).rejects.toMatchObject(refused);
    writes = 1;
    await expect(store.putOver(at("new"), "new", TYPE, null)).rejects.toMatchObject(refused);
    writes = 1;
    const url = await store.putAddress(at("kept"), 3, new Date(), 60, async () => "http://x");
    const answer = await store.answer?.(new Request(url, { method: "PUT", body: "new" }), TEAM, url.slice(url.lastIndexOf("/") + 1));
    expect([answer?.status, await answer?.text()]).toEqual([507, refused.message]);
  } finally {
    full.mockRestore();
    said.mockRestore();
  }
  expect(readdirSync(join(dir, "tmp"))).toEqual([]);
  expect(files(dir)).toEqual(["kept"]);
  expect(text(await store.get(at("kept")))).toBe("the version before");
});

test("no key leaves the folder, whatever is asked of it", async () => {
  const dir = newDir();
  const outside = join(dir, "outside");
  writeFileSync(outside, "not an object");
  const store = diskStore(dir, PEER_KEY);
  for (const bad of ["../outside", "../../etc/passwd", "/etc/passwd", "a/../../outside", "a//b", "a/./b", "", "a\\..\\b", "a\0b", ".hidden", "a/", "%2e%2e/outside", "x".repeat(129)]) {
    const all: Record<string, () => unknown> = {
      put: () => store.put(bad, "x", TYPE),
      putOver: () => store.putOver(bad, "x", TYPE, null),
      get: () => store.get(bad),
      range: () => store.range(bad, 0, 1),
      size: () => store.size(bad),
      tag: () => store.tag(bad),
      delete: () => store.delete(bad),
      getAddress: () => store.getAddress(bad, 60, "attachment"),
      putAddress: () => store.putAddress(bad, 1, new Date(), 60, async () => "http://x"),
      list: async () => {
        for await (const _ of store.list(`${bad}/`));
      },
    };
    for (const [what, ask] of Object.entries(all)) expect([what, bad, await Promise.resolve().then(ask).then(() => "went", (e: Error) => e.message)]).toEqual([what, bad, "not a plain name in an object's key"]);
  }
  expect(readFileSync(outside, "utf8")).toBe("not an object");
  expect(files(dir)).toEqual([]);
});

test("files and their folders are the service's user's alone, and a folder emptied goes", async () => {
  const dir = newDir();
  const store = diskStore(dir, PEER_KEY);
  await store.put(at("a/b/c"), "x", TYPE);
  const mode = (path: string) => (statSync(join(dir, path)).mode & 0o777).toString(8);
  expect([mode("objects"), mode("tmp"), mode(`objects/t/${TEAM}/a/b`), mode(`objects/${at("a/b/c")}`)]).toEqual(["700", "700", "700", "600"]);
  // A key that is a folder of others' holds no object, nor does one past a file.
  expect([await store.get(at("a/b")), await store.size(at("a/b")), await store.get(at("a/b/c/d")), await store.range(at("a/b"), 0, 1)]).toEqual([undefined, undefined, undefined, undefined]);
  await store.delete(at("a/b"));
  await store.put(at("a/z"), "x", TYPE);
  await store.delete(at("a/b/c"));
  expect(existsSync(join(dir, "objects", at("a/b")))).toBe(false);
  await store.delete(at("a/z"));
  await store.delete(at("a/z"));
  expect(readdirSync(join(dir, "objects"))).toEqual([]);
});

test("a key that is a folder of others' holds nothing to delete where the system says EPERM of it, and a file it says that of is a failure", async () => {
  const store = diskStore(newDir(), PEER_KEY);
  await store.put(at("a/b"), "x", TYPE);
  const refused = spyOn(fs, "unlink").mockImplementation(() => Promise.reject(Object.assign(new Error("not permitted"), { code: "EPERM" })));
  try {
    await store.delete(at("a"));
    await expect(store.delete(at("a/b"))).rejects.toThrow("not permitted");
    expect(refused).toHaveBeenCalledTimes(2);
  } finally {
    refused.mockRestore();
  }
  expect(text(await store.get(at("a/b")))).toBe("x");
});

test("objects are listed in the order of their keys, as a bucket lists them", async () => {
  const store = diskStore(newDir(), PEER_KEY);
  const keys = ["a/1", "a-b", "a0", "b/c/d", "b/c-", "Z"].map(at);
  await Promise.all(keys.map((k) => store.put(k, k, TYPE)));
  const listed = [];
  for await (const o of store.list(`t/${TEAM}/`)) listed.push([o.key, o.bytes, Math.abs(Date.now() - (o.modifiedMs ?? 0)) < 60_000]);
  expect(listed).toEqual([...keys].sort().map((k) => [k, k.length, true]));
  for await (const _ of store.list(`t/${OTHER}/`)) throw new Error("another's");
});

for (const code of ["EEXIST", "ENOENT"]) {
  test(`a save retries when deleting the last file removes its folder during mkdir (${code})`, async () => {
    const store = diskStore(newDir(), PEER_KEY);
    await store.put(at("one/a"), "a", TYPE);
    const mkdir = spyOn(fs, "mkdir").mockImplementationOnce(async () => {
      // The folder existed when recursive mkdir started, but is gone by the time it checks it.
      await store.delete(at("one/a"));
      throw Object.assign(new Error(code), { code });
    });
    try {
      await store.put(at("one/b"), "b", TYPE);
      expect(mkdir).toHaveBeenCalledTimes(2);
    } finally {
      mkdir.mockRestore();
    }
    expect(text(await store.get(at("one/b")))).toBe("b");
  });
}

test("two writers of the same file at the same moment both succeed, including through EEXIST on mkdir", async () => {
  const dir = newDir();
  const a = diskStore(dir, PEER_KEY);
  const b = diskStore(dir, PEER_KEY);
  await Promise.all([a.put(at("same/file"), "first", TYPE), b.put(at("same/file"), "second", TYPE)]);
  expect(["first", "second"]).toContain(text(await a.get(at("same/file"))) ?? "");
  expect(readdirSync(join(dir, "tmp"))).toEqual([]);

  // Even when mkdir reports EEXIST because another writer created the folder at the same moment, both writes succeed.
  const mkdir = spyOn(fs, "mkdir").mockImplementationOnce(async () => {
    throw Object.assign(new Error("EEXIST"), { code: "EEXIST" });
  });
  try {
    await Promise.all([a.put(at("same/file"), "third", TYPE), b.put(at("same/file"), "fourth", TYPE)]);
    expect(mkdir.mock.calls.length).toBeGreaterThanOrEqual(3);
  } finally {
    mkdir.mockRestore();
  }
  expect(["third", "fourth"]).toContain(text(await a.get(at("same/file"))) ?? "");
  expect(readdirSync(join(dir, "tmp"))).toEqual([]);
});

test("a save fails without retrying when a file stands in the way of its folder", async () => {
  const dir = newDir();
  const store = diskStore(dir, PEER_KEY);
  await store.put(at("one"), "kept", TYPE);
  const mkdir = spyOn(fs, "mkdir");
  const said = spyOn(console, "error").mockImplementation(() => {});
  try {
    await expect(store.put(at("one/b"), "b", TYPE)).rejects.toMatchObject({ code: "failed" });
    expect(mkdir).toHaveBeenCalledTimes(1);
    expect(said).toHaveBeenCalledWith("object store: put failed (EEXIST)");
  } finally {
    mkdir.mockRestore();
    said.mockRestore();
  }
  expect(text(await store.get(at("one")))).toBe("kept");
  expect(readdirSync(join(dir, "tmp"))).toEqual([]);
});

test("of writes over one version at once, one lands; puts and deletes of a folder's only file never lose one another", async () => {
  const dir = newDir();
  const store = diskStore(dir, PEER_KEY);
  const race = async (over: string | null) => {
    const out = await Promise.allSettled(Array.from({ length: 10 }, (_, i) => store.putOver(at("doc"), `${over} ${i}`, TYPE, over)));
    const won = out.flatMap((o) => (o.status === "fulfilled" ? [o.value] : []));
    expect(won.length).toBe(1);
    expect(out.filter((o) => o.status === "rejected" && o.reason instanceof Overtaken).length).toBe(9);
    expect((await store.tagged(at("doc")))?.tag).toBe(won[0] as string);
    expect(await store.tag(at("doc"))).toBe(won[0] as string);
    return won[0] as string;
  };
  await race(await race(null));
  await expect(store.putOver(at("none"), "x", TYPE, '"other"')).rejects.toBeInstanceOf(Overtaken);
  expect(await store.tagged(at("none"))).toBeUndefined();
  for (let i = 0; i < 50; i++) {
    await store.put(at("one/a"), "a", TYPE);
    await Promise.all([store.delete(at("one/a")), store.put(at("one/b"), "b", TYPE)]);
    expect(await store.size(at("one/b"))).toBe(1);
    await store.delete(at("one/b"));
  }
  expect(readdirSync(join(dir, "tmp"))).toEqual([]);
});

test("the setting: an absolute folder, and one place for files", () => {
  expect(() => diskStore("stored", PEER_KEY)).toThrow("OBJECTS_DIR is not an absolute path");
  const file = join(newDir(), "file");
  writeFileSync(file, "");
  expect(() => diskStore(file, PEER_KEY)).toThrow("OBJECTS_DIR can't be used (");
  const start = (vars: Record<string, string | undefined>) => {
    const restore = envPatch({ OBJECTS_DIR: undefined, OBJECTS_ENDPOINT: undefined, ...vars });
    try {
      openStore({ config: { peerKey: PEER_KEY } } as unknown as Service);
      return "started";
    } catch (error) {
      return (error as Error).message;
    } finally {
      restore();
    }
  };
  expect(start({ OBJECTS_DIR: file })).toStartWith("the folder for stored files: OBJECTS_DIR can't be used (");
  expect(start({ OBJECTS_DIR: newDir(), OBJECTS_ENDPOINT: "https://store.example" })).toBe("the folder for stored files: OBJECTS_DIR and OBJECTS_ENDPOINT are both set: files are kept in one place");
  expect(start({ OBJECTS_DIR: newDir() })).toBe("started");
  // Neither is no reason not to start: what needs no bytes still works.
  expect(start({})).toBe("started");
});

describe("addresses", () => {
  const dir = newDir();
  const store = diskStore(dir, PEER_KEY);
  const body = "0123456789".repeat(10);
  const PAGE = 'attachment; filename="page.html"';
  const tokenOf = (url: string) => url.slice(url.lastIndexOf("/") + 1);
  const ask = async (url: string, init: RequestInit = {}, team = TEAM, from = store) => (await from.answer?.(new Request("http://x/files/x", init), team, tokenOf(url))) as Response;
  const putUrl = (name: string, length: number, seconds = 60) => store.putAddress(at(name), length, new Date(), seconds, async () => "http://x");
  beforeAll(() => store.put(at("page"), body, "text/html"));

  test("a file is answered as bytes to save, never as a page", async () => {
    const url = store.getAddress(at("page"), 60, PAGE);
    expect(url).toStartWith("files/");
    const got = await ask(url);
    expect(got.status).toBe(200);
    expect(Object.fromEntries(got.headers)).toEqual({
      "accept-ranges": "bytes",
      "cache-control": "private, no-store",
      "content-disposition": PAGE,
      "content-length": "100",
      "content-security-policy": "sandbox; default-src 'none'",
      "content-type": "application/octet-stream",
      "x-content-type-options": "nosniff",
    });
    expect(await got.text()).toBe(body);
    expect(() => store.getAddress(at("page"), 60, "inline")).toThrow("only ever handed out to be saved");
    expect((await ask(store.getAddress(at("gone"), 60, PAGE))).status).toBe(404);
  });

  test("a range is answered alone, one past the end refused, one it doesn't serve as the whole file", async () => {
    const url = store.getAddress(at("page"), 60, PAGE);
    const range = async (header: string) => {
      const got = await ask(url, { headers: { range: header } });
      return [got.status, got.headers.get("content-range"), got.headers.get("content-length"), await got.text()];
    };
    expect(await range("bytes=95-")).toEqual([206, "bytes 95-99/100", "5", "56789"]);
    expect(await range("bytes=0-0")).toEqual([206, "bytes 0-0/100", "1", "0"]);
    expect(await range("bytes=98-500")).toEqual([206, "bytes 98-99/100", "2", "89"]);
    expect(await range("bytes=-3")).toEqual([206, "bytes 97-99/100", "3", "789"]);
    expect(await range("bytes=-500")).toEqual([206, "bytes 0-99/100", "100", body]);
    for (const past of ["bytes=100-", "bytes=100-200", "bytes=-0"]) expect(await range(past)).toEqual([416, "bytes */100", null, ""]);
    for (const other of ["bytes=0-1,3-4", "bytes=-", "bytes=5-2", "lines=1-2"]) expect(await range(other)).toEqual([200, null, "100", body]);
  });

  test("one altered, expired, used the other way, on another team's address or signed by another service is refused", async () => {
    const url = store.getAddress(at("page"), 60, PAGE);
    const [said = "", signature = ""] = tokenOf(url).split(".");
    const saying = (change: object) => `files/${Buffer.from(JSON.stringify({ ...(JSON.parse(Buffer.from(said, "base64url").toString()) as object), ...change })).toString("base64url")}.${signature}`;
    expect((await ask(saying({}))).status).toBe(200);
    const refused: Record<string, Promise<Response>> = {
      "another key": ask(saying({ key: at("other") })),
      "a longer time": ask(saying({ untilMs: Date.now() + 1e9 })),
      "another name": ask(saying({ for: "inline" })),
      "the other way": ask(saying({ method: "PUT", for: 1 }), { method: "PUT", body: "x" }),
      "a read's, written to": ask(url, { method: "PUT", body: "x" }),
      "a write's, read": ask(await putUrl("page", 1)),
      "a delete": ask(url, { method: "DELETE" }),
      "no signature": ask(`files/${said}`),
      "another signature": ask(`files/${said}.${Buffer.alloc(32).toString("base64url")}`),
      "a part more": ask(`${url}.x`),
      nothing: ask("files/"),
      expired: ask(store.getAddress(at("page"), 0, PAGE)),
      "another team's address": ask(url, {}, OTHER),
      "another service's": ask(diskStore(newDir(), "another secret of 32 characters.").getAddress(at("page"), 60, PAGE)),
    };
    for (const [why, answer] of Object.entries(refused)) expect([why, (await answer).status]).toEqual([why, 403]);
    // One made before a restart holds after it.
    expect((await ask(url, {}, TEAM, diskStore(dir, PEER_KEY))).status).toBe(200);
  });

  test("a write takes its one length to its one key, whole or not at all", async () => {
    const url = await putUrl("sent", 5);
    expect(url).toStartWith("http://x/files/");
    const put = async (of: string, given: string | ReadableStream<Uint8Array> | null) => (await ask(of, { method: "PUT", body: given })).status;
    const chunked = (...parts: string[]) => streamOf(parts.map((p) => Buffer.from(p)));
    for (const other of ["four", "sixsix", chunked("si", "xsix"), chunked("fo", "ur"), null]) expect(await put(url, other)).toBe(403);
    expect(await store.get(at("sent"))).toBeUndefined();
    expect(await put(url, "bytes")).toBe(200);
    expect(await put(url, chunked("oth", "er"))).toBe(200);
    expect(text(await store.get(at("sent")))).toBe("other");
    expect(await put(await putUrl("late", 5, 0), "bytes")).toBe(403);
    expect(await put(await putUrl("empty", 0), null)).toBe(200);
    expect(await store.size(at("empty"))).toBe(0);
    // A sender that stops half-way.
    const cut = new ReadableStream<Uint8Array>({
      pull(c) {
        c.enqueue(Buffer.from("by"));
        c.error(new Error("gone"));
      },
    });
    const said = spyOn(console, "error").mockImplementation(() => {});
    expect(await put(await putUrl("cut", 5), cut)).toBeOneOf([403, 500]);
    said.mockRestore();
    expect(await store.get(at("cut"))).toBeUndefined();
    expect(readdirSync(join(dir, "tmp"))).toEqual([]);
  });
});

describe("through an instance", () => {
  const folder = folderStandIn();
  let restore = () => {};
  let db: TestDb;
  let a: string;
  let one: Instance;
  let two: Instance;
  beforeAll(async () => {
    restore = envPatch(folder.env());
    ({ db, a, one, two } = await startTeamPair());
  });
  afterAll(async () => {
    await stopCluster(db, one, two);
    restore();
    folder.stop();
  });

  test("a file sent in chat is fetched from the workspace's own address, on from a byte too", async () => {
    const person = await mcpClient([one.httpPort, two.httpPort], "a", await key(db, a, "desk", { role: "admin", human: true }));
    const { projectRef } = await project(db, a, "m1", "p1");
    const page = `<script>alert(1)</script>${"é".repeat(200_000)}`;
    const put = await person.call<AttachmentPutOutput>("attachment_put", { name: "page ü.txt", mime: "text/plain", dataB64: Buffer.from(page).toString("base64") });
    const link = await person.call<AttachmentLinkOutput>("attachment_link", { projectRef, attachmentId: put.attachmentId });
    expect(link.url).toMatch(/^files\/[\w-]+\.[\w-]+$/);
    // As an app reads it: against the address it dialled.
    const get = (team: string, headers: Record<string, string> = {}, path = link.url) => fetch(new URL(path, `http://127.0.0.1:${two.httpPort}/app`), { headers: { host: `${team}.fleetd.test`, ...headers } });
    const whole = await get("a");
    expect([whole.status, whole.headers.get("content-type"), whole.headers.get("content-length")]).toEqual([200, "application/octet-stream", String(put.bytes)]);
    expect(whole.headers.get("content-disposition")).toBe(`attachment; filename="page _.txt"; filename*=UTF-8''page%20%C3%BC.txt`);
    expect(whole.headers.get("content-security-policy")).toBe("sandbox; default-src 'none'");
    expect(await whole.text()).toBe(page);
    const rest = await get("a", { range: "bytes=300000-" });
    expect([rest.status, rest.headers.get("content-range")]).toEqual([206, `bytes 300000-${put.bytes - 1}/${put.bytes}`]);
    expect(Buffer.from(await rest.arrayBuffer()).equals(Buffer.from(page).subarray(300_000))).toBe(true);
    expect((await get("a", {}, `${link.url.slice(0, -1)}`)).status).toBe(403);
    expect((await get("b")).status).toBe(404);
  });

  test("the largest piece a machine sends lands through the workspace's own address, and no longer one", async () => {
    const piece = new Uint8Array(16 * 1024 * 1024).fill(7);
    const store = diskStore(folder.dir, PEER_KEY);
    const url = await store.putAddress(`t/${a}/piece`, piece.length, new Date(), 60, async () => `http://127.0.0.1:${one.httpPort}`);
    const put = async (body: Uint8Array<ArrayBuffer>) => (await fetch(url, { method: "PUT", body, headers: { host: "a.fleetd.test" } })).status;
    expect(await put(new Uint8Array(piece.length + 1))).toBe(403);
    expect(await store.size(`t/${a}/piece`)).toBeUndefined();
    expect(await put(piece)).toBe(200);
    expect(await store.size(`t/${a}/piece`)).toBe(piece.length);
    expect(folder.unfinished()).toEqual([]);
  });

  test("a workspace closed because a move into it stopped takes the pieces of the move made again, and nothing else", async () => {
    const id = await team(db, "stopped-move");
    await db.admin.begin(async (tx) => {
      await tx`select set_config('fleetd.team', ${id}, true)`;
      await tx`insert into people (person_id, name, role, created_ms) values ('P-owner', 'Ada', 'owner', 1)`;
    });
    const secret = await key(db, id, "desk", { role: "admin", human: true, person: "P-owner" });
    await one.service.db.transaction(id, async (tx) => {
      await close(tx, id);
      await stop(tx, id);
    });
    await tell(one.service, { team: id, state: "stopped" });
    const ask = (path: string, init: RequestInit = {}) => fetch(`http://127.0.0.1:${one.httpPort}${path}`, { ...init, headers: { host: "stopped-move.fleetd.test", authorization: `Bearer ${secret}` } });
    const begun = await ask("/transfer/v1/imports", { method: "POST" });
    expect(begun.status).toBe(201);
    const { runId } = (await begun.json()) as { runId: string };
    const piece = "a piece of it";
    const bytes = JSON.stringify({ bytes: piece.length });
    const { url } = (await (await ask(`/transfer/v1/imports/${runId}/1/url`, { method: "POST", body: bytes })).json()) as { url: string };
    expect((await ask(new URL(url).pathname, { method: "PUT", body: piece })).status).toBe(200);
    expect((await ask(`/transfer/v1/imports/${runId}/1/done`, { method: "POST", body: bytes })).status).toBe(200);
    const altered = await ask(`${new URL(url).pathname}x`, { method: "PUT", body: piece });
    expect([altered.status, await altered.text()]).toEqual([403, expect.stringContaining("has expired, or was never given out")]);
    const other = await ask("/mcp", { method: "POST" });
    expect([other.status, await other.text()]).toEqual([403, expect.stringContaining("stopped before its end")]);
  });
});
