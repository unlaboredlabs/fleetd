// What this program asks of the part that starts virtual machines (../vm), as agreed with it: a machine is one
// hypervisor process of another user, detached, so it outlives this program and `list` finds it again.
//
// Every call but `stop` comes one at a time for a name. `stop` may come at any moment, also while another call for
// that name is still on its way, and wins.

export type VmStart = {
  /** 1 to 32 of [a-z0-9], and the only one of it on the server. All that is made for it is found by it. */
  name: string;
  /** Paths of the pinned files, each shared read-only by every machine. */
  hypervisor: string;
  kernel: string;
  rootImage: string;
  /** The machine's own program, of this build. */
  code: string;
  /** This machine's own disk. An empty one is formatted inside. */
  dataDisk: string;
  memoryMb: number;
  /** The most it may ever be resized to. */
  maxMemoryMb: number;
  cpus: number;
  /** Its network (./net.ts): a tap that is there already, and what the guest sets on its end of it. */
  net?: { tap: string; address: string; gateway: string; dns: string[] };
};

/** Bytes to and from a port inside a machine. */
export type Stream = {
  /** Resolves once the bytes are taken, which is what holds a sender back. Rejects when the stream is over. */
  write(bytes: Uint8Array): Promise<void>;
  /** What comes, in order; the next chunk is read only when it is asked for. Ends when the stream is over. */
  [Symbol.asyncIterator](): AsyncIterator<Uint8Array>;
  close(): void;
};

export interface Vms {
  /** Resolves once the machine says it is ready. A start that fails throws and leaves nothing. */
  start(vm: VmStart): Promise<void>;
  /** Asks for this memory, and returns at once: growing takes a moment, a shrink may never fully happen. */
  resize(name: string, memoryMb: number): Promise<void>;
  /** What it can hold now, confirmed: after a shrink only what the server really has back. */
  memoryMb(name: string): Promise<number>;
  /** After it resolves nothing inside runs. Fine to repeat, as is `resume`. */
  pause(name: string): Promise<void>;
  resume(name: string): Promise<void>;
  /** Stops it and removes all of it but its data disk. Never throws for one that isn't there. */
  stop(name: string): Promise<void>;
  /** Every machine that runs on this server, read from the system and not from what the caller remembers. */
  list(): Promise<{ name: string; paused: boolean }[]>;
  /** A stream to a port the machine's program listens on. */
  connect(name: string, port: number): Promise<Stream>;
}
