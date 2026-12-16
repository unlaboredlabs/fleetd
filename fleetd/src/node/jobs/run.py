import base64
from codecs import BOM_UTF8
from contextlib import nullcontext
import ctypes
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import select
import signal
import subprocess
import sys
import tempfile
import time


TAIL = 16384
SPOOL = sys.argv[1:] == ["--spool"]
PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
NOBODY = ["--clear-groups", "--reuid=65534", "--regid=65534"]
ACK = {}
PRIVATE_SPOOL = False
ACK_TIMEOUT = .25
PR_SET_CHILD_SUBREAPER = 36
PR_SET_NO_NEW_PRIVS = 38


def timestamp():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def expired(signum, frame):
    raise TimeoutError()


def acknowledge(**fields):
    ACK.update(fields, lastContactAt=timestamp())
    if PRIVATE_SPOOL:
        signal.setitimer(signal.ITIMER_REAL, ACK_TIMEOUT)
        try:
            Path("ack.tmp").write_text(json.dumps(ACK))
            os.replace("ack.tmp", "ack")
        except OSError:
            pass
        finally:
            signal.setitimer(signal.ITIMER_REAL, 0)


def result(state, code, output):
    return {"state": state, "exitCode": code, "outputTail": output}


def output_tail(output, *secrets):
    forms = set()
    for secret in secrets:
        if not secret:
            continue
        encoded = base64.b64encode(secret)
        wrapped = base64.encodebytes(secret).rstrip(b"\n")
        forms.update((secret, encoded, wrapped, wrapped.replace(b"\n", b"\r\n")))
        text = secret.decode("utf-8-sig", "surrogateescape")
        if all(char.isprintable() or char in "\r\n\t" for char in text):
            lines = secret.splitlines()
            if secret.startswith(BOM_UTF8):
                lines.append(lines[0].removeprefix(BOM_UTF8))
            for line in lines:
                if line:
                    forms.update((line, base64.b64encode(line)))
    for form in sorted(forms, key=len, reverse=True):
        if output.find(form, -TAIL - len(form)) != -1:
            replacement = b"[redacted]".ljust(len(form), b"*") if len(form) >= 10 else b"*" * len(form)
            if replacement == form:
                replacement = b"_" * len(form)
            output = output.replace(form, replacement)
    return bytes(output[-TAIL:]).decode("utf-8", "replace")


def close_command(child, parent):
    until = time.monotonic() + ACK_TIMEOUT
    if parent:
        subtree = Path("/sys/fs/cgroup" + parent)
        supervisor = subtree.parent / "supervisor"
        supervisor.mkdir()
        (supervisor / "cgroup.procs").write_text(str(os.getpid()))
        (subtree / "cgroup.kill").write_text("1")
    while time.monotonic() < until:
        if child.poll() is not None:
            try:
                if os.waitpid(-1, os.WNOHANG)[0]:
                    continue
            except ChildProcessError:
                try:
                    os.killpg(child.pid, 0)
                except ProcessLookupError:
                    if not parent or "populated 0" in (subtree / "cgroup.events").read_text().splitlines():
                        return True
        time.sleep(.005)
    return False


def execute(argv, directory, env, deadline, output, keep, umask=-1, command=False):
    if time.monotonic() >= deadline:
        return None
    identity = {}
    if command:
        prctl = ctypes.CDLL(None).prctl
        for option in (PR_SET_CHILD_SUBREAPER, PR_SET_NO_NEW_PRIVS):
            if prctl(option, 1, 0, 0, 0) != 0:
                raise OSError()
        identity = {"user": 65534, "group": 65534, "extra_groups": []}
    child = subprocess.Popen(argv, cwd=directory, env=env, stdin=subprocess.DEVNULL,
                             stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                             start_new_session=True, umask=umask, **identity)
    with child.stdout:
        stream = child.stdout.fileno()
        os.set_blocking(stream, False)
        next_beat = 0
        try:
            if command:
                acknowledge(commandStartedAt=timestamp())
            while True:
                now = time.monotonic()
                if now >= deadline:
                    return None
                if SPOOL and now >= next_beat:
                    Path("heartbeat").touch()
                    acknowledge()
                    next_beat = now + 4
                finished = child.poll() is not None
                ready, _, _ = select.select([stream], [], [], 0 if finished else min(.2, deadline - now))
                if ready:
                    chunk = os.read(stream, 65536)
                    if chunk:
                        output.extend(chunk)
                        if len(output) > keep + 65536:
                            del output[:-keep]
                        if not finished:
                            continue
                    elif not finished:
                        try:
                            return child.wait(timeout=min(.2, deadline - now))
                        except subprocess.TimeoutExpired:
                            continue
                if finished:
                    return child.returncode
        finally:
            try:
                os.killpg(child.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            if command:
                if child.returncode is not None:
                    acknowledge(commandExitedAt=timestamp(), commandExitCode=child.returncode)
                signal.setitimer(signal.ITIMER_REAL, ACK_TIMEOUT)
                try:
                    ACK["processesGone"] = close_command(child, env.get("FLEETD_CGROUP_PARENT"))
                except TimeoutError:
                    ACK["processesGone"] = False
                except OSError:
                    pass
                finally:
                    signal.setitimer(signal.ITIMER_REAL, 0)
                if "commandExitedAt" not in ACK and child.poll() is not None:
                    acknowledge(commandExitedAt=timestamp(), commandExitCode=child.returncode)
            else:
                child.wait()


def delegate(size):
    cpu, memory = map(int, size.split("/"))
    limits = {"cpu.max": f"{cpu * 100000} 100000", "memory.max": str(memory << 30), "pids.max": "2048"}
    group = Path("/proc/self/cgroup").read_text().strip().removeprefix("0::")
    scope = Path("/sys/fs/cgroup" + group)
    for name, value in limits.items():
        path = scope / name
        if path.stat().st_uid != 0 or path.read_text().strip() != value:
            raise ValueError()
    subtree = scope / "podman"
    subtree.mkdir(mode=0o755)
    leaf = subtree / "command"
    leaf.mkdir(mode=0o755)
    (leaf / "cgroup.procs").write_text(str(os.getpid()))
    for directory in (scope, subtree):
        (directory / "cgroup.subtree_control").write_text("+cpu +memory +pids")
    for directory in (subtree, leaf):
        directory.chmod(0o755)
        for name in ("", "cgroup.procs", "cgroup.threads", "cgroup.subtree_control"):
            os.chown(directory / name, 65534, 65534)
    return group + "/podman"


def reserve_ids():
    start = 100000
    for name in ("subuid", "subgid"):
        path = Path("/etc", name)
        if not path.exists():
            path.touch()
            path.chmod(0o644)
        for entry in path.read_text().splitlines():
            owner, first, count = entry.split(":")
            if owner in ("nobody", "65534"):
                raise ValueError()
            start = max(start, int(first) + int(count))
    interval = f"{start}-{start + 65535}"
    subprocess.run(["/usr/sbin/usermod", "-v", interval, "-w", interval, "nobody"], check=True,
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5)
    return start


def prime(root, env, parent, first, deadline, output, keep):
    runtime = root / "runtime"
    runtime.mkdir(mode=0o700)
    os.chown(runtime, 65534, 65534)
    config = root / "containers.conf"
    config.write_text('[engine]\nruntime="crun"\ncgroup_manager="cgroupfs"\nevents_logger="file"\n')
    config.chmod(0o644)
    env.update(XDG_RUNTIME_DIR=str(runtime), XDG_DATA_HOME=str(runtime / "data"), XDG_CONFIG_HOME=str(runtime / "config"),
               CONTAINERS_CONF=str(config), STORAGE_DRIVER="vfs",
               FLEETD_CGROUP_PARENT=parent)
    check = f'''for map in /proc/self/uid_map /proc/self/gid_map; do
        set -- $(cat "$map")
        test "$*" = "0 65534 1 1 {first} 65536" || exit 1
    done'''
    return execute(["/usr/bin/setpriv", *NOBODY, "/usr/bin/podman", "unshare", "/bin/sh", "-c", check],
                   runtime, {**env, "HOME": str(runtime)}, deadline, output, keep)


def run():
    os.umask(0o077)
    start = time.monotonic()
    if SPOOL:
        if not PRIVATE_SPOOL:
            raise ValueError()
        if not os.path.samestat(os.stat("input.json"), os.fstat(0)):
            raise ValueError()
        os.unlink("input.json")
        Path("heartbeat").touch()
    with open(0, "rb") as source:
        job = json.load(source)
    deadline = start + job["timeoutSec"]
    if "deadlineMs" in job:
        deadline = min(deadline, time.monotonic() + (job["deadlineMs"] / 1000 - time.time()))
        if deadline <= time.monotonic():
            return result("timed_out", None, "")
    if "supervise" in globals():
        return supervise(job, deadline)
    if "bench" in job:
        raise ValueError()
    return steps(job, deadline, execute)


def steps(job, deadline, execute):
    setup = job["setup"].encode()
    digest = hashlib.sha256(setup).hexdigest()
    if digest != job["setupSha256"]:
        return result("failed", None, "Setup SHA-256 mismatch; nothing ran.")
    acknowledge(setupSha256=digest)
    secret = base64.b64decode(job.get("secretBase64", ""), validate=True)
    setup_secret = base64.b64decode(job.get("setupSecretBase64", ""), validate=True)
    podman = job.get("runtime") == "podman"
    if podman:
        try:
            parent = delegate(job["size"])
            first = reserve_ids()
        except Exception:
            return result("failed", None, "Podman needs delegated job limits and subordinate IDs.")
    output = bytearray()
    keep = TAIL + 2 * max(len(secret), len(setup_secret))
    temporary = nullcontext(tempfile.mkdtemp(prefix="fleetd-job-", dir="/tmp")) if SPOOL else tempfile.TemporaryDirectory(prefix="fleetd-job-", dir="/tmp")
    with temporary as directory:
        root = Path(directory)
        private = root / "private"
        private.mkdir(mode=0o700)
        inputs = private / "inputs"
        inputs.mkdir(mode=0o700)
        for item in job.get("files", []):
            if not re.fullmatch(r"[A-Za-z0-9_][A-Za-z0-9_.-]{0,254}", item["name"]):
                raise ValueError()
            data = base64.b64decode(item["data"], validate=True)
            if hashlib.sha256(data).hexdigest() != item["sha256"]:
                return result("failed", None, "Input SHA-256 mismatch; nothing ran.")
            with (inputs / item["name"]).open("xb") as target:
                target.write(data)
        script = private / "setup"
        script.touch(mode=0o600)
        script.write_bytes(setup)
        work = root / "work"
        work.mkdir(mode=0o700)
        env = {"PATH": PATH, "LANG": "C.UTF-8", "HOME": "/root", "FLEETD_INPUT_DIR": str(inputs),
               "FLEETD_WORK_DIR": str(work)}
        setup_path = private / "setup-secret"
        try:
            if setup_secret:
                with setup_path.open("xb") as target:
                    target.write(setup_secret)
                env["FLEETD_SETUP_SECRET_FILE"] = str(setup_path)
            code = execute(["/bin/bash", "-e", str(script)], private, env, deadline, output, keep, umask=0o022)
        finally:
            if setup_secret:
                setup_path.unlink(missing_ok=True)
        acknowledge(setupOutcome="timed_out" if code is None else "succeeded" if code == 0 else "failed")
        if code == 0 and time.monotonic() < deadline:
            root.chmod(0o711)
            os.chown(work, 65534, 65534)
            env = {"PATH": PATH, "LANG": "C.UTF-8", "HOME": str(work), "USER": "nobody"}
            if podman:
                code = prime(root, env, parent, first, deadline, output, keep)
                if code is None:
                    return result("timed_out", None, output_tail(output, secret, setup_secret))
                if code != 0:
                    output.extend(b"Could not prepare the rootless Podman namespace.")
                    return result("failed", None, output_tail(output, secret, setup_secret))
            path = root / "secret"
            try:
                if secret:
                    path.touch(mode=0o600, exist_ok=False)
                    path.write_bytes(secret)
                    os.chown(path, 65534, 65534)
                    env["FLEETD_SECRET_FILE"] = str(path)
                code = execute(["/bin/bash", "-c", job["command"]], work, env, deadline, output, keep, command=True)
            finally:
                path.unlink(missing_ok=True)
        elif code == 0:
            code = None
        state = "timed_out" if code is None else "succeeded" if code == 0 else "failed"
        return result(state, code, output_tail(output, secret, setup_secret))


if __name__ == "__main__":
    signal.signal(signal.SIGALRM, expired)
    try:
        if SPOOL:
            directory = os.stat(".")
            PRIVATE_SPOOL = directory.st_uid == os.geteuid() and not directory.st_mode & 0o077
        answer = run()
    except Exception:
        answer = result("failed", None, "Job runner failed.")
    acknowledge(stopCause="timeout" if answer["state"] == "timed_out" else "exit", finalAt=timestamp())
    answer["ack"] = ACK
    print(json.dumps(answer), flush=True)
