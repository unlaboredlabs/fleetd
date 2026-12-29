// The command door's far side: every command a coding program starts in its box is the stand-in shell
// (../native/shell.c), which runs nothing and asks here instead. What is done with a command (where it runs, whether
// it waits) is the caller's: this only speaks the shell's frames, which are nobody else's business.
import { chmodSync, rmSync } from "node:fs";
import { createServer } from "node:net";

/** What a program asked to run: `exe` is the path it started, `argv` its arguments with argv[0] as it gave it. */
export type Asked = {
  exe: string;
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  /** The program gave the command a terminal, of this size. */
  tty?: { rows: number; cols: number };
};
/** What the program gets back. `exit` ends it: the shell ends with that code. */
export type Answer = { out(bytes: Uint8Array): void; err(bytes: Uint8Array): void; exit(code: number): void; grok(): void };
/**
 * What the program does to the command while it runs. While a promise `input` returned is open nothing more is read
 * from that shell, so a program that writes faster than the command takes is held back itself. `closed`: the shell
 * went away before `exit`. That is the program stopping the command only if the program still lives: one whose
 * box died closes every shell too.
 */
export type Told = {
  input?(bytes: Uint8Array): void | Promise<void>;
  end?(): void;
  signal?(number: number): void;
  resize?(rows: number, cols: number): void;
  closed?(): void;
};

const FROM = { exe: 1, arg: 2, variable: 3, cwd: 4, tty: 5, go: 6, input: 7, end: 8, signal: 9, size: 10 } as const;
const TO = { out: 16, err: 17, exit: 18, grok: 19 } as const;
/** No argument or variable is longer (the kernel's own limit for one is far below). */
const MOST = 16 << 20;

/** Listens at `path` (the pair's `doors.commands`); resolves once a shell can connect. */
export function serveCommands(path: string, handle: (asked: Asked, answer: Answer) => Told): Promise<{ close(): void }> {
  const server = createServer((socket) => {
    const asked: Asked = { exe: "", argv: [], cwd: "/", env: {} };
    let told: Told | undefined;
    let over = false;
    let held = false;
    let buffered: Buffer = Buffer.alloc(0);
    const send = (type: number, bytes: Uint8Array) => {
      if (over || socket.destroyed) return;
      const head = Buffer.alloc(5);
      head.writeUInt8(type, 0);
      head.writeUInt32BE(bytes.length, 1);
      socket.write(head);
      socket.write(bytes);
    };
    const answer: Answer = {
      grok: () => send(TO.grok, new Uint8Array()),
      out: (bytes) => send(TO.out, bytes),
      err: (bytes) => send(TO.err, bytes),
      exit: (code) => {
        send(TO.exit, Uint8Array.of(code & 255));
        over = true;
        socket.end();
      },
    };
    const take = () => {
      while (!held && !over && buffered.length >= 5) {
        const length = buffered.readUInt32BE(1);
        if (length > MOST) return socket.destroy();
        if (buffered.length < 5 + length) return;
        const type = buffered.readUInt8(0);
        const bytes = buffered.subarray(5, 5 + length);
        buffered = buffered.subarray(5 + length);
        if (type === FROM.exe) asked.exe = bytes.toString();
        else if (type === FROM.arg) asked.argv.push(bytes.toString());
        else if (type === FROM.variable) {
          const text = bytes.toString();
          const cut = text.indexOf("=");
          if (cut > 0) asked.env[text.slice(0, cut)] = text.slice(cut + 1);
        } else if (type === FROM.cwd) asked.cwd = bytes.toString();
        else if (type === FROM.tty && length === 4) asked.tty = { rows: bytes.readUInt16BE(0), cols: bytes.readUInt16BE(2) };
        else if (type === FROM.go) told ??= handle(asked, answer);
        else if (type === FROM.end) told?.end?.();
        else if (type === FROM.signal && length === 1) told?.signal?.(bytes.readUInt8(0));
        else if (type === FROM.size && length === 4) told?.resize?.(bytes.readUInt16BE(0), bytes.readUInt16BE(2));
        else if (type === FROM.input) {
          const wait = told?.input?.(Uint8Array.from(bytes));
          if (wait) {
            held = true;
            socket.pause();
            void wait.catch(() => {}).then(() => {
              held = false;
              socket.resume();
              take();
            });
          }
        }
      }
    };
    socket.on("data", (chunk: Buffer) => {
      buffered = buffered.length ? Buffer.concat([buffered, chunk]) : chunk;
      take();
    });
    socket.on("error", () => {});
    socket.on("close", () => {
      if (!over) told?.closed?.();
      over = true;
    });
  });
  rmSync(path, { force: true });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => {
      // Open to the box's user; the folder it lies in is shown to that one box only.
      chmodSync(path, 0o666);
      // The path goes with the door: a shell that comes later finds nobody, not a door nobody answers.
      resolve({
        close: () => {
          server.close();
          rmSync(path, { force: true });
        },
      });
    });
  });
}
