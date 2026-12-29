// What a server needs to run a workspace's machine, by checksum: the hypervisor (its makers' own static build, one
// file) and the two files ./build.ts makes, the machine's Linux and its read-only root. A server takes a file only
// if its bytes hash to the checksum here, and the build fails when what it made differs from these (`--pin` writes
// them after a change that means to change the image). Kept apart from the build so that what only reads the pins
// doesn't load it.

/** Cloud Hypervisor, as released: nothing of ours is built into it. */
export const HYPERVISOR = {
  version: "55.0",
  url: "https://github.com/cloud-hypervisor/cloud-hypervisor/releases/download/v55.0/cloud-hypervisor-static",
  sha256: "ce7133bf535ed5a4e2a63ea1f26025445a5b1241f73ddfb81ff2fbcb2e803a59",
  bytes: 7709448,
} as const;

/** The machine's two files as ./build.ts makes them from ./Dockerfile, ./kernel.config, ./init and ../native. */
export const IMAGE = {
  kernel: { sha256: "ab6256e81f9cf15b13031c81105865121f096ee141992104dfb6c58a9e2590e2", bytes: 18359304 },
  root: { sha256: "1a7e7e0b3113a305882cc2dfee9699f4f8bdceebcad0d5c9d33b0167e0e18db0", bytes: 147210240 },
} as const;
