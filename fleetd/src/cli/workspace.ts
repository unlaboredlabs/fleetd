// `fleetd workspace stop|restart`: the workspace's service on this machine, the one `fleetd init` wrote, stopped or
// (re)started through the user's service manager, so nobody needs its unit's name (fleetd-hub.service,
// sh.fleetd.hub.plist). The unit keeps the old name: renaming it would strand every install that has one.
import { spawnSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { ArgError, parse } from "./args.ts";
import { resolveHome } from "./common.ts";
import { currentExe, processesHolding } from "./setup/shared.ts";
import { bootout } from "./setup/units.ts";
import { WORKSPACE_USAGE } from "./usages.ts";
import { isHubService, restartCommand, services, unitAffixes, unitDir, userManagerEnv, type Service } from "../update/service.ts";

type Step = [cmd: string, args: string[]];

const uid = () => String(process.getuid?.() ?? "");

/** The service manager's commands for `what` on `service`. `loaded`: whether launchd has it (macOS only); a stopped
 * one was booted out, so starting it is a bootstrap, which starts it as it loads. */
export function serviceSteps(what: "stop" | "restart", service: Service, platform: NodeJS.Platform, loaded: boolean): Step[] {
  if (platform !== "darwin") return [["systemctl", ["--user", what, service.name]]];
  const [prefix] = unitAffixes();
  const label = `gui/${uid()}/${prefix}${service.unit}`;
  if (what === "stop") return loaded ? [["/bin/sh", ["-c", bootout(label)]]] : [];
  return loaded ? [restartCommand(service)] : [["launchctl", ["bootstrap", `gui/${uid()}`, join(unitDir(), service.name)]]];
}

const launchdHas = (service: Service): boolean => {
  const [prefix] = unitAffixes();
  return spawnSync("launchctl", ["print", `gui/${uid()}/${prefix}${service.unit}`], { stdio: "ignore" }).status === 0;
};

/** The workspace `fleetd init` started without a service manager (a container): its pid, while it has `home`'s database open. */
function startedInBackground(home: string): number | undefined {
  try {
    const pid = Number(readFileSync(join(home, "hub.pid"), "utf8"));
    return processesHolding(realpathSync(join(home, "hub.sqlite"))).includes(pid) ? pid : undefined;
  } catch {
    return undefined;
  }
}

export async function serviceCommand(what: "stop" | "restart", argv: string[]): Promise<number> {
  const v = parse(argv, { options: {}, positionals: false });
  if (v instanceof ArgError) {
    process.stderr.write(`fleetd: ${v.message}\n\nusage:\n${WORKSPACE_USAGE}`);
    return 2;
  }
  let exe: string | undefined;
  try {
    exe = currentExe();
  } catch {}
  const service = exe === undefined ? undefined : services(exe).find(isHubService);
  const background = service === undefined && what === "stop" ? startedInBackground(resolveHome()) : undefined;
  if (background !== undefined) {
    process.kill(background, "SIGTERM");
    for (let i = 0; i < 100 && startedInBackground(resolveHome()) !== undefined; i++) await Bun.sleep(100);
    process.stdout.write("stopped the workspace\n");
    return 0;
  }
  if (service === undefined) {
    process.stderr.write("fleetd: no workspace service of this fleetd here. Fix: fleetd init sets one up\n");
    return 1;
  }
  const loaded = process.platform === "darwin" && launchdHas(service);
  for (const [cmd, args] of serviceSteps(what, service, process.platform, loaded)) {
    const r = spawnSync(cmd, args, { stdio: cmd === "/bin/sh" ? "pipe" : "ignore", encoding: "utf8", env: userManagerEnv() });
    const why = r.error ? r.error.message : r.status !== 0 ? r.stderr?.trim() || `${cmd} exited with ${r.status}` : undefined;
    if (why !== undefined) {
      process.stderr.write(
        `fleetd: couldn't ${what} the workspace: ${why}. Fix: log in as this user at the machine's screen, then run fleetd workspace ${what} again\n`,
      );
      return 1;
    }
  }
  process.stdout.write(what === "stop" ? "stopped the workspace\n" : "restarted the workspace\n");
  return 0;
}
