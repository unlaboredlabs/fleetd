// The OpenCode fleetd runs, pinned: what ./opencode_install.ts fetches on this machine and what a hosted computer
// fetches (`fleetd/box/opencode` re-exports it). No code here reads a machine. x86-64 takes the baseline builds, which
// run on processors without AVX2 too; the Linux ones need glibc. Moving the pin: docs/CONTRIBUTING.md "OpenCode".

/** The OpenCode fleetd was tested with. */
export const TESTED = "1.19.6";

const NAMES: Readonly<Record<string, string>> = {
  "linux-x86_64": "opencode-linux-x64-baseline.tar.gz",
  "linux-aarch64": "opencode-linux-arm64.tar.gz",
  "macos-x86_64": "opencode-darwin-x64-baseline.zip",
  "macos-aarch64": "opencode-darwin-arm64.zip",
};

export type Release = {
  version: string;
  url: (target: string) => string;
  /** The one file in the archive. */
  member: string;
  /** The archive's sums, then the binary's, by target. */
  sha256: Readonly<Record<string, string>>;
  binarySha256: Readonly<Record<string, string>>;
};

export const RELEASE: Release = {
  version: TESTED,
  url: (target) => `https://github.com/anomalyco/opencode/releases/download/v${TESTED}/${NAMES[target]}`,
  member: "opencode",
  sha256: {
    "linux-x86_64": "8443113b3f3dfebf8b0fa91c4377e5519a62b9231732d9344a5df001e4a852b3",
    "linux-aarch64": "5b68c1f4c5e75b4134e664cc8f36d634d64208d4fcfe5bcf3b48bab699c2dbac",
    "macos-x86_64": "5f08d3f7d7555fdef8025f57aef89c5bc2448460827d4e225f815a308ce6976b",
    "macos-aarch64": "c0be3f34dde2fdcb31b25120f303c6ed5b69b828f16e5e0fbecff21a882adda1",
  },
  binarySha256: {
    "linux-x86_64": "aab0a58cd7fc5a1f17495b76c08e79989d331653d8b63156aca2f6e9e36d1173",
    "linux-aarch64": "0dc19cfbfaa07fbde5a8b574aab2319e898e2215a138618d7a7bd41ae7dee567",
    "macos-x86_64": "7bbfae1858ea68bd3a6b9331c5b601e22f1a5a69be6324e6845bae276fe0ad1f",
    "macos-aarch64": "caf965f08f58574a79a9b5b579856d1cf443e8ed55d310e3529ddd5ae8cf5698",
  },
};
