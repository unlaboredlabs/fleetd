# Connected lifecycle Bench (staging only)

`bench_lifecycle.run_lifecycle(cgroup, manifest, journal, deadline, cancelled,
authorization)` is an opt-in entry point for a trusted root caller, **not**
an ordinary job mode, a deployment or permission to run trials. Use the
[v7 contract](bench_job_contract_v7.md) and the existing [duplex](bench_duplex.md)
attachment with the pinned chat policy. The two inline vector files in v7
are checked in here as [lifecycle_approval_v7.json](lifecycle_approval_v7.json)
and [lifecycle_journal_v7.jsonl](lifecycle_journal_v7.jsonl), respectively.

## Protected caller

As for [native](bench_native.md), independently approve the entire binding,
manifest, command, ordered inputs and measured policy. Provide a fresh
dedicated Linux allocation, absent cgroup under the root-owned allocation
cgroup, isolated Python 3.12+ import path with pinned dependencies, cgroup v2
kill and recursive events, namespace and mount support, pidfds, restricted
ptrace with permission for the protected observer, libseccomp and iproute2.
Keep the observer, one-use relay authorization and fresh lifecycle `Journal`
(`fleetd/src/node/jobs/bench_journal.py`) with absolute root-private spool
and off-computer acknowledgment path outside the trial. Enforce the original
size, absolute monotonic deadline and cancellation (`threading.Event`)
independently. Never delay release for evidence.

Under `/opt/fleetd-bench`, preinstall root-owned files and directories:

- The modules named in `bench_lifecycle.MODULES`, the exact approved plan in
  `command.json`, and the trusted `stage` executable. Use `measured_network`
  with the approved relay ID, and the compact JSON `sha` for the plan. No
  untrusted commands in stage. Preprovision `work/` owned by `fleetd-qa`,
  group the dedicated unused tool UID=GID, mode `2770`. Stage runs as
  `fleetd-qa` before network lock. Populate only the approved checkout and
  data; no ambient mounts, host links, credentials, services or sockets.
- `image/` is a minimal, immutable, `bench_native_linux.image_digest`-pinned
  tool tree with an actual executable `bin/tool` (not a script or shell
  wrapper), runtime dependencies, empty `work/`, `home/`, `tmp/`, `proc/`
  and empty file targets `dev/{null,zero,random,urandom}`. No delegated
  cgroups, ambient configuration, external brokers or nested mounts.

One assignment covers one session and explicit API. Every dispatch starts
the pinned executable anew in `/work` with the approved arguments, private
home, temporary directory, PID and mount namespaces, and a fresh loopback
`OPENAI_BASE_URL` ending in `/v1` and dispatch-only `OPENAI_API_KEY`. Only
the checkout persists between dispatches. A protected helper stops the
executable at the kernel exec trap, waits for supervisor readback and release,
then reports that child's actual wait status. The supervisor independently
checks the pidfd and leaf emptiness. The bridge outlives the workload through
verified closure and drain. No observer ever uses tool stdout as evidence.

Return value is the coverage checkpoint, **not** an overall job exit code.
Preserve each normal exit independently, including a nonzero first exit
before an approved repair. On exception retain the durable prefix as unknown;
never downgrade or retry. Qualification still requires independent matching
of dispatches, interval evidence, usage, actual outcomes and final checkpoint.

Run `python3 -B -m unittest -v test_bench_lifecycle` here on Linux with
`requirements-duplex.txt` installed. These tests use real kernel exec stops
and local synthetic TLS, not a privileged allocation or live model job.
