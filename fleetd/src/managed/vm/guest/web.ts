// The web door's far side, for a coding program that fetches pages itself. The program has no network: what it
// sends to its proxy (../pair.ts, WEB_URL) arrives here, and each connection it asks for is made by one small
// process on its agent's command box's network (`reach`, ./pairs.ts), so the rules that hold for that box's own
// packets (./machine.ts) hold for these, whatever a name turns out to mean and wherever a page sends the program
// on. This knows no address, good or bad: it only passes bytes between the program and that process.
//
// Only "CONNECT host:port", as a client asks its proxy for an https page: the door reads nothing that passes, and
// never sees a page. Nothing runs while no page is fetched.
import { spawn } from "node:child_process";
import { createServer, type Socket } from "node:net";

/** The most a program's question holds before its empty line, and the most connections one agent has at once. */
const HEAD = 8 << 10;
const MOST = 16;
const ASK = /^CONNECT ([^\s:]+):(\d{1,5}) HTTP\/1\.[01]\r\n/;
/** What socat says (under -d -d) once both of its ends are open. */
const OPEN = "starting data transfer loop";

/** Listens at `path`; resolves once the program's side can connect. `reach`: the words that make one connection. */
export function serveWeb(path: string, reach: (host: string, port: number) => string[]): Promise<{ close(): void }> {
  const open = new Set<Socket>();
  const server = createServer((socket) => {
    socket.on("error", () => {});
    const refuse = (status: string) => void socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    if (open.size >= MOST) return refuse("503 Too Many Connections");
    open.add(socket);
    socket.on("close", () => open.delete(socket));
    let head: Buffer = Buffer.alloc(0);
    const take = (chunk: Buffer) => {
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf("\r\n\r\n");
      if (end < 0) return head.length > HEAD ? refuse("431 Request Header Fields Too Large") : undefined;
      socket.off("data", take).pause();
      const asked = ASK.exec(head.subarray(0, end + 2).toString("latin1"));
      if (!asked) return refuse("405 Method Not Allowed");
      let words: string[];
      try {
        words = reach(asked[1]!, Number(asked[2]));
      } catch {
        return refuse("400 Bad Request");
      }
      const child = spawn(words[0]!, words.slice(1), { env: {}, stdio: ["pipe", "pipe", "pipe"] });
      // Either side may go while the other still writes: what it didn't take is dropped.
      for (const stream of [child.stdin, child.stdout, child.stderr]) stream.on("error", () => {});
      let said = "";
      let through = false;
      child.stderr.on("data", (chunk: Buffer) => {
        if (through || !(said += chunk).includes(OPEN)) return;
        through = true;
        socket.write("HTTP/1.1 200 Connection established\r\n\r\n");
        child.stdin.write(head.subarray(end + 4));
        socket.pipe(child.stdin);
        child.stdout.pipe(socket);
      });
      child.on("error", () => refuse("502 Bad Gateway"));
      child.on("exit", () => (through ? socket.end() : refuse("502 Bad Gateway")));
      socket.on("close", () => child.kill("SIGKILL"));
    };
    socket.on("data", take);
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject).listen(path, () =>
      resolve({
        close: () => {
          server.close();
          for (const socket of open) socket.destroy();
        },
      }),
    );
  });
}
