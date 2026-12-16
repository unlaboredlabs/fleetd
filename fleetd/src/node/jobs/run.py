import base64
from codecs import BOM_UTF8
from contextlib import nullcontext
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


def result(state, code, output):
    return {"state": state, "exitCode": code, "outputTail": output}


def output_tail(output, secret):
    if secret:
        encoded = base64.b64encode(secret)
        wrapped = base64.encodebytes(secret).rstrip(b"\n")
        forms = {secret, encoded, wrapped, wrapped.replace(b"\n", b"\r\n")}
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


def execute(argv, directory, env, deadline, output, keep, umask=-1):
    if time.monotonic() >= deadline:
        return None
    with subprocess.Popen(argv, cwd=directory, env=env, stdin=subprocess.DEVNULL,
                          stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                          start_new_session=True, umask=umask) as child:
        stream = child.stdout.fileno()
        os.set_blocking(stream, False)
        next_beat = 0
        try:
            while True:
                now = time.monotonic()
                if now >= deadline:
                    return None
                if SPOOL and now >= next_beat:
                    Path("heartbeat").touch()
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


def run():
    os.umask(0o077)
    start = time.monotonic()
    if SPOOL:
        if not os.path.samestat(os.stat("input.json"), os.fstat(0)):
            raise ValueError()
        os.unlink("input.json")
        Path("heartbeat").touch()
    with open(0, "rb") as source:
        job = json.load(source)
    deadline = start + job["timeoutSec"]
    setup = job["setup"].encode()
    if hashlib.sha256(setup).hexdigest() != job["setupSha256"]:
        return result("failed", None, "Setup SHA-256 mismatch; nothing ran.")
    secret = base64.b64decode(job.get("secretBase64", ""), validate=True)
    output = bytearray()
    keep = TAIL + 2 * len(secret)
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
        code = execute(["/bin/bash", "-e", str(script)], private, env, deadline, output, keep, umask=0o022)
        if code == 0 and time.monotonic() < deadline:
            root.chmod(0o711)
            os.chown(work, 65534, 65534)
            env = {"PATH": PATH, "LANG": "C.UTF-8", "HOME": str(work), "USER": "nobody"}
            path = root / "secret"
            try:
                if secret:
                    path.touch(mode=0o600, exist_ok=False)
                    path.write_bytes(secret)
                    os.chown(path, 65534, 65534)
                    env["FLEETD_SECRET_FILE"] = str(path)
                code = execute(["/usr/bin/setpriv", "--no-new-privs", "--clear-groups", "--reuid=65534",
                                "--regid=65534", "/bin/bash", "-c", job["command"]], work, env, deadline, output, keep)
            finally:
                path.unlink(missing_ok=True)
        elif code == 0:
            code = None
        state = "timed_out" if code is None else "succeeded" if code == 0 else "failed"
        return result(state, code, output_tail(output, secret))


try:
    answer = run()
except Exception:
    answer = result("failed", None, "Job runner failed.")
print(json.dumps(answer), flush=True)
