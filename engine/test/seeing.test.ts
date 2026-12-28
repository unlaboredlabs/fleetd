// Who looks in work with no caller of its own (src/seeing.ts): an area's hooks, and what every bot's callers share.
import { expect, test } from "bun:test";
import type { Area, Service } from "../src/area.ts";
import { forAll, forCaller, hooksForAll, sharedByAll } from "../src/seeing.ts";
import { byBot, byPerson, viewer, viewing } from "../src/viewer.ts";

const ann = byPerson("ann");
const shop = byBot({ machineId: "m1", projectId: "shop" });
const kind = () => viewer()?.kind;

test("a shared object's methods see every bot whoever calls them, and what one starts for a bot sees as the bot", async () => {
  class Computer {
    #calls = 0;
    said: string[] = [];
    launch = () => viewing(shop, () => this.note());
    note(): string {
      this.#calls += 1;
      this.said.push(`${this.#calls} ${kind()}`);
      return String(kind());
    }
    async later(): Promise<string | undefined> {
      await Bun.sleep(1);
      return kind();
    }
    get last(): string | undefined {
      return this.said.at(-1);
    }
  }
  const computer = new Computer();
  const shared = sharedByAll("a computer runs every bot's sessions", computer);
  // The same object: what others keep by it (a WeakMap of its links) is found again from inside and outside.
  expect(shared).toBe(computer);
  expect(shared).toBeInstanceOf(Computer);
  expect(viewing(ann, () => shared.note())).toBe("system");
  expect(await viewing(ann, () => shared.later())).toBe("system");
  expect(viewing(ann, () => kind())).toBe("person");
  expect(shared.last).toBe("1 system");
  // A test's stand-in put in a method's place stays what it is.
  shared.note = () => String(kind());
  expect(viewing(ann, () => shared.note())).toBe("person");
  expect(shared.launch()).toBe("bot");
});

test("an area's hooks run for the whole workspace, its tools and routes untouched", () => {
  const seen: (string | undefined)[] = [];
  const tools = {};
  const area: Area = { name: "test", tools, start: () => void seen.push(kind()), beat: () => void seen.push(kind()) };
  const held = hooksForAll(area);
  viewing(ann, () => void held.start?.({} as Service));
  void (held.beat as unknown as () => void)();
  expect(seen).toEqual(["system", "system"]);
  expect(held.tools).toBe(tools);
  expect(held.drain).toBeUndefined();
  expect(viewing(ann, () => forAll("a sum of every bot's", () => kind())())).toBe("system");
});

test("what a caller sets off and doesn't wait for goes on seeing what they see", async () => {
  expect(await viewing(shop, () => forCaller(async () => (await Bun.sleep(1), kind())))).toBe("bot");
  expect(forCaller(kind)).toBeUndefined();
});
