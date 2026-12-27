import type { Automation } from "fleetd/contracts";

/** The fields a person confirms, as in the hub. A rename is not a change to the request. */
export const revision = (a: Automation) => new Bun.CryptoHasher("sha256")
  .update(JSON.stringify([a.automationId, a.prompt, a.schedule?.cron, a.schedule?.at, a.schedule?.tz]))
  .digest("hex");
