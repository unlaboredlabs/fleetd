import { expect, spyOn, test } from "bun:test";
import type { Grant, TimingsGetOutput } from "../src/shared/contracts.ts";
import { refusal, testHub } from "./people-kit.ts";

test("an app's sections: a slow one is kept with the calls it waited for, names only; people read them as admins, agents with admin on every machine", async () => {
  const logged: string[] = [];
  const info = spyOn(console, "info").mockImplementation((line: unknown) => void logged.push(String(line)));
  const kit = testHub();
  const laptop = kit.device();
  const out = await kit.call<{ kept: number }>(laptop, "timings_report", {
    sections: [
      { name: "settings.bot.setup", ms: 2400, calls: [{ tool: "project_settings_get", ms: 2390, rid: "k3j2" }, { tool: "no_such_tool", ms: 5000 }] },
      { name: "settings.bot.ai", ms: 120 },
    ],
  });
  expect(out.kept).toBe(1);
  expect(logged).toEqual([`slow section {"section":"settings.bot.setup","ms":2400,"waited":"project_settings_get 2390 ms (k3j2)"}`]);
  // A section's name is a name, never what a person typed.
  await expect(kit.call(laptop, "timings_report", { sections: [{ name: "Fix the login page", ms: 400 }] })).rejects.toThrow();

  const read = await kit.call<TimingsGetOutput>(kit.agent(), "timings_get", { what: "section" });
  expect(read.slowest).toEqual([
    { what: "section", name: "settings.bot.setup", at: expect.any(String), ms: 2400, calls: [{ tool: "project_settings_get", ms: 2390, rid: "k3j2" }] },
  ]);
  expect(read.counts.map((c) => [c.name, c.count, c.slow])).toEqual([
    ["settings.bot.setup", 1, 1],
    ["settings.bot.ai", 1, 0],
  ]);
  expect((await kit.call<TimingsGetOutput>(laptop, "timings_get", {})).slowest).toHaveLength(1);
  const member = kit.device([{ role: "operate", machines: "*" }], undefined, "member's laptop");
  expect((await refusal(kit.call(member, "timings_get", {}))).code).toBe("forbidden");
  // An agent's key reads them on the same terms: admin on every machine, never on one, never less.
  for (const grants of [[{ role: "admin", machines: ["devbox"] }], [{ role: "operate", machines: "*" }], [{ role: "read", machines: "*" }]] as Grant[][]) {
    const refused = await refusal(kit.call(kit.agent(grants), "timings_get", {}));
    expect([refused.code, refused.message]).toEqual(["forbidden", "The slowest sections and calls are workspace-wide: an agent's key needs Admin on every machine."]);
  }
  info.mockRestore();
  kit.hub.db.close();
});
