// The hubs this app is paired with: their list in <fleetd dir>/desktop-hubs.json, in sidebar
// order and with no keys in it, and one HubService per hub, each with its own key, connection and offline cache. The
// first hub keeps the files the app had before it paired with several, so an upgraded app already is that hub. The
// list is never empty: a fresh app has one hub, not paired yet, which onboarding pairs, and removing the last hub only
// forgets its key. A hub's id is never used twice: what the app keeps per hub (its key, its cache, the page's marks)
// must never pass to another.
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync, renameSync } from "node:fs";
import { isIP } from "node:net";
import { join } from "node:path";
import { z } from "zod";
import type { PeopleListOutput } from "../../shared/contracts";
import type { ConnectOutcome } from "../../shared/hub";
import { hubOrigin } from "../../shared/pairing";
import { cleanLabel, defaultLabel, FIRST_HUB, HUB_COLORS, HUB_ID, LABEL_MAX, type HubColor, type HubEntry, type HubId, type PairTarget } from "../../shared/hubs";
import type { PresenceFrame } from "../presence";
import { HubCacheFile } from "./cache";
import { fromEnv, loadCredentials, writePrivate, type CredentialEnv, type Loaded } from "./credentials";
import type { FixtureFile } from "./fixture";
import { HubService } from "./service";
import type { Transport } from "./transport";

export const HUB_LIST = "desktop-hubs.json";

/** How long Remove waits on the hub to sign this device out before it forgets the key all the same. */
export const REVOKE_WAIT_MS = 5_000;

/** This device's own key revoked on the hub (people_list's thisDevice, then device_revoke); false when it couldn't be. */
export const revokeOwnKey = async (service: Pick<HubService, "call">): Promise<boolean> => {
  const listed = await service.call({ tool: "people_list", input: {}, timeoutMs: REVOKE_WAIT_MS }).catch(() => null);
  const keyId = listed?.ok === true ? (listed.output as Partial<PeopleListOutput> | null)?.thisDevice : undefined;
  if (typeof keyId !== "string" || keyId === "") return false;
  const out = await service.call({ tool: "device_revoke", input: { keyId }, timeoutMs: REVOKE_WAIT_MS }).catch(() => null);
  return out?.ok === true;
};
/** Where an unreadable list goes, kept for the person rather than overwritten. */
export const HUB_LIST_BAD = "desktop-hubs.json.bad";
/** The hubs found again from their keys when the list was lost: they have no name until the person gives one. */
export const RECOVERED_NOTE = `This app's list of workspaces (${HUB_LIST}) couldn't be read, so its workspaces were found again from their saved keys, without their names. The old list is kept as ${HUB_LIST_BAD}.`;

const Stored = z.object({
  id: z.string().regex(HUB_ID),
  label: z.string().min(1).max(LABEL_MAX).optional(),
  color: z.enum(HUB_COLORS).optional(),
  /** It came with the fleetd cloud account (src/main/cloud): signing out drops it. */
  cloud: z.literal(true).optional(),
  /** The person didn't make this team (the service's word at the last sign-in): it never opens on Connect a computer. */
  invited: z.literal(true).optional(),
});
type Stored = z.infer<typeof Stored>;
const StoredList = z.object({ version: z.literal(1), hubs: z.array(Stored).min(1).max(50) });

export type HubsMode =
  | {
      readonly kind: "hub";
      /** The fleetd dir, where the keys and the list live. */
      readonly dir: string;
      readonly credentials: CredentialEnv;
      readonly vars: NodeJS.ProcessEnv;
      readonly transport: Transport;
      /** Where each hub's offline cache goes (userData). */
      readonly cacheDir: string;
    }
  | {
      readonly kind: "fixture";
      readonly fixture: FixtureFile;
      /** The first hub came with a fleetd cloud account (the fixture's `cloud` section). */
      readonly cloud?: boolean;
    };

/** The first hub's cache keeps its old name. */
export const cacheFileName = (hub: HubId): string => (hub === FIRST_HUB ? "hub-cache.json" : `hub-cache-${hub}.json`);

/** The ids whose keys are saved in `dir` (credentials.ts names the files), the first hub's first. */
const savedIds = (dir: string): HubId[] => {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const ids = new Set<HubId>();
  if (names.includes("desktop-hub.bin") || names.includes("desktop-hub.json")) ids.add(FIRST_HUB);
  for (const name of names) {
    const id = /^desktop-hub-([a-z0-9]{1,16})\.(?:bin|json)$/u.exec(name)?.[1];
    if (id !== undefined) ids.add(id);
  }
  return [...ids];
};

/**
 * The list as saved; null when there is none (the app has its first hub alone). One that can't be read loses no hub:
 * it is kept aside as HUB_LIST_BAD, and the hubs are found again from their saved keys (`recovered`), unnamed.
 */
export const readHubList = (dir: string): { hubs: Stored[]; recovered: boolean } | null => {
  let text: string;
  try {
    text = readFileSync(join(dir, HUB_LIST), "utf8");
  } catch {
    return null;
  }
  try {
    const parsed = StoredList.safeParse(JSON.parse(text));
    if (parsed.success && new Set(parsed.data.hubs.map((h) => h.id)).size === parsed.data.hubs.length) return { hubs: parsed.data.hubs, recovered: false };
  } catch {
    // Not JSON: as unreadable as a list of the wrong shape.
  }
  try {
    renameSync(join(dir, HUB_LIST), join(dir, HUB_LIST_BAD));
  } catch {
    // Left where it is: the recovered list is written over it, the hubs themselves being safe.
  }
  const ids = savedIds(dir);
  console.warn(`${HUB_LIST} couldn't be read; found ${String(ids.length)} workspaces again from their keys, and kept it as ${HUB_LIST_BAD}.`);
  return { hubs: (ids.length === 0 ? [FIRST_HUB] : ids).map((id) => ({ id })), recovered: true };
};

/** A new hub's id: never one in use, never one whose files are still there, never the first's. */
const newId = (taken: ReadonlySet<HubId>, dir: string | null): HubId => {
  const used = new Set([...taken, ...(dir === null ? [] : savedIds(dir)), FIRST_HUB]);
  for (;;) {
    const id = randomBytes(4).toString("hex");
    if (!used.has(id)) return id;
  }
};

/** Two addresses of the same hub, however typed (`devbox:4790`, `http://devbox:4790/`, `ws://devbox:4790/app`). */
const sameHub = (a: string, b: string): boolean => {
  const x = hubOrigin(a);
  const y = hubOrigin(b);
  return x.ok && y.ok && x.origin === y.origin;
};

/** An address that says nothing of whose workspace it is: every self-hosted one on its own computer would be "127.0.0.1". */
const namesNobody = (url: string): boolean => {
  const at = hubOrigin(url);
  const host = at.ok ? new URL(at.origin).hostname.replace(/^\[|\]$/gu, "") : "";
  return host === "localhost" || isIP(host) !== 0;
};

export class Hubs {
  readonly #mode: HubsMode;
  /** FLEETD_HUB_URL + FLEETD_AGENT_KEY, or a fixture: nothing is saved. */
  readonly #ephemeral: boolean;
  #entries: Stored[];
  readonly #services = new Map<HubId, HubService>();
  readonly #listeners = new Set<(list: readonly HubEntry[]) => void>();
  /** Said beside each hub until the app quits, e.g. that the list was lost and its hubs found again. */
  #note: string | null = null;
  #started = false;
  readonly #liveListeners = new Set<(id: HubId) => void>();

  constructor(mode: HubsMode) {
    this.#mode = mode;
    if (mode.kind === "fixture") {
      this.#ephemeral = true;
      const { hubs = [], label, color, ...first } = mode.fixture;
      const files: Array<{ id: HubId; label?: string | undefined; color?: HubColor | undefined; cloud?: boolean | undefined; fixture: FixtureFile }> = [
        { id: FIRST_HUB, label, color, cloud: mode.cloud === true, fixture: { ...first, hubs: [] } },
        ...hubs.map((h, i) => ({ id: `h${String(i + 2)}`, label: h.label, color: h.color, cloud: h.cloud === true, fixture: h.fixture })),
      ];
      this.#entries = files.map(({ id, label: l, color: c, cloud }) => ({
        id,
        ...(l === undefined ? {} : { label: l }),
        ...(c === undefined ? {} : { color: c }),
        ...(cloud === true ? { cloud: true as const } : {}),
      }));
      for (const f of files) this.#services.set(f.id, this.#heard(new HubService({ kind: "fixture", id: f.id, fixture: f.fixture })));
      return;
    }
    const scripted = fromEnv(mode.vars);
    this.#ephemeral = scripted !== null;
    const saved = scripted === null ? readHubList(mode.dir) : null;
    this.#entries = saved?.hubs ?? [{ id: FIRST_HUB }];
    for (const { id } of this.#entries) {
      const loaded = scripted === null ? loadCredentials(mode.credentials, id) : { saved: scripted };
      this.#services.set(id, this.#service(id, loaded));
    }
    if (saved?.recovered === true) {
      this.#note = RECOVERED_NOTE;
      this.#save();
    }
  }

  #service(id: HubId, loaded: Loaded): HubService {
    if (this.#mode.kind !== "hub") throw new Error("a fixture's workspaces are fixed");
    const { credentials, transport, cacheDir } = this.#mode;
    const service = this.#heard(new HubService({ kind: "hub", id, credentials, loaded, ephemeral: this.#ephemeral, transport, cache: new HubCacheFile(join(cacheDir, cacheFileName(id))) }));
    if (this.#started) service.start();
    return service;
  }

  /**
   * Dials every hub. Main calls it as it creates the first window, so the hub answers while the page loads: the
   * page's subscribe then gets the snapshot main holds (HubService) rather than waiting on a round trip. A hub paired
   * later dials at once.
   */
  start(): void {
    this.#started = true;
    for (const service of this.all()) service.start();
  }

  /** `listener` hears each workspace's link become live, by its id: a first link, a reconnect, a re-pair. */
  onLive(listener: (id: HubId) => void): () => void {
    this.#liveListeners.add(listener);
    return () => this.#liveListeners.delete(listener);
  }

  /** The workspaces whose link is live now. */
  live(): HubId[] {
    return [...this.#services.values()].filter((s) => s.state().phase === "live").map((s) => s.id);
  }

  #heard(service: HubService): HubService {
    service.onLive(() => {
      for (const listener of this.#liveListeners) listener(service.id);
    });
    return service;
  }

  /** In sidebar order, each with its label: the person's (or the one it was paired with, connect), else its host name until they pick one. */
  list(): HubEntry[] {
    return this.#entries.map(({ id, label, color, cloud, invited }) => {
      const url = this.#services.get(id)?.url() ?? null;
      return {
        id,
        label: label ?? (url === null ? "Workspace" : defaultLabel(url)),
        ...(color === undefined ? {} : { color }),
        ...(cloud === undefined ? {} : { cloud }),
        ...(invited === undefined ? {} : { invited }),
        ...(this.#note === null ? {} : { note: this.#note }),
      };
    });
  }

  get(id: HubId): HubService | undefined {
    return this.#services.get(id);
  }

  all(): HubService[] {
    return [...this.#services.values()];
  }

  /** No hub has a key yet: app-pair.json may pair the first. */
  firstRun(): boolean {
    return this.all().every((s) => s.state().phase === "unpaired");
  }

  onChange(listener: (list: readonly HubEntry[]) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /**
   * A key for a hub: into the one `target` names, into a new hub under a label, or (no target) into the first, as
   * pairing did with one hub. `hubName` is what the hub calls itself: a hub paired for the first time without a name,
   * at an address that names nobody, is listed under it.
   */
  connect(request: { readonly url: string; readonly key: string }, target?: PairTarget, hubName = ""): ConnectOutcome {
    if (target === undefined || "hub" in target) {
      const id = target?.hub ?? this.#entries[0]?.id ?? FIRST_HUB;
      const service = this.#services.get(id);
      if (service === undefined) return { ok: false, message: "That workspace was removed." };
      const isNew = service.url() === null;
      const outcome = service.connect(request);
      if (!outcome.ok) return outcome;
      const called = isNew && namesNobody(request.url) ? cleanLabel(hubName) : null;
      const entry = this.#entries.find((e) => e.id === id);
      if (called === null || entry === undefined || entry.label !== undefined) this.#changed();
      else {
        this.#entries = this.#entries.map((e) => (e === entry ? { ...e, label: called } : e));
        // The key is kept either way: a name that couldn't be saved is only not there at the next launch.
        this.#save();
      }
      return outcome;
    }
    const label = cleanLabel(target.label);
    if (label === null) return { ok: false, message: `Name the workspace in 1 to ${String(LABEL_MAX)} characters.` };
    if (this.#mode.kind !== "hub") return this.all()[0]?.connect(request) ?? { ok: false, message: "Not available." };
    // A hub already listed (a pairing link for it, or its address typed again) is paired again, not added twice.
    const listed = this.#entries.find((e) => {
      const url = this.#services.get(e.id)?.url();
      return url !== undefined && url !== null && sameHub(url, request.url);
    });
    if (listed !== undefined) return this.connect(request, { hub: listed.id });
    // The one hub not paired yet (a fresh app's) takes the key rather than sitting beside the new one.
    const fresh = this.#entries.length === 1 && this.firstRun() ? this.#entries[0] : undefined;
    const id = fresh?.id ?? newId(new Set(this.#entries.map((e) => e.id)), this.#mode.dir);
    const service = this.#services.get(id) ?? this.#service(id, { saved: null });
    const outcome = service.connect(request);
    if (!outcome.ok) {
      if (fresh === undefined) service.stop();
      return outcome;
    }
    const entry: Stored = { id, label, ...(target.color === undefined ? {} : { color: target.color }) };
    this.#services.set(id, service);
    this.#entries = fresh === undefined ? [...this.#entries, entry] : [entry];
    return this.#save();
  }

  /** A new label or colour; null takes the colour away. */
  update(id: HubId, change: { readonly label: string; readonly color: HubColor | null }): ConnectOutcome {
    const label = cleanLabel(change.label);
    if (label === null) return { ok: false, message: `Name the workspace in 1 to ${String(LABEL_MAX)} characters.` };
    if (!this.#entries.some((e) => e.id === id)) return { ok: false, message: "That workspace was removed." };
    this.#entries = this.#entries.map((e) => (e.id === id ? { id, label, ...(change.color === null ? {} : { color: change.color }), ...(e.cloud === undefined ? {} : { cloud: e.cloud }), ...(e.invited === undefined ? {} : { invited: e.invited }) } : e));
    return this.#save();
  }

  /**
   * A team's key from signing in to fleetd cloud: connected as any hub is (a hub already listed at its address takes
   * it), and marked as the account's, for sign-out; `invited`, a team the person didn't make, as each sign-in says.
   */
  connectCloud(request: { readonly url: string; readonly key: string }, label: string, invited = false): ConnectOutcome {
    const outcome = this.connect(request, { label });
    if (!outcome.ok) return outcome;
    const entry = this.#at(request.url);
    if (entry === undefined || (entry.cloud === true && (entry.invited === true) === invited)) return outcome;
    this.#entries = this.#entries.map((e) => {
      if (e !== entry) return e;
      const { invited: _was, ...rest } = e;
      return { ...rest, cloud: true, ...(invited ? { invited: true as const } : {}) };
    });
    return this.#save();
  }

  #at(url: string): Stored | undefined {
    return this.#entries.find((e) => {
      const at = this.#services.get(e.id)?.url();
      return at !== undefined && at !== null && sameHub(at, url);
    });
  }

  /** The hub listed at `url` that holds a key, the account's or not. */
  heldAt(url: string): { id: HubId; label: string; service: HubService } | null {
    const entry = this.#at(url);
    const service = entry === undefined ? undefined : this.#services.get(entry.id);
    if (entry === undefined || service === undefined || service.keyed() === null) return null;
    return { id: entry.id, label: this.list().find((h) => h.id === entry.id)?.label ?? "Workspace", service };
  }

  /** The hubs that came with the fleetd cloud account. */
  cloudHubs(): Array<{ id: HubId; label: string; service: HubService }> {
    const labels = new Map(this.list().map((h) => [h.id, h.label]));
    return this.#entries.flatMap((e) => {
      const service = this.#services.get(e.id);
      return e.cloud === true && service !== undefined ? [{ id: e.id, label: labels.get(e.id) ?? "Workspace", service }] : [];
    });
  }

  /**
   * Signs this device out of the hub, then forgets it (remove): its own key is revoked there when the hub answers
   * within a few seconds, so a Mac given away after Remove is cut off, not just blank (Mac S2). `revoked`: whether it
   * was; a hub out of reach still accepts the key until an admin signs the device out in People.
   */
  async signOutAndRemove(id: HubId): Promise<{ readonly revoked: boolean }> {
    const service = this.#services.get(id);
    const revoked = service !== undefined && this.#mode.kind === "hub" && service.keyed() !== null ? await revokeOwnKey(service) : false;
    this.remove(id);
    return { revoked };
  }

  /** Forgets the hub's key and cache; the last one stays listed, not paired, for onboarding. */
  remove(id: HubId): void {
    this.detach(id)();
  }

  /**
   * As remove, at once, but the hub's link stays open until the function returned is called: the last calls of a
   * sign-out (revoking this device's key there) go on it after the hub has left the app.
   */
  detach(id: HubId): () => void {
    const service = this.#services.get(id);
    if (service === undefined || this.#mode.kind !== "hub") return () => undefined;
    service.leave();
    this.#services.delete(id);
    this.#entries = this.#entries.filter((e) => e.id !== id);
    if (this.#entries.length === 0) {
      // The last one: a new hub, not paired, under an id of its own, so nothing kept for the old one carries over.
      const fresh = newId(new Set([id]), this.#mode.dir);
      this.#services.set(fresh, this.#service(fresh, { saved: null }));
      this.#entries = [{ id: fresh }];
    }
    this.#save();
    return () => {
      service.forget();
      service.stop();
    };
  }

  /** This minute's presence to every hub; only the hub whose chat is on screen hears which project it is. */
  presence(frame: PresenceFrame): void {
    for (const service of this.all()) {
      const { project: _shown, ...rest } = frame;
      const project = service.onScreen();
      service.presence(project === null ? rest : { ...rest, project });
    }
  }

  windowFocused(): void {
    for (const service of this.all()) service.windowFocused();
  }

  /** Whether any of the app's windows shows; each hub's live feed pauses while none does. */
  windowsShown(on: boolean): void {
    for (const service of this.all()) service.windowsShown(on);
  }

  systemResumed(): void {
    for (const service of this.all()) service.systemResumed();
  }

  /** The screen unlocked or the network came back: each live link is pinged, and redialled if it doesn't answer. */
  linkInDoubt(): void {
    for (const service of this.all()) service.linkInDoubt();
  }

  stop(): void {
    for (const service of this.all()) service.stop();
  }

  #save(): ConnectOutcome {
    let outcome: ConnectOutcome = { ok: true };
    if (!this.#ephemeral && this.#mode.kind === "hub") {
      try {
        writePrivate(this.#mode.dir, HUB_LIST, JSON.stringify({ version: 1, hubs: this.#entries }));
      } catch (error) {
        outcome = { ok: false, message: `Couldn't save the list of workspaces: ${String(error)}` };
      }
    }
    this.#changed();
    return outcome;
  }

  #changed(): void {
    const list = this.list();
    for (const listener of this.#listeners) listener(list);
  }
}
