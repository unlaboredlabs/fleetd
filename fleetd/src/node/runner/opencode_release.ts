// The OpenCode fleetd runs, pinned: what ./opencode.ts fetches on this machine and what a hosted computer
// fetches (`fleetd/box/opencode` re-exports it). No code here reads a machine. x86-64 takes the baseline builds, which
// run on processors without AVX2 too; the Linux ones need glibc. Moving the pin: docs/CONTRIBUTING.md "OpenCode".

/** The OpenCode fleetd was tested with. */
export const TESTED = "2.6.7";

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
    "linux-x86_64": "528ca8f31e1260ac12e3a1898227637fec5254fd0286f0b56dbe740b8ba87217",
    "linux-aarch64": "0dfa90d9c80b232d017b6d14432306e47ed491eb9e99efdf2a8c2b4e261ee184",
    "macos-x86_64": "f903b6fc3554c1531b8425da925681b14f29a489ca35858851731ed85d7754f1",
    "macos-aarch64": "d9e33dc8611784f98bfdf290a43fa3cd08c6c3da81e241bea583fe09c728ce51",
  },
  binarySha256: {
    "linux-x86_64": "e92f7128630d206bd32ae5a8e9adfed106b1c97082ffdc591e742ae6a396d34f",
    "linux-aarch64": "1eeba81d810fff55f6cfbbacbeb566ee8b39c542b21650137000879294643634",
    "macos-x86_64": "afa41e89206a33ed23b0de3b89b3cc83578a48e81e728373b0e2ce5a18cb24c1",
    "macos-aarch64": "c9590fb67689521185e5f7d640c34ac40a7bde4a4cd5bc11aefb5c73d78e2edc",
  },
};
