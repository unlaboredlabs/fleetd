// How the node's own fleetd reaches a hosted box. A provider's template may hold another fleetd build than the node's
// (one built for an older release, a build of one's own), so each box starts this small script under the template's Bun
// first (`bootArgv`), on the guest's port, taking a WebSocket only with the box's secret, as the guest does. Over that one
// link the node hands it its fleetd (`deliver`): the URL of this very build's release asset, which the box fetches
// itself, or, where there is none (a build of one's own), the binary's bytes. A template built for this release holds
// that build at FLEETD_PATH already: the script starts it there when its SHA-256 is the one asked for, fetching
// nothing. The script checks the SHA-256, then runs `fleetd sandbox-guest` on the same port and waits on it: the node
// dials again and finds the guest.
//
// The script's text holds no value: the secret is its environment's, given at start, never at create.
//
// A template may start the guest itself instead (`guestService`): a service of its image runs its own fleetd at each
// boot, with the secret a create wrote in the box (`secretFile`), and no command, bootstrap or SHA-256 at the start. Its
// guest says its protocol and build in its first message (`greeting`): a node takes any guest of its own protocol
// (../mux.ts GUEST_PROTOCOL), and starts one of another protocol again on its own build, by the bootstrap above.
import type { Duplex as WebDuplex } from "../../../sandbox/providers/index.ts";
import { FLEETD_PATH, GUEST_PORT, SECRET_HEADER } from "../../../sandbox/providers/index.ts";
import { START_LOG } from "../../../sandbox/providers/boat.ts";
import { word } from "../../../sandbox/providers/recipe.ts";
import { NO_SMTP, noQuery, shq } from "../../../sandbox/providers/shell.ts";
import { FRAME } from "../mux.ts";
import boot from "./boot.mjs" with { type: "text" };
import service from "./guest_service.sh" with { type: "text" };

/** Where the box keeps fleetd and the guest's files: the box user's own, outside any path the node mirrors. */
const DEFAULT_BOX_DIR = "/tmp/.fleetd-box";
export let BOX_DIR = DEFAULT_BOX_DIR;

/** Tests: a stand-in box runs on the test's machine, where test runs side by side would share one BOX_DIR (its
 * sessions' bundles, which a box's sealing clears by a glob): each test process takes its own (test/preload.ts). */
export function setBoxDir(dir: string): void {
  BOX_DIR = dir;
}

/** The script, run under the template's Bun with `bun -e`: in ./boot.mjs, a text file, so this module holds no in-box
 * code of its own (it's box side: docs/CONTRIBUTING.md "The package"). */
const SCRIPT = `\n${boot.replaceAll("{{SECRET_HEADER}}", SECRET_HEADER)}`;

/** The box's first command and its environment besides the secret. It first makes `dirs` (outermost first) the box
 * user's, with sudo where the user can't: the machine's paths the session's files take, the node.sock's among them,
 * which the guest listens at as soon as the node dials. `keep`: a directory on the disk the provider keeps across a
 * stop (BOX_DIR, in /tmp, isn't), where the script keeps the last build it took and starts it again when it is the one
 * asked for (`kept`): a box woken from its disk on a new machine takes no fleetd again. */
export function bootArgv(dirs: string[] = [], keep?: string, o: { unlessService?: boolean } = {}): { argv: string[]; env: Record<string, string> } {
  // `unlessService`: a box whose image starts the guest itself (`guestService`), and has what it starts it with (a
  // kept secret, a fleetd), starts no bootstrap, so the two never race for the port: a box woken from its disk, which
  // may or may not be of such an image. Its service is started again if it isn't running (it ran at the boot before
  // the box's home was back, and found no fleetd kept there), and runs on if it is.
  const again = `systemctl is-active -q ${GUEST_SERVICE} || sudo -n systemctl start --no-block ${GUEST_SERVICE} >/dev/null 2>&1 || true`;
  const first = o.unlessService ? [`if ${serviceStarts(keep)}; then ${again}; exit 0; fi`] : [];
  return {
    argv: ["sh", "-c", [...first, ...makeDirs(dirs), `exec bun -e ${shq(SCRIPT)}`].join("; ")],
    env: { FLEETD_BOOT_PORT: String(GUEST_PORT), FLEETD_BOOT_DIR: BOX_DIR, FLEETD_BOOT_BAKED: FLEETD_PATH, ...(keep ? { FLEETD_BOOT_KEEP: keep } : {}) },
  };
}

/** The sh test that a box's image starts its guest at its boot (`guestService`): it has the service, the secret a
 * create gave it, and a fleetd to start, the image's or one kept in `keep`. */
function serviceStarts(keep?: string): string {
  const bins = [FLEETD_PATH, ...(keep ? [`${keep}/fleetd`, `${keep}/fleetd.next`] : [])].map((b) => `[ -x ${shq(b)} ]`);
  return `[ -e ${shq(UNIT)} ] && [ -s ${shq(`${GUEST_STATE}/secret`)} ] && { ${bins.join(" || ")}; }`;
}

/** sh lines that make `dirs` (outermost first) the box user's, with sudo where the user can't. */
function makeDirs(dirs: string[]): string[] {
  return [...new Set(dirs.filter((d) => d.startsWith("/") && d !== "/"))]
    .sort((a, b) => a.length - b.length)
    .map((d) => `d=${shq(d)}; [ -d "$d" ] || mkdir -p "$d" 2>/dev/null || sudo -n mkdir -p "$d"; [ -w "$d" ] || sudo -n chown "$(id -u):$(id -g)" "$d"`);
}

/** The systemd unit a template starts the guest with (`guestService`). */
export const GUEST_SERVICE = "fleetd-guest";
const UNIT = `/etc/systemd/system/${GUEST_SERVICE}.service`;
const OOM_POLICY = "OOMPolicy=continue";

/** A kept disk takes a new fleetd but keeps its original unit. At session setup, give an older unit the same
 * policy without stopping the guest. A stand-in box must never touch this machine's unit. */
export function updateGuestPolicy(): string {
  const unit = BOX_DIR === DEFAULT_BOX_DIR ? UNIT : `${BOX_DIR}/${GUEST_SERVICE}.service`;
  const dropIn = shq(`${unit}.d/oom.conf`);
  return `if [ -f ${shq(unit)} ] && [ ! -f ${dropIn} ] && ! grep -Fxq ${shq(OOM_POLICY)} ${shq(unit)}; then
  printf '%s\\n' '[Service]' ${shq(OOM_POLICY)} | sudo -n install -Dm644 /dev/stdin ${dropIn}
  sudo -n systemctl daemon-reload || { sudo -n rm -f ${dropIn}; exit 1; }
fi`;
}

/** Where the template keeps the service's script (./guest_service.sh). */
const LAUNCHER = "/usr/local/lib/fleetd/guest-service";
/** The box's user, whom boat's commands run as. */
const BOX_USER = "user";
/** What boat's own commands run with, which the guest's service takes as well, so the guest and all it starts see the
 * box as a start command's guest did: its agent's environment file, as many open files, and a login shell. */
const COMMAND_ENV = "/opt/ascii-agent/.env";
const COMMAND_FILES = 524288;

/** Where the image's service keeps the box's secret (`guestService`): its own directory, the box user's alone, on the
 * disk a stop keeps, outside the agent's home. */
const GUEST_STATE = "/var/lib/fleetd-guest";

/** Where a create writes the box's secret for the guest its image starts (`CreateOptions.files`): BOX_DIR's, where
 * the service takes it from and keeps it on the kept disk. */
export const secretFile = (): string => `${BOX_DIR}/secret`;

/**
 * The recipe's steps (a template's, after its fleetd at FLEETD_PATH) that make each box from it start fleetd's guest
 * by itself at each boot: a systemd service as the box's user, with the environment boat's commands get, that runs
 * ./guest_service.sh. It makes `dirs` the user's (as `bootArgv` does), takes the box's secret from the file its
 * create wrote (`secretFile`) to its own directory on the disk a stop keeps (a box woken on a new machine has its
 * secret still), and runs the newest fleetd it has, the one kept in `keep` (a bootstrap's, or a staged one:
 * `stageArgv`) or the image's own, nothing fetched or hashed: the image's build checked it. A box with no secret at
 * all (made by a node that writes none), or no fleetd (an image without one, before a bootstrap kept one), starts
 * nothing, and its node starts the guest itself.
 */
export function guestService(o: { dirs?: string[]; keep: string }): string {
  const script = guestLauncher(o);
  const unit = [
    "[Unit]",
    "Description=fleetd's guest, from the box's own fleetd",
    "[Service]",
    "Type=simple",
    `User=${BOX_USER}`,
    `WorkingDirectory=-/home/${BOX_USER}`,
    `EnvironmentFile=-${COMMAND_ENV}`,
    `LimitNOFILE=${COMMAND_FILES}`,
    `ExecStart=/bin/bash -lc 'exec ${LAUNCHER}'`,
    // Only the guest stops with the unit: the session hosts it started run on, as they do when a node starts it again.
    "KillMode=process",
    // A command killed for memory must not make systemd stop the guest.
    OOM_POLICY,
    "[Install]",
    "WantedBy=multi-user.target",
  ];
  const lines = (text: string[]) => text.map(word).join(" ");
  const dir = LAUNCHER.slice(0, LAUNCHER.lastIndexOf("/"));
  return `# Each box starts fleetd's guest at its boot (node/sandbox/remote/bootstrap.ts guestService).
RUN mkdir -p ${word(dir)} ${word(GUEST_STATE)} /etc/systemd/system/multi-user.target.wants \\
 && chown ${word(`${BOX_USER}:${BOX_USER}`)} ${word(GUEST_STATE)} && chmod 700 ${word(GUEST_STATE)} \\
 && printf '%s\\n' ${lines(script.trimEnd().split("\n"))} > ${word(LAUNCHER)} && chmod 755 ${word(LAUNCHER)} \\
 && printf '%s\\n' ${lines(unit)} > ${word(UNIT)} \\
 && ln -sf ${word(UNIT)} ${word(`/etc/systemd/system/multi-user.target.wants/${GUEST_SERVICE}.service`)}
`;
}

/** The service's script (./guest_service.sh) for `guestService`'s `dirs` and `keep`. Tests: `fleetd`, `state`, `log`
 * and `first` stand in for FLEETD_PATH, the secret's directory, START_LOG and what a start runs first (NO_SMTP). */
export function guestLauncher(o: { dirs?: string[]; keep: string; fleetd?: string; state?: string; log?: string; first?: string }): string {
  return service
    .replaceAll("{{DIR}}", shq(BOX_DIR))
    .replaceAll("{{KEEP}}", shq(o.keep))
    .replaceAll("{{STATE}}", shq(o.state ?? GUEST_STATE))
    .replaceAll("{{LOG}}", shq(o.log ?? START_LOG))
    .replaceAll("{{FIRST}}", o.first ?? NO_SMTP)
    .replaceAll("{{DIRS}}", makeDirs(o.dirs ?? []).join("\n"))
    .replaceAll("{{FLEETD}}", shq(o.fleetd ?? FLEETD_PATH))
    .replaceAll("{{PORT}}", String(GUEST_PORT));
}

/** A detached command that fetches this release's fleetd (`sha256`, at FLEETD_STAGE_URL in its environment: a signed
 * link stays out of the command's text) to `keep`, checked, as the build the guest service takes at the box's next boot
 * (`guestService`). The guest running now keeps its own: a node stages one in a box whose guest is another build,
 * which it takes when its protocol is the node's, and the box catches up between its starts, never in one. */
export function stageArgv(keep: string, sha256: string, o: { after?: number } = {}): string[] {
  if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error("a staged fleetd needs its SHA-256 in hex");
  const next = `${keep}/fleetd.next`;
  const part = `${next}.part`;
  // The staged build's SHA-256 beside it, so a box that has it staged already fetches nothing again; the service takes
  // it away with the build.
  const mark = `${next}.sha256`;
  const steps = [
    `mkdir -p ${shq(keep)}`,
    // A release asset's address answers with a redirect to its bytes: followed, as every fetch of fleetd's is.
    `curl -fsSL --retry 2 -o ${shq(part)} "$FLEETD_STAGE_URL"`,
    `echo ${shq(`${sha256}  ${part}`)} | sha256sum -c --quiet -`,
    `chmod 755 ${shq(part)}`,
    `mv -f ${shq(part)} ${shq(next)}`,
    `echo ${sha256} > ${shq(mark)}`,
  ];
  // `after`: seconds it waits first, so its download stays out of the way of the start that staged it.
  const wait = o.after ? [`sleep ${Math.max(0, Math.floor(o.after))}`] : [];
  const staged = `[ -x ${shq(next)} ] && [ "$(cat ${shq(mark)} 2>/dev/null)" = ${sha256} ]`;
  return ["sh", "-c", [...wait, `if ${staged}; then exit 0; fi`, `{ ${steps.join(" && ")}; } || { rm -f ${shq(part)}; echo "fleetd-guest: this release's fleetd wasn't staged"; exit 1; }`].join("; ")];
}

/** Where the node's fleetd comes from: its release asset's URL when it has one, and its bytes otherwise. */
export type Source = { sha256: string; url?: string; bytes: () => Promise<Uint8Array> };

/** The most bytes sent in one WebSocket message. */
const PIECE = 1 << 20;

/** What the box's first message on a fresh link says it is: the bootstrap, or the guest itself (its mux frames);
 * undefined when the link closed first (a provider's proxy takes a link before anything in the box listens). */
export async function firstWord(link: WebDuplex): Promise<"bootstrap" | "guest" | undefined> {
  return (await greeting(link))?.kind;
}

/** How fleetd really reached the box (`deliver`): the template's own build, started where it is (`template`), the
 * build kept on the box's kept disk by an earlier start (`kept`, bootArgv's `keep`), fetched by the box itself at the
 * release asset's address (`address`), or its bytes sent over the link (`link`). `cause`,
 * only on `link` after the box's own fetch failed: why it failed, in the box's words, any URL's query left out. */
export type Delivered = { way: "template" | "kept" | "address" | "link"; cause?: string };

/** What the box's first message on a fresh link says (`firstWord`, read whole): the bootstrap, or the guest with the
 * protocols and build its hello names (../mux.ts GUEST_PROTOCOL, its session host's ../../runner/host_link.ts
 * PROTOCOL; `hostProtocol` and `version` are undefined from a guest before it said them). Undefined when the link
 * closed first. */
export type Greeting = { kind: "bootstrap" } | { kind: "guest"; protocol?: number; hostProtocol?: number; version?: string };

export async function greeting(link: WebDuplex): Promise<Greeting | undefined> {
  const reader = link.readable.getReader();
  try {
    const { value } = await Promise.race([reader.read(), Bun.sleep(10_000).then(() => ({ value: undefined }))]);
    if (!value) return undefined;
    if (value[0] === 0x7b && new TextDecoder().decode(value).includes('"bootstrap"')) return { kind: "bootstrap" };
    return { kind: "guest", ...hello(value) };
  } finally {
    reader.releaseLock();
  }
}

/** The hello in the guest's first frame (a DATA frame on the control channel), when it is one. */
function hello(bytes: Uint8Array): { protocol?: number; hostProtocol?: number; version?: string } {
  if (bytes.length < 9 || bytes[0] !== FRAME.DATA) return {};
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const length = v.getUint32(5);
  if (v.getUint32(1) !== 0 || bytes.length < 9 + length) return {};
  try {
    const m = JSON.parse(new TextDecoder().decode(bytes.subarray(9, 9 + length))) as { op?: unknown; protocol?: unknown; hostProtocol?: unknown; version?: unknown };
    if (m.op !== "hello") return {};
    return {
      ...(typeof m.protocol === "number" ? { protocol: m.protocol } : {}),
      ...(typeof m.hostProtocol === "number" ? { hostProtocol: m.hostProtocol } : {}),
      ...(typeof m.version === "string" ? { version: m.version } : {}),
    };
  } catch {
    return {};
  }
}

/** Hands the bootstrap on `link` this node's fleetd; resolves once the box checked it and starts the guest, with the
 * way it got there. */
export async function deliver(link: WebDuplex, source: Source): Promise<Delivered> {
  const reader = link.readable.getReader();
  const writer = link.writable.getWriter();
  const answer = async (): Promise<{ ok?: boolean; error?: string; way?: string }> => {
    const { value, done } = await Promise.race([reader.read(), Bun.sleep(180_000).then(() => ({ value: undefined, done: true }))]);
    if (done || !value) throw new Error("the box didn't say whether it took fleetd");
    return JSON.parse(new TextDecoder().decode(value)) as { ok?: boolean; error?: string; way?: string };
  };
  try {
    let cause: string | undefined;
    if (source.url) {
      await sendText(link, writer, { url: source.url, sha256: source.sha256 });
      const a = await answer();
      if (a.ok) return { way: a.way === "template" || a.way === "kept" ? a.way : "address" };
      cause = noQuery(a.error ?? "no reason given");
    }
    const plain = await source.bytes();
    const packed = Bun.gzipSync(plain as Uint8Array<ArrayBuffer>, { level: 1 });
    await sendText(link, writer, { size: packed.length, sha256: source.sha256, gzip: true });
    for (let at = 0; at < packed.length; at += PIECE) await writer.write(packed.subarray(at, at + PIECE));
    const a = await answer();
    if (!a.ok) throw new Error(`the box didn't take fleetd: ${noQuery(a.error ?? "no reason given")}`);
    return { way: a.way === "template" || a.way === "kept" ? a.way : "link", ...(cause ? { cause } : {}) };
  } finally {
    reader.releaseLock();
    writer.releaseLock();
  }
}

/** A WebSocket text message (the stream's writes go as binary ones, which the script takes as fleetd's bytes). */
async function sendText(link: WebDuplex, writer: WritableStreamDefaultWriter<Uint8Array>, o: unknown): Promise<void> {
  await writer.ready;
  link.sendText(JSON.stringify(o));
}
