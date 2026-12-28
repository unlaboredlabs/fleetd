// The machine's program for the check of the coding programs: the real one (../../guest/main.ts) with the driver's
// real table, so a row of ../rows.ts starts the program exactly as an agent's does. The programs' own files are on
// the machine's disk before it starts (./run.ts fetched them and checked their sums), since the check's machine
// has no way out; the machine's own installer still checks each against its pinned sum before a pair is made.
//
// One more row: a stand-in for Claude Code in Claude Code's own box, run by the image's Bun, for as long as the
// real program may not run here. And one more port, on which the machine says what the box of an agent's program
// has of a network: no box can say that of itself.
import { programs } from "../../../driver/index.ts";
import { ensureProgram } from "../../../programs.ts";
import { main } from "../../guest/main.ts";
import { DATA, listen, run } from "../../guest/machine.ts";
import { CHECK_PORT } from "../walls.ts";
import { type Network, network } from "./door.ts";

const real = (name: string): name is keyof typeof programs => name in programs;
await main({
  programs: { ...programs, "claude-stand-in": { ...programs.claude, name: "claude-stand-in", files: "/usr/local/bin", start: "bun" } },
  ensure: async (name) => {
    if (!real(name)) return;
    // The disk was filled by whoever ran the check: a program's files are the machine's own, as its installer leaves them.
    run(["chown", "-R", "0:0", `${DATA}/programs/${name}`]);
    await ensureProgram(name);
  },
});
await listen(CHECK_PORT, (socket) => {
  let asked = "";
  socket.on("error", () => {}).on("data", (chunk) => {
    if (!(asked += chunk).includes("\n")) return;
    let answer: Network;
    try {
      answer = network(asked.trim());
    } catch (error) {
      answer = { error: error instanceof Error ? error.message : String(error) };
    }
    socket.end(`${JSON.stringify(answer)}\n`);
  });
});
