// The official OpenAI Codex release fleetd runs OpenAI's models on: its version, the archive per machine and the sha256
// of each archive and of the `codex` binary inside it. Pure data, so a box shares it (./codex_spec.ts re-exports it as
// `fleetd/box/codex`); what installs it on this machine is ./codex_install.ts.
//
// Every value here comes from github.com/openai/codex's release `rust-v<TESTED>`: the archive sums are the ones GitHub
// lists for its assets, checked against a download, and the binary sums are of the file each archive unpacks (the same
// binary as `bin/codex` in npm's `@openai/codex@<TESTED>-<platform>`). Moving the pin moves all of them together.

/** The Codex fleetd was tested with, and installs (what a box pins). `codex --version` prints `codex-cli <TESTED>`. */
export const TESTED = "0.180.0";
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
    "x86_64-unknown-linux-musl": "5e71d014a798f154f0bf569f7b3b580b6506ddc3981fadbe8c7947c9bb8ea008",
    "aarch64-unknown-linux-musl": "4ed8e88d543f90fb5d695303f739f3ec50a515cf1d8cf04f6c24e3d5c9b7409c",
    "x86_64-apple-darwin": "5254d568880ea6a8d255db68bd43d8e31e92a99e8b48514e23c5f3229a8beb9b",
    "aarch64-apple-darwin": "831d567bcae971710c6f8ea876dc25c386d25b1f4c9149fad421e506ab5ade8a",
  } as Readonly<Record<string, string>>,
  /** sha256 of the binary each archive unpacks: what an installed copy is checked against. */
  binarySha256: {
    "x86_64-unknown-linux-musl": "046cfe6da4cb02263537141873d63f8a7b457062aabc4a47d99a08c37ccec51b",
    "aarch64-unknown-linux-musl": "d18547f82cd1c96d6610efd397cf313a64da3803bc2ee037fe20002ff65d624e",
    "x86_64-apple-darwin": "7ce6b3eb5897d4606b5640a6ebafd35ff8dc991108843feff05ce29abb081eaa",
    "aarch64-apple-darwin": "80203a1d83c9e8ec14ae4089f33adc3cd0d9df1007498cb129f14b2fe811316c",
  } as Readonly<Record<string, string>>,
  codeModeHost: {
    url: (triple: string) => `https://github.com/openai/codex/releases/download/${TAG}/codex-code-mode-host-${triple}.tar.gz`,
    member: (triple: string) => `codex-code-mode-host-${triple}`,
    sha256: {
      "x86_64-unknown-linux-musl": "2de8c46ca180946201e04e0ccbdadc595c859b95a4530310ae07b9e6a9636c98",
      "aarch64-unknown-linux-musl": "e8bf862489d767f387807ddfd3b1c2c5fd51ecfba38d9fc432a35c83b92590e8",
      "x86_64-apple-darwin": "f9e52f39d3da0b3c915eeb908d3e9303f2a4212d2df35ce7cdc9a3e075a0e6b6",
      "aarch64-apple-darwin": "b8dc20675bfee798e749282fdafda71fb7a8c0344c827e17ae51b522b97ce602",
    } as Readonly<Record<string, string>>,
    binarySha256: {
      "x86_64-unknown-linux-musl": "9bfdaf2e6b076332cef23bc463e7546688400a5cb2ea9ccce45d31c0be907012",
      "aarch64-unknown-linux-musl": "5b04ca9d454276596cfe9eae0b86122f6ce48cf999162dd72de374df59745773",
      "x86_64-apple-darwin": "bb3f80ed65793296411add88f6a63786db9e0f8032cf254c5351b68b69edbeac",
      "aarch64-apple-darwin": "00038cc642d3e9ffe1d0418f984aa3c2947639db734116958d767293149fecad",
    } as Readonly<Record<string, string>>,
  },
} as const;

/** What `codex --version` prints for the pinned release. */
export const VERSION_LINE = `codex-cli ${TESTED}`;
