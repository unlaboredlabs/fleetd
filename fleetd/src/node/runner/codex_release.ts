// The official OpenAI Codex release fleetd runs OpenAI's models on: its version, the archive per machine and the sha256
// of each archive and of the `codex` binary inside it. Pure data, so a box shares it (./codex_spec.ts re-exports it as
// `fleetd/box/codex`); what installs it on this machine is ./codex_install.ts.
//
// Every value here comes from github.com/openai/codex's release `rust-v<TESTED>`: the archive sums are the ones GitHub
// lists for its assets, checked against a download, and the binary sums are of the file each archive unpacks (the same
// binary as `bin/codex` in npm's `@openai/codex@<TESTED>-<platform>`). Moving the pin moves all of them together.

/** The Codex fleetd was tested with, and installs (what a box pins). `codex --version` prints `codex-cli <TESTED>`. */
export const TESTED = "0.179.0";
/** Its release's tag on github.com/openai/codex. */
export const TAG = `rust-v${TESTED}`;

/** Codex's name for a machine in its releases (a Rust target triple), or undefined where it has no official build
 * fleetd runs. Linux takes the static musl build, which runs on any distribution. */
export function platform(os: string, arch: string): string | undefined {
  const cpu = arch === "x64" ? "x86_64" : arch === "arm64" ? "aarch64" : undefined;
  if (cpu === undefined) return undefined;
  if (os === "linux") return `${cpu}-unknown-linux-musl`;
  if (os === "darwin") return `${cpu}-apple-darwin`;
  return undefined;
}

/** The two archives fleetd installs side by side: Codex and its Code Mode tool host. */
export const RELEASE = {
  version: TESTED,
  tag: TAG,
  url: (triple: string) => `https://github.com/openai/codex/releases/download/${TAG}/codex-${triple}.tar.gz`,
  /** The file the archive holds. */
  member: (triple: string) => `codex-${triple}`,
  /** sha256 of each archive. */
  sha256: {
    "x86_64-unknown-linux-musl": "8b465d21c85547983e2b4c789f5c05075b746fcff7cd67455b65481c78c93e74",
    "aarch64-unknown-linux-musl": "822d7addc8c196cb61a6e34a6f5f95bbd8a60932c348784e70d6535582097a04",
    "x86_64-apple-darwin": "f5fc19594f8154963cb3f38eb9fd1f98c2f5288a6c7f2b3a6ae5b76aab0011ff",
    "aarch64-apple-darwin": "284f2bc9c57035c21502ccbec64ffee0f3b10f869f84c639b2cfaf636c9bfb60",
  } as Readonly<Record<string, string>>,
  /** sha256 of the binary each archive unpacks: what an installed copy is checked against. */
  binarySha256: {
    "x86_64-unknown-linux-musl": "edfc602904a8b44824d8741ee1c38574ba880734157e17181de72aa56deac316",
    "aarch64-unknown-linux-musl": "ee3d5dc0b4aa3dd3ad758d580b91dac0e88a464d24e49c4e506d965969bbf6ac",
    "x86_64-apple-darwin": "0dc1100426aba1eaa168a979a71940ee48cdae25e7faa22d1ab2513b70eefc7b",
    "aarch64-apple-darwin": "dff4bebb18d09865a49a8175b4872cbeebeef752e60cdce0d061fa94ad5ab7bf",
  } as Readonly<Record<string, string>>,
  codeModeHost: {
    url: (triple: string) => `https://github.com/openai/codex/releases/download/${TAG}/codex-code-mode-host-${triple}.tar.gz`,
    member: (triple: string) => `codex-code-mode-host-${triple}`,
    sha256: {
      "x86_64-unknown-linux-musl": "38d6eed0a9bd7c7aad9d038c9a9c3bad36edf669b9523aec4723abef11b3763a",
      "aarch64-unknown-linux-musl": "7dd644f82480a0b45ea7e0591b2a5153d3052d8493d952ef2dbd4d8562b20d35",
      "x86_64-apple-darwin": "3efffce96a5bfdea532ded936b0d626e82b999a6f51a9dd13e6cc7d8a5b6763d",
      "aarch64-apple-darwin": "46ae079ac2362fe08aa1d9b54fc14e72c90f7986a7933665a67f1b1f963b7839",
    } as Readonly<Record<string, string>>,
    binarySha256: {
      "x86_64-unknown-linux-musl": "f7d8d2508f4c757b712ba736579b95d3249b602245136760cd95770cd21d9fec",
      "aarch64-unknown-linux-musl": "daaa67b565c1e8480b94f6f23565c1d7e4cb349f11cb8f63fff37f8cee8e6e84",
      "x86_64-apple-darwin": "f8f8c538e8313af9db7c3957c24e0944ba393f961e011e61db2f7f8338d9bf0e",
      "aarch64-apple-darwin": "688664cd7a94fd10e14f5620356fef2114141ddd419e0da50c7d6aacffd332cf",
    } as Readonly<Record<string, string>>,
  },
} as const;

/** What `codex --version` prints for the pinned release. */
export const VERSION_LINE = `codex-cli ${TESTED}`;
