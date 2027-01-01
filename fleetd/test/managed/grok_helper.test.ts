import { expect, spyOn, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkedFile, checkSockets, Ending, expectedSupervisor, runtime, supervisorCheck, verifiedHelper, watchHelper } from "../../src/managed/driver/grok-helper.ts";

test("only the exact pinned Grok supervisor request is accepted, once per program", () => {
  const words = expectedSupervisor("2", "grok-4.7");
  for (const [at, word] of words.entries()) {
    const check = supervisorCheck("grok-4.7");
    expect(() => check("/bin/sh", "/program", words.with(at, word + "x"))).toThrow("unexpected helper start");
  }
  const check = supervisorCheck("grok-4.7");
  expect(() => check("/bin/sh", "/work", words)).toThrow("unexpected helper start");
  expect(() => check("/bin/bash", "/program", words)).toThrow("unexpected helper start");
  check("/bin/sh", "/program", words);
  expect(() => check("/bin/sh", "/program", words)).toThrow("unexpected helper start");
});

test("Grok refuses files and links at either socket and a changed or linked helper manifest", async () => {
  const dir = mkdtempSync(join(tmpdir(), "grok-"));
  const home = join(dir, "home");
  const sockets = join(home, ".grok/agent-host");
  const manifest = join(home, runtime, "SHA256SUMS");
  try {
    mkdirSync(sockets, { recursive: true });
    mkdirSync(join(home, runtime), { recursive: true });
    await checkSockets(home);
    const file = "host-dist/bin/xai-grok-agent-host.cjs";
    const path = join(home, runtime, file);
    const sum = Bun.SHA256.hash("expected", "hex");
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, "changed");
    await expect(checkedFile(home, file, sum)).rejects.toThrow();
    rmSync(path);
    writeFileSync(join(dir, "replacement"), "expected");
    symlinkSync(join(dir, "replacement"), path);
    await expect(checkedFile(home, file, sum)).rejects.toThrow();
    for (const path of [join(sockets, "daemon.sock"), join(sockets, "helper.sock"), manifest]) {
      for (const link of [false, true]) {
        if (link) symlinkSync(join(dir, "missing"), path);
        else writeFileSync(path, "unexpected");
        if (path === manifest) await expect(verifiedHelper(home)).rejects.toThrow("did not match the checked version");
        else await expect(checkSockets(home)).rejects.toThrow("socket is already in use");
        rmSync(path);
      }
    }
    const mkdtemp = spyOn(await import("node:fs/promises"), "mkdtemp").mockRejectedValueOnce(Object.assign(new Error("no space left on device"), { code: "ENOSPC" }));
    try {
      await expect(verifiedHelper(home)).rejects.toThrow("disk is full");
    } finally {
      mkdtemp.mockRestore();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a killed Grok whose output is still being read when its helper's wait is over is reported as killed", async () => {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  const exited = new Promise<void>(resolve => child.once("exit", () => resolve()));
  const ending = new Ending(() => child);
  child.kill("SIGKILL");
  await exited;
  ending.fail("Grok Build’s helper stopped unexpectedly.", 1);
  await Bun.sleep(50);
  ending.exited();
  expect(ending.why).toBeUndefined();
});

for (const crash of ["program", "helper", "program, its helper's end seen first"]) {
  test(`a Grok crash of the ${crash} ends both processes, and says which it was`, async () => {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    const exited = new Promise<void>(resolve => child.once("exit", () => resolve()));
    const helper = Bun.spawn([process.execPath, "-e", 'console.log("listening unix:///home/fleetd/.grok/agent-host/helper.sock"); setInterval(() => {}, 1000)'], { stdio: ["ignore", "pipe", "ignore"] });
    try {
      const ending = new Ending(() => child);
      child.once("exit", () => ending.exited());
      let ready = 0;
      await watchHelper(child, helper, () => {
        ready++;
        (crash === "program" ? child : helper).kill("SIGKILL");
      }, ending.fail);
      if (crash.startsWith("program,")) child.kill("SIGKILL");
      await exited;
      expect(ready).toBe(1);
      expect(ending.why).toBe(crash === "helper" ? "Grok Build’s helper stopped unexpectedly." : undefined);
      expect(child.signalCode).toBe(crash === "helper" ? "SIGTERM" : "SIGKILL");
      expect(helper.signalCode).toBe("SIGKILL");
    } finally {
      child.kill();
      helper.kill();
    }
  });
}
