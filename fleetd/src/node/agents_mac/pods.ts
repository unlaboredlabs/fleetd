import { statfsSync } from "node:fs";
import { FLOOR } from "../mac_tool/host.ts";
import { HOMEBREW_BINS, type Pods, ran } from "./checks.ts";
import type { MacHealth } from "./common.ts";

export function roomForPods(home: string): boolean {
  try {
    const disk = statfsSync(home);
    return disk.bavail * disk.bsize >= FLOOR;
  } catch {
    return false;
  }
}

export class PodsInstall {
  private attempted = false;
  private running = false;

  constructor(private readonly exec: typeof ran = ran) {}

  check(report: MacHealth, pods: Pods, room: boolean): void {
    const row = report.checks.find(({ id }) => id === "cocoapods");
    if (!row) return;
    if (row.state === "ok") {
      this.attempted = false;
      return;
    }
    if (!this.running) {
      if (this.attempted || !room || pods.pod || !pods.brew || !HOMEBREW_BINS.some((bin) => pods.brew === `${bin}/brew`)) return;
      if (!["xcode", "command_line_tools"].every((id) => report.checks.some((item) => item.id === id && item.state === "ok"))) return;
      this.attempted = true;
      this.running = true;
      const env = {
        ...process.env,
        LANG: "en_US.UTF-8",
        NONINTERACTIVE: "1",
        HOMEBREW_NO_AUTO_UPDATE: "1",
        HOMEBREW_NO_INSTALL_CLEANUP: "1",
        HOMEBREW_NO_INSTALL_UPGRADE: "1",
      };
      const finished = () => { this.running = false; };
      void this.exec(pods.brew, ["install", "cocoapods"], env, 600_000).then(finished, finished);
    }
    row.state = "unknown";
    row.message = "Installing CocoaPods with Homebrew. fleetd will check again automatically.";
    delete row.fix;
    delete row.command;
  }
}
