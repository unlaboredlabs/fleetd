import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { JOB_RUNNER, sha256 } from "../../src/shared/jobs.ts";
import { tempHome } from "../helpers.ts";

const image = process.env.FLEETD_JOB_TEST_PODMAN_IMAGE;
const setup = `
  test "$(stat -c '%a:%u' "$FLEETD_SETUP_SECRET_FILE")" = 600:0
  cat "$FLEETD_SETUP_SECRET_FILE"
  chmod 711 .
  mkdir rootfs
  cp -L --parents /bin/dash /usr/bin/stat $(ldd /bin/dash /usr/bin/stat | awk 'NF>1 {for (i=1;i<=NF;i++) if ($i ~ /^\\//) print $i}' | sort -u) rootfs
  touch rootfs/payload
  chown 1000:1000 rootfs/payload
  tar -C rootfs -cf layer.tar .
  build() { podman --root="$PWD/storage" --runroot="$PWD/run" --storage-driver=vfs "$@"; }
  build import layer.tar localhost/test:job > "$FLEETD_WORK_DIR/config-id"
  build save --format oci-archive -o image.tar localhost/test:job
  install -m 644 image.tar "$FLEETD_WORK_DIR/"
`;
const command = `
  set -e
  test "$(id -u)" = 65534
  grep -q '^NoNewPrivs:[[:space:]]*1$' /proc/self/status
  test -z "\${FLEETD_SETUP_SECRET_FILE+x}"
  test -x ../private && test ! -e ../private/setup-secret || exit 77
  scope=/sys/fs/cgroup\${FLEETD_CGROUP_PARENT%/*}
  for limit in cpu.max memory.max pids.max; do
    test ! -w "$scope/$limit"
    echo "scope $limit=$(cat "$scope/$limit")"
  done
  podman info --format '{{.Host.OCIRuntime.Name}} {{.Host.CgroupManager}} {{.Store.GraphDriverName}}'
  podman load -i image.tar
  test "sha256:$(podman inspect --format '{{.Id}}' localhost/test:job)" = "$(cat config-id)"
  podman run --init --rm --pull=never --network=none --cgroup-parent "$FLEETD_CGROUP_PARENT" \\
    --cpus=2 --memory=12g --pids-limit=2048 localhost/test:job /bin/dash -ec '
      test $$ -gt 1
      read name </proc/1/comm
      test "$name" = podman-init
      test "$(/usr/bin/stat -c %u:%g /payload)" = 1000:1000
      for limit in cpu.max memory.max pids.max; do
        read value < /sys/fs/cgroup/$limit
        echo "container $limit=$value"
      done'
  echo exited
`;

test.if(!!image)("rootless Podman loads and runs OCI with --init in a disposable Ubuntu cloud image", () => {
  const home = tempHome();
  try {
    const cwd = home.dir;
    const canary = "setup-private-canary";
    const input = { size: "2/12", runtime: "podman", setup, setupSha256: sha256(setup), command, timeoutSec: 60,
      setupSecretBase64: Buffer.from(canary).toString("base64") };
    writeFileSync(join(cwd, "runner.py"), JOB_RUNNER);
    writeFileSync(join(cwd, "input.json"), JSON.stringify(input));
    writeFileSync(join(cwd, "meta-data"), `instance-id: ${crypto.randomUUID()}\nlocal-hostname: devbox\n`);
    writeFileSync(join(cwd, "user-data"), `#!/bin/bash
      trap poweroff EXIT
      set -e
      mount -o ro /dev/vdb /mnt
      mkdir -m 700 /run/job; cd /run/job
      for quota in 100 200; do
        cp /mnt/input.json .
        systemd-run --quiet --scope -p Delegate=yes -p CPUQuota=$quota% -p CPUQuotaPeriodSec=100ms -p MemoryMax=12G -p TasksMax=2048 \\
          python3 -I /mnt/runner.py --spool <input.json >pending
        echo "result-$quota: $(cat pending)"
      done
    `);
    execFileSync("genisoimage", ["-quiet", "-output", "seed.img", "-volid", "cidata", "-joliet", "-rock", "user-data", "meta-data", "runner.py", "input.json"], { cwd });
    const log = execFileSync("qemu-system-x86_64", ["-enable-kvm", "-cpu", "host", "-smp", "2", "-m", "3072", "-nodefaults", "-nographic", "-serial", "stdio", "-no-reboot",
      "-drive", `file=${image},if=virtio,format=qcow2,snapshot=on`, "-drive", "file=seed.img,if=virtio,format=raw,readonly=on"], { cwd, encoding: "utf8", timeout: 150000 });
    expect(log).not.toContain(canary);
    expect(log).not.toContain(input.setupSecretBase64);
    const result = (quota: number) => JSON.parse(log.match(new RegExp(`result-${quota}: (.*)`))?.[1] ?? "null");
    expect(result(100)).toMatchObject({ state: "failed", exitCode: null, outputTail: "Podman needs delegated job limits and subordinate IDs." });
    const job = result(200);
    expect(job).toMatchObject({ state: "succeeded", exitCode: 0 });
    expect(job.ack).toMatchObject({ commandExitCode: 0, processesGone: true, stopCause: "exit" });
    expect(job.outputTail).toContain("[redacted]");
    expect(job.outputTail).toContain("crun cgroupfs vfs");
    for (const limit of ["cpu.max=200000 100000", "memory.max=12884901888", "pids.max=2048"]) {
      expect(job.outputTail).toContain(`scope ${limit}`);
      expect(job.outputTail).toContain(`container ${limit}`);
    }
    expect(job.outputTail).toEndWith("exited\n");
  } finally {
    home.done();
  }
}, 160000);
