// @vitest-environment happy-dom
// Settings › Hub › Machines: the machine list, each row a name that opens its page with one dot where it needs
// someone, the projects left from a removed machine (each with Remove), and a machine's page: its state with Repair
// while it isn't online (over SSH, or a line that enrolls it again), only what is wrong with it, read from the hub's
// checks, a row each with its one fix, Claude's login from the app, its code going to the hub once, its role, screens
// and max agents, and Remove (asked first, then gone).
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DoctorCheck, Machine, MachineHost, MachineRolesEntry, ProjectSummary } from "../../../shared/contracts";
import type { HubFrame } from "../../../shared/hub";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { UiProvider } from "../../ui";
import { MachinePage } from "./MachinePage";
import { resetServes } from "./role";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => {
  (globalThis as { fleetd?: unknown }).fleetd = { platform: "linux" };
});

const AT = "2026-10-27T10:00:00.000Z";
const machine = (machineId: string, status: Machine["status"] = "online"): Machine => ({ machineId, name: machineId, nodeVersion: "0.9.0", status, lastSeenAt: AT, tags: [] });
const HOSTS: MachineHost[] = [
  { machineId: "devbox", source: "hub", joined: true },
  { machineId: "builder-1", host: "builder-1", source: "set_up", joined: true },
];
const check = (name: string, status: DoctorCheck["status"], message: string, fix?: DoctorCheck["fix"]): DoctorCheck => ({
  id: `laptop/${name}`,
  scope: "machine",
  machineId: "laptop",
  status,
  message,
  ...(fix === undefined ? {} : { fix }),
});
/** laptop just joined: claude installed but logged out, its identity set, a project fetched, Android not ready. */
const LOGGED_OUT: DoctorCheck[] = [
  check("online", "ok", "laptop is online."),
  check("claude_version", "ok", "laptop runs claude 2.1.332, the version fleetd was tested with."),
  check("claude_login", "fail", "laptop: claude is not logged in, so its sessions can't start.", { kind: "manual", label: "Log claude in on laptop", command: "claude auth login" }),
  check("commit_identity", "ok", "laptop commits as 1+ada-lovelace@users.noreply.github.com."),
  check("git_fetch", "ok", "At each bot's last start on laptop: storefront fetched its remote."),
  check("android", "warn", "Android screens are off: /dev/kvm isn't readable by ada.", { kind: "manual", label: "Let ada use KVM", command: "sudo usermod -aG kvm ada", on: "machine" }),
];
const READY: DoctorCheck[] = LOGGED_OUT.map((c) => (c.id === "laptop/claude_login" ? check("claude_login", "ok", "laptop: claude is logged in (Max).") : c));
/** What machine_roles says: builder-1 runs agents and hosts screens; laptop runs agents only. */
const ROLES: MachineRolesEntry[] = [
  {
    machineId: "builder-1",
    name: "builder-1",
    online: true,
    roles: ["agents", "sessions"],
    maxSessions: 4,
    maxSessionsWhy: "auto: 8 CPUs, 16 GB",
    sessionsLive: 0,
    hostsOthers: true,
    hosts: [{ host: "browser", ready: true, detail: "Chrome at /usr/bin/google-chrome", idleMinutes: 30 }],
    antigravityLogin: true,
  },
  { machineId: "laptop", name: "laptop", online: false, roles: ["agents"], maxSessions: 0, maxSessionsWhy: "auto", sessionsLive: 0, hostsOthers: false, antigravityLogin: true },
];
const LOGIN_URL = "https://claude.ai/oauth/authorize?code=true&client_id=9d1c&state=s1";
const AGY_URL = "https://accounts.google.com/o/oauth2/auth?state=g1";

let host: HTMLDivElement;
let root: Root;
let calls: Array<{ tool: string; input: unknown; timeoutMs?: number | undefined }>;
let checks: DoctorCheck[];
/** hub_info's `leftOut`, as fleetd cloud answers it; undefined, as a self-run hub leaves it out. */
let leftOut: string[] | undefined;
let opened: string[];
/** The hub's next frame, once a page is up. */
let frame: (frame: HubFrame) => void;
const MACHINES = [machine("devbox"), machine("builder-1"), machine("laptop", "offline")];
/** The hub's machines and the hosts it reaches, for a test that adds one. */
let machines: Machine[];
let hosts: MachineHost[];

beforeEach(() => {
  resetServes();
  calls = [];
  leftOut = undefined;
  checks = LOGGED_OUT;
  machines = MACHINES;
  hosts = HOSTS;
  opened = [];
  vi.stubGlobal("fleetd", {
    platform: "linux",
    fixture: null,
    copy: () => Promise.resolve(),
    openExternal: (url: string) => (opened.push(url), Promise.resolve({ ok: true })),
    // Repair opens in Add machine, which asks what this computer is.
    system: { hostName: () => Promise.resolve("desk") },
    machines: { thisComputer: () => new Promise(() => undefined), joinHereState: () => new Promise(() => undefined), onJoinHere: () => () => undefined },
  });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

const settle = () => act(async () => new Promise((r) => setTimeout(r, 0)));

const render = async (ui: React.ReactNode, projects: ProjectSummary[] = []) => {
  let listener: (frame: HubFrame) => void = () => undefined;
  frame = (f) => listener(f);
  const hub: HubApi = {
    call: (tool, input, options) => {
      calls.push({ tool, input, timeoutMs: options?.timeoutMs });
      const code = (input as { code?: string }).code;
      if (tool === "machine_remove" && (input as { machineId: string }).machineId === "devbox" && (input as { force?: boolean }).force !== true) {
        return Promise.resolve({
          ok: false,
          error: {
            code: "invalid",
            message: "devbox still runs the leads of app and site. Removing it anyway deletes those bots, with their chats and history.",
            fix: "to repair devbox instead, run fleetd pair --worker devbox on the workspace and the line it prints on devbox with --rejoin; to remove it anyway, call machine_remove again with force: true (Remove anyway in the app)",
          },
        });
      }
      if (tool === "machine_claude_login" && code === "wrong") {
        return Promise.resolve({ ok: false, error: { code: "failed", message: "claude auth login failed: Invalid code", fix: "Start the login again: each sign-in page's code works once." } });
      }
      const output =
        tool === "hub_info"
          ? { version: "0.9.0", protocol: 1, busy: [], admin: true, ...(leftOut === undefined ? {} : { leftOut }) }
          : tool === "machine_hosts"
          ? { hosts }
          : tool === "machine_roles"
            ? { machines: ROLES }
          : tool === "setup_list"
            ? { steps: [], requiredLeft: 0 }
          : tool === "doctor_list"
            ? { checks, checkedAt: AT }
            : tool === "machine_remove"
              ? { machineId: (input as { machineId: string }).machineId, steps: [], revoked: true }
              : tool === "machine_antigravity_login"
                ? code !== undefined || (input as { machineId: string }).machineId === "builder-1"
                  ? { machineId: (input as { machineId: string }).machineId, signedIn: "Google AI Pro", message: "Antigravity is signed in (Google AI Pro)" }
                  : { machineId: "laptop", loginUrl: AGY_URL, message: "sign in at the URL, then give the code it shows" }
              : tool === "machine_claude_login"
                ? code === undefined
                  ? { machineId: "laptop", loginUrl: LOGIN_URL, message: "sign in at the URL, then give the code it shows" }
                  : ((checks = READY), { machineId: "laptop", loggedIn: true, message: "Login successful." })
                : tool === "machine_add_status"
                  ? { runs: [] }
                  : tool === "machine_join"
                    ? {
                        machineId: (input as { machineId: string }).machineId,
                        hubUrl: "http://devbox:4790",
                        code: "K7QM-4XWD",
                        expiresAt: AT,
                        line: `curl -fsSL https://fleetd.sh | sh -s -- --join http://devbox:4790 --rejoin${(input as { mac?: boolean }).mac === true ? " --mac" : ""}`,
                      }
                    : {};
      return Promise.resolve({ ok: true, output });
    },
    subscribe: (l) => ((listener = l), () => undefined),
    resync: () => Promise.resolve(),
    focus: () => Promise.resolve(),
    chat: () => Promise.resolve(),
  };
  await act(async () => {
    root.render(
      <UiProvider>
        <DataProvider layer={createDataLayer(hub)}>{ui}</DataProvider>
      </UiProvider>,
    );
    await Promise.resolve();
  });
  await act(async () => {
    listener({ t: "state", state: { phase: "live", hub: "devbox:4790", protocol: 1 } });
    listener({ t: "snapshot", snapshot: { cursor: 1, attention: [], machines, projects } });
    await new Promise((r) => setTimeout(r, 0));
  });
  // The checks and hosts are read once hub_info says the hub serves them.
  await settle();
  await settle();
};

const button = (text: string) => {
  const b = [...document.querySelectorAll("button")].find((x) => x.textContent.trim() === text);
  if (b === undefined) throw new Error(`no button "${text}" in: ${document.body.textContent}`);
  return b;
};
const click = async (b: HTMLElement) => {
  await act(async () => {
    b.click();
    await Promise.resolve();
  });
  await settle();
};

it("repairs the agents' Mac with its own line, --mac kept, even where the hub reaches it over SSH", async () => {
  machines = [...MACHINES, { ...machine("mac", "offline"), agentsMac: true }];
  hosts = [...HOSTS, { machineId: "mac", host: "mac", source: "tailnet", joined: true }];
  await render(<MachinePage machineId="mac" />);
  await click(button("Repair…"));
  // Not machine_add's SSH steps, nor a line without --mac: either would enrol it as a plain machine.
  expect(calls.some((c) => c.tool === "machine_add_plan")).toBe(false);
  expect(calls.filter((c) => c.tool === "machine_join").map((c) => c.input)).toEqual([{ machineId: "mac", rejoin: true, mac: true }]);
  expect(host.textContent).toContain("Repair mac");
  expect(host.querySelector("[aria-label='The line'] code")?.textContent).toMatch(/--rejoin --mac$/u);
  expect(host.textContent).toContain("logged in at its screen (su and ssh won't do)");
});

it("asks before it removes a machine, then says it is removed and goes back to the list once the hub has dropped it", async () => {
  await render(<MachinePage machineId="laptop" />);
  await click(button("Remove…"));
  const dialog = document.querySelector("[role='dialog']");
  expect(dialog?.textContent).toContain("Remove laptop?");
  expect(dialog?.textContent).toContain("It joined by itself, so stop its node on it by hand.");
  expect(calls.some((c) => c.tool === "machine_remove")).toBe(false);
  await click(button("Remove laptop"));
  expect(calls.filter((c) => c.tool === "machine_remove").map((c) => c.input)).toEqual([{ machineId: "laptop" }]);
  // Removing waits on SSH: longer than the app's usual 30 s.
  expect(calls.find((c) => c.tool === "machine_remove")?.timeoutMs).toBe(100_000);
  // At once, whatever the snapshot still holds: nothing of the machine left to press.
  expect(host.textContent).toContain("Removed laptop.");
  expect(host.querySelector("[data-problem]")).toBeNull();
  expect(() => button("Remove…")).toThrow();
  // The hub's resync drops it: back to the list.
  window.location.hash = "#/settings/hub/machines/laptop";
  await act(async () => {
    frame({ t: "snapshot", snapshot: { cursor: 2, attention: [], machines: MACHINES.filter((m) => m.machineId !== "laptop"), projects: [] } });
    await new Promise((r) => setTimeout(r, 0));
  });
  expect(window.location.hash).toBe("#/settings/hub/machines");
});

it("says plainly what removing a machine that runs leads stops, and removes it only on Remove anyway", async () => {
  await render(<MachinePage machineId="devbox" />);
  await click(button("Remove…"));
  await click(button("Remove devbox"));
  const said = document.querySelector("[role='dialog'] [role='alert']")?.textContent;
  // The hub's message, as it refused: its fix is an agent's, and the tool and flag to force it never reach the person.
  expect(said).toBe("devbox still runs the leads of app and site. Removing it anyway deletes those bots, with their chats and history.");
  expect(host.textContent).not.toContain("Removed devbox.");
  await click(button("Remove anyway"));
  expect(calls.filter((c) => c.tool === "machine_remove").map((c) => c.input)).toEqual([{ machineId: "devbox" }, { machineId: "devbox", force: true }]);
  expect(host.textContent).toContain("Removed devbox.");
});

it("checks a machine the hub hasn't checked yet as its page opens, once", async () => {
  checks = [];
  await render(<MachinePage machineId="builder-1" />);
  const reruns = () => calls.filter((c) => c.tool === "doctor_list" && (c.input as { rerun?: boolean }).rerun === true);
  expect(reruns()).toHaveLength(1);
  await settle();
  expect(reruns()).toHaveLength(1);
});
