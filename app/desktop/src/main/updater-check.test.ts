import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { fake } = vi.hoisted(() => ({
  // How the fake updater behaves, and the last one made, so a test can drive its download.
  fake: {
    last: null as null | {
      emit: (event: string, info: unknown) => boolean;
      quitAndInstall: () => void;
      options: unknown;
      feedUrl: string | null;
      allowDowngrade: boolean;
      channel: string | null;
      downloads: string[];
      disableDifferentialDownload: boolean;
      install: (isSilent?: boolean, isForceRunAfter?: boolean) => boolean;
      installs: [boolean | undefined, boolean | undefined][];
      installerPath: string | null;
    },
    /** The feed's version, and how many checks read it. */
    feed: "0.6.0",
    checks: 0,
    /** The version the app runs, its data directory (a fresh one per test), and the app's event listeners. */
    version: "0.5.0",
    data: "",
    on: new Map<string, (...args: unknown[]) => void>(),
    /** The version a build's own feed (`…/build-<n>`) offers: the one going back goes to. */
    back: "0.9.230+20261209.aaaaaaa",
    /** Holds the updater's check, or the read of rollout.json, until it resolves. */
    gate: null as Promise<void> | null,
    readGate: null as Promise<void> | null,
    /** Holds a download until it resolves, then the updater says it's downloaded. */
    downloadGate: null as Promise<void> | null,
    /** How many downloads from now fail. */
    failDownloads: 0,
    /** The file a download leaves. */
    file: "",
  },
}));

vi.mock("electron", () => ({
  app: {
    isPackaged: true,
    getVersion: () => fake.version,
    getPath: () => fake.data,
    on: (event: string, listener: (...args: unknown[]) => void) => void fake.on.set(event, listener),
  },
  shell: { openExternal: vi.fn() },
}));
vi.mock("./build", () => ({ RELEASE_BUILD: true }));
const release = { cli: "0.6.0", app: "0.6.0" };
vi.mock("./update-release", () => ({ fetchRelease: () => Promise.resolve({ ...release, app: fake.feed }), readJson: () => (fake.readGate ?? Promise.resolve()).then(() => null), feedExists: () => Promise.resolve(false) }));
vi.mock("electron-updater", async () => {
  const { EventEmitter } = await import("node:events");
  class FakeUpdater extends EventEmitter {
    disableDifferentialDownload = false;
    autoDownload = true;
    autoInstallOnAppQuit = true;
    quitAndInstall = vi.fn();
    allowDowngrade = false;
    channel: string | null = null;
    feedUrl: string | null = null;
    downloads: string[] = [];
    available: string | null = null;
    inflight: Promise<unknown> | null = null;
    setFeedURL(options: { url: string }) {
      this.feedUrl = options.url;
    }
    downloading: Promise<unknown> | null = null;
    // As electron-updater's AppImage updater: the file it would install, and each install it ran.
    installerPath: string | null = null;
    installs: [boolean | undefined, boolean | undefined][] = [];
    install(isSilent?: boolean, isForceRunAfter?: boolean): boolean {
      this.installs.push([isSilent, isForceRunAfter]);
      return true;
    }
    // As electron-updater: a download asked for while one is under way is that one.
    downloadUpdate() {
      if (this.downloading !== null) return this.downloading;
      const version = this.available;
      if (version !== null) this.downloads.push(version);
      const fails = fake.failDownloads > 0;
      if (fails) fake.failDownloads--;
      const gate = fake.downloadGate;
      const download = fails ? Promise.reject(new Error("net::ERR_CONNECTION_RESET")) : (gate ?? Promise.resolve()).then(() => []);
      return (this.downloading = download.finally(() => (this.downloading = null)).then((files) => {
        if (gate !== null) {
          this.installerPath = fake.file;
          this.emit("update-downloaded", { version, downloadedFile: fake.file });
        }
        return files;
      }));
    }
    constructor(readonly options: unknown) {
      super();
      fake.last = this;
    }
    // As electron-updater: a check while one is in flight gets that one's answer; the feed is the one it started on,
    // and an older version is offered only when allowDowngrade is set once the feed is in.
    checkForUpdates() {
      if (this.inflight !== null) return this.inflight;
      fake.checks++;
      const back = this.feedUrl?.includes("/build-") === true;
      const answer = () => {
        this.inflight = null;
        const version = back ? fake.back : fake.feed;
        if (version === fake.version || (back && !this.allowDowngrade)) {
          this.emit("update-not-available", {});
          return { isUpdateAvailable: false };
        }
        this.available = version;
        this.emit("update-available", { version });
        return { isUpdateAvailable: true, updateInfo: { version } };
      };
      if (fake.gate === null) return Promise.resolve(answer());
      return (this.inflight = fake.gate.then(answer));
    }
  }
  return { MacUpdater: FakeUpdater, AppImageUpdater: FakeUpdater, DebUpdater: FakeUpdater };
});

const { LEAVE_RETRY_MS, updates } = await import("./updater");
const { NOT_LISTED, NOT_SIGNED } = await import("./update-signed");

const flush = () => vi.dynamicImportSettled();

describe("updates()", () => {
  let appImage: string | undefined;
  beforeEach(() => {
    appImage = process.env["APPIMAGE"];
    // Not the deb, which only tells; on macOS this is the Mac updater either way.
    process.env["APPIMAGE"] = "/tmp/fleetd.AppImage";
    fake.feed = "0.6.0";
    fake.checks = 0;
    fake.version = "0.5.0";
    fake.data = mkdtempSync(join(process.env["TMPDIR"] ?? tmpdir(), "updater-check-"));
    fake.on.clear();
    fake.gate = null;
    fake.readGate = null;
    fake.downloadGate = null;
    fake.failDownloads = 0;
    fake.file = "";
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    if (appImage === undefined) delete process.env["APPIMAGE"];
    else process.env["APPIMAGE"] = appImage;
    vi.restoreAllMocks();
  });

  it("goes back to the build it came from when the new one's page dies twice, at once and by that build's feed", async () => {
    // Updated from 0.9.230 into 0.9.231 a minute ago; the feed offers nothing else.
    fake.version = "0.9.231+20261209.e25a8d4";
    fake.feed = fake.version;
    writeFileSync(join(fake.data, "update-guard.json"), JSON.stringify({ version: "0.9.230+20261209.aaaaaaa", firstRunAt: Date.now() - 60_000, bad: 0, loading: false, skipped: [] }));
    const restarting = vi.fn();
    const handle = updates(null, { now: () => Promise.resolve(false), restarting, failed: () => false });
    handle.start();
    await flush();
    const gone = fake.on.get("render-process-gone");
    gone?.({}, {}, { reason: "clean-exit" });
    gone?.({}, {}, { reason: "crashed" });
    await flush();
    expect(fake.last?.feedUrl).toBeNull();
    gone?.({}, {}, { reason: "oom" });
    await flush();
    expect(fake.last?.feedUrl).toBe("https://github.com/unlaboredlabs/fleetd/releases/download/build-0.9.230");
    expect(fake.last?.allowDowngrade).toBe(true);
    // Not quiet, and still at once: this build is failing under the person.
    fake.last?.emit("update-downloaded", { version: "0.9.230+20261209.aaaaaaa" });
    expect(restarting).toHaveBeenCalledWith("0.9.230+20261209.aaaaaaa");
    expect(fake.last?.quitAndInstall).toHaveBeenCalledExactlyOnceWith(true, true);
    expect(handle.state().app.kind).not.toBe("ready");
  });

  it.each(["inside the updater", "reading rollout.json"] as const)("goes back when the page dies while a check is in flight (%s)", async (where) => {
    // A build whose page crashes on load: both deaths come during the launch check, which finds nothing newer.
    fake.version = "0.9.231+20261209.e25a8d4";
    fake.feed = fake.version;
    writeFileSync(join(fake.data, "update-guard.json"), JSON.stringify({ version: "0.9.230+20261209.aaaaaaa", firstRunAt: Date.now() - 60_000, bad: 0, loading: false, skipped: [] }));
    let open = (): void => undefined;
    const gate = new Promise<void>((done) => (open = done));
    if (where === "inside the updater") fake.gate = gate;
    else fake.readGate = gate;
    const handle = updates(null, { now: () => Promise.resolve(false), restarting: vi.fn(), failed: () => false });
    handle.start();
    await flush();
    const gone = fake.on.get("render-process-gone");
    gone?.({}, {}, { reason: "crashed" });
    gone?.({}, {}, { reason: "crashed" });
    await flush();
    open();
    await flush();
    expect(fake.last?.feedUrl).toBe("https://github.com/unlaboredlabs/fleetd/releases/download/build-0.9.230");
    expect(fake.last?.channel).toBe("latest");
    expect(fake.last?.allowDowngrade).toBe(true);
    expect(fake.last?.downloads).toEqual(["0.9.230+20261209.aaaaaaa"]);
  });

  it("leaves a failing build for a newer one the feed offers, whose download is already under way", async () => {
    // A build that crashes on load, launched while a newer one is out: the launch check is downloading it.
    fake.version = "0.9.231+20261209.e25a8d4";
    fake.feed = "0.9.232+20261209.bbbbbbb";
    writeFileSync(join(fake.data, "update-guard.json"), JSON.stringify({ version: "0.9.230+20261209.aaaaaaa", firstRunAt: Date.now() - 60_000, bad: 0, loading: false, skipped: [] }));
    let downloaded = (): void => undefined;
    fake.downloadGate = new Promise<void>((done) => (downloaded = done));
    const restarting = vi.fn();
    const handle = updates(null, { now: () => Promise.resolve(false), restarting, failed: () => false });
    handle.start();
    await flush();
    const gone = fake.on.get("render-process-gone");
    gone?.({}, {}, { reason: "crashed" });
    gone?.({}, {}, { reason: "crashed" });
    await flush();
    downloaded();
    await flush();
    // Forward, at once and not quiet, and never by the build before's feed.
    expect(fake.last?.downloads).toEqual(["0.9.232+20261209.bbbbbbb"]);
    expect(fake.last?.feedUrl).not.toContain("/build-");
    expect(restarting).toHaveBeenCalledWith("0.9.232+20261209.bbbbbbb");
    expect(fake.last?.quitAndInstall).toHaveBeenCalledExactlyOnceWith(true, true);
  });

  it("keeps trying to leave a failing build, waiting longer each time, until a download comes down", async () => {
    vi.useFakeTimers();
    fake.version = "0.9.231+20261209.e25a8d4";
    fake.feed = fake.version;
    writeFileSync(join(fake.data, "update-guard.json"), JSON.stringify({ version: "0.9.230+20261209.aaaaaaa", firstRunAt: Date.now() - 60_000, bad: 0, loading: false, skipped: [] }));
    fake.downloadGate = Promise.resolve();
    fake.failDownloads = 2;
    const handle = updates(null, { now: () => Promise.resolve(false), restarting: vi.fn(), failed: () => false });
    handle.start();
    await vi.advanceTimersByTimeAsync(0);
    const gone = fake.on.get("render-process-gone");
    gone?.({}, {}, { reason: "crashed" });
    gone?.({}, {}, { reason: "crashed" });
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.last?.downloads).toEqual(["0.9.230+20261209.aaaaaaa"]);
    await vi.advanceTimersByTimeAsync(LEAVE_RETRY_MS);
    expect(fake.last?.downloads).toHaveLength(2);
    // The second wait is twice the first.
    await vi.advanceTimersByTimeAsync(LEAVE_RETRY_MS);
    expect(fake.last?.downloads).toHaveLength(2);
    expect(fake.last?.quitAndInstall).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(LEAVE_RETRY_MS);
    expect(fake.last?.downloads).toHaveLength(3);
    expect(fake.last?.quitAndInstall).toHaveBeenCalledExactlyOnceWith(true, true);
  });

  it("doesn't count a page's death that a renderer hot update's bundle had: that bundle rolls back by itself", async () => {
    fake.version = "0.9.231+20261209.e25a8d4";
    fake.feed = fake.version;
    writeFileSync(join(fake.data, "update-guard.json"), JSON.stringify({ version: "0.9.230+20261209.aaaaaaa", firstRunAt: Date.now() - 60_000, bad: 0, loading: false, skipped: [] }));
    const handle = updates(null, { now: () => Promise.resolve(false), restarting: vi.fn(), failed: () => false }, (id) => id === 7);
    handle.start();
    await flush();
    const gone = fake.on.get("render-process-gone");
    gone?.({}, { id: 7 }, { reason: "crashed" });
    gone?.({}, { id: 7 }, { reason: "crashed" });
    gone?.({}, { id: 3 }, { reason: "crashed" });
    await flush();
    // One death of the build's own page: not two.
    expect(fake.last?.feedUrl).toBeNull();
    expect(fake.last?.downloads).toEqual([]);
    gone?.({}, { id: 3 }, { reason: "crashed" });
    await flush();
    expect(fake.last?.downloads).toEqual(["0.9.230+20261209.aaaaaaa"]);
  });

  // The AppImage's own check of what came down (update-signed.ts), in a build that holds who signs fleetd's releases:
  // a key made here stands in for it, and the release is a fetch that answers with what the test holds.
  describe.runIf(process.platform === "linux")("with fleetd's release certificates built in", () => {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const sumOf = (bytes: string): string => createHash("sha256").update(bytes).digest("hex");
    /** The signed rollout the release holds: each app version's AppImage, by its bytes. */
    let listed: Record<string, string> = {};
    let asked: string[] = [];
    const rolloutSigned = (): Uint8Array => {
      const json = JSON.stringify({ serial: 3, builds: Object.entries(listed).map(([appVersion, bytes]) => ({ appVersion, appSha256: { "fleetd-desktop-linux-x86_64.AppImage": sumOf(bytes) } })) });
      const head = "fleetd rollout v1\n";
      return Buffer.concat([Buffer.from(head), Buffer.from(`${sign("sha256", Buffer.from(head + json), privateKey).toString("base64")}\n`), Buffer.from(json)]);
    };
    const download = (bytes: string): string => {
      const file = join(fake.data, "pending.AppImage");
      writeFileSync(file, bytes);
      return file;
    };
    let warned: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
      listed = {};
      asked = [];
      vi.stubEnv("MAIN_VITE_FLEETD_RELEASE_CERTS", String(publicKey.export({ type: "spki", format: "pem" })));
      vi.stubGlobal("fetch", (url: string) => {
        asked.push(url);
        return Promise.resolve(new Response(rolloutSigned()));
      });
      warned = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    });

    it("says an update is ready, and installs it, only once the signed rollout lists the file that came down", async () => {
      listed = { "0.6.0": "the AppImage of 0.6.0" };
      const handle = updates(null);
      handle.start();
      await flush();
      const u = fake.last;
      if (!u) throw new Error("no updater");
      u.installerPath = download("the AppImage of 0.6.0");
      u.emit("update-downloaded", { version: "0.6.0", downloadedFile: u.installerPath });
      // A quit before the check ended installs nothing: the next start finds the download again.
      expect(handle.state().app.kind).toBe("available");
      expect(u.install(true, false)).toBe(false);
      await vi.waitFor(() => expect(handle.state().app).toEqual({ kind: "ready", version: "0.6.0" }));
      expect(asked).toEqual(["https://github.com/unlaboredlabs/fleetd/releases/download/edge/rollout.signed"]);
      expect(u.install(true, false)).toBe(true);
      expect(u.install(false, true)).toBe(true);
      expect(u.installs).toEqual([
        [true, false],
        [false, true],
      ]);
    });

    it("installs nothing the signed rollout doesn't list, says why, and takes the download at a later check that finds it listed", async () => {
      listed = { "0.6.0": "another program" };
      const handle = updates(null);
      handle.start();
      await flush();
      const u = fake.last;
      if (!u) throw new Error("no updater");
      u.installerPath = download("the AppImage of 0.6.0");
      u.emit("update-downloaded", { version: "0.6.0", downloadedFile: u.installerPath });
      await vi.waitFor(() => expect(handle.state().app).toEqual({ kind: "failed", during: "download", reason: NOT_SIGNED }));
      expect(u.install(true, false)).toBe(false);
      expect(u.install(false, true)).toBe(false);
      // Not named at all yet: the same, in other words.
      listed = {};
      u.emit("update-available", { version: "0.6.0" });
      u.emit("update-downloaded", { version: "0.6.0", downloadedFile: u.installerPath });
      await vi.waitFor(() => expect(handle.state().app).toEqual({ kind: "failed", during: "download", reason: NOT_LISTED }));
      expect(u.install(true, false)).toBe(false);
      expect(u.installs).toEqual([]);
      // The next check finds the download again (electron-updater keeps it), and the rollout lists it now.
      listed = { "0.6.0": "the AppImage of 0.6.0" };
      u.emit("update-available", { version: "0.6.0" });
      u.emit("update-downloaded", { version: "0.6.0", downloadedFile: u.installerPath });
      await vi.waitFor(() => expect(handle.state().app).toEqual({ kind: "ready", version: "0.6.0" }));
      expect(u.install(true, false)).toBe(true);
      expect(u.installs).toEqual([[true, false]]);
    });

    it("leaves a failing build only for a download the signed rollout lists", async () => {
      fake.version = "0.9.231+20261209.e25a8d4";
      fake.feed = fake.version;
      writeFileSync(join(fake.data, "update-guard.json"), JSON.stringify({ version: "0.9.230+20261209.aaaaaaa", firstRunAt: Date.now() - 60_000, bad: 0, loading: false, skipped: [] }));
      fake.file = download("the AppImage of 0.9.230");
      fake.downloadGate = Promise.resolve();
      const restarting = vi.fn();
      const handle = updates(null, { now: () => Promise.resolve(false), restarting, failed: () => false });
      handle.start();
      await flush();
      const gone = fake.on.get("render-process-gone");
      gone?.({}, {}, { reason: "crashed" });
      gone?.({}, {}, { reason: "crashed" });
      // Not listed: no restart, and it tries again later, as when the download failed.
      await vi.waitFor(() => expect(warned).toHaveBeenCalledWith(expect.stringMatching(/^update: couldn't leave 0\.9\.231\+20261209\.e25a8d4 yet; trying again in 30 s$/u)));
      expect(warned).toHaveBeenCalledWith(expect.stringContaining("update: 0.9.230+20261209.aaaaaaa wasn't installed: the signed rollout lists no "));
      expect(fake.last?.downloads).toEqual(["0.9.230+20261209.aaaaaaa"]);
      expect(restarting).not.toHaveBeenCalled();
      expect(fake.last?.quitAndInstall).not.toHaveBeenCalled();
      expect(fake.last?.install(true, true)).toBe(false);
    });

    it("leaves a failing build for the build before once the signed rollout lists its download", async () => {
      fake.version = "0.9.231+20261209.e25a8d4";
      fake.feed = fake.version;
      writeFileSync(join(fake.data, "update-guard.json"), JSON.stringify({ version: "0.9.230+20261209.aaaaaaa", firstRunAt: Date.now() - 60_000, bad: 0, loading: false, skipped: [] }));
      fake.file = download("the AppImage of 0.9.230");
      fake.downloadGate = Promise.resolve();
      listed = { "0.9.230+20261209.aaaaaaa": "the AppImage of 0.9.230" };
      const restarting = vi.fn();
      const handle = updates(null, { now: () => Promise.resolve(false), restarting, failed: () => false });
      handle.start();
      await flush();
      const gone = fake.on.get("render-process-gone");
      gone?.({}, {}, { reason: "crashed" });
      gone?.({}, {}, { reason: "crashed" });
      await vi.waitFor(() => expect(fake.last?.quitAndInstall).toHaveBeenCalledExactlyOnceWith(true, true));
      expect(restarting).toHaveBeenCalledWith("0.9.230+20261209.aaaaaaa");
      // The release's own rollout, also for a download from the build's own feed.
      expect(asked).toEqual(["https://github.com/unlaboredlabs/fleetd/releases/download/edge/rollout.signed"]);
      expect(fake.last?.install(true, true)).toBe(true);
      expect(warned).not.toHaveBeenCalledWith(expect.stringContaining("couldn't leave"));
    });
  });

  it("leaves an update whose quiet restart failed once to a quit", async () => {
    vi.useFakeTimers();
    const handle = updates(null, { now: () => Promise.resolve(true), restarting: vi.fn(), failed: (v) => v === "0.6.0" });
    handle.start();
    await vi.advanceTimersByTimeAsync(0);
    fake.last?.emit("update-downloaded", { version: "0.6.0" });
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(fake.last?.quitAndInstall).not.toHaveBeenCalled();
  });
});
