# Connected lifecycle Bench (staging only)

`bench_lifecycle.run_lifecycle(cgroup, manifest, journal, deadline, cancelled,
authorization)` is an opt-in entry point for a trusted root caller, **not**
an ordinary job mode, a deployment or permission to run trials. Use the
[v7 contract](bench_job_contract_v7.md) and the existing [duplex](bench_duplex.md)
attachment with the pinned chat policy. The two inline vector files in v7
are checked in here as [lifecycle_approval_v7.json](lifecycle_approval_v7.json)
and [lifecycle_journal_v7.jsonl](lifecycle_journal_v7.jsonl), respectively.

## Dynamic rounds (opt-in only)

For `connected-lifecycle-rounds-v1` use the [v8 wire and synthetic
vector](bench_job_contract_v8.md) instead of v7's fixed dispatch loop. Same
protected entry point, but measure `measured_network(relayId, ROUNDS)` and
install `ROUND_MODULES` too. Only use an approved tool that consumes its
prompt on stdin. The original prompt belongs in the **private** command
plan, never in the journal. Nothing in this profile grants admission.

In addition to the prerequisites below, provision `/usr/bin/git`, a
root-owned immutable self-contained bare SHA-1 snapshot `base.git/` under
`/usr/lib/fleetd-bench`, readable by `fleetd-qa`, and a fresh `scratch/` there
private to `fleetd-qa` (0700). The stage program must materialize the approved
base as `work/`. Give the dedicated QA account read access to the resulting
tree throughout; use umask 022 in this isolated allocation. The collector
runs as that account in the gate leaf, never as the tool or as root. No
special files, filters or ambient Git settings. The base's submodule links stay
exactly as they were while their folders are gone or hold no files. Any other link, or
something in a link's place (nested repositories included), is refused with
`submodule_link_changed`. That goes to the collector's stderr, which the runner
drops: outside, it looks like any refused collection.
Uncollectable revisions leave incomplete evidence, not a synthetic grade.

The trusted off-workload caller must bridge the root-private spool to QA,
including any scrubbed transcript and log by the exit ack. Provide a fresh
directory per allocation; no group/world-writable files. Publish a decision
by atomic no-replace once its submission is independently verified. Retain
private bytes separately from the durable journal. A decision does not extend
the deadline. Signal cancellation or release by setting the same irreversible
event and independently stop the allocation without waiting for readback.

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

Under `/usr/lib/fleetd-bench`, preinstall root-owned files and directories:

- The modules named in `bench_lifecycle.MODULES`, the exact approved plan in
  `command.json`, and the trusted `stage` executable. Use `measured_network`
  with the approved relay ID, and the compact JSON `sha` for the plan. No
  untrusted commands in stage. Preprovision `work/` owned by `fleetd-qa`,
  group the dedicated unused tool UID=GID, mode `2770`. Stage runs as
  `fleetd-qa` before network lock. Populate only the approved checkout and
  data; no ambient mounts, host links, credentials, services or sockets.
- `image/` is a minimal, immutable, `bench_native_linux.image_digest`-pinned
  tool tree with an actual executable `bin/tool` (not a script or shell
  wrapper), runtime dependencies, empty `work/`, `home/`, `tmp/`, `proc/`, `dev/pts/`, `dev/shm/`
  and empty file targets `dev/{null,zero,random,urandom,ptmx}`. Each dispatch
  mounts its own devpts instance and binds its `ptmx` over `dev/ptmx`. It also gets
  a fresh private 1 GiB tmpfs at `/dev/shm` (mode 1777, `nosuid,nodev`). The
  launcher sets both soft and hard `RLIMIT_CORE` to zero before exec so the tool
  and its children cannot leave core files in the checkout. No delegated cgroups,
  ambient configuration, external brokers or nested mounts.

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

On Linux, run the tests here in a temporary environment with
`uv run --isolated --no-project --python 3.12 --with-requirements requirements-duplex.txt python -B -m unittest -v test_bench_lifecycle test_bench_lifecycle_rounds`.
These tests use real kernel exec stops
and local synthetic TLS, not a privileged allocation or live model job.
