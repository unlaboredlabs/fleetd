// `fleetd github-app create`'s loopback page: it posts the App's manifest to GitHub, asking GitHub to sign the installer
// in on the same port, and its landing refuses a state or code that isn't the run's. GitHub itself is never reached.
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { seedHubDb } from "../helpers.ts";
import { listenPort } from "../ports.ts";

test("the manifest page and its landing", async () => {
  const home = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "fleetd-ghapp-"));
  // The workspace's machine: github-app makes no workspace where there is none.
  seedHubDb(join(home, "hub"));
  const port = listenPort();
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, "../../src/main.ts"), "github-app", "create", "--port", String(port), "--name", "fleetd on devbox"], {
    env: { ...process.env, FLEETD_HOME: home, HOME: home, PATH: "/usr/bin:/bin", DISPLAY: "" },
    stdout: "pipe",
    stderr: "pipe",
  });
  try {
    let page = "";
    // A fresh process on a loaded machine (CI) may take a while to listen.
    for (const until = Date.now() + 20_000; Date.now() < until && page === ""; ) {
      page = await fetch(`http://127.0.0.1:${port}/`).then((r) => r.text(), () => "");
      if (page === "") await Bun.sleep(50);
    }
    expect(page).toMatch(/action="https:\/\/github\.com\/settings\/apps\/new\?state=[A-Za-z0-9_-]{22}"/);
    const manifest = JSON.parse(/name="manifest" value="([^"]*)"/.exec(page)![1]!.replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n))));
    expect(manifest.name).toBe("fleetd on devbox");
    expect(manifest.redirect_url).toBe(`http://127.0.0.1:${port}/created`);
    // Installing it signs the installer in at once, back on this port; later sign-ins take any port.
    expect(manifest.request_oauth_on_install).toBe(true);
    expect(manifest.callback_urls).toEqual([`http://127.0.0.1:${port}/github/callback`, "http://127.0.0.1/github/callback"]);
    expect(await (await fetch(`http://127.0.0.1:${port}/created?state=nope&code=abc`)).text()).toContain("This isn&#39;t fleetd&#39;s page");
    const state = /state=([A-Za-z0-9_-]{22})/.exec(page)![1]!;
    expect(await (await fetch(`http://127.0.0.1:${port}/created?state=${state}`)).text()).toContain("GitHub sent no App back");
    // That ends the run, saying so in one line.
    expect(await proc.exited).toBe(1);
    expect(await new Response(proc.stderr).text()).toContain("fleetd: GitHub sent no App back.");
  } finally {
    proc.kill();
    await proc.exited;
    rmSync(home, { recursive: true, force: true });
  }
}, 30_000);
