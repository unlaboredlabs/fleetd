import { describe, expect, test } from "bun:test";
import { FakeKeeper, type Faults } from "./fake-managed.ts";
import { alike, useCgroup, setup, tidy } from "./managed_hands_kit.ts";

/** Random runs: a number chooses what happens in one, though never quite when. */
const SEED = Number(process.env.SEED ?? Math.ceil(Math.random() * 1_000_000));
const SEEDS = Number(process.env.SEEDS ?? 3);

describe.skipIf(!useCgroup())("a place where commands run", () => {
  test.each([false, true])("ends as the record has it whatever a bad link does while both sides change the same files, the helper killed as well: %p", async (kills) => {
    console.log(`the random runs are SEED=${SEED} SEEDS=${SEEDS}`);
    for (let seed = SEED; seed < SEED + SEEDS; seed++) {
      let state = seed;
      const random = () => (state = (state * 48_271) % 2_147_483_647) / 2_147_483_647;
      const pick = (n: number) => Math.floor(random() * n);
      const bad: Faults = () => (random() < 0.1 ? (["drop", "repeat", "late", "cut"] as const)[pick(4)] : undefined);
      const at = await setup();
      if (kills) await at.place.close();
      let helper = kills ? await at.helper() : undefined;
      const folder = () => `d${pick(3)}${random() < 0.3 ? `/${pick(4)}` : ""}`;
      const some = () => `${folder()}/${pick(4)}`;
      for (let n = 1; n <= 8; n++) {
        if (random() < 0.2) at.keeper = new FakeKeeper(at.record);
        at.join(bad);
        at.edit({ [at.file(some())]: `edit ${n}`, [at.file(random() < 0.2 ? folder() : some())]: random() < 0.5 ? null : `edit ${n}b` });
        const act = Array.from({ length: 8 }, () => {
          const [a, b, d] = [some(), some(), folder()];
          const acts = [
            `mkdir -p ${d}`,
            `echo ${n} > ${a}`,
            `rm -rf ${d}`,
            `mv ${a} ${b}`,
            `mv ${d} ${folder()}`,
            `rm -f ${a}`,
            `sleep 0.0${pick(9)}`,
            `echo ${n} >> ${a}`,
            `head -c ${pick(300_000)} /dev/zero >> ${a}`,
            `ln -s ${at.file(folder())} ${a}`,
            `chmod 7${pick(8)}0 ${d}`,
            `chmod 7${pick(8)}0 ${a}`,
            `touch -c ${b}`,
            `cp -r ${d} ${b}`,
          ];
          return acts[pick(acts.length)];
        }).join("; ");
        at.begin(`1.${n}`, `exec 2>/dev/null; ${act}; true`);
        await Bun.sleep(pick(120));
        if (random() < 0.5) at.join(bad);
        if (helper && random() < 0.4) {
          helper.kill("SIGKILL");
          await helper.exited;
          helper = await at.helper();
        }
      }
      for (let i = 0; i < 2; i++) {
        at.join();
        for (let n = 1; n <= 8; n++) await at.end(`1.${n}`);
      }
      await alike(at, { seed });
      expect({ seed, ran: new Set(at.ran()).size }).toEqual({ seed, ran: at.ran().length });
      if (process.env.STATS) console.log(seed, at.record.own, [...at.record.refused.values()].map((r) => r.length).join(), [...at.record.ops.values()].map((o) => o.end?.result.how).join());
      await tidy();
    }
  }, SEEDS * 15_000);
});
