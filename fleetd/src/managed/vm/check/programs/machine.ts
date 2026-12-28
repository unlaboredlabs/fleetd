// The machine's program for the check of the coding programs: the real one (../../guest/main.ts) with the driver's
// real table, so a row of ../rows.ts starts the program exactly as an agent's does. The programs' own files are on
// the machine's disk before it starts (./run.ts fetched them and checked their sums), since the check's machine
// has no way out; the machine's own installer still checks each against its pinned sum before a pair is made.
//
// One more row: a stand-in for Claude Code in Claude Code's own box, run by the image's Bun, for as long as the
// real program may not run here.
import { programs } from "../../../driver/index.ts";
import { ensureProgram } from "../../../programs.ts";
import { main } from "../../guest/main.ts";
import { DATA, run } from "../../guest/machine.ts";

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
