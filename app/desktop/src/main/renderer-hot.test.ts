import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { pack, sha256, signManifest, signWithdrawn, type Manifest, type Payload } from "./renderer-bundle";
import { RELOAD_WAIT } from "./in-use";
import { HELD_QUESTION, heldBy, labCertificate, quietNow, RendererHot, TRIAL_STABLE_MS } from "./renderer-hot";
import { keyOf, RendererStore, TRIAL_LAUNCHES, type Running } from "./renderer-store";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const KEY = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const CERT = publicKey.export({ type: "spki", format: "pem" }).toString();
const FEED = "https://feed.test";
const CONTRACT = "c".repeat(64);
const ELECTRON = "39.2.1";
const RUNNING: Running = { version: "0.9.232+20261209.2fe7855", contract: CONTRACT, electron: ELECTRON };

/**
 * A signed bundle of `version` whose page says `text`, as the release publishes it; a sequenced one (format 2) with
 * `generation`.
 */
const bundle = (version: string, text: string, contract = CONTRACT, seq?: { generation: number; electron?: string }) => {
  const entries = [
    ["index.html", Buffer.from(`<html>${text}</html>`)],
    [`assets/index-${sha256(text).slice(0, 8)}.js`, Buffer.from(`render(${JSON.stringify(text)})`)],
  ] as const;
  const archive = pack(entries);
  const payload: Payload = {
    version,
    contract,
    file: `renderer-${version.replace(/\+.*/u, "")}-${sha256(archive).slice(0, 16)}.bin`,
    sha256: sha256(archive),
    size: archive.length,
    files: Object.fromEntries(entries.map(([path, data]) => [path, sha256(data)])),
    ...(seq === undefined ? {} : { generation: seq.generation, commit: sha256(text).slice(0, 40), electron: seq.electron ?? ELECTRON }),
  };
  return { manifest: signManifest(payload, KEY), archive, payload, asset: entries[1][0] };
};

/** A feed serving `published`, and the app's hot updates over a fresh store; `timers` holds what `later` was asked. */
const setup = (root = mkdtempSync(join(tmpdir(), "renderer-hot-"))) => {
  const feed: {
    manifest: Manifest | null;
    archives: Map<string, Uint8Array>;
    rollout: unknown;
    withdrawn: Manifest | null;
    online: boolean;
    /** What a download waits for before it answers, when set. */
    stall: (() => Promise<void>) | null;
  } = {
    manifest: null,
    archives: new Map(),
    rollout: null,
    withdrawn: null,
    online: true,
    stall: null,
  };
  const publish = (b: ReturnType<typeof bundle>) => {
    feed.manifest = b.manifest;
    feed.archives.set(`${FEED}/${b.payload.file}`, b.archive);
  };
  const timers: Array<() => void> = [];
  const logs: Array<string> = [];
  const open = () => {
    const store = new RendererStore(root, CERT);
    const hot = new RendererHot(
      {
        store,
        running: () => RUNNING,
        feed: FEED,
        json: (url) =>
          Promise.resolve(
            !feed.online
              ? null
              : url === `${FEED}/renderer.json`
                ? feed.manifest
                : url === `${FEED}/rollout.json`
                  ? feed.rollout
                  : url === `${FEED}/renderer-withdrawn.json`
                    ? feed.withdrawn
                    : null,
          ),
        bytes: async (url) => {
          if (feed.stall !== null) await feed.stall();
          const data = feed.online ? feed.archives.get(url) : undefined;
          if (data === undefined) throw new Error("404");
          return data;
        },
        log: (what) => void logs.push(what),
        later: (ms, run) => {
          expect(ms).toBe(TRIAL_STABLE_MS);
          timers.push(run);
        },
      },
      store.launch(() => RUNNING),
    );
    return { store, hot };
  };
  return { root, feed, publish, timers, logs, open };
};

const text = async (response: Response | null) => (response === null ? null : await response.text());

describe("renderer hot updates", () => {
  it("take a newer signed page built beside the same main, and serve it to new pages", async () => {
    const t = setup();
    const { hot } = t.open();
    const b = bundle("0.9.233+20261209.abcdef0", "new");
    t.publish(b);
    hot.pageStarted(1);
    await hot.check();
    expect(hot.version()).toBe(b.payload.version);
    expect(await text(await hot.serve("app://fleetd/index.html#/chat"))).toBe("<html>new</html>");
    // The window opened before keeps its page, and isn't asked to move; once it loads again it runs the new one.
    expect(hot.leaving(1)).toBe(false);
    expect(hot.onBundle(1)).toBe(false);
    hot.pageStarted(1);
    expect(hot.onBundle(1)).toBe(true);
    expect(hot.pageVersion(1)).toBe(b.payload.version);
  });

  it("refuse a page that is older, built for another main or preload, unsigned or pulled", async () => {
    for (const [b, rollout] of [
      [bundle("0.9.232+20261209.2fe7855", "same build"), null],
      [bundle("0.9.233+20261209.abcdef0", "new main", "d".repeat(64)), null],
      [bundle("0.9.233+20261209.abcdef0", "pulled"), { builds: [{ appVersion: "0.9.233+20261209.abcdef0", pulledAt: "2026-12-09T16:00:00Z" }] }],
    ] as const) {
      const t = setup();
      const { hot } = t.open();
      t.publish(b);
      t.feed.rollout = rollout;
      await hot.check();
      expect(hot.version()).toBeNull();
    }
    const t = setup();
    const { hot } = t.open();
    const b = bundle("0.9.233+20261209.abcdef0", "forged");
    t.publish(b);
    t.feed.manifest = { ...b.manifest, signature: signManifest(b.payload, generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString()).signature };
    await hot.check();
    expect(hot.version()).toBeNull();
    expect(readdirSync(t.root)).toEqual([]);
  });

  it("never serve a file changed on disk after it was checked", async () => {
    const t = setup();
    const { hot } = t.open();
    const b = bundle("0.9.233+20261209.abcdef0", "new");
    t.publish(b);
    await hot.check();
    const dir = readdirSync(t.root).find((name) => name !== "state.json") ?? "";
    writeFileSync(join(t.root, dir, "files", b.asset), "steal()");
    // Not served from the bundle: the built-in page's file answers (null), or none.
    expect(await hot.serve(`app://fleetd/${b.asset}`)).toBeNull();
  });

  it("keep serving an open page's files after the next page arrives", async () => {
    const t = setup();
    const { hot } = t.open();
    const first = bundle("0.9.233+20261209.abcdef0", "first");
    t.publish(first);
    await hot.check();
    const second = bundle("0.9.234+20261209.1234567", "second");
    t.publish(second);
    await hot.check();
    expect(hot.version()).toBe(second.payload.version);
    expect(await text(await hot.serve(`app://fleetd/${first.asset}`))).toBe('render("first")');
    expect(await text(await hot.serve("app://fleetd/index.html"))).toBe("<html>second</html>");
  });

  it("roll back to the built-in page when a window on the new page dies, and never take it again", async () => {
    const t = setup();
    const { hot } = t.open();
    const b = bundle("0.9.233+20261209.abcdef0", "crashes");
    t.publish(b);
    await hot.check();
    hot.pageStarted(7);
    hot.pageFailed(7, "died (crashed)");
    expect(hot.version()).toBeNull();
    // The built-in page answers index.html again.
    expect(await hot.serve("app://fleetd/index.html")).toBeNull();
    await hot.check();
    expect(hot.version()).toBeNull();
    // Nor after a relaunch.
    const again = t.open();
    expect(again.hot.version()).toBeNull();
    await again.hot.check();
    expect(again.hot.version()).toBeNull();
  });

  it("roll back on an error card only while on trial; a page that came up and stayed up leaves it", async () => {
    const t = setup();
    const { hot, store } = t.open();
    t.publish(bundle("0.9.233+20261209.abcdef0", "ok"));
    await hot.check();
    hot.pageStarted(1);
    hot.pageReady(1);
    expect(store.state.confirmed).toBe(false);
    for (const run of t.timers) run();
    expect(store.state.confirmed).toBe(true);
    hot.pageError(1);
    expect(hot.version()).toBe("0.9.233+20261209.abcdef0");

    const u = setup();
    const trial = u.open();
    u.publish(bundle("0.9.233+20261209.abcdef0", "throws"));
    await trial.hot.check();
    trial.hot.pageStarted(1);
    trial.hot.pageError(1);
    expect(trial.hot.version()).toBeNull();
  });

  it("give a page that never comes up TRIAL_LAUNCHES launches, then drop it", async () => {
    const t = setup();
    const { hot } = t.open();
    t.publish(bundle("0.9.233+20261209.abcdef0", "blank"));
    await hot.check();
    for (let launch = 2; launch <= TRIAL_LAUNCHES; launch++) expect(t.open().hot.version()).toBe("0.9.233+20261209.abcdef0");
    expect(t.open().hot.version()).toBeNull();
  });

  it("go back to the built-in page when the rollout pulls the page's build", async () => {
    const t = setup();
    const { hot } = t.open();
    const b = bundle("0.9.233+20261209.abcdef0", "new");
    t.publish(b);
    await hot.check();
    t.feed.rollout = { builds: [{ appVersion: b.payload.version, pulledAt: "2026-12-09T16:30:00Z" }] };
    await hot.check();
    expect(hot.version()).toBeNull();
  });
});

describe("the hot-update lab's certificate", () => {
  const run = "/tmp/fleetd-hot-lab-AbC123";
  const lab = { FLEETD_HOT_LAB_CERT: `${run}/cert.pem`, FLEETD_FIXTURE: "sessions-preview", FLEETD_HOME: `${run}/state/fleetd`, FLEETD_BASE_URL: "http://127.0.0.1:4321" };
  const profile = `${run}/state/chromium`;
  const trusted = (env: Record<string, string | undefined>, at = profile) => labCertificate(true, env, at, "/tmp");
  it("is trusted by the lab's own build run as the lab runs it, alone", () => {
    expect(trusted(lab)).toBe(lab.FLEETD_HOT_LAB_CERT);
  });

  it("is refused by any other build, and by the lab's build on real state, a real hub or a feed off loopback", () => {
    // A release, and any other test build (`pnpm build:test`, `pnpm qa:build`), whatever it is run with.
    expect(labCertificate(false, lab, profile, "/tmp")).toBeUndefined();
    for (const name of ["FLEETD_HOT_LAB_CERT", "FLEETD_FIXTURE", "FLEETD_HOME", "FLEETD_BASE_URL"]) {
      expect(trusted({ ...lab, [name]: undefined })).toBeUndefined();
      // Set but empty is not set: an empty fixture is the real hub, an empty home the person's.
      expect(trusted({ ...lab, [name]: "" })).toBeUndefined();
    }
    // No profile of its own, or a home and profile that aren't the lab's one folder: a person's state may be in reach.
    for (const at of ["", "chromium", `${run}/elsewhere/chromium`, `${run}/state/fleetd`]) expect(trusted(lab, at)).toBeUndefined();
    expect(trusted({ ...lab, FLEETD_HOME: "fleetd" })).toBeUndefined();
    // Side by side, but not in a run folder the lab made in the temp folder: a person's own fleetd folders, say.
    const config = "/home/person/.config/fleetd";
    expect(trusted({ ...lab, FLEETD_HOME: `${config}/test` }, `${config}/desktop`)).toBeUndefined();
    expect(trusted({ ...lab, FLEETD_HOT_LAB_CERT: `${config}/cert.pem`, FLEETD_HOME: `${config}/test` }, `${config}/desktop`)).toBeUndefined();
    expect(trusted({ ...lab, FLEETD_HOME: "/tmp/state/fleetd" }, "/tmp/state/chromium")).toBeUndefined();
    expect(trusted({ ...lab, FLEETD_HOME: "/tmp/other/state/fleetd" }, "/tmp/other/state/chromium")).toBeUndefined();
    expect(trusted({ ...lab, FLEETD_HOME: `/var${run}/state/fleetd` }, `/var${run}/state/chromium`)).toBeUndefined();
    expect(trusted({ ...lab, FLEETD_HOME: "/fleetd" }, "/chromium")).toBeUndefined();
    // The certificate from outside the run folder, or named relative to wherever the app runs.
    for (const cert of ["/tmp/cert.pem", `${run}/state/cert.pem`, "cert.pem"]) expect(trusted({ ...lab, FLEETD_HOT_LAB_CERT: cert })).toBeUndefined();
    for (const feed of ["https://127.0.0.1:4321", "http://localhost:4321", "http://127.0.0.1.example.com", "http://10.0.0.1:4321", "https://fleetd.example.com", "not a url"]) {
      expect(trusted({ ...lab, FLEETD_BASE_URL: feed })).toBeUndefined();
    }
  });
});

describe("a quiet moment", () => {
  const shown = { visible: true, minimized: false };
  it("is at once for a window nobody sees, whatever the person does in fleetd", () => {
    expect(quietNow({ visible: false, minimized: false }, true, 0)).toBe(true);
    expect(quietNow({ visible: true, minimized: true }, true, 0)).toBe(true);
  });

  it("is soon after the person left fleetd for another app, however much they type there", () => {
    // Only fleetd's own input counts: another app's typing never reaches these seconds.
    expect(quietNow(shown, false, RELOAD_WAIT.away - 1)).toBe(false);
    expect(quietNow(shown, false, RELOAD_WAIT.away)).toBe(true);
  });

  it("waits longer while fleetd is in front, for no input to it, and never mid-typing in it", () => {
    expect(quietNow(shown, true, 0)).toBe(false);
    expect(quietNow(shown, true, RELOAD_WAIT.away)).toBe(false);
    expect(quietNow(shown, true, RELOAD_WAIT.focused - 1)).toBe(false);
    expect(quietNow(shown, true, RELOAD_WAIT.focused)).toBe(true);
  });
});

describe("a page's unsent work", () => {
  it("keeps it from reloading while held, and when it can't say, unless the windows go back to the built-in page", () => {
    // The question as main sends it, run against a page whose held.ts set `hook` (or didn't).
    const ask = (hook: unknown): unknown => runInNewContext(HELD_QUESTION, hook === undefined ? {} : { fleetdHeldOnReload: hook });
    expect(ask(() => true)).toBe(true);
    expect(ask(() => false)).toBe(false);
    expect(ask(undefined)).toBeNull();
    expect(heldBy(true, false)).toBe(true);
    expect(heldBy(true, true)).toBe(true);
    expect(heldBy(false, false)).toBe(false);
    // A page built without the hook may hold a draft's files: it waits.
    expect(heldBy(null, false)).toBe(true);
    // A broken bundle's page may never have loaded held.ts: the rollback still moves it.
    expect(heldBy(null, true)).toBe(false);
  });
});

/** Takes `b` and lets a window run it until its trial ends: the last good page from then on. */
const confirmed = async (t: ReturnType<typeof setup>, hot: RendererHot, b: ReturnType<typeof bundle>, window = 1) => {
  t.publish(b);
  await hot.check();
  hot.pageStarted(window);
  hot.pageReady(window);
  for (const run of t.timers.splice(0)) run();
  expect(hot.version()).toBe(b.payload.version);
};

describe("sequenced pages", () => {
  it("go only forward by generation, whatever their version says, and never back to an unsequenced page", async () => {
    const t = setup();
    const { hot, store } = t.open();
    t.publish(bundle("0.9.240+20261212.aaaaaaa", "g5", CONTRACT, { generation: 5 }));
    await hot.check();
    expect(store.state.highest).toBe(5);
    // Stale metadata: a higher build number but an older generation, the same generation again, an unsequenced page.
    for (const b of [
      bundle("0.9.250+20261212.bbbbbbb", "g4", CONTRACT, { generation: 4 }),
      bundle("0.9.250+20261212.bbbbbbb", "g5 again", CONTRACT, { generation: 5 }),
      bundle("0.9.250+20261212.ccccccc", "v1"),
    ]) {
      t.publish(b);
      await hot.check();
      expect(hot.version()).toBe("0.9.240+20261212.aaaaaaa");
    }
    // A lower build number with a higher generation is newer: the sequence is the page's own.
    t.publish(bundle("0.9.239+20261212.ddddddd", "g6", CONTRACT, { generation: 6 }));
    await hot.check();
    expect(hot.version()).toBe("0.9.239+20261212.ddddddd");
    // The high-water mark outlives the run.
    expect(t.open().store.state.highest).toBe(6);
  });

  it("count the page the windows load signed again under a later generation: a page the app missed never follows it", async () => {
    const t = setup();
    const { hot, store } = t.open();
    const first = bundle("0.9.233+20261212.1111111", "A", CONTRACT, { generation: 1 });
    await confirmed(t, hot, first);
    let switched = 0;
    hot.onSwitch(() => switched++);
    // The feed went to B at 2 while the app was away, then back to A's archive at 3; then stale metadata serves B.
    t.publish(bundle("0.9.233+20261212.1111111", "A", CONTRACT, { generation: 3 }));
    await hot.check();
    expect(store.state.highest).toBe(3);
    expect(switched).toBe(0);
    t.publish(bundle("0.9.234+20261212.2222222", "B", CONTRACT, { generation: 2 }));
    await hot.check();
    expect(hot.version()).toBe(first.payload.version);
    expect(await text(await hot.serve("app://fleetd/index.html"))).toBe("<html>A</html>");
    // Unsigned, it counts for nothing.
    const forged = bundle("0.9.233+20261212.1111111", "A", CONTRACT, { generation: 9 });
    t.publish({ ...forged, manifest: { ...forged.manifest, signature: first.manifest.signature } });
    await hot.check();
    expect(store.state.highest).toBe(3);
  });

  it("apply only over the exact shell: the same main and preload, and the same Electron", async () => {
    for (const b of [
      bundle("0.9.233+20261212.abcdef0", "other electron", CONTRACT, { generation: 1, electron: "39.2.2" }),
      bundle("0.9.233+20261212.abcdef0", "other main", "d".repeat(64), { generation: 1 }),
      bundle("0.9.232+20261212.abcdef0", "not past the app", CONTRACT, { generation: 1 }),
    ]) {
      const t = setup();
      const { hot } = t.open();
      t.publish(b);
      await hot.check();
      expect(hot.version()).toBeNull();
    }
  });

  it("blame a failure on its archive, not its number: another archive under the same number still applies", async () => {
    const t = setup();
    const { hot } = t.open();
    t.publish(bundle("0.9.233+20261212.abcdef0", "broken", CONTRACT, { generation: 1 }));
    await hot.check();
    hot.pageStarted(1);
    hot.pageFailed(1, "died (crashed)");
    expect(hot.version()).toBeNull();
    t.publish(bundle("0.9.233+20261212.abcdef0", "fixed", CONTRACT, { generation: 2 }));
    await hot.check();
    expect(await text(await hot.serve("app://fleetd/index.html"))).toBe("<html>fixed</html>");
  });
});

describe("the last good page", () => {
  it("is where a failing page goes back to, and stays there offline across relaunches", async () => {
    const t = setup();
    const { hot } = t.open();
    const good = bundle("0.9.233+20261212.aaaaaaa", "good", CONTRACT, { generation: 1 });
    await confirmed(t, hot, good);
    t.publish(bundle("0.9.234+20261212.bbbbbbb", "crashes", CONTRACT, { generation: 2 }));
    await hot.check();
    hot.pageStarted(2);
    hot.pageFailed(2, "died (crashed)");
    expect(hot.version()).toBe(good.payload.version);
    expect(hot.goingBack()).toBe(true);
    expect(await text(await hot.serve("app://fleetd/index.html"))).toBe("<html>good</html>");
    // Offline: nothing from the feed, and the app starts on the last good page.
    t.feed.online = false;
    for (let launch = 0; launch < TRIAL_LAUNCHES + 1; launch++) {
      const again = t.open();
      await again.hot.check();
      expect(again.hot.version()).toBe(good.payload.version);
      expect(await text(await again.hot.serve("app://fleetd/index.html"))).toBe("<html>good</html>");
    }
  });

  it("is no longer the way back once the rollout pulls it, even while the page the windows load is fine", async () => {
    const t = setup();
    const { hot } = t.open();
    const first = bundle("0.9.233+20261212.1111111", "A", CONTRACT, { generation: 1 });
    await confirmed(t, hot, first);
    await confirmed(t, hot, bundle("0.9.234+20261212.2222222", "B", CONTRACT, { generation: 2 }), 2);
    t.feed.rollout = { builds: [{ appVersion: first.payload.version, pulledAt: "2026-12-12T12:00:00Z" }] };
    await hot.check();
    expect(hot.version()).toBe("0.9.234+20261212.2222222");
    // B fails while the feed is out of reach: not back to the pulled A, here or offline.
    t.feed.online = false;
    hot.pageFailed(2, "died (crashed)");
    expect(hot.version()).toBeNull();
    expect(t.open().hot.version()).toBeNull();
  });

  it("is passed over when its files on disk are damaged: the built-in page, never a page missing its script", async () => {
    const t = setup();
    const { hot, store } = t.open();
    const first = bundle("0.9.233+20261212.1111111", "A", CONTRACT, { generation: 1 });
    await confirmed(t, hot, first);
    await confirmed(t, hot, bundle("0.9.234+20261212.2222222", "B", CONTRACT, { generation: 2 }), 2);
    const [kept] = store.state.good.filter((key) => key !== store.state.active);
    if (kept === undefined) throw new Error("A isn't kept");
    unlinkSync(join(t.root, kept, "files", first.asset));
    t.feed.online = false;
    hot.pageFailed(2, "died (crashed)");
    expect(hot.version()).toBeNull();
    expect(store.state.good).toEqual([]);
    expect(t.open().hot.version()).toBeNull();
  });

  it("is unpacked again from the checked download when the feed goes back to it with its files damaged on disk", async () => {
    const t = setup();
    const { hot, store } = t.open();
    const first = bundle("0.9.233+20261212.1111111", "A", CONTRACT, { generation: 1 });
    const second = bundle("0.9.234+20261212.2222222", "B", CONTRACT, { generation: 2 });
    await confirmed(t, hot, first);
    await confirmed(t, hot, second, 2);
    const [kept] = store.state.good.filter((key) => key !== store.state.active);
    if (kept === undefined) throw new Error("A isn't kept");
    unlinkSync(join(t.root, kept, "files", first.asset));
    // The signed way back: B withdrawn, A signed again at a later generation.
    t.feed.withdrawn = signWithdrawn({ withdrawn: [second.payload.sha256], floor: 2 }, KEY);
    t.publish(bundle(first.payload.version, "A", CONTRACT, { generation: 3 }));
    await hot.check();
    expect(hot.version()).toBe(first.payload.version);
    t.feed.online = false;
    const again = t.open();
    expect(again.hot.version()).toBe(first.payload.version);
    expect(await text(await again.hot.serve("app://fleetd/index.html"))).toBe("<html>A</html>");
    expect(await text(await again.hot.serve(`app://fleetd/${first.asset}`))).toBe('render("A")');
  });

  it("takes over from a page that never comes up in its launches, without a network", async () => {
    const t = setup();
    const { hot } = t.open();
    const good = bundle("0.9.233+20261212.aaaaaaa", "good", CONTRACT, { generation: 1 });
    await confirmed(t, hot, good);
    t.publish(bundle("0.9.234+20261212.bbbbbbb", "blank", CONTRACT, { generation: 2 }));
    await hot.check();
    t.feed.online = false;
    for (let launch = 2; launch <= TRIAL_LAUNCHES; launch++) expect(t.open().hot.version()).toBe("0.9.234+20261212.bbbbbbb");
    expect(t.open().hot.version()).toBe(good.payload.version);
  });

  it("goes when the app updates past it; the built-in page is then the way back", async () => {
    const t = setup();
    const { hot } = t.open();
    await confirmed(t, hot, bundle("0.9.233+20261212.aaaaaaa", "good", CONTRACT, { generation: 1 }));
    const relaunch = new RendererStore(t.root, CERT);
    expect(relaunch.launch(() => ({ ...RUNNING, version: "0.9.240+20261212.eeeeeee" }))).toBeNull();
    expect(relaunch.state.good).toEqual([]);
    expect(readdirSync(t.root)).toEqual(["state.json"]);
  });

  it("opens from a state an earlier app wrote, which names the page by its version", async () => {
    const t = setup();
    const { hot } = t.open();
    const b = bundle("0.9.233+20261209.abcdef0", "kept");
    t.publish(b);
    await hot.check();
    const state = JSON.parse(readFileSync(join(t.root, "state.json"), "utf8")) as Record<string, unknown>;
    writeFileSync(join(t.root, "state.json"), JSON.stringify({ active: b.payload.version, confirmed: true, launches: 0, bad: [] }));
    expect(state["active"]).not.toBe(b.payload.version);
    const again = t.open();
    expect(again.hot.version()).toBe(b.payload.version);
  });
});

describe("a withdrawal", () => {
  const withdraw = (t: ReturnType<typeof setup>, withdrawn: Array<string>, floor = 0, key = KEY) => {
    t.feed.withdrawn = signWithdrawn({ withdrawn, floor }, key);
  };

  it("sends the windows back to the last good page without blaming the withdrawn one, and outlives the list", async () => {
    const t = setup();
    const { hot, store } = t.open();
    const good = bundle("0.9.233+20261212.aaaaaaa", "good", CONTRACT, { generation: 1 });
    await confirmed(t, hot, good);
    const bad = bundle("0.9.234+20261212.bbbbbbb", "withdrawn", CONTRACT, { generation: 2 });
    await confirmed(t, hot, bad, 2);
    withdraw(t, [bad.payload.sha256]);
    await hot.check();
    expect(hot.version()).toBe(good.payload.version);
    expect(store.state.bad).toEqual([]);
    // The feed drops the list, and still serves the withdrawn page: it never comes back, in this run or the next.
    t.feed.withdrawn = null;
    t.publish(bad);
    await hot.check();
    expect(hot.version()).toBe(good.payload.version);
    const again = t.open();
    await again.hot.check();
    expect(again.hot.version()).toBe(good.payload.version);
  });

  it("goes back to the built-in page when the last good page is withdrawn too", async () => {
    const t = setup();
    const { hot } = t.open();
    const good = bundle("0.9.233+20261212.aaaaaaa", "good", CONTRACT, { generation: 1 });
    await confirmed(t, hot, good);
    withdraw(t, [good.payload.sha256]);
    await hot.check();
    expect(hot.version()).toBeNull();
    expect(t.open().hot.version()).toBeNull();
  });

  it("keeps every archive any signed list named, however long the lists and whichever came later", async () => {
    const t = setup();
    const { hot, store } = t.open();
    const first = bundle("0.9.233+20261212.1111111", "A", CONTRACT, { generation: 1 });
    const missed = bundle("0.9.234+20261212.2222222", "B", CONTRACT, { generation: 2 });
    await confirmed(t, hot, first);
    withdraw(t, [missed.payload.sha256, ...Array.from({ length: 299 }, (_, index) => sha256(`earlier ${String(index)}`))]);
    await hot.check();
    withdraw(t, [first.payload.sha256, ...Array.from({ length: 1023 }, (_, index) => sha256(`other ${String(index)}`))]);
    await hot.check();
    expect(store.state.revoked).toContain(missed.payload.sha256);
    expect(store.state.revoked).toContain(first.payload.sha256);
    expect(hot.version()).toBeNull();
    t.feed.online = false;
    expect(t.open().hot.version()).toBeNull();
    // The page the earlier list withdrew turns up from stale metadata after a relaunch: still refused.
    t.feed.online = true;
    t.feed.withdrawn = null;
    t.publish(missed);
    const again = t.open();
    await again.hot.check();
    expect(again.hot.version()).toBeNull();
    expect(await text(await again.hot.serve("app://fleetd/index.html"))).not.toBe("<html>B</html>");
  });

  it("keeps a once-good page it withdrew from being the way back when a later page fails, offline too", async () => {
    const t = setup();
    const { hot, store } = t.open();
    const good = bundle("0.9.233+20261212.aaaaaaa", "good", CONTRACT, { generation: 1 });
    await confirmed(t, hot, good);
    const next = bundle("0.9.234+20261212.bbbbbbb", "broken", CONTRACT, { generation: 2 });
    t.publish(next);
    await hot.check();
    // The good page is withdrawn while the next one is on trial: the windows stay on the next one.
    withdraw(t, [good.payload.sha256]);
    await hot.check();
    expect(hot.version()).toBe(next.payload.version);
    hot.pageStarted(2);
    hot.pageFailed(2, "died (crashed)");
    expect(hot.version()).toBeNull();
    expect(store.state.good).toEqual([]);
    // Reopened offline: still the app's own page, not the withdrawn one still on disk.
    t.feed.online = false;
    const again = t.open();
    await again.hot.check();
    expect(again.hot.version()).toBeNull();
    expect(await again.hot.serve("app://fleetd/index.html")).toBeNull();
  });

  it("raises the generation a page must pass to its floor", async () => {
    const t = setup();
    const { hot, store } = t.open();
    withdraw(t, [], 10);
    t.publish(bundle("0.9.233+20261212.aaaaaaa", "below the floor", CONTRACT, { generation: 9 }));
    await hot.check();
    expect(hot.version()).toBeNull();
    expect(store.state.highest).toBe(10);
  });

  it("counts only when it is signed", async () => {
    const t = setup();
    const { hot, store } = t.open();
    const good = bundle("0.9.233+20261212.aaaaaaa", "good", CONTRACT, { generation: 1 });
    await confirmed(t, hot, good);
    withdraw(t, [good.payload.sha256], 50, generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString());
    await hot.check();
    expect(hot.version()).toBe(good.payload.version);
    expect(store.state).toMatchObject({ highest: 1, revoked: [] });
  });
});

describe("open windows", () => {
  it("keep their page when a newer one comes in: only new windows load it, and each says what it runs", async () => {
    const t = setup();
    const { hot } = t.open();
    const switched: Array<string | null> = [];
    hot.onSwitch(() => switched.push(hot.key()));
    hot.pageStarted(1);
    const first = bundle("0.9.233+20261212.aaaaaaa", "first", CONTRACT, { generation: 1 });
    await confirmed(t, hot, first, 2);
    const second = bundle("0.9.234+20261212.bbbbbbb", "second", CONTRACT, { generation: 2 });
    t.publish(second);
    await hot.check();
    hot.pageStarted(3);
    expect(switched).toHaveLength(2);
    // The built-in page, the first update and the second, each in its own window, none of them asked to move.
    expect([1, 2, 3].map((id) => [hot.pageVersion(id), hot.leaving(id)])).toEqual([
      [null, false],
      [first.payload.version, false],
      [second.payload.version, false],
    ]);
    expect(await text(await hot.serve(`app://fleetd/${first.asset}`))).toBe('render("first")');
  });

  it("move off a page the windows went back from, and only those", async () => {
    const t = setup();
    const { hot } = t.open();
    const good = bundle("0.9.233+20261212.aaaaaaa", "good", CONTRACT, { generation: 1 });
    await confirmed(t, hot, good);
    t.publish(bundle("0.9.234+20261212.bbbbbbb", "crashes", CONTRACT, { generation: 2 }));
    await hot.check();
    hot.pageStarted(2);
    hot.pageStarted(3);
    hot.pageFailed(3, "died (crashed)");
    expect([1, 2, 3].map((id) => hot.leaving(id))).toEqual([false, true, true]);
    hot.pageStarted(2);
    expect(hot.leaving(2)).toBe(false);
    expect(hot.pageVersion(2)).toBe(good.payload.version);
  });

  it("stay off a pulled page when the page they moved on to fails, while a window still shows the pulled one", async () => {
    const t = setup();
    const { hot } = t.open();
    const older = bundle("0.9.233+20261212.aaaaaaa", "older", CONTRACT, { generation: 1 });
    const newer = bundle("0.9.234+20261212.bbbbbbb", "newer", CONTRACT, { generation: 2 });
    await confirmed(t, hot, older, 1);
    hot.pageStarted(3);
    await confirmed(t, hot, newer, 2);
    t.feed.rollout = { builds: [{ appVersion: older.payload.version, pulledAt: "2026-12-12T16:30:00Z" }] };
    await hot.check();
    expect([hot.leaving(1), hot.leaving(3)]).toEqual([true, true]);
    hot.pageFailed(2, "died (crashed)");
    expect(hot.version()).toBeNull();
    expect([hot.leaving(1), hot.leaving(2), hot.leaving(3)]).toEqual([true, true, true]);
    t.feed.online = false;
    expect(t.open().hot.version()).toBeNull();
  });

  it("move every window off an older page when one of them dies on it, and never go back to it", async () => {
    const t = setup();
    const { hot, store } = t.open();
    const older = bundle("0.9.233+20261212.aaaaaaa", "older", CONTRACT, { generation: 1 });
    const newer = bundle("0.9.234+20261212.bbbbbbb", "newer", CONTRACT, { generation: 2 });
    await confirmed(t, hot, older, 1);
    hot.pageStarted(3);
    await confirmed(t, hot, newer, 2);
    let heard = 0;
    hot.onSwitch(() => heard++);
    hot.pageFailed(3, "died (crashed)");
    // The page new windows load stays; the other window on the failed page moves off at a quiet moment.
    expect(hot.version()).toBe(newer.payload.version);
    expect([hot.leaving(1), hot.leaving(2)]).toEqual([true, false]);
    expect(heard).toBe(1);
    expect(store.state.good).toEqual([store.state.active]);
    // An error card on an older page, or a second death on it, changes nothing more.
    hot.pageError(1);
    hot.pageFailed(1, "died (crashed)");
    expect(heard).toBe(1);
    hot.pageFailed(2, "died (crashed)");
    expect(hot.version()).toBeNull();
    t.feed.online = false;
    expect(t.open().hot.version()).toBeNull();
  });

  it("move every window off an older page still on trial when one of them shows an error card on it", async () => {
    const t = setup();
    const first = t.open();
    const older = bundle("0.9.233+20261212.aaaaaaa", "older", CONTRACT, { generation: 1 });
    const newer = bundle("0.9.234+20261212.bbbbbbb", "newer", CONTRACT, { generation: 2 });
    t.publish(older);
    await first.hot.check();
    // The app launches on the older page, downloaded but never up long enough, and takes the newer one at once.
    const { hot, store } = t.open();
    hot.pageStarted(1);
    hot.pageReady(1);
    expect(store.state.confirmed).toBe(false);
    hot.pageStarted(2);
    t.publish(newer);
    await hot.check();
    for (const run of t.timers.splice(0)) run();
    expect([hot.version(), store.state.confirmed, store.state.good]).toEqual([newer.payload.version, false, []]);
    let heard = 0;
    hot.onSwitch(() => heard++);
    hot.pageError(1);
    expect(hot.version()).toBe(newer.payload.version);
    expect([hot.leaving(1), hot.leaving(2), heard]).toEqual([true, true, 1]);
    // It is never the way back either: the newer page failing goes to the built-in page.
    hot.pageStarted(3);
    hot.pageFailed(3, "died (crashed)");
    expect(hot.version()).toBeNull();
    t.feed.online = false;
    expect(t.open().hot.version()).toBeNull();
  });

  it("put a page taken again back on trial: an error card on it fails it, though it once stayed up", async () => {
    const t = setup();
    const first = t.open();
    const older = bundle("0.9.233+20261212.aaaaaaa", "older", CONTRACT, { generation: 1 });
    const middle = bundle("0.9.234+20261212.bbbbbbb", "middle", CONTRACT, { generation: 2 });
    const newer = bundle("0.9.235+20261212.ccccccc", "newer", CONTRACT, { generation: 4 });
    await confirmed(t, first.hot, older, 1);
    t.publish(middle);
    await first.hot.check();
    // The same archive as the older page, signed again later: taken again, and on trial again.
    t.publish({ ...older, manifest: signManifest({ ...older.payload, generation: 3 }, KEY) });
    await first.hot.check();
    expect([first.hot.version(), first.store.state.confirmed, first.store.state.good]).toEqual([older.payload.version, false, [keyOf(older.payload)]]);
    // Reopened on it, the app takes the newer page before it stays up; an error card on it fails it.
    const { hot, store } = t.open();
    hot.pageStarted(1);
    t.publish(newer);
    await hot.check();
    hot.pageError(1);
    expect([hot.version(), hot.leaving(1), store.state.good]).toEqual([newer.payload.version, true, []]);
    // It is not the way back from the newer page.
    hot.pageStarted(2);
    hot.pageFailed(2, "died (crashed)");
    expect(hot.version()).toBeNull();

    // So too within one run: a page that stayed up, taken again, and left for a newer one before it stays up again.
    const u = setup();
    const run = u.open();
    await confirmed(u, run.hot, older, 1);
    u.publish(middle);
    await run.hot.check();
    u.publish({ ...older, manifest: signManifest({ ...older.payload, generation: 3 }, KEY) });
    await run.hot.check();
    run.hot.pageStarted(2);
    u.publish(newer);
    await run.hot.check();
    run.hot.pageError(2);
    expect([run.hot.version(), run.hot.leaving(2), run.store.state.good]).toEqual([newer.payload.version, true, []]);
  });

  it("never take an older page signed again when one of its windows dies on it while it downloads", async () => {
    const t = setup();
    const { hot, store } = t.open();
    const older = bundle("0.9.233+20261212.aaaaaaa", "older", CONTRACT, { generation: 1 });
    const newer = bundle("0.9.234+20261212.bbbbbbb", "newer", CONTRACT, { generation: 2 });
    await confirmed(t, hot, older, 1);
    hot.pageStarted(3);
    await confirmed(t, hot, newer, 2);
    t.publish(bundle(older.payload.version, "older", CONTRACT, { generation: 3 }));
    let asked!: () => void;
    let answer!: () => void;
    const downloading = new Promise<void>((resolve) => (asked = resolve));
    const answered = new Promise<void>((resolve) => (answer = resolve));
    t.feed.stall = () => {
      asked();
      return answered;
    };
    const checking = hot.check();
    await downloading;
    hot.pageFailed(3, "died (crashed)");
    answer();
    await checking;
    expect(hot.version()).toBe(newer.payload.version);
    expect(hot.leaving(1)).toBe(true);
    hot.pageStarted(4);
    expect(hot.pageVersion(4)).toBe(newer.payload.version);
    expect(store.state.active).toBe(keyOf(newer.payload));
  });

  it("move off an older page the feed withdraws, though the windows' newest page stays", async () => {
    const t = setup();
    const { hot } = t.open();
    const older = bundle("0.9.233+20261212.aaaaaaa", "older", CONTRACT, { generation: 1 });
    await confirmed(t, hot, older);
    const newer = bundle("0.9.234+20261212.bbbbbbb", "newer", CONTRACT, { generation: 2 });
    await confirmed(t, hot, newer, 2);
    let heard = 0;
    hot.onSwitch(() => heard++);
    t.feed.withdrawn = signWithdrawn({ withdrawn: [older.payload.sha256], floor: 0 }, KEY);
    await hot.check();
    expect(hot.version()).toBe(newer.payload.version);
    expect([hot.leaving(1), hot.leaving(2)]).toEqual([true, false]);
    expect(heard).toBe(1);
    // Checking again with the same list changes nothing, so nothing is asked again.
    await hot.check();
    expect(heard).toBe(1);
  });
});
