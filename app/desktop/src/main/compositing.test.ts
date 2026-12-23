import { EventEmitter } from "node:events";
import { expect, it } from "vitest";
import { softwareCompositing } from "./compositing";

// Chromium as it starts: no GPU to speak of until its GPU process has looked.
class Gpu extends EventEmitter {
  gpu_compositing = "disabled_software";
  getGPUFeatureStatus = () => ({ gpu_compositing: this.gpu_compositing }) as Electron.GPUFeatureStatus;
}
const start = () => {
  const gpu = new Gpu();
  return { gpu, asked: softwareCompositing(gpu as unknown as Electron.App) };
};

it("waits for the GPU process, so the first window doesn't take a Mac for a machine without a GPU", async () => {
  const { gpu, asked } = start();
  const first = asked();
  gpu.gpu_compositing = "enabled";
  gpu.emit("gpu-info-update");
  await expect(first).resolves.toBe(false);
  await expect(asked()).resolves.toBe(false);
});

it("says so where Chromium composites on the CPU", async () => {
  const { gpu, asked } = start();
  gpu.emit("gpu-info-update");
  await expect(asked()).resolves.toBe(true);
});
