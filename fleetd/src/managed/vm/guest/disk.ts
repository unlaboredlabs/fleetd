// Each agent has a sparse ext4 disk on the machine's ext4 disk. A write must fail on the inner filesystem:
// by the time the loop device can't write its backing file it's an I/O error, even for an unrelated agent.
import { readdirSync, readFileSync, statfsSync, statSync, writeFileSync } from "node:fs";
import type { Space } from "../../../shared/managed/machine.ts";
import type { Repos } from "../../repo/repos.ts";
import { DATA } from "./machine.ts";

const MB = 2 ** 20;
const SAVE = 1024 * MB;
export const ADMIT = 2048 * MB;

export const diskFull = (e: unknown) => ["ENOSPC", "SQLITE_FULL"].includes((e as NodeJS.ErrnoException)?.code ?? "") || /No space left on device/.test(String(e));

/** Starts and repository fetches leave the same headroom. Reclaim idle copies as agents grow too, before
 * they reach the lower line. A start waits for any eviction already under way. */
export function capacity(repos: Repos, disks: Disks) {
  const sizeMb = Math.floor(Number(readFileSync("/sys/class/block/vdc/size", "utf8")) / 2048);
  const agentMb = Math.min(8192, Math.floor(sizeMb / 2));
  // mkfs writes under 5 MiB even on 8 GiB. Include the helper's 1% in the same decision everywhere.
  const overhead = (8 + Math.ceil(agentMb / 100)) * MB;
  const room = (bytes: number) => {
    const available = bytes - disks.pending - overhead;
    return available >= ADMIT ? Math.floor(available / MB) : 0;
  };
  let freeing: Promise<boolean> | undefined;
  const free = () => (freeing ??= repos.free(overhead).finally(() => { freeing = undefined; }));
  setInterval(() => {
    if (!freeing && !room(repos.used().free) && repos.reclaimable()) void free().catch((e) => console.warn(String(e)));
  }, 500).unref();
  const space = (): Space => {
    const { free, total, copies } = repos.used();
    const diskMb = room(free + repos.reclaimable());
    const agents = readdirSync(`${DATA}/agents`).reduce((n, file) => n + (statSync(`${DATA}/agents/${file}`, { throwIfNoEntry: false })?.blocks ?? 0) * 512, 0);
    const reposMb = Math.floor(copies.reduce((n, c) => n + c.bytes, 0) / MB);
    return { diskMb, disk: { sizeMb, agentMb, usedMb: Math.floor((total - free) / MB), freeMb: Math.floor(free / MB), reposMb, agentsMb: Math.floor(agents / MB) } };
  };
  const admit = async () => {
    if (!room(repos.used().free)) await free();
    if (!room(repos.used().free)) throw Object.assign(new Error("This machine's disk is full. Try another machine."), { why: "room" });
  };
  return { diskGb: agentMb / 1024, admit, space };
}

type Mounted = { file: string; reserve: string; normal: number; root: number; last: number; bfree: number; initial: number };

/** Divide the room above the saving line between all mounted disks. The kernel enforces each share even if
 * all the agents write at once between readings. No space is allocated until somebody actually writes. */
export class Disks {
  readonly #mounted = new Map<string, Mounted>();
  /** Promised to mounted disks, but not yet counted against free space on the machine. */
  pending = 0;

  #timer?: ReturnType<typeof setTimeout>;
  #fastUntil = 0;

  /** A command can spend its share in well under 200 ms. Start checking before its first write. */
  active(): void {
    if (!this.#mounted.size) return;
    const now = performance.now();
    if (now >= this.#fastUntil) {
      clearTimeout(this.#timer);
      this.#timer = setTimeout(() => this.#share(), 10).unref();
    }
    this.#fastUntil = now + 200;
  }

  get count(): number {
    return this.#mounted.size;
  }

  get running(): boolean {
    return this.#timer !== undefined;
  }

  mount(path: string, file: string, device: string): void {
    // No bigalloc: a cluster is one filesystem block. reserved_clusters holds back even root, whereas the
    // blocks reserved by mkfs -m are the helper's to save with. Read both anew on each mount.
    const reserve = `/sys/fs/ext4/${device.slice(5)}/reserved_clusters`;
    const normal = Number(readFileSync(reserve, "utf8"));
    const { bfree, bavail, bsize } = statfsSync(path);
    const initial = bfree * bsize + statSync(file).blocks * 512;
    this.#mounted.set(path, { file, reserve, normal, root: Math.max(0, bfree - bavail - normal), last: normal, bfree, initial });
    this.#share();
  }

  unmount(path: string): void {
    this.#mounted.delete(path);
    this.#share();
  }

  #share(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.pending = 0;
    if (!this.#mounted.size) return;
    try {
      const disks = [...this.#mounted].map(([path, disk]) => {
        const { bfree, bsize } = statfsSync(path);
        // Count only growth since mount that has yet to reach the backing file. Sparse inode tables
        // excluded from bfree on a brand new filesystem are not dirty writes.
        const dirty = Math.max(0, disk.initial - bfree * bsize - statSync(disk.file).blocks * 512);
        // Root may already have spent part of its last allowance. Never grant that part again out of SAVE.
        const saving = Math.max(0, Math.min(disk.root, bfree - disk.last));
        this.pending += dirty + saving * bsize;
        return { path, disk, bfree, bsize, saving };
      });
      const data = statfsSync(DATA);
      const each = Math.max(0, data.bavail * data.bsize - SAVE - this.pending) / disks.length;
      for (const { path, disk, bfree, bsize, saving } of disks) {
        if (bfree < disk.bfree) this.#fastUntil = performance.now() + 200;
        disk.bfree = bfree;
        let limit = Math.max(disk.normal, bfree - saving - Math.floor(each / bsize));
        if (limit === disk.last) continue;
        writeFileSync(disk.reserve, String(limit));
        // A user write between reading bfree and raising reserved_clusters can land below limit + saving.
        // Now that the higher ceiling stops further user writes, pull limit back so root keeps its reserve.
        if (limit > disk.last) {
          const after = statfsSync(path).bfree;
          if (after - saving < limit) writeFileSync(disk.reserve, String((limit = Math.max(disk.normal, after - saving))));
          disk.bfree = after;
        }
        disk.last = limit;
        this.#fastUntil = performance.now() + 200;
      }
    } catch {
      // A disk racing unmount or a transient sysfs error must never end the machine process.
    }
    if (this.#mounted.size) this.#timer = setTimeout(() => this.#share(), performance.now() < this.#fastUntil ? 10 : 200).unref();
  }
}
