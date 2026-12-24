// The computers of the made-up workspace that `admin.ts` writes: one of each kind the Machines pages know, and what is
// wrong with some of them. Nothing here is a real one.

type Json = Record<string, any>;
/** What a call answers, put into a fixture. */
type Answer = (f: Json, tool: string, output: Json, input?: Json) => void;

const host = (kind: string, ready: boolean, detail: string, more: Json = {}) => ({ host: kind, ready, detail, idleMinutes: 30, ...more });
const notMac = host("mac", false, "the Mac screen is the agents' Mac's own", { off: "unsupported" });

const works = [
  {
    machineId: "devbox", name: "devbox", online: true, hostsOthers: true, roles: ["agents", "sessions"],
    maxSessions: 8, maxSessionsWhy: "auto: 16 CPUs, 60 GB", sessionsLive: 2, antigravityLogin: true,
    hosts: [host("browser", true, "Chrome 143"), host("android", true, "the emulator is installed"), notMac, host("desktop", true, "Xvfb at /usr/bin/Xvfb")],
  },
  {
    machineId: "buildbox", name: "buildbox", online: true, hostsOthers: true, roles: ["agents", "sessions"],
    maxSessions: 4, maxSessionsSet: 4, maxSessionsWhy: "set", sessionsLive: 1, antigravityLogin: true,
    hosts: [
      host("browser", true, "Chrome 143"),
      host("android", false, "no /dev/kvm this user can open: the emulator needs KVM", { off: "missing", fix: "sudo usermod -aG kvm $USER" }),
      notMac,
      host("desktop", true, "Xvfb at /usr/bin/Xvfb"),
    ],
  },
  {
    machineId: "render", name: "render", online: true, hostsOthers: true, roles: ["sessions"],
    maxSessions: 6, maxSessionsWhy: "auto: 8 CPUs, 32 GB", sessionsLive: 0,
    hosts: [host("browser", true, "Chrome 143"), host("android", false, "Android screens run on Linux x86_64 with KVM", { off: "unsupported" }), notMac, host("desktop", true, "Xvfb at /usr/bin/Xvfb")],
  },
  {
    machineId: "studio", name: "studio", online: true, hostsOthers: true, roles: ["sessions"],
    maxSessions: 1, maxSessionsWhy: "auto: one screen", sessionsLive: 0, mac: { on: true },
    sims: { max: 4 },
    hosts: [host("browser", true, "Chrome 143"), host("ios", true, "Xcode 26.1"), host("mac", true, "ready", { idleMinutes: 5 })],
    phone: {
      on: true, line: [], problem: "Unlock the iPhone and keep it awake.",
      checks: [
        { id: "plugged", label: "An iPhone is plugged in", ok: true, detail: "Test iPhone, iOS 26.1" },
        { id: "trusted", label: "It trusts this Mac", ok: true },
        { id: "developer", label: "Developer Mode is on", ok: false, fix: "On the iPhone: Settings › Privacy & Security › Developer Mode." },
      ],
    },
  },
  {
    machineId: "attic", name: "attic", online: false, hostsOthers: true, roles: ["agents", "sessions"],
    maxSessions: 2, maxSessionsWhy: "auto: 4 CPUs, 8 GB", sessionsLive: 0, hosts: [host("browser", true, "Chrome 140")],
  },
];

const seats = [
  { machineId: "devbox", auto: 14, cap: 14, running: 4, why: "14 of 16 CPUs" },
  { machineId: "buildbox", auto: 9, cap: 6, maxAgents: 6, running: 1, why: "memory 18 GB, about 2 GB an agent" },
  { machineId: "attic", auto: 3, cap: 3, running: 0, why: "3 of 4 CPUs" },
];

const check = (machineId: string, id: string, status: string, message: string, fix?: Json) =>
  ({ id: `${machineId}/${id}`, scope: "machine", machineId, status, message, ...(fix && { fix: { kind: "manual", on: "machine", ...fix } }) });

const checks = [
  check("devbox", "claude_login", "ok", "claude on devbox is logged in."),
  check("buildbox", "claude_login", "fail", "buildbox: Claude isn't logged in, so its agents can't start.", { label: "Log in" }),
  check("buildbox", "android", "fail", "Android screens can't run here: this user can't open /dev/kvm.", { label: "Let this user open it, then log out and in", command: "sudo usermod -aG kvm $USER" }),
  check("buildbox", "git_fetch", "warn", "One repo couldn't be fetched: github.com/acme/billing.", { label: "Give the workspace's key access to it", command: "ssh -T git@github.com", on: "hub" }),
  check("render", "claude_login", "ok", "Not needed: it runs no agents."),
  check("studio", "mac_accessibility", "fail", "fleetd can't control this Mac yet.", { label: "Turn on fleetd in System Settings" }),
  check("studio", "mac_screen_recording", "ok", "fleetd may record the screen."),
  check("studio", "mac_screen_capture", "ok", "The screen can be captured."),
  check("studio", "mac_xcode", "warn", "Xcode's license isn't accepted.", { label: "Accept it", command: "sudo xcodebuild -license accept" }),
  check("studio", "mac_ios_runtime", "unknown", "Checked once Xcode is ready."),
  check("studio", "mac_cocoapods", "ok", "CocoaPods 1.16."),
  check("studio", "mac_keep_awake", "ok", "It stays awake."),
  check("studio", "mac_tailscale", "ok", "Connected."),
  check("studio", "mac_automation", "ok", "Not needed: no agent asked for it."),
  check("studio", "mac_one_node", "ok", "One fleetd runs here."),
  check("attic", "claude_login", "ok", "claude on attic is logged in."),
];

/** The update that just ran: one machine missed it. */
const update = (at: (days: number) => string) => ({
  ready: "0.9.0",
  settings: { auto: true, drainMinutes: 60, speed: "fast" },
  run: {
    id: "u1", auto: true, channel: "edge", to: "0.9.0", startedAt: at(-0.1), finishedAt: at(-0.09),
    parts: [
      { part: "hub", name: "the hub", from: "0.8.9", state: "done" },
      ...["devbox", "buildbox", "render", "studio"].map((name) => ({ part: "node", machineId: name, name, from: "0.8.9", state: "done" })),
      { part: "node", machineId: "attic", name: "attic", from: "0.8.9", state: "skipped", message: "attic was offline. It updates when it is back." },
    ],
  },
});

const boxes = (f: Json, provider: Json, more: Json) =>
  ({ boxPubKey: f.frames[0].snapshot.projects[0].boxPubKey ?? "hlLeW6mod+bgBTbWuOfMEw===", placing: true, linux: "ours_first", ...more, providers: [{ provider: "boat", ...provider }] });

/** No computer yet: in the cloud fleetd's are there, on one's own nothing is connected. */
export function nothing(f: Json, cloud: boolean, answer: Answer): void {
  const slots = { ...f.frames[0].snapshot.slots, cap: 10, used: 0, perMachine: [], perProject: [] };
  f.frames[0].snapshot.slots = slots;
  for (const live of f.frames) if (live.t === "live" && live.frame.slots) live.frame.slots = slots;
  answer(f, "fleetd_status", { ...f.calls.find((c: Json) => c.tool === "fleetd_status").outcome.output, machines: [], slots });
  answer(f, "sandbox_get", cloud ? boxes(f, { connected: true, limit: 10, running: 0 }, { provided: true }) : boxes(f, { connected: false, limit: 0 }, {}));
}

/** A workspace with five computers, on fleetd cloud or on the first of them. */
export function computers(f: Json, cloud: boolean, answer: Answer, at: (days: number) => string): Json {
  const s = f.frames[0].snapshot;
  const one = (machineId: string, more: Json = {}) => ({ ...s.machines[0], machineId, name: machineId, nodeVersion: "0.9.0", status: "online", lastSeenAt: at(0), ...more });
  s.machines = [
    one("devbox"),
    one("buildbox", { status: "degraded", degradedCause: "claude_login", degradedReason: "Claude isn't logged in there, so its agents wait. Fix: log in on its page." }),
    one("render"),
    one("studio", { agentsMac: true }),
    one("attic", { status: "offline", nodeVersion: "0.8.9", lastSeenAt: at(-1.2) }),
  ];
  s.slots = { ...s.slots, cap: 23, used: 5, perMachine: seats, hosted: [{ provider: "boat", limit: 10, running: 2 }] };
  for (const { t, frame } of f.frames) {
    if (t !== "live") continue;
    if (frame.slots) frame.slots = s.slots;
    for (const m of frame.machines ?? []) m.status = s.machines.find((one: Json) => one.machineId === m.machineId)?.status ?? m.status;
  }
  const status = f.calls.find((c: Json) => c.tool === "fleetd_status").outcome.output;
  answer(f, "fleetd_status", { ...status, machines: s.machines, slots: s.slots });
  answer(f, "machine_roles", { machines: works, retention: { retentionDays: 30, maxGbPerProject: 20 } });
  if (!cloud) {
    answer(f, "doctor_list", { checkedAt: at(-0.01), checks });
    answer(f, "hub_update_status", update(at));
    answer(f, "machine_hosts", { hosts: [
      { machineId: "devbox", joined: true, source: "hub" },
      { machineId: "buildbox", host: "buildbox.lan", joined: true, source: "set_up" },
      { machineId: "attic", host: "attic", joined: true, source: "ssh_config" },
      { machineId: "nas", host: "nas", joined: false, source: "ssh_config" },
    ] });
  }
  joining(f, cloud, answer, at);
  const connected = { connected: true, limit: 10, running: 2, check: { ok: true, at: at(-0.5) } };
  answer(f, "sandbox_get", boxes(f, connected, cloud ? { provided: true } : {}));
  return f;
}

const INSTALL = "cat > ~/.local/share/fleetd/fleetd.new && chmod 755 ~/.local/share/fleetd/fleetd.new && mv ~/.local/share/fleetd/fleetd.new ~/.local/bin/fleetd";
/** What adding nas runs there, each with its command. */
const plan = [
  { title: "install fleetd 0.9.0", command: INSTALL },
  { title: "install Claude Code", command: "curl -fsSL https://claude.ai/install.sh | bash" },
  { title: "join the workspace", command: "fleetd node enroll --hub https://devbox.example:4790 --machine-id nas" },
  { title: "start fleetd at boot", command: "systemctl --user enable --now fleetd-node && loginctl enable-linger" },
];

/** What the ways in answer: nas over SSH, any other machine's command, and a Mac's code. */
function joining(f: Json, cloud: boolean, answer: Answer, at: (days: number) => string): void {
  const hubUrl = cloud ? "https://acme.fleetd.example" : "http://127.0.0.1:4790";
  const line = `curl -fsSL https://fleetd.sh | FLEETD_JOIN_CODE=made-up-code sh -s -- --join ${hubUrl} --machine-id laptop --version 0.9.0`;
  answer(f, "machine_join", { machineId: "laptop", line, code: "made-up-code", hubUrl, expiresAt: at(1.1), gitIdentity: "Alice <alice@example.com>" });
  answer(f, "mac_code_create", { code: "482913", machineId: "mac", hubUrl, expiresAt: at(1.1) });
  answer(f, "mac_code_status", { state: "open" });
  if (cloud) return;
  const notes = ["Claude Code isn't logged in there: log in on its page once it is online.", "Agents on it commit as Alice <alice@example.com>."];
  const steps = plan.map((step) => ({ ...step, state: "planned" }));
  answer(f, "machine_add_plan", { machineId: "nas", host: "nas", platform: "linux-x64", joined: false, steps, notes });
  answer(f, "machine_add_status", { runs: [] });
}

/** Adding nas goes on, or stopped at its third step. */
export function adding(f: Json, failed: boolean, answer: Answer, at: (days: number) => string): Json {
  const output = "error: https://devbox.example:4790 didn't answer in 10 s\nchecked with: curl -m 10 https://devbox.example:4790/version";
  const steps = plan.map((step, i) => {
    if (i < 2) return { ...step, state: "done", ...(i === 0 && { output: "0.9.0" }) };
    if (i > 2) return { ...step, state: "planned" };
    return failed ? { ...step, state: "failed", output } : { ...step, state: "running" };
  });
  const why = { message: "nas can't reach the workspace: https://devbox.example:4790 didn't answer.", fix: "open port 4790 on devbox for nas, then Retry" };
  const run = { runId: "run_1", machineId: "nas", host: "nas", state: failed ? "failed" : "running", steps, notes: [], startedAt: at(-0.001), ...(failed && why) };
  answer(f, "machine_add_status", { runs: [run] });
  answer(f, "machine_add", { run });
  return f;
}

/** Move to the cloud: the workspaces to choose from, none yet, and each way a move stands. */
export function moving(own: () => Json, answer: Answer, at: (days: number) => string): Record<string, Json> {
  const team = (hub: string, name: string, takes: string, more: Json = {}) => ({ hub, name, address: `${hub}.fleetd.example`, takes, ...more });
  const moveTargets = [
    team("acme-cloud", "acme cloud", "yes", { bots: 0, people: 1, joinedMs: Date.parse(at(-0.2)), made: true }),
    team("northwind", "Northwind Studio", "has_data", { bots: 4, people: 6, usedMs: Date.parse(at(-0.01)) }),
    team("lab", "Lab", "offline", { joinedMs: Date.parse(at(-40)) }),
  ];
  const states = ["joined", "updating", "rejoining", "waiting", "offline"];
  const machines = (all: string[]) => ["devbox", "buildbox", "render", "studio", "attic"].map((name, i) => ({ machineId: name, name, state: all[i] }));
  const waiting = machines(["waiting", "waiting", "waiting", "waiting", "offline"]);
  const paused = { team: "acme cloud", url: "https://acme-cloud.fleetd.example", since: at(-0.01) };
  const failure = { reason: "unreachable", message: "The upload to acme cloud stopped: the connection was lost.", fix: "Check this workspace's connection, then press Try again. Nothing changed on either side." };
  const one = (move: Json, cloud: Json = {}): Json => {
    const f = own();
    answer(f, "hub_move_status", { move: { team: "acme cloud", machines: waiting, ...move } });
    f.cloud = { ...cloud };
    return f;
  };
  return {
    "move-pick": one({ phase: "idle", team: undefined }, { email: "alice@example.com", moveTargets }),
    "move-signin": one({ phase: "idle", team: undefined }),
    "move-goes": one({ phase: "uploading", bytes: 310_000_000, totalBytes: 480_000_000, paused }),
    "move-packs": one({ phase: "packing", paused }),
    "move-done": one({ phase: "done", machines: machines(states), skipped: ["Screen recordings (3 files, 1.2 GB) stay on this workspace for now."], paused }),
    "move-failed": one({ phase: "failed", failure }),
  };
}
