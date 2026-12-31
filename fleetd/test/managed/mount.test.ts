import { expect, test } from "bun:test";
import { mountDisk } from "../../src/managed/vm/guest/pairs.ts";

const device = "/dev/loop2";
const target = "/run/fleetd/agents/agent2";
const busy = new Error(`mount: mount: ${target}: ${device} already mounted or mount point busy.\n       dmesg(1) may have more information after failed mount system call.`);

test("a busy mount retries the same attached disk and stops on success", async () => {
  const calls: string[][] = [];
  await mountDisk(device, target, async (...argv) => {
    calls.push(argv);
    if (calls.length < 3) throw busy;
    return "";
  });
  const mount = ["mount", "-t", "ext4", "-o", "nosuid,nodev,noatime,discard", device, target];
  expect(calls).toEqual([mount, mount, mount]);
});

test("a persistently busy mount fails after four retries", async () => {
  let tries = 0;
  await expect(mountDisk(device, target, async () => {
    tries++;
    throw busy;
  })).rejects.toBe(busy);
  expect(tries).toBe(5);
});

test("a different mount error fails immediately", async () => {
  let tries = 0;
  const error = new Error(`mount: mount: ${target}: wrong fs type, bad option, bad superblock on ${device}.`);
  await expect(mountDisk(device, target, async () => {
    tries++;
    throw error;
  })).rejects.toBe(error);
  expect(tries).toBe(1);
});
