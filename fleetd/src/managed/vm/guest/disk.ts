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
  let freeing: Promise<boolean> | undefined;
  const free = () => (freeing ??= repos.free(0).finally(() => { freeing = undefined; }));
  setInterval(() => {
    if (!freeing && repos.used().free - disks.pending < ADMIT && repos.reclaimable()) void free().catch((e) => console.warn(String(e)));
  }, 500).unref();
  const space = (): Space => {
    const { free, total, copies } = repos.used();
    const available = free + repos.reclaimable() - disks.pending;
    const diskMb = available >= ADMIT ? Math.floor(available / MB) : 0;
    const agents = readdirSync(`${DATA}/agents`).reduce((n, file) => n + (statSync(`${DATA}/agents/${file}`, { throwIfNoEntry: false })?.blocks ?? 0) * 512, 0);
    const reposMb = Math.floor(copies.reduce((n, c) => n + c.bytes, 0) / MB);
    return { diskMb, disk: { sizeMb, agentMb, usedMb: Math.floor((total - free) / MB), freeMb: Math.floor(free / MB), reposMb, agentsMb: Math.floor(agents / MB) } };
  };
  const admit = async () => {
    if (!(await free())) throw Object.assign(new Error("This machine's disk is full. Try another machine."), { why: "room" });
  };
  return { diskGb: agentMb / 1024, admit, space };
}

type Mounted = { file: string; reserve: string; normal: number; root: number };

/** Divide the room above the saving line between all mounted disks. The kernel enforces each share even if
 * all the agents write at once between readings. No space is allocated until somebody actually writes. */
export class Disks {
  readonly #mounted = new Map<string, Mounted>();
  /** Promised to mounted disks, but not yet counted against free space on the machine. */
  pending = 0;

  constructor() {
    setInterval(() => this.#share(), 200).unref();
  }

  mount(path: string, file: string, device: string): void {
    // No bigalloc: a cluster is one filesystem block. reserved_clusters holds back even root, whereas the
    // blocks reserved by mkfs -m are the helper's to save with. Read both anew on each mount.
    const reserve = `/sys/fs/ext4/${device.slice(5)}/reserved_clusters`;
    const normal = Number(readFileSync(reserve, "utf8"));
    const { bfree, bavail } = statfsSync(path);
    this.#mounted.set(path, { file, reserve, normal, root: bfree - bavail - normal });
    this.#share();
  }

  unmount(path: string): void {
    this.#mounted.delete(path);
    this.#share();
  }

  #share(): void {
    this.pending = 0;
    if (!this.#mounted.size) return;
    const disks = [...this.#mounted].map(([path, disk]) => {
      const { bfree, bsize } = statfsSync(path);
      const { size, blocks } = statSync(disk.file);
      // Count dirty data before it reaches the loop file, and metadata (including inode tables yet to be
      // initialised). The helper's remaining root blocks are already promised too.
      this.pending += Math.max(0, size - bfree * bsize - blocks * 512) + Math.min(bfree, disk.root) * bsize;
      return { ...disk, bfree, bsize };
    });
    const data = statfsSync(DATA);
    const each = Math.max(0, data.bavail * data.bsize - SAVE - this.pending) / disks.length;
    for (const { reserve, normal, root, bfree, bsize } of disks) {
      writeFileSync(reserve, String(Math.max(normal, bfree - root - Math.floor(each / bsize))));
    }
  }
}
