// The engine's start stands alone: an instance starts on its own configuration (src/config.ts) with nothing plugged in.
import { expect, test } from "bun:test";
import { type Env, configFromEnv } from "../src/config.ts";
import { start } from "../src/instance.ts";
import { AREAS, database, masterKeyFile, MIGRATIONS, PEER_KEY } from "./harness.ts";

test("an instance starts on the engine's configuration alone", async () => {
  const [db, key] = [await database(), masterKeyFile()];
  try {
    const env: Env = { DATABASE_URL: db.pooledUrl, DATABASE_DIRECT_URL: db.directUrl, PEER_KEY, MASTER_KEY_FILE: key.path, HTTP_ADDR: "127.0.0.1:0", PEER_ADDR: "127.0.0.1:0", INSTANCE_NAME: "alone" };
    expect(() => configFromEnv(env)).toThrow("BASE_DOMAIN is not set");
    const config = configFromEnv({ ...env, BASE_DOMAIN: "hub.example" });
    expect(config).toMatchObject({ baseDomain: "hub.example", name: "alone" });
    expect(configFromEnv(env, { baseDomain: "Fleet.example" })).toMatchObject({ baseDomain: "fleet.example" });
    const instance = await start(config, { areas: AREAS, migrations: MIGRATIONS, timers: false });
    try {
      expect((await fetch(`http://127.0.0.1:${instance.httpPort}/healthz`)).status).toBe(200);
    } finally {
      await instance.stop();
    }
  } finally {
    key.remove();
    await db.drop();
  }
});
