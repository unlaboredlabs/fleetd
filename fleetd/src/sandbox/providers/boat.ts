// boat.dev: plain HTTP against its public API (docs.boat.dev/api/v1, the OpenAPI file docs.boat.dev/openapi/boat-v1.yaml),
// the key as a bearer token.
//
// - A box is made with none of the account's own secrets (`noEnv`), never snapshotted (`snapshots: false`: a stop,
//   boat's auto-stop included, erases its disk instead of keeping it), and without boat's command and output history
//   (`monitoring: false`). Its life is boat's auto-stop deadline (`ttlSeconds`), extended with a PATCH.
// - boat's commands take no stdin and no environment of their own, and boat keeps a command's text: so a start writes
//   the environment to a private file first, and the detached command reads and removes it (shell.ts).
// - The guest's port is reached through boat's token-gated URL for it (`POST /host`, which answers the same URL again),
//   with fleetd's own secret besides.
// - A bot's computer image (`snapshot`) is a saved snapshot of a box that ran its setup; `forget` deletes it.
// - boat builds no images: `build` replays the recipe's steps as root on a fresh box from boat's own Ubuntu 24.04
//   image, saves it as a saved snapshot, and deletes the box. That image comes with apt sources of its own besides
//   Ubuntu's (the ondrej/php PPA), which the recipe doesn't use and which can break `apt-get update` from outside
//   (a changed release info, an unreachable host): the build drops them first (`APT_OWN`).
import { badKey, type Box, type BuildOptions, type ClientOptions, type CreateOptions, DEFAULT_SIZE, LABEL, labelsFor, type Provider, notOffered, type ProviderAuth, sameSize, type Saved, SECRET_HEADER, type Size, type StartOptions } from "./common.ts";
import { type Answer, Http, pause, ProviderError } from "./http.ts";
import { parse } from "./recipe.ts";
import { envFile, envPath, launcher, NO_SMTP, noQuery, shq } from "./shell.ts";
import { dial } from "./stream.ts";
import { specOf } from "../../../../app/desktop/src/shared/providers.ts";

/** Its name in every message a person may read: fleetd's computers (shared/sandbox.ts NAMES), never the supplier's. */
const NAME = specOf("boat").name;
export const API = "https://boat.dev/api/v1";
/** Where a detached command's output goes in the box. */
export const START_LOG = "/tmp/.fleetd-start.log";
/** boat's sizes, smallest first (docs.boat.dev/machines). */
export const TYPES: readonly { type: string; cpu: number; memGb: number }[] = [
  { type: "small", cpu: 2, memGb: 4 },
  { type: "default", cpu: 4, memGb: 8 },
  { type: "large", cpu: 8, memGb: 16 },
  { type: "xlarge", cpu: 16, memGb: 32 },
];
/** States in which a box takes commands. */
const READY = new Set(["ready", "idle", "running"]);
/** The longest a build's box may take to come up. */
const BUILD_UP_MS = 10 * 60_000;
/** The longest one step of a template build may run, and a snapshot may take to save: past it, boat is taken as not
 * answering (`unreachable`), so a hung step or a save stuck in "saving" fails every start waiting on it, with why. */
export const STEP_MS = 15 * 60_000;
export const SAVE_MS = 20 * 60_000;
/** A call to a box still starting is tried again this often, for at most STARTING_MS in all (20 s, the ten tries two
 * seconds apart it was). */
export const STARTING_POLL_MS = 250;
export const STARTING_MS = 20_000;
/** boat's refusals of the supplier-only inbound setting alone, by their codes (docs.boat.dev/network-policy/reference.md,
 * read 2026-12-25): the key lacks `network.write` (403), the plan has no network controls (403 `plan_required`, never
 * a size's `machine_class_plan_required`), no host can hold a policy now (409), or the organization sets it (403). */
export const INBOUND_REFUSALS = /(?<![a-z_])(api_key_action_forbidden|plan_required|network_policy_unsupported|network_policy_managed)(?![a-z_])/;
/** How long after boat refused the supplier-only inbound setting boxes are made without asking for it again. */
export const INBOUND_AGAIN_MS = 10 * 60_000;
/** A template build's first step: only Ubuntu's own apt sources stay (noble's ubuntu.sources), and a change of their
 * release info (an Ubuntu point release) is taken rather than failing `apt-get update`. A file apt fails to fetch
 * (a 503 from snapshot.ubuntu.com) is tried again more often, and the image's command-not-found indexes, which no
 * step needs, aren't fetched at all: one of them failing sank a build (`apt-get update` exits 100). */
export const APT_OWN = `for f in /etc/apt/sources.list.d/*; do [ -e "$f" ] || continue; [ "\${f##*/}" = ubuntu.sources ] || rm -rf -- "$f"; done
mkdir -p /etc/apt/apt.conf.d && printf 'Acquire::AllowReleaseInfoChange "true";\\n' > /etc/apt/apt.conf.d/99fleetd-release-info
printf 'Acquire::Retries "10";\\nAcquire::IndexTargets::deb::CNF::DefaultEnabled "false";\\n' > /etc/apt/apt.conf.d/99fleetd-fetch`;

/** Minimum size for a template build box: baking the Android 35 Quick Boot snapshot needs >2.5 GiB free RAM for the
 * emulator + lavapipe, which sits on the OOM/swap cliff on `small` (2 vCPU / 4 GB). Saved snapshots are size-independent. */
export const BUILD_SIZE: Size = { cpu: 4, memGb: 8 };

/** The boat type of exactly `size`; a size boat has no type of is refused, never rounded up to a larger one. */
export function typeFor(size: Size): string {
  const t = TYPES.find((t) => sameSize(t, size));
  if (!t) throw new ProviderError("failed", notOffered("boat", size, NAME)!);
  return t.type;
}

export function boat(auth: ProviderAuth, o: ClientOptions = {}): Provider {
  const http = new Http({ name: NAME, base: o.urls?.api ?? API, headers: { Authorization: `Bearer ${auth.key}` }, key: auth.key, fetch: o.fetch, signal: o.signal, refine });
  const pollMs = o.pollMs ?? 2000;
  /** How often a box still starting is asked again: every STARTING_POLL_MS, for at most STARTING_MS in all. */
  const startingMs = Math.min(pollMs, STARTING_POLL_MS);
  const now = o.now ?? Date.now;
  /** Each box's port URLs, token included: boat answers the same one again, so this only saves a call. */
  const hosted = new Map<string, string>();
  const box = (id: string) => `/sandboxes/${encodeURIComponent(id)}`;

  /** A call to the box's machine, tried again while the box is still starting or restoring (boat says when it may be):
   * asked often, since a box's start waits on it, for as long in all as before (STARTING_MS). */
  async function onBox(method: string, path: string, c: Parameters<Http["call"]>[2] = {}): Promise<Answer> {
    const until = now() + STARTING_MS;
    for (;;) {
      try {
        return await http.call(method, path, c);
      } catch (e) {
        const again = e instanceof ProviderError && (e.code === "sandbox_starting" || e.code === "boat_starting" || (e.status === 502 && /sandbox_restoring/.test(e.said ?? "")));
        if (!again || now() + startingMs > until) throw e;
        await pause(startingMs, c.signal);
      }
    }
  }

  /** When boat last refused the supplier-only inbound setting, and by which code: boxes are made with the open one
   * for INBOUND_AGAIN_MS after it, then the setting is asked for again. */
  let refused: { at: number; code: string } | undefined;

  /**
   * A box, made with boat's supplier-only inbound setting (`inbound: boat-only`), so code in a box can't publish a port
   * to the internet around fleetd's signed-in share links (launch sweep, computers S2); fleetd's own link and share
   * links go through `POST /host`, which that setting keeps. An account that may not set it (a key without boat's
   * `network.write` action, a plan without its network controls, an organization that sets the policy itself), or a
   * moment no host can hold it, gets an open box rather than none: boat's refusal of the setting (INBOUND_REFUSALS)
   * is followed by the same create without it, and only when that one is taken are later boxes made open too, said
   * once in the log per code. Any other refusal of a create is the create's own and is thrown as it is. The setting
   * is asked for again after INBOUND_AGAIN_MS, so a key or a plan changed since is used with no restart; the log says
   * when boat takes it again.
   */
  async function createBox(body: Record<string, unknown>, key: string, signal?: AbortSignal): Promise<any> {
    if (refused && now() - refused.at < INBOUND_AGAIN_MS) return create(body, key, signal);
    let made: any;
    try {
      made = await create({ ...body, network: { inbound: "boat-only" } }, key, signal);
    } catch (e) {
      const said = e instanceof ProviderError ? `${e.code ?? ""} ${e.said ?? ""}` : "";
      const code = INBOUND_REFUSALS.exec(said)?.[0];
      if (!code) throw e;
      // Another key: boat keeps a key's first answer, and this body differs from that one's.
      made = await create(body, `${key}-o`.slice(0, 63), signal);
      if (refused?.code !== code) console.warn(`${new Date().toISOString()} WARN ${NAME} refused the supplier-only inbound setting, so boxes are made open to inbound connections: ${said.trim().slice(0, 200)}`);
      refused = { at: now(), code };
      return made;
    }
    if (refused) console.info(`${new Date().toISOString()} INFO ${NAME} take the supplier-only inbound setting again: boxes are made closed to inbound connections`);
    refused = undefined;
    return made;
  }

  /** boat's answer to a create: the box, and the addresses of the ports asked for (`hostedPorts`). */
  async function create(body: Record<string, unknown>, key: string, signal?: AbortSignal): Promise<any> {
    for (let tries = 0; ; tries++) {
      try {
        return (await http.call("POST", "/sandboxes", { body, headers: { "Idempotency-Key": key }, signal })).body;
      } catch (e) {
        if (e instanceof ProviderError && e.code === "idempotency_in_progress" && tries < 10) {
          await pause(pollMs, signal);
          continue;
        }
        throw e;
      }
    }
  }

  const destroy: Provider["destroy"] = async (id, options) => {
    const { status } = await http.call("DELETE", box(id), { headers: { "X-Ascii-Confirm-Delete": id }, ok: [404], signal: options?.signal });
    for (const k of hosted.keys()) if (k.startsWith(`${id}:`)) hosted.delete(k);
    options?.confirmed?.(status === 404 ? "absent" : "delete_acknowledged");
  };

  /** Runs `command` detached; with `wait`, until it ends (at most STEP_MS), failing on a non-zero exit or past the
   * deadline, its error naming `step` (a recipe step's start) and the output's end, each without a URL's query (a
   * signed link's): a step that hangs says where, as one that fails says why. */
  async function run(id: string, command: string, wait: boolean, signal?: AbortSignal, step?: string): Promise<void> {
    const started = await onBox("POST", `${box(id)}/commands`, { body: { command, detached: true }, signal });
    if (!wait) return;
    const pid = started.body?.processId;
    const until = now() + STEP_MS;
    const firstRegularPoll = performance.now() + pollMs;
    let delay = Math.min(100, pollMs);
    const tail = (body: any) => noQuery(String(body?.stderr || body?.stdout || "").trim().split("\n").slice(-3).join(" / ")).slice(0, 300);
    let last: any;
    for (;;) {
      if (now() > until) {
        const end = tail(last);
        throw new ProviderError("unreachable", `a step of the sandbox build at ${NAME} didn't finish within ${STEP_MS / 60_000} minutes${step ? `, ${step}` : ""}${end ? `: ${end}` : ""}`);
      }
      await pause(delay, signal);
      const st = await http.call("GET", `${box(id)}/commands/${pid}`, { query: { tailBytes: "2000" }, signal });
      if (st.body?.running) {
        delay = !last && delay < pollMs ? Math.max(0, firstRegularPoll - performance.now()) : pollMs;
        last = st.body;
        continue;
      }
      if (st.body?.exitCode === 0) return;
      throw new ProviderError("failed", `a step failed in the build box at ${NAME} (exit ${st.body?.exitCode ?? st.body?.status})${step ? `, ${step}` : ""}: ${tail(st.body)}`);
    }
  }

  /** Saves box `id` as the snapshot `name`, waiting until boat says it is ready (at most SAVE_MS). A save of that name
   * already under way is waited for instead, unless beforeSave inspected this particular box. */
  async function save(id: string, name: string, signal?: AbortSignal, beforeSave?: BuildOptions["beforeSave"]): Promise<string> {
    if (beforeSave) await beforeSave(id);
    try {
      await http.call("POST", "/saved-snapshots", { body: { sandboxId: id, name }, signal });
    } catch (e) {
      if (beforeSave || !(e instanceof ProviderError && e.code === "save_in_progress")) throw e;
    }
    return settle(name, signal, beforeSave ? id : undefined);
  }

  /** Waits until the save of `name` is ready (at most SAVE_MS), failing as boat says it failed. */
  async function settle(name: string, signal?: AbortSignal, inspectedBox?: string): Promise<string> {
    const until = now() + SAVE_MS;
    for (;;) {
      const g = await http.call("GET", `/saved-snapshots/${encodeURIComponent(name)}`, { signal });
      const status = g.body?.snapshot?.status;
      if (status === "ready") {
        if (inspectedBox !== undefined && g.body.snapshot.sourceSandboxId !== inspectedBox) {
          throw new ProviderError("failed", `${NAME} couldn't confirm that snapshot ${name} came from the inspected box`);
        }
        return name;
      }
      if (status === "failed") throw new ProviderError("failed", `${NAME} couldn't save the snapshot ${name}`, undefined, undefined, g.body?.snapshot?.error);
      if (now() > until) throw new ProviderError("unreachable", `${NAME} didn't finish saving a sandbox within ${SAVE_MS / 60_000} minutes`);
      await pause(pollMs, signal);
    }
  }

  return {
    id: "boat",

    async create(c: CreateOptions): Promise<Box> {
      const bad = badKey(c.key);
      if (bad) throw new ProviderError("failed", bad);
      const labels = labelsFor(c);
      const a = await createBox(
        {
          from: c.template,
          type: typeFor(c.size ?? DEFAULT_SIZE),
          ttlSeconds: seconds(c.lifetimeMs),
          labels,
          name: `fleetd ${c.key}`,
          noEnv: true,
          // An image build's box is saved (`snapshot`) once it ran setup; no other box ever is.
          ...(c.keep ? {} : { snapshots: false }),
          monitoring: false,
          // Written before the box is ready, so a service of its image finds them as it starts.
          ...(c.files?.length ? { files: c.files } : {}),
          ...(c.ports?.length ? { hostedPorts: c.ports.map((port) => ({ port })) } : {}),
        },
        c.key,
        c.signal,
      );
      const id = String(a.sandbox.id);
      // The same address `POST /host` answers for the port, its token in it: `connect` asks for none then.
      for (const h of (a.hostedPorts ?? []) as { port?: unknown; url?: unknown }[]) if (typeof h.url === "string" && h.url && c.ports?.includes(Number(h.port))) hosted.set(`${id}:${Number(h.port)}`, h.url);
      return { id, labels };
    },

    destroy,

    async list(l = {}) {
      const out: Box[] = [];
      let cursor: string | undefined;
      do {
        const a = await http.call("GET", "/sandboxes", { query: { label: `${LABEL}=1`, limit: "200", cursor }, signal: l.signal });
        for (const s of (a.body?.sandboxes ?? []) as any[]) {
          if (s.state === "cancelled") continue;
          out.push({ id: String(s.id), labels: { ...(s.labels ?? {}) } });
        }
        cursor = a.body?.pageInfo?.hasMore ? (a.body.pageInfo.nextCursor ?? undefined) : undefined;
      } while (cursor);
      return out.filter((b) => b.labels[LABEL] === "1");
    },

    async start(id: string, s: StartOptions) {
      if (s.argv.length === 0) throw new ProviderError("failed", "nothing to start: the command is empty");
      let envAt: string | undefined;
      if (Object.keys(s.env).length > 0) {
        envAt = envPath();
        await onBox("PUT", `${box(id)}/files`, { body: { path: envAt, content: envFile(s.env) }, signal: s.signal });
      }
      if (s.signal?.aborted) throw new ProviderError("failed", "cancelled");
      await run(id, launcher(s.argv, { envAt, cwd: s.cwd, log: START_LOG, first: NO_SMTP }), false, s.signal);
    },

    async connect(id, port, secret, c = {}) {
      let url = hosted.get(`${id}:${port}`);
      if (!url) {
        const a = await onBox("POST", `${box(id)}/host`, { body: { port }, signal: c.signal });
        url = String(a.body?.url ?? "");
        if (!url) throw new ProviderError("failed", `${NAME} gave no address for port ${port} of the box`);
        hosted.set(`${id}:${port}`, url);
      }
      const token = new URL(url).searchParams.get("_token") ?? "";
      if (c.signal?.aborted) throw new ProviderError("failed", "cancelled");
      return dial({ name: NAME, url, headers: { [SECRET_HEADER]: secret }, secrets: [token, secret], signal: c.signal, WebSocket: o.WebSocket });
    },

    async read(id, path, max, r = {}) {
      let a: Answer;
      try {
        a = await onBox("GET", `${box(id)}/files`, { query: { path, encoding: "base64" }, signal: r.signal });
      } catch (e) {
        if (e instanceof ProviderError && e.status === 413) throw new ProviderError("failed", `${path} in the box is larger than ${NAME} read (5 MiB)`, 413);
        if (e instanceof ProviderError && e.status === 404) throw new ProviderError("failed", `the box has no file ${path}`, 404);
        throw e;
      }
      const bytes = Buffer.from(String(a.body?.content ?? ""), "base64");
      if (bytes.length > max) throw new ProviderError("failed", `${path} in the box is larger than ${max} bytes`);
      return new Uint8Array(bytes);
    },

    async lifetime(id, ms, l = {}) {
      await http.call("PATCH", box(id), { body: { ttlSeconds: seconds(ms) }, signal: l.signal });
    },

    snapshot: (id, name, s = {}) => save(id, name, s.signal),

    async forget(template, f = {}) {
      await http.call("DELETE", `/saved-snapshots/${encodeURIComponent(template)}`, { ok: [404], signal: f.signal });
    },

    async saved(prefix, o = {}) {
      // Every page: boat documents none for this list, but one it sends is followed, as `list` does, so a template
      // never drops off the first page behind a bot's many images (which share the prefix).
      const out: Saved[] = [];
      let cursor: string | undefined;
      do {
        const a = await http.call("GET", "/saved-snapshots", { query: { namePrefix: prefix, cursor }, signal: o.signal });
        for (const s of (a.body?.snapshots ?? []) as any[]) out.push({ name: String(s.name), status: s.status, at: String(s.createdAt ?? "") });
        cursor = a.body?.pageInfo?.hasMore ? (a.body.pageInfo.nextCursor ?? undefined) : undefined;
      } while (cursor);
      return out;
    },

    settled: (name, o = {}) => settle(name, o.signal),

    async build(dockerfile: string, b: BuildOptions) {
      const r = parse(dockerfile);
      b.onLog?.(`${NAME} build no images: the recipe's steps run on their own Ubuntu 24.04 image, not ${r.from}`);
      // One key per build: boat keeps a key 24 hours and answers its box again, so a key reused after a failed build
      // would answer the box that build already deleted. Retries inside this call share it, and make no second box.
      const key = `build-${crypto.randomUUID().slice(0, 8)}-${b.name}`.slice(0, 63).replace(/-+$/, "");
      const buildSize = b.size && b.size.cpu >= BUILD_SIZE.cpu && b.size.memGb >= BUILD_SIZE.memGb ? b.size : BUILD_SIZE;
      const { sandbox: s } = await create(
        { type: typeFor(buildSize), ttlSeconds: 2 * 3600, labels: { ...b.labels, [LABEL]: "1", "fleetd-build": b.name }, name: `fleetd build ${b.name}`, noEnv: true },
        key,
        b.signal,
      );
      const id = String(s.id);
      b.onBox?.(id);
      try {
        const until = now() + BUILD_UP_MS;
        for (;;) {
          const g = await http.call("GET", box(id), { signal: b.signal });
          const state = String(g.body?.sandbox?.state ?? "");
          if (READY.has(state)) break;
          if (state === "error" || state === "cancelled") throw new ProviderError("failed", `the build box at ${NAME} didn't start`, undefined, undefined, g.body?.sandbox?.error ?? state);
          if (now() > until) throw new ProviderError("failed", `the build box at ${NAME} didn't start within 10 minutes`);
          await pause(pollMs, b.signal);
        }
        b.onLog?.("dropping the apt sources the base image adds besides Ubuntu's own");
        await run(id, `sudo bash -c ${shq(`set -e; ${APT_OWN}`)}`, true, b.signal);
        const env: [string, string][] = [];
        let cwd = "/";
        let user = "root";
        for (const step of r.steps) {
          if (step.op === "ENV") for (let i = 0; i + 1 < step.args.length; i += 2) env.push([step.args[i]!, step.args[i + 1]!]);
          else if (step.op === "WORKDIR") cwd = step.args[0]!;
          else if (step.op === "USER") user = step.args[0]!;
          else {
            const said = `RUN ${noQuery(step.args[0]!).slice(0, 120)}`;
            b.onLog?.(said);
            const exports = env.map(([k, v]) => `export ${k}=${shq(v)}; `).join("");
            const script = `${exports}mkdir -p ${shq(cwd)} && cd ${shq(cwd)} && ${step.args[0]}`;
            await run(id, `sudo -H -u ${shq(user)} bash -c ${shq(`set -e; ${script}`)}`, true, b.signal, said);
          }
        }
        if (env.length > 0) {
          const lines = env.map(([k, v]) => `${k}=${JSON.stringify(v)}`).join("\n");
          await run(id, `sudo bash -c ${shq(`printf '%s\\n' ${shq(lines)} >> /etc/environment`)}`, true, b.signal);
        }
        // What a start needs in it, as the box's own user, before anything is saved under the name.
        if (b.check) {
          b.onLog?.("checking what a start needs is in the template");
          await run(id, `bash -c ${shq(`set -e; ${b.check}`)}`, true, b.signal);
        }
        return await save(id, b.name, b.signal, b.beforeSave);
      } finally {
        await destroy(id).catch(() => {});
      }
    },
  };
}

const seconds = (ms: number) => Math.min(2_592_000, Math.max(1, Math.ceil(ms / 1000)));

/** boat's own error codes (docs.boat.dev/api/v1, "Error model" and "Limits and retries"). */
function refine(a: Answer, _words: string): { reason: "billing" | "limit" | "rate" | "failed"; message: string } | undefined {
  const code = String(a.body?.code ?? a.body?.error?.code ?? "");
  switch (code) {
    case "billing_required":
    case "credit_required":
      return { reason: "billing", message: `${NAME} won't start sandboxes on this account until its billing is sorted out.` };
    case "team_member_cap_reached":
    case "member_limit_reached":
      return { reason: "limit", message: `the organization owner at ${NAME} has capped this member's use.` };
    case "org_suspended":
      return { reason: "billing", message: `${NAME} have suspended the organization's wallet.` };
    case "trial_machine_class_not_allowed":
    case "machine_class_plan_required":
      return { reason: "billing", message: `the plan at ${NAME} for this account doesn't include that sandbox size.` };
    case "trial_compute_limit_reached":
      return { reason: "billing", message: `the free trial hours at ${NAME} are used up.` };
    case "rate_limited": {
      // It names the window whose starts are used up (docs.boat.dev/limits): a minute's free by themselves within one,
      // so asked again then (`rate`); an hour's or a day's don't, and a retry each minute wouldn't help: the plan's
      // limit, with its wait.
      const b = a.body;
      const window = String(b?.window ?? b?.error?.window ?? b?.details?.window ?? b?.error?.details?.window ?? "");
      if (window === "minute") return { reason: "rate", message: `the limit of ${NAME} on sandbox starts a minute is reached for now.` };
      return { reason: "limit", message: `the limit of ${NAME} on sandbox starts${window ? ` a${window === "hour" ? "n" : ""} ${window}` : ""} is reached.` };
    }
    case "limit_reached":
      return { reason: "limit", message: `the limit of ${NAME} on sandboxes at once is reached.` };
    case "snapshot_not_found":
      return { reason: "failed", message: `${NAME} have no saved snapshot by that name: build it first.` };
  }
  return undefined;
}
