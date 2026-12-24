// A bot's Vault (Settings › a bot › Vault): its variables, and who of its agents gets each secret. One every agent
// gets, one kept for the orders that name it with one open order naming it, one kept so that no order names yet, and a
// plain one, which every list shows as it is. Made-up names and fingerprints; no value is in a fixture.
import { answerHub, sam } from "../admin/index.ts";
import { Fixture } from "../kit/fixture.ts";
import { defineGroup } from "../kit/group.ts";
import type { JsonObject } from "../kit/json.ts";

/** The fixtures' storefront bot. */
const BOT = { machineId: "devbox", projectId: "dcffccea-c5a7-40a6-940d-7f70239ffa22" };
const DAY = 86_400_000;
const id = (n: number) => `V${String(n).padStart(32, "0")}`;

const vaultBot = (base: Fixture): Fixture => {
  const f = Fixture.from(base, "vault-bot", "A bot's Vault: secrets every agent gets, and secrets kept for the orders that name them");
  if (f.state.phase === "live") f.state = { ...f.state, features: [...(f.state.features ?? []), "vault", "vault_team"] };
  answerHub(f, sam, true);
  const now = Date.parse(f.now);
  const variable = (n: number, envName: string, daysAgo: number, meta: JsonObject, value?: string): JsonObject => ({
    itemId: id(n),
    kind: "env",
    scope: "project",
    ...BOT,
    label: envName,
    envName,
    ...(value === undefined ? {} : { value }),
    canEdit: true,
    canReveal: true,
    createdMs: now - 30 * DAY,
    updatedMs: now - daysAgo * DAY,
    updatedBy: "human:laptop",
    version: 1,
    meta: { source: { kind: "typed" }, ...meta },
  });
  const items = [
    variable(1, "CI_TOKEN", 12, { secret: true, fingerprint: "5c1e09aa", bytes: 40 }),
    variable(2, "PROD_DEPLOY_KEY", 2, { secret: true, fingerprint: "ab12cd34", bytes: 64, orders: ["W12"] }),
    variable(3, "PAYMENTS_LIVE_KEY", 1, { secret: true, fingerprint: "9f0b77e2", bytes: 32, orders: [] }),
    variable(4, "REGION", 20, { secret: false, bytes: 7 }, "eu-west"),
    variable(5, "SENTRY_DSN", 9, { secret: true, fingerprint: "77aa01bc", bytes: 58 }),
  ];
  f.answer("vault_status", undefined, { hubBoxKey: "k", keyMode: "file", locked: false, keyMissing: false, recoverySaved: true, migration: { done: true, machines: [] } });
  f.answer("vault_list", undefined, { items: [] });
  f.answer("vault_list", BOT, { items });
  const at = (hours: number) => now - hours * 3_600_000;
  const activity: Record<string, JsonObject[]> = {
    [id(2)]: [
      { n: 31, atMs: at(3), action: "deliver", outcome: "ok", machineId: "devbox", data: { names: ["PROD_DEPLOY_KEY"], host: "devbox" } },
      { n: 30, atMs: at(3), action: "named_for_order", outcome: "ok", workstreamId: "W12", data: { names: ["PROD_DEPLOY_KEY"], via: "vault_share" } },
      { n: 24, atMs: at(50), action: "kept_for_orders", outcome: "ok", data: { names: ["PROD_DEPLOY_KEY"] } },
      { n: 9, atMs: now - 30 * DAY, action: "create", outcome: "ok", data: {} },
    ],
  };
  for (const item of items) f.answer("vault_get", { itemId: item["itemId"] as string }, { item, activity: activity[item["itemId"] as string] ?? [] });
  return f;
};

export default defineGroup({
  fixtures: (base) => [vaultBot(base("typical"))],
});
