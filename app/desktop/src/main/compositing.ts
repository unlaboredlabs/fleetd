import type { App } from "electron";

/**
 * Whether Chromium composites without a GPU (a VM, a remote desktop, a Linux driver it won't use, CI), once it knows.
 * Until its GPU process has started, moments after the first window is made, Chromium says "no GPU" on every machine;
 * so this is asked for as the app starts and answers with what the GPU process found.
 */
export const softwareCompositing = (app: Pick<App, "getGPUFeatureStatus" | "once">): (() => Promise<boolean>) => {
  const started = new Promise<void>((resolve) => void app.once("gpu-info-update", () => resolve()));
  return () => started.then(() => !app.getGPUFeatureStatus().gpu_compositing.startsWith("enabled"));
};
