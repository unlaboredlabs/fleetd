// What leaves the phone for PostHog (metrics.ts), at the network: nothing from a self-hosted workspace, with the switch
// off or from a build without it, and never the person's words; an error goes with the release and place it happened
// at, the one an earlier run ended on too.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { keeper, type KeptReport } from "./appErrors";
import { allowedEvent, type AppAnalytics, type HubState } from "./desktop";
import { framesOf, phoneMetrics, SCREENS, type Running } from "./metrics";

const GRANT: AppAnalytics = {
  host: "https://eu.i.posthog.com", token: `phc_${"0".repeat(44)}`, test: true,
  distinctId: "10000000-0000-4000-8000-000000000001", workspaceId: "20000000-0000-4000-8000-000000000002",
};
const HUB = "https://devbox.example";
const EMBEDDED: Running = { release: "0.9.47", map: "ios-131" };
const UPDATE: Running = { release: "6e5d8510".repeat(5), map: "0123456789abcdef".repeat(2) };

/** Where iOS keeps an over-the-air bundle, and where Android does; React Native names the script by that path as it is. */
const IOS_UPDATE = `/var/mobile/Containers/Data/Application/11111111-2222-4333-8444-555555555555/Library/Application Support/.expo-internal/${UPDATE.map}.bundle`;
const ANDROID_UPDATE = `/data/user/0/dev.fleetd.app/files/.expo-internal/${UPDATE.map}.bundle`;

/** An error as Hermes throws it in a release: its message, function names and paths can hold anything. */
const failed = (bundle = "/var/mobile/Ada/main.jsbundle"): Error => {
  const error = new TypeError("no meeting with ada@example.org at 9");
  error.stack = [
    "TypeError: no meeting with ada@example.org at 9",
    `    at secretProject (address at ${bundle}:1:4242)`,
    "    at call (native)",
    `    at anonymous (address at ${bundle}:1:77)`,
  ].join("\n");
  return error;
};

interface Sent {
  event: string;
  timestamp: string;
  properties: Record<string, unknown>;
}

/** One phone: its disk and switch outlive a `run`, a start of the app. */
const phone = () => {
  const bodies: string[] = [];
  const urls: string[] = [];
  vi.stubGlobal("fetch", (url: string, init: { body: string }) => {
    urls.push(url);
    bodies.push(init.body);
    return Promise.resolve(new Response());
  });
  const box = { allowed: true, disk: [] as KeptReport[], workspace: [] as object[] };
  const run = (running: Running = EMBEDDED) => {
    const metrics = phoneMetrics({ allowed: () => box.allowed, running: () => running, now: () => Date.now() });
    const errors = keeper({
      load: () => box.disk,
      save: (list) => { box.disk = JSON.parse(JSON.stringify(list)) as KeptReport[]; },
      build: () => ({ platform: "ios", build: "131" }),
      window: () => ({ width: 390, height: 844 }),
      now: () => Date.now(),
      mark: metrics.mark,
      also: metrics.errors,
    });
    let state: HubState = { phase: "connecting", hub: HUB, attempt: 0 };
    return {
      metrics,
      errors,
      open: (cloud: boolean, analytics: AppAnalytics | undefined = GRANT, owner = "ada") => {
        state = { phase: "live", hub: HUB, protocol: 1, ...(analytics === undefined ? {} : { analytics }) };
        metrics.show({ hub: HUB, owner, cloud, state: () => state });
        metrics.live();
        errors.sendTo((list) => {
          box.workspace.push(...list);
          return Promise.resolve(true);
        });
      },
      drop: () => { state = { phase: "connecting", hub: HUB, attempt: 1 }; },
      back: () => { state = { phase: "live", hub: HUB, protocol: 1, analytics: GRANT }; metrics.live(); },
    };
  };
  return {
    box,
    run,
    urls,
    sent: async (): Promise<Sent[]> => {
      await vi.advanceTimersByTimeAsync(5000);
      return bodies.flatMap((b) => (JSON.parse(b) as { batch: Sent[] }).batch);
    },
    raw: () => bodies.join("\n"),
  };
};

const names = (sent: readonly Sent[]) => sent.map((e) => (e.event === "screen_opened" ? `screen ${String(e.properties["screen"])}` : e.event));

beforeEach(() => vi.useFakeTimers({ now: Date.parse("2026-12-24T09:00:00Z") }));
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** Everything a person can do that is counted. */
const useIt = (app: ReturnType<ReturnType<typeof phone>["run"]>) => {
  app.metrics.at("Chat");
  app.metrics.did("approval_answered");
  app.metrics.did("account_connected");
  app.errors.note(failed(), { fatal: false });
  app.metrics.front();
};

describe("nothing leaves the phone", () => {
  it.each([["as it is", undefined], ["even handing out an imitation of the cloud's word", GRANT]] as const)("from a self-hosted workspace, %s", async (_, analytics) => {
    const p = phone();
    const app = p.run();
    app.open(false, analytics);
    useIt(app);
    expect(app.metrics.offered()).toBe(false);
    expect(app.metrics.mark()).toBeUndefined();
    expect(await p.sent()).toEqual([]);
    expect(p.urls).toEqual([]);
    // Its own workspace still has the error, with nothing of this in it.
    expect(p.box.workspace).toHaveLength(1);
    expect(p.box.workspace[0]).not.toHaveProperty("metrics");
  });

  it("with the switch off, nor afterwards of what happened meanwhile", async () => {
    const p = phone();
    p.box.allowed = false;
    const app = p.run();
    app.open(true);
    // The switch still shows there, off.
    expect(app.metrics.offered()).toBe(true);
    useIt(app);
    app.errors.note(failed(), { fatal: true });
    expect(await p.sent()).toEqual([]);
    p.box.allowed = true;
    const next = p.run();
    next.open(true);
    expect(names(await p.sent())).toEqual(["app_opened", "screen home"]);
  });

  it("when it is switched off before the batch goes", async () => {
    const p = phone();
    const app = p.run();
    app.open(true);
    useIt(app);
    p.box.allowed = false;
    expect(await p.sent()).toEqual([]);
  });

  it("of an error that happened in a self-hosted workspace, or to someone else, once a cloud one is open", async () => {
    const p = phone();
    const home = p.run();
    home.open(false);
    home.errors.note(failed(), { fatal: true });
    const other = p.run();
    other.open(true, GRANT, "grace");
    await p.sent();
    other.errors.note(failed(), { fatal: true });
    const mine = p.run();
    mine.open(true);
    expect(names(await p.sent())).not.toContain("$exception");
    expect(p.box.workspace).toHaveLength(2);
  });

  it("on a cloud connection the service gives no grant", async () => {
    const p = phone();
    const app = p.run();
    app.metrics.show({ hub: HUB, owner: "ada", cloud: true, state: () => ({ phase: "live", hub: HUB, protocol: 1 }) });
    app.metrics.live();
    expect(app.metrics.offered()).toBe(false);
    useIt(app);
    expect(await p.sent()).toEqual([]);
  });
});

describe("on a cloud workspace", () => {
  it("sends the opening, screens by their kind, the two steps and an error's place, and none of the person's words", async () => {
    const p = phone();
    const app = p.run(UPDATE);
    app.open(true);
    app.metrics.at("Chat");
    app.metrics.at("Chat");
    app.metrics.did("approval_answered");
    app.metrics.did("account_connected");
    app.errors.at("Chat");
    app.errors.note(failed(), { fatal: false });
    const sent = await p.sent();
    expect(p.urls).toEqual(["https://eu.i.posthog.com/batch/"]);
    expect(names(sent)).toEqual(["app_opened", "screen home", "screen project", "approval_answered", "account_connected", "$exception"]);
    expect(sent.at(-1)?.properties).toEqual({
      surface: "phone", release: UPDATE.release, screen: "project", workspace_id: GRANT.workspaceId, test: true,
      distinct_id: GRANT.distinctId, $geoip_disable: true, $process_person_profile: false,
      $exception_list: [{
        type: "TypeError", value: "", mechanism: { handled: true, synthetic: false },
        stacktrace: { type: "raw", frames: [77, 4242].map((colno) => ({ platform: "hermes", lang: "javascript", filename: "main.jsbundle", function: "?", colno, in_app: true, chunk_id: UPDATE.map })) },
      }],
    });
    expect(p.raw()).not.toMatch(/ada|meeting|secret|var\/mobile|devbox/iu);
  });

  it.each([["iOS", IOS_UPDATE], ["Android", ANDROID_UPDATE]])("sends the places of an error in an over-the-air update on %s, and not the folder", async (_, bundle) => {
    const p = phone();
    const app = p.run(UPDATE);
    app.open(true);
    app.errors.note(failed(bundle), { fatal: false });
    expect((await p.sent()).at(-1)).toMatchObject({ event: "$exception", properties: { $exception_list: [{ stacktrace: { frames: [{ colno: 77, chunk_id: UPDATE.map }, { colno: 4242, chunk_id: UPDATE.map }] } }] } });
    expect(p.raw()).not.toMatch(/Application|expo-internal/u);
  });

  it("sends the error a run ended on at the next start, with the release, map and time it had", async () => {
    const p = phone();
    const before = p.run(EMBEDDED);
    before.open(true);
    before.errors.note(failed(), { fatal: true });
    const at = new Date().toISOString();
    vi.setSystemTime(Date.now() + 86_400_000);
    // The app took an update in between.
    const after = p.run(UPDATE);
    after.open(true);
    const error = (await p.sent()).find((e) => e.event === "$exception");
    expect(error).toMatchObject({ timestamp: at, properties: { release: "0.9.47", $exception_list: [{ mechanism: { handled: false }, stacktrace: { frames: [{ chunk_id: "ios-131" }, { chunk_id: "ios-131" }] } }] } });
    expect(p.box.disk).toEqual([]);
  });

  it("counts an opening for each return to the front, and none for a link that dropped", async () => {
    const p = phone();
    const app = p.run();
    app.open(true);
    await p.sent();
    app.drop();
    app.metrics.at("Chat");
    app.back();
    expect(names(await p.sent())).toEqual(["app_opened", "screen home", "screen project"]);
    app.metrics.front();
    expect(names(await p.sent()).slice(3)).toEqual(["app_opened", "screen project"]);
  });

  it("sends at most the errors an hour the workspace takes, so a loop costs little", async () => {
    const p = phone();
    const app = p.run();
    app.open(true);
    for (let i = 0; i < 200; i++) {
      app.errors.note(failed(), { fatal: false });
      await vi.advanceTimersByTimeAsync(1100);
    }
    const errors = (await p.sent()).filter((e) => e.event === "$exception").length;
    expect(errors).toBeGreaterThan(0);
    expect(errors).toBeLessThanOrEqual(30);
  });
});

it("names every screen as the allowlist does", () => {
  for (const screen of Object.values(SCREENS)) {
    expect(allowedEvent("screen_opened", { surface: "phone", release: "0.9.47", workspace_id: GRANT.workspaceId, screen }), screen).toBe(true);
  }
});

it("reads places from Hermes's own lines alone", () => {
  expect(framesOf("Error: at x (address at main.jsbundle:1:9) and more\n    at y (http://10.0.0.2:8081/index.bundle:12:3)\n    in View (at App.tsx:3)", "ios-1")).toEqual([]);
});
