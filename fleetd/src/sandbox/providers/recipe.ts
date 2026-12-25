// The image a hosted box starts from: the base Dockerfile (sandbox/image, with the distro, git, the pinned Bun and the
// libraries agents' tests need), and on top of it the pinned Claude Code and the fleetd binary (`hosted`). That template is built in the team's
// own provider account with the team's key (each client's `build`); fleetd publishes no image holding Claude Code.
//
// The recipe holds one FROM, then only RUN, ENV, WORKDIR and USER, so it builds with no context files on any
// provider: boat (which builds no images) replays them on a fresh box before saving it as a snapshot, and a provider
// with a build API would take them as its steps.
import base from "../image/Dockerfile" with { type: "text" };
import { podmanCheck, withPodman } from "../image/podman.ts";
import {
  ADB_SERVER_PORT,
  AGENT_DEVICE_SHA256,
  AGENT_DEVICE_SKILL_SHA256,
  AGENT_DEVICE_SKILL_URL,
  AGENT_DEVICE_URL,
  AVD,
  AVD_CONFIG,
  CLIENT_PACKAGES,
  EMULATOR_PACKAGES,
  type Package,
  REACHED,
  wrapperScript,
} from "../../node/device/pins.ts";
import { TESTED } from "../../node/runner/claude_pins.ts";
import { noQuery, shq } from "./shell.ts";

export type Step = { op: "RUN" | "ENV" | "WORKDIR" | "USER"; args: string[] };
export type Recipe = { from: string; steps: Step[] };

/** The Dockerfile's FROM and steps. Throws on anything else: a COPY, ADD, ARG, heredoc or second stage. */
export function parse(dockerfile: string): Recipe {
  const lines: string[] = [];
  let cur = "";
  for (const raw of dockerfile.split("\n")) {
    const line = raw.replace(/\r$/, "");
    if (cur === "" && (/^\s*#/.test(line) || line.trim() === "")) continue;
    if (/^\s*#/.test(line)) continue; // a comment inside a continued instruction
    // As Docker reads it: a backslash at a line's end joins the next line onto it, so a RUN split over lines is one
    // shell line (kept with its newline, sh would run each line as a command of its own).
    if (line.endsWith("\\")) {
      cur += line.slice(0, -1);
      continue;
    }
    lines.push((cur + line).trim());
    cur = "";
  }
  if (cur.trim()) lines.push(cur.trim());
  let from: string | undefined;
  const steps: Step[] = [];
  for (const l of lines) {
    const m = /^(\w+)\s+([\s\S]*)$/.exec(l);
    if (!m) throw new Error(`the recipe has a line fleetd can't read: ${l.slice(0, 80)}`);
    const op = m[1]!.toUpperCase();
    const rest = m[2]!.trim();
    if (op === "FROM") {
      if (from !== undefined) throw new Error("the recipe has a second FROM: hosted templates take one stage");
      from = rest;
      continue;
    }
    if (from === undefined) throw new Error(`the recipe's first instruction is ${op}, not FROM`);
    if (op === "RUN") {
      if (rest.startsWith("[")) throw new Error("the recipe's RUN in JSON form isn't supported: write it as a shell line");
      if (/(?<!<)<<(?!<)-?\s*['"]?\w+/.test(rest)) throw new Error("the recipe has a heredoc: write the file with printf in a RUN");
      steps.push({ op, args: [rest] });
    } else if (op === "ENV") steps.push({ op, args: envPairs(rest) });
    else if (op === "WORKDIR" || op === "USER") steps.push({ op, args: [rest] });
    else throw new Error(`the recipe has ${op}: hosted templates take only RUN, ENV, WORKDIR and USER after FROM`);
  }
  if (from === undefined) throw new Error("the recipe has no FROM");
  return { from, steps };
}

/** `ENV A=1 B="two words"` (or the old `ENV A 1`) as [name, value, name, value…]. */
function envPairs(rest: string): string[] {
  if (!/^[A-Za-z_][A-Za-z0-9_]*=/.test(rest)) {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)\s+([\s\S]*)$/.exec(rest);
    if (!m) throw new Error(`the recipe's ENV ${rest.slice(0, 40)} can't be read`);
    return [m[1]!, m[2]!];
  }
  const out: string[] = [];
  const re = /([A-Za-z_][A-Za-z0-9_]*)=("(?:[^"\\]|\\.)*"|'[^']*'|\S*)\s*/gy;
  let m: RegExpExecArray | null;
  let at = 0;
  while ((m = re.exec(rest))) {
    let v = m[2]!;
    if (v.startsWith('"')) v = v.slice(1, -1).replace(/\\(.)/g, "$1");
    else if (v.startsWith("'")) v = v.slice(1, -1);
    out.push(m[1]!, v);
    at = re.lastIndex;
    if (at >= rest.length) break;
  }
  if (at < rest.length) throw new Error(`the recipe's ENV ${rest.slice(0, 40)} can't be read`);
  return out;
}

/** What a hosted box needs on top of the base: Claude Code at the version fleetd was tested with, and fleetd itself. */
export type HostedPins = {
  /** `TESTED` of runner/claude.ts. */
  claude: string;
  /** The fleetd release binary for linux x64 and its SHA-256, at FLEETD_PATH: a box's bootstrap starts that one when
   * it is the node's own build, and fetches the node's otherwise (node/sandbox/remote/bootstrap.ts), so a template
   * built for one release still serves the next. */
  fleetd?: { url: string; sha256: string };
};

/** Claude Code's linux x64 build of each version a hosted template installs (TESTED of runner/claude.ts), by its
 * SHA-256 as its release's manifest.json gives it (downloads.claude.ai/claude-code-releases/<version>/manifest.json,
 * `platforms["linux-x64"].checksum`): the binary is fetched and checked, never an install script's latest word. A
 * bump of TESTED adds its line here. */
export const CLAUDE_LINUX_X64: Readonly<Record<string, string>> = {
  "2.1.314": "4487042b4c4f5d88d4568f68ae98aae0b1ffae58864cf57fb868641bc5f84594",
  "2.1.332": "a2df1f41bb00250992926420d0063f89b127cb81abdd284dbefb80c50ff1d026",
  "2.1.354": "90de4f327e39b750d9592f5c5254b398f43b5dbc6faa91dc688b7006966ed7e5",
  "2.1.355": "74c5538dddbdbacc701f55ada9b49f5b28790929678fcefe7e2e0c0331e48eb2",
  "2.1.358": "b4867406bbf4053e627d466a46dde08b509962e4f0cd240deefc08ed440617d5",
};
export const CLAUDE_DOWNLOADS = "https://downloads.claude.ai/claude-code-releases";
/** Where every hosted template has its Claude Code, which a hosted start runs (node/place/hosted.ts BOX_CLAUDE): its
 * own, not /usr/local/bin's, which a provider's image or a bot's setup may hold another of. The pinned binary is
 * linked here; templates from before it was pinned had its installer's launcher at the same path. */
export const CLAUDE_PATH = "/opt/claude/.local/bin/claude";

/** Where the baked Android SDK, AVD and Quick Boot snapshot live in a hosted box's template image (persisted under
 * /opt, symlinked to node/place/box_emulator.ts BOX_ROOT at /var/tmp/fleetd-android so /var/tmp resets never wipe it). */
export const ANDROID_BAKED = "/opt/fleetd-android";
export const ANDROID_ROOT = "/var/tmp/fleetd-android";
export const ANDROID_SNAPSHOT = `${ANDROID_BAKED}/avd/${AVD}.avd/snapshots/default_boot`;

/** What a template must hold before it is saved, run as the box's own user (the one a session runs as) in the build's
 * box, its last step (each provider's `build`, BuildOptions.check): the Claude Code a start runs, at CLAUDE_PATH and
 * at `claude`'s version, and the Bun a box's bootstrap runs under. The Android snapshot bake is best-effort, so it is
 * not required here. A build that fails it saves nothing, so a template a start couldn't run in is never one to start
 * from (W756: one without CLAUDE_PATH was, on 2026-11-20). */
export function templateCheck(claude: string): string {
  return `test -x ${word(CLAUDE_PATH)} && ${word(CLAUDE_PATH)} --version | grep -q ${versionLine(claude)} && bun --version >/dev/null`;
}

/** `v` as one word of a recipe's shell line, quoted for sh: every value a line here takes (a URL, a path, a version)
 * goes through it. Refused when it can't be quoted safely: a control character, a newline among them, would end the
 * Dockerfile's line and start an instruction of its own. The error leaves out a URL's query (a signed link's). */
export function word(v: string): string {
  if (/[\x00-\x1f\x7f]/.test(v)) throw new Error(`the recipe can't take ${JSON.stringify(noQuery(v))}: it has a control character, a newline or a tab`);
  return shq(v);
}

/** grep's pattern, quoted, for `claude --version`'s line at version `v`. */
const versionLine = (v: string) => word(`^${v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} `);

/** The shell line that fetches `url` to `path`, checks its SHA-256 and makes it executable, each value quoted. */
export function fetched(url: string, sha256: string, path: string): string {
  return `curl -fsSL ${word(url)} -o ${word(path)} \\
 && echo ${word(`${sha256}  ${path}`)} | sha256sum -c - \\
 && chmod 755 ${word(path)}`;
}

/** Where a hosted template holds fleetd (`HostedPins.fleetd`), which a box's bootstrap looks at first. */
export const FLEETD_PATH = "/usr/local/bin/fleetd";

/** The tunnel that carries a box's tailnet connections to its guest (node/sandbox/tailnet_box.ts): hev-socks5-tunnel
 * (MIT), its static x86_64 build, pinned. */
export const TUNNEL = {
  url: "https://github.com/heiher/hev-socks5-tunnel/releases/download/2.20.0/hev-socks5-tunnel-linux-x86_64",
  sha256: "e41895a668b2c1d3f80d3e84ea4f1280cd2c54dd8adfadc59d29351d1a76c528",
  path: "/usr/local/bin/hev-socks5-tunnel",
} as const;

/** Shell fragment that fetches and unpacks one Android package into `ANDROID_ROOT`, leaving the `.done` marker
 * `box_emulator` checks so `prepareScript()` / `toolsScript()` skips it. */
function androidPackageStep(p: Package): string {
  const name = p.url.split("/").at(-1) ?? "pkg";
  const done = `${ANDROID_ROOT}/.${name}.done`;
  const dl = `${ANDROID_ROOT}/dl/${name}`;
  const check = p.sha256 ? `echo ${word(`${p.sha256}  ${dl}`)} | sha256sum -c - >/dev/null` : `echo ${word(`${p.sha1}  ${dl}`)} | sha1sum -c - >/dev/null`;
  const dest = `${ANDROID_ROOT}/${p.dest}`;
  const unpack =
    p.unpack === "zip"
      ? `mkdir -p ${word(dest)} && unzip -q -o ${word(dl)} -d ${word(dest)}`
      : p.unpack === "tar.xz"
        ? `mkdir -p ${word(dest)} && tar -xJf ${word(dl)} -C ${word(dest)}`
        : `cp ${word(dl)} ${word(dest)}`;
  return `curl -fsSL -o ${word(dl)} ${word(p.url)} && ${check} && ${unpack} && rm -f ${word(dl)} && touch ${word(done)}`;
}

/** RUN steps that install the pinned Android SDK, AVD, and tools (scrcpy, ffmpeg, agent-device) into `ANDROID_BAKED`
 * (symlinked at `ANDROID_ROOT`), then best-effort cold-boot once, wait until the phone is online, and save it as the
 * `default_boot` Quick Boot snapshot every start resumes. If KVM is absent or the bake fails, the template still builds
 * cleanly and `bootIn` falls back to cold boot. */
function androidBakeSteps(): string {
  const sdk = `${ANDROID_ROOT}/sdk`;
  const avdHome = `${ANDROID_ROOT}/avd`;
  const avdDir = `${avdHome}/${AVD}.avd`;
  const emuHome = `${ANDROID_ROOT}/emulator-home`;
  const adb = `${sdk}/platform-tools/adb`;
  const emu = `${sdk}/emulator/emulator`;
  const agentDir = `${ANDROID_ROOT}/agent-device`;
  const agentEntry = `${agentDir}/node_modules/agent-device/bin/agent-device.mjs`;
  const serial = "emulator-5554";
  const avdIni = `avd.ini.encoding=UTF-8\npath=${avdDir}\ntarget=android-35\n`;
  const configIni = `AvdId=${AVD}\navd.ini.displayname=${AVD}\n${AVD_CONFIG}`;
  const manifest = JSON.stringify({
    name: "agent-device",
    description: "agent-device's skill, for the Android session fleetd opens with session_start kind android.",
  });
  const wrapper = wrapperScript(agentEntry, { root: sdk, adb });
  const pkgs = [...EMULATOR_PACKAGES(), ...CLIENT_PACKAGES().filter((p) => p.dest !== "sdk")];
  const pkgSteps = pkgs.map(androidPackageStep).join(" \\\n && ");
  // Single-line printf escapes (\n) so the Dockerfile RUN stays free of raw newlines (parse() rule).
  const esc = (s: string) => s.replaceAll("\\", "\\\\").replaceAll("\n", "\\n").replaceAll("%", "%%");
  const envExports = [
    `ANDROID_HOME=${word(sdk)}`,
    `ANDROID_SDK_ROOT=${word(sdk)}`,
    `ANDROID_AVD_HOME=${word(avdHome)}`,
    `ANDROID_EMULATOR_HOME=${word(emuHome)}`,
    `ANDROID_USER_HOME=${word(emuHome)}`,
    `ANDROID_TMP=${word(`${emuHome}/tmp`)}`,
    `ANDROID_ADB_SERVER_PORT=${ADB_SERVER_PORT}`,
    `ANDROID_EMULATOR_WAIT_TIME_BEFORE_KILL=120`,
  ].join(" ");
  const agentTgz = `${ANDROID_ROOT}/dl/agent-device.tgz`;
  const skillPath = `${agentDir}/plugin/skills/agent-device/SKILL.md`;
  return [
    `RUN mkdir -p ${word(ANDROID_BAKED)} && ln -sfn ${word(ANDROID_BAKED)} ${word(ANDROID_ROOT)} \\`,
    ` && mkdir -p ${word(`${ANDROID_ROOT}/dl`)} ${word(`${emuHome}/tmp`)} ${word(avdDir)} ${word(`${agentDir}/node_modules/agent-device`)} ${word(`${agentDir}/plugin/skills/agent-device`)} ${word(`${agentDir}/plugin/.claude-plugin`)} ${word(`${agentDir}/bin`)} \\`,
    ` && ${pkgSteps} \\`,
    ` && curl -fsSL -o ${word(agentTgz)} ${word(AGENT_DEVICE_URL)} && echo ${word(`${AGENT_DEVICE_SHA256}  ${agentTgz}`)} | sha256sum -c - >/dev/null && tar -xzf ${word(agentTgz)} -C ${word(`${agentDir}/node_modules/agent-device`)} --strip-components=1 && rm -f ${word(agentTgz)} \\`,
    ` && curl -fsSL -o ${word(skillPath)} ${word(AGENT_DEVICE_SKILL_URL)} && echo ${word(`${AGENT_DEVICE_SKILL_SHA256}  ${skillPath}`)} | sha256sum -c - >/dev/null \\`,
    ` && printf '%s\\n' ${word(manifest)} > ${word(`${agentDir}/plugin/.claude-plugin/plugin.json`)} \\`,
    ` && printf ${word(esc(wrapper))} > ${word(`${agentDir}/bin/agent-device`)} && chmod 755 ${word(`${agentDir}/bin/agent-device`)} && touch ${word(`${agentDir}/.done`)} \\`,
    ` && printf ${word(esc(avdIni))} > ${word(`${avdHome}/${AVD}.ini`)} \\`,
    ` && printf ${word(esc(configIni))} > ${word(`${avdDir}/config.ini`)} \\`,
    ` && chmod -R a+rwX ${word(ANDROID_BAKED)}`,
    `RUN if [ ! -r /dev/kvm ] || [ ! -w /dev/kvm ]; then echo "fleetd: skipping Android snapshot bake (no KVM)" >&2; exit 0; fi; \\`,
    ` if ! ( export ${envExports} \\`,
    `   && ${word(adb)} start-server \\`,
    `   && { booted=0; ep=""; \\`,
    `     for attempt in 1 2; do \\`,
    `       rm -f ${word(avdDir)}/*.lock; \\`,
    `       ${word(emu)} -avd ${AVD} -no-window -no-audio -no-boot-anim -no-metrics -accel on -no-snapshot-load -port 5554 </dev/null >${word(`${ANDROID_ROOT}/bake.log`)} 2>&1 & ep=$!; \\`,
    `       for i in $(seq 1 240); do [ "$(${word(adb)} -s ${serial} shell getprop sys.boot_completed 2>/dev/null | tr -d '\\r')" = "1" ] && { booted=1; break; }; kill -0 "$ep" 2>/dev/null || break; sleep 1; done; \\`,
    `       [ "$booted" = "1" ] && break; \\`,
    `       kill -9 "$ep" 2>/dev/null || true; wait "$ep" 2>/dev/null || true; \\`,
    `       ${word(adb)} kill-server || true; ${word(adb)} start-server || true; \\`,
    `     done; \\`,
    `     [ "$booted" = "1" ] || { tail -n 40 ${word(`${ANDROID_ROOT}/bake.log`)} >&2; false; }; } \\`,
    `   && { for cmd in "settings put global window_animation_scale 0" "settings put global transition_animation_scale 0" "settings put global animator_duration_scale 0" "settings put global stay_on_while_plugged_in 7" "svc power stayon true"; do ${word(adb)} -s ${serial} shell $cmd || true; done; \\`,
    // Online first: a phone saved while it joins its Wi-Fi joins anew at every start, 5 to 12 s at best.
    `     online=0; for i in $(seq 1 60); do ${word(adb)} -s ${serial} shell "nc -w 3 ${REACHED} 443 </dev/null >/dev/null 2>&1 && echo online" | grep -q online && { online=1; break; }; sleep 1; done; \\`,
    `     [ "$online" = "1" ] || echo "fleetd: the Android phone didn't get online before its snapshot" >&2; \\`,
    `     ${word(adb)} -s ${serial} emu kill || true; \\`,
    `     for i in $(seq 1 120); do kill -0 "$ep" 2>/dev/null || break; sleep 1; done; \\`,
    `     ! kill -0 "$ep" 2>/dev/null || { kill -9 "$ep" 2>/dev/null || true; false; }; } \\`,
    `   && { ${word(adb)} kill-server || true; test -f ${word(`${ANDROID_SNAPSHOT}/snapshot.pb`)}; } \\`,
    ` ); then echo "fleetd: Android snapshot bake failed; continuing without snapshot" >&2; rm -rf ${word(ANDROID_SNAPSHOT)}; fi; \\`,
    ` rm -f ${word(`${ANDROID_ROOT}/bake.log`)}; \\`,
    ` chmod -R a+rwX ${word(ANDROID_BAKED)} 2>/dev/null || true; \\`,
    ` chmod 644 ${word(`${ANDROID_BAKED}/emulator-home/adbkey`)} ${word(`${ANDROID_BAKED}/emulator-home/adbkey.pub`)} 2>/dev/null || true`,
  ].join("\n");
}

/** The hosted template's Dockerfile: the base recipe, then the pinned Claude Code, the tailnet's tunnel, the baked
 * Android AVD + Quick Boot snapshot, and fleetd, for every user. */
export function hosted(base: string, pins: HostedPins): string {
  if (!/^[0-9]+\.[0-9]+\.[0-9]+$/.test(pins.claude)) throw new Error(`claude's pin ${JSON.stringify(pins.claude)} isn't a version`);
  const claudeSha = CLAUDE_LINUX_X64[pins.claude];
  if (!claudeSha) throw new Error(`claude ${pins.claude} has no pinned SHA-256 in CLAUDE_LINUX_X64 (sandbox/providers/recipe.ts)`);
  const f = pins.fleetd;
  if (f && !/^[0-9a-f]{64}$/.test(f.sha256)) throw new Error("fleetd's pin needs its SHA-256 in hex");
  // Quoted (`word`), a signed link's `&`s stay in its URL: unquoted, sh cut it at each and ran the rest as commands.
  if (f && !/^https:\/\/\S+$/.test(f.url)) throw new Error("fleetd's pin needs an https URL with no space in it");
  parse(base);
  const claude = `/opt/claude/claude-${pins.claude}`;
  const fleetd = f ? `RUN ${fetched(f.url, f.sha256, FLEETD_PATH)}\n` : "";
  return `${base.trimEnd()}

# Hosted boxes only: Claude Code, the tailnet's tunnel, Android AVD + Quick Boot snapshot${f ? " and fleetd" : ""}, pinned and checked (sandbox/providers/recipe.ts).
RUN mkdir -p ${word(CLAUDE_PATH.slice(0, CLAUDE_PATH.lastIndexOf("/")))} \\
 && ${fetched(`${CLAUDE_DOWNLOADS}/${pins.claude}/linux-x64/claude`, claudeSha, claude)} \\
 && ln -sf ${word(claude)} ${word(CLAUDE_PATH)} && ln -sf ${word(claude)} ${word("/usr/local/bin/claude")} \\
 && chmod -R a+rX ${word("/opt/claude")} && ${word(CLAUDE_PATH)} --version | grep -q ${versionLine(pins.claude)}
RUN ${fetched(TUNNEL.url, TUNNEL.sha256, TUNNEL.path)}
${androidBakeSteps()}
${fleetd}ENV DISABLE_AUTOUPDATER=1
`;
}

/** A template's name for a recipe: the same text, the same name, so a changed pin builds a new one. `fleetd-t`: one
 * built with `templateCheck` passed before its save (the names before it, `fleetd-<hash>`, weren't, and one of them
 * couldn't run a session: none of those is a template to start from). */
export function templateName(dockerfile: string): string {
  return `fleetd-t${new Bun.CryptoHasher("sha256").update(dockerfile).digest("hex").slice(0, 12)}`;
}

/** The hosted template's Dockerfile as fleetd builds it: its base (../image/Dockerfile) and the Claude Code fleetd was
 * tested with. Whoever builds a team's template names it from this (`templateName`), so every builder finds the same
 * one. */
export const hostedDockerfile = (fleetd?: HostedPins["fleetd"], runtime?: "podman"): string =>
  hosted(runtime === "podman" ? withPodman(base) : base, { claude: TESTED, ...(fleetd ? { fleetd } : {}) });
/** The check every hosted template's build passes before its save: `templateCheck` at the Claude Code fleetd was tested
 * with. */
export const hostedCheck = (runtime?: "podman"): string => templateCheck(TESTED) + (runtime === "podman" ? ` && ${podmanCheck}` : "");

/** The name a hosted template holding fleetd `sha256` (`hostedDockerfile(fleetd)`) is saved under: its recipe's own
 * name (`templateName(hostedDockerfile())`, which a bot's computer image keys on, so a release builds none of those
 * again) and its fleetd build's, so each release has one of its own. */
export const bakedName = (recipe: string, sha256: string): string => `${recipe}-f${sha256.slice(0, 12)}`;
