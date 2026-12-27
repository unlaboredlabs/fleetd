import { hostname } from "node:os";
import { join } from "node:path";
import type { ConnectOutcome } from "../../shared/hub";
import type { HubId, PairTarget } from "../../shared/hubs";
import {
  CODE_SHAPE,
  hubOrigin,
  LOCAL_HUB,
  normalizeCode,
  readAppPair,
  type AppPair,
  type KeyStore,
  type PairFailure,
  type PairLook,
  type PairOutcome,
  type PairRequest,
  type PairStart,
  type Probe,
  type SetupOutcome,
} from "../../shared/pairing";
import { privateHubOrigin, readAppPairFile, removeAppPairFile, type FileRead } from "./appPairFile";
import { look, probe, redeem, type Fetch } from "./hubHttp";
import { systemCAs } from "../trust";
import { openSetup, realTerminalDeps } from "./terminal";

/** The startup probe only decides a hint, so it gives up quickly. */
const PROBE_TIMEOUT_MS = 2_000;

export interface PairingDeps {
  readonly fetch: Fetch;
  /** The hubs' connect: validates, saves the key with safeStorage into the hub `target` names, connects. `hubName` is what the hub calls itself. */
  readonly connect: (url: string, key: string, target: PairTarget | undefined, hubName: string) => ConnectOutcome;
  /** The workspace this app holds a key for at an address, and whether that key was refused. */
  readonly listed: (url: string) => { readonly id: HubId; readonly label: string; readonly refused: boolean } | null;
  /** app-pair.json pairs by itself only on first run: no key saved, none refused. */
  readonly firstRun: () => boolean;
  readonly appPairFile: string;
  readonly readFile: (path: string) => Promise<FileRead>;
  readonly remove: (path: string) => Promise<void>;
  readonly now: () => number;
  readonly deviceName: () => string;
  /** Where the hub service keeps the key it is given. */
  readonly keyStore: KeyStore;
  /** `fleetd init` in the system terminal (terminal.ts). */
  readonly openSetup: () => Promise<SetupOutcome>;
}

/** Names the new key on the hub: this computer's name. */
const deviceName = (): string => hostname().trim().replace(/\.local$/u, "") || "desktop app";

/**
 * `fleetdDir` is the fleetd dir main already resolved (FLEETD_HOME, else <appData>/fleetd), where `fleetd init` /
 * `fleetd pair` write app-pair.json.
 */
export const realPairingDeps = (
  fleetdDir: string,
  connect: PairingDeps["connect"],
  listed: PairingDeps["listed"],
  firstRun: () => boolean,
  keyStore: KeyStore,
): PairingDeps => ({
  keyStore,
  // Node's fetch, not Electron's `net`: the page's session (defaultSession) blocks every request but its own origin.
  fetch: async (url, init) => {
    await systemCAs();
    return globalThis.fetch(url, init);
  },
  connect,
  listed,
  firstRun,
  appPairFile: join(fleetdDir, "app-pair.json"),
  readFile: readAppPairFile,
  remove: removeAppPairFile,
  now: Date.now,
  deviceName,
  openSetup: () => openSetup(realTerminalDeps()),
});

type Loaded = { kind: "none" } | { kind: "untrusted"; failure: PairFailure } | { kind: "found"; pair: AppPair & { origin: string } };

export class PairingService {
  readonly #deps: PairingDeps;

  constructor(deps: PairingDeps) {
    this.#deps = deps;
  }

  /** What the connect screen opens with: which hub app-pair.json names (never its code), and whether a hub answers. */
  async start(): Promise<PairStart> {
    const loaded = await this.#load();
    if (loaded.kind === "found" && loaded.pair.expired) await this.#spend();
    const appPair = loaded.kind === "found" ? { hub: loaded.pair.origin, expired: loaded.pair.expired } : null;
    return {
      appPair,
      problem: loaded.kind === "untrusted" ? loaded.failure : null,
      probe: await this.probe(appPair?.hub ?? LOCAL_HUB),
    };
  }

  store(): KeyStore {
    return this.#deps.keyStore;
  }

  /** Opens `fleetd init` in a terminal; once it has paired this app's code, the connect screen picks it up. */
  setup(): Promise<SetupOutcome> {
    return this.#deps.openSetup();
  }

  async probe(hub: string): Promise<Probe> {
    const origin = hubOrigin(hub);
    return origin.ok ? probe(this.#deps.fetch, origin.origin, PROBE_TIMEOUT_MS) : { answers: false, hub };
  }

  /** A typed code: trades it for a key, then saves it and connects through the hub service. */
  async redeem(request: PairRequest): Promise<PairOutcome> {
    const origin = hubOrigin(request.hub);
    if (!origin.ok) return origin;
    return this.#pair(origin.origin, request.code, false, request.target);
  }

  /** What an opened link leads to, for the screen to ask before joining. */
  async look(request: PairRequest): Promise<PairLook> {
    const origin = hubOrigin(request.hub);
    if (!origin.ok) return { kind: "failed", reached: false, failure: origin.failure };
    const code = normalizeCode(request.code);
    if (code === null) return { kind: "failed", reached: false, failure: { code: "", message: "This link is damaged.", fix: "Copy the whole link and open it again, or ask for a new one." } };
    const found = await look(this.#deps.fetch, origin.origin, code);
    if (found.kind !== "invite") return found;
    const at = this.#deps.listed(origin.origin);
    return at === null || at.refused ? found : { ...found, here: { id: at.id, label: at.label } };
  }

  /** Pairs from app-pair.json, read again here: the page only asks, it never supplies the code or the hub. */
  async auto(): Promise<PairOutcome> {
    const fail = (message: string): PairOutcome => ({
      ok: false,
      failure: { code: "", message, fix: "Run `fleetd pair` on the workspace and type the code it prints." },
    });
    if (!this.#deps.firstRun()) return fail("This app already has a workspace key, so it won't pair from app-pair.json.");
    const loaded = await this.#load();
    if (loaded.kind === "untrusted") return { ok: false, failure: loaded.failure };
    if (loaded.kind === "none") return fail("No pairing code from `fleetd init` on this computer.");
    if (loaded.pair.expired) {
      await this.#spend();
      return fail("The code `fleetd init` left on this computer has expired.");
    }
    return this.#pair(loaded.pair.origin, loaded.pair.code, true);
  }

  async #pair(origin: string, typed: string, fromFile: boolean, target?: PairTarget): Promise<PairOutcome> {
    const code = normalizeCode(typed);
    if (code === null) {
      return {
        ok: false,
        failure: {
          code: "",
          message: CODE_SHAPE,
          fix: "Run `fleetd pair` on the workspace and type the code it prints.",
        },
      };
    }
    const result = await redeem(this.#deps.fetch, origin, code, this.#deps.deviceName());
    // The hub has used up or refused the code: the file is spent either way.
    if (fromFile && (result.ok || result.failure.code.startsWith("pair_code_"))) await this.#spend();
    if (!result.ok) return result;
    const connected = this.#deps.connect(origin, result.paired.key, target, result.paired.hubName);
    return connected.ok
      ? { ok: true, hubName: result.paired.hubName, hub: this.#deps.listed(origin)?.id }
      : {
          ok: false,
          failure: {
            code: "",
            message: `Paired with ${result.paired.hubName}, but the key couldn't be kept: ${connected.message}`,
            fix: "Run `fleetd pair` on the workspace for a new code and try again.",
          },
        };
  }

  async #load(): Promise<Loaded> {
    const path = this.#deps.appPairFile;
    const read = await this.#deps.readFile(path);
    if (!read.ok) return read.missing ? { kind: "none" } : { kind: "untrusted", failure: read.failure };
    const untrusted = (why: string): Loaded => ({
      kind: "untrusted",
      failure: { code: "", message: `Ignored ${path}: ${why}`, fix: "Type your workspace's address and a code from `fleetd pair` below." },
    });
    const pair = readAppPair(read.text, this.#deps.now());
    if (pair === null) return untrusted("it isn't a pairing file.");
    const origin = hubOrigin(pair.hub);
    if (!origin.ok || !privateHubOrigin(origin.origin)) {
      return untrusted(`its workspace (${pair.hub}) isn't on this computer, a private network or a tailnet.`);
    }
    return { kind: "found", pair: { ...pair, origin: origin.origin } };
  }

  async #spend(): Promise<void> {
    await this.#deps.remove(this.#deps.appPairFile).catch(() => undefined);
  }
}
