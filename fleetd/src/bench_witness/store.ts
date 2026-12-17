import { createHash } from "node:crypto";
import { open, readFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual as same } from "node:util";
import { canonical, privateHash, type PrivateAssignment } from "../bench_git/index.ts";
import { requireBench } from "../hub/train/bench_store.ts";
import { Mutex } from "../hub/train/mutex.ts";

export const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
export type Payload = Record<string, unknown>;
export type Row = {
  seq: number; previous: string | null; atMs: number; identitySha256: string; policySha256: string;
  submission: number; event: string; data: Payload;
};

export interface EvidenceSink {
  append(row: Row): Promise<string>;
  read(): Promise<Row[]>;
  retain(name: string, value: Payload | Uint8Array): Promise<string>;
  readRetained(name: string): Promise<Uint8Array>;
}

export function fileSink(directory: string): EvidenceSink {
  const path = join(directory, "events.jsonl");
  async function durable(file: string, bytes: Uint8Array, append = false) {
    const handle = await open(file, append ? "a" : "wx", 0o600);
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally { await handle.close(); }
    const parent = await open(directory, "r");
    try { await parent.sync(); } finally { await parent.close(); }
  }
  return {
    async append(row) {
      await durable(path, Buffer.from(canonical(row) + "\n"), row.seq > 1);
      return privateHash(row);
    },
    async read() {
      const text = await readFile(path, "utf8");
      requireBench(text.endsWith("\n"));
      return text.slice(0, -1).split("\n").map(line => {
        const row = JSON.parse(line);
        requireBench(canonical(row) === line);
        return row;
      });
    },
    async retain(name, value) {
      requireBench(/^[a-z0-9-]+$/.test(name));
      const file = join(directory, name);
      await durable(file, value instanceof Uint8Array ? value : Buffer.from(canonical(value) + "\n"));
      return sha256(await readFile(file));
    },
    async readRetained(name) {
      requireBench(/^[a-z0-9-]+$/.test(name));
      return readFile(join(directory, name));
    },
  };
}

export class Journal {
  private readonly lock = new Mutex();
  private readonly rows: Row[] = [];
  private readonly retained = new Map<string, string>();
  private broken = false;
  private controls = 0;
  controlTip: string | null = null;
  readonly identitySha256: string;

  constructor(private readonly identity: PrivateAssignment, private readonly sink: EvidenceSink) {
    this.identitySha256 = privateHash(identity);
  }

  async retain(name: string, value: Payload | Uint8Array) {
    const digest = value instanceof Uint8Array ? sha256(value) : privateHash(value);
    requireBench(await this.sink.retain(name, structuredClone(value)) === digest);
    this.retained.set(name, digest);
    return digest;
  }

  async inventory() {
    for (const [name, digest] of this.retained) requireBench(sha256(await this.sink.readRetained(name)) === digest);
    return Object.fromEntries(this.retained);
  }

  async verify() {
    requireBench(!this.broken && same(await this.sink.read(), this.rows));
    return privateHash(this.rows);
  }

  async control<T extends Payload>(effect: string, args: Payload, check: () => Promise<void>, run: () => Promise<T>) {
    const seq = ++this.controls;
    const prefix = `control-${seq}`;
    const intentSha256 = await this.retain(`${prefix}-intent`, { seq, effect, args, identitySha256: this.identitySha256,
      previous: this.controlTip, atMs: Date.now() });
    await check();
    const ackSha256 = await this.retain(`${prefix}-ack`, { intentSha256, atMs: Date.now() });
    await check();
    const result = await run();
    this.controlTip = await this.retain(`${prefix}-result`, { intentSha256, ackSha256, result, atMs: Date.now() });
    await check();
    return result;
  }

  record(submission: number, event: string, data: Payload) {
    return this.lock.run(async () => {
      requireBench(!this.broken);
      const last = this.rows.at(-1);
      const row = { seq: this.rows.length + 1, previous: last ? privateHash(last) : null, atMs: Date.now(),
        identitySha256: this.identitySha256, policySha256: this.identity.policySha256, submission, event, data: structuredClone(data) };
      requireBench(row.atMs >= (last?.atMs ?? 0));
      const hash = privateHash(row);
      try {
        requireBench(await this.sink.append(structuredClone(row)) === hash);
        this.rows.push(row);
        await this.verify();
        return hash;
      } catch (error) {
        this.broken = true;
        throw error;
      }
    });
  }
}
