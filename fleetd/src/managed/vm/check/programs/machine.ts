// The machine's program for the check of the coding programs: the real one (../../guest/main.ts) with the driver's
// real table, so a row of ../rows.ts starts the program exactly as an agent's does. The programs' own files are on
// the machine's disk before it starts (./run.ts fetched them and checked their sums), since the check's machine
// has no way to their makers; the machine's own installer still checks each against its pinned sum before a pair
// is made.
//
// One more port, on which the machine says what the box of an agent's program has of a network: no box can say
// that of itself.
import { programs } from "../../../driver/index.ts";
import { ensureProgram } from "../../../programs.ts";
import { main } from "../../guest/main.ts";
import { DATA, listen, run } from "../../guest/machine.ts";
import { CHECK_PORT } from "../walls.ts";
import { type Network, network } from "./door.ts";

await main({
  programs,
  ensure: async (name) => {
    // The disk was filled by whoever ran the check: a program's files are the machine's own, as its installer leaves them.
    run(["chown", "-R", "0:0", `${DATA}/programs/${name}`]);
    await ensureProgram(name as keyof typeof programs);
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
