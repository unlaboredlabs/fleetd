# Protected Bench job handoff (staging only)

`CONNECTED_BENCH_VERSION = 1` is a runner capability, not authorization.
The hosted service must authenticate the caller, check the exact workspace,
machine, project and key allowlist, and independently approve a single
attempt **before** allocation. It must recheck before handoff. Neither a
public manifest nor a v4 approval authorizes a protected launch.

Use the existing `job_run` Bench manifest and `attemptRef`. No runtime or
job secrets. `setup` is the exact UTF-8 of the trusted staged `stage` and
`command` is the native driver or compact lifecycle plan. Files are approved
in order and provisioned separately. These bytes are checked, not run as
shell commands by the runner. Use exactly one native project and all native
pins, or lifecycle with no projects or native pins. Lifecycle requires the
image digest and relay; native pins the image via policy and must match
`imageSha256` if given. Only offline native omits the relay and uses a null
`relayId`. The Podman offline grader is a separate profile.

The trusted holder privately supplies `bench: {binding, manifest}` and:

```ts
connected: {
  keyId: string;
  approval: {
    keyId: string;
    binding: { workspaceId: string; botId: string; attemptRef: string;
               jobId: string; allocationId: string; manifestSha256: string };
    deadlineMs: number;
    modules: Record<string, string>;
  };
  authorization?: string;
}
```

The outer key ID comes from the authenticated, allowlisted caller. The
approved key, binding, absolute deadline and module digests come from trusted
control, never copied from caller assertions. Binding uses the actual
allocation and SHA-256 of compact manifest JSON in submitted property order.
`authorization` is a one-use private duplex bearer for online trials only.
Never include it in the manifest, setup, command, files, logs or evidence.

Before delivery, provision a fresh Linux guest as specified for
[native](bench_native.md) or [lifecycle](bench_lifecycle.md). The runner
does not install the OS, isolated Python 3.12+ dependencies, node, callbacks,
tool tree or credentials. Provision wheels separately in the isolated
`/usr/lib/fleetd-bench-python` site. Keep `/usr/lib` root-owned (0755).
`modules` must contain exactly the following
basenames under `/usr/lib/fleetd-bench`, each pinned by lowercase SHA-256:

- Always `bench_native_linux.py`.
- Native adds `bench_native.py` (also `gateSha256`) and `bench_native_host.py`.
- Lifecycle adds `bench_lifecycle.py` and `bench_lifecycle_linux.py`.
- Only the approved [v8 rounds](bench_job_contract_v8.md) command adds
  `bench_lifecycle_rounds.py` and `bench_lifecycle_revision.py`. The v8 tool
  child uses umask 022 so the separate QA collector can read its work.
  The supervisor and private journal retain umask 077.
- Online adds `bench_duplex.py` and `bench_model_http.py`.

Use the existing isolated root `--spool` invocation in the size-limited
delegated scope. The runner checks pins before importing, watches `bench.stop`,
and supplies a fresh absolute journal and the original monotonic deadline.
Only a matching, durably sealed checkpoint reports successful supervision.
`exitCode` is null: read each actual exit from the journal, not the wrapper.
An interruption or mismatch leaves the durable prefix for reconciliation,
never a fallback to Bash or another profile. Cloud receipt reconciliation
and independent QA checks are still required; do not delay release for proof.
