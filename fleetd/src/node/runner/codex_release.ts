// The official OpenAI Codex release fleetd runs OpenAI's models on: its version, the archive per machine and the sha256
// of each archive and of the `codex` binary inside it. Pure data, so a box shares it (./codex_spec.ts re-exports it as
// `fleetd/box/codex`); what installs it on this machine is ./codex_install.ts.
//
// Every value here comes from github.com/openai/codex's release `rust-v<TESTED>`: the archive sums are the ones GitHub
// lists for its assets, checked against a download, and the binary sums are of the file each archive unpacks (the same
// binary as `bin/codex` in npm's `@openai/codex@<TESTED>-<platform>`). Moving the pin moves all of them together.

/** The Codex fleetd was tested with, and installs (what a box pins). `codex --version` prints `codex-cli <TESTED>`. */
export const TESTED = "0.177.1";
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

/** The release fleetd installs: `codex-<triple>.tar.gz`, holding the single binary `codex-<triple>`. */
export const RELEASE = {
  version: TESTED,
  tag: TAG,
  url: (triple: string) => `https://github.com/openai/codex/releases/download/${TAG}/codex-${triple}.tar.gz`,
  /** The file the archive holds. */
  member: (triple: string) => `codex-${triple}`,
  /** sha256 of each archive. */
  sha256: {
    "x86_64-unknown-linux-musl": "0304e5c3ff83b47a2aa6ba64799b9c5fcbb94ade19c6129afa10b64900e154d5",
    "aarch64-unknown-linux-musl": "e62e2d1610d6d98aed7885e88f7042f9d77f94dcd4dbf44f6fde35b9ebd58186",
    "x86_64-apple-darwin": "322e7f28d9578c0157a680584d4b0b0d6d53985159e85126a901121d2878f3ff",
    "aarch64-apple-darwin": "fa0640e9c260af6d9165c773e521c1644d62b9a922eed4c3d4604ba97b9dbc7c",
  } as Readonly<Record<string, string>>,
  /** sha256 of the binary each archive unpacks: what an installed copy is checked against. */
  binarySha256: {
    "x86_64-unknown-linux-musl": "601d7a778446c76f8d1df3521d5a72b4a302fd758785f07d533e6ae185230b40",
    "aarch64-unknown-linux-musl": "c8d97fa26b48408d81bf4ec6b942010de8e0eedd6f6827426ad42d28d334cafb",
    "x86_64-apple-darwin": "e0729dcbe244195fe7d6152db5276f3397a918e3879f775ca8fc1a40fb9d7883",
    "aarch64-apple-darwin": "fc5f968354111f6318ab7efacac8562c464e9bbf0ea5610a10a88b71a56b2989",
  } as Readonly<Record<string, string>>,
} as const;

/** What `codex --version` prints for the pinned release. */
export const VERSION_LINE = `codex-cli ${TESTED}`;
