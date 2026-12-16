import base64
import ctypes
import gzip
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import select
import shutil
import signal
import stat
import subprocess
import tarfile
import tempfile
import time


ASTROPY_BYTES = 588011894
ASTROPY_ARCHIVE = "70a89ef9a345457769b85224c293e4da275050db8c755051f97758fa4adbeefb"
ASTROPY_TAR = {"bytes": 598376448, "sha256": "b69639523775c94fad303e606f980999215ccdb2a7300e1b38c2dd05ffe15d9d"}
ASTROPY_MANIFEST = "sha256:13e044968b451d52196801afcff1647ffa3e36ef4df17fedbc7afabbe084fcf9"
ASTROPY_INDEX = "d2ab8010badb8709138b74ce8d2a4e911cbcc070c4e2cc0f8fec5e910e23f03c"
ASTROPY_CONFIG = "9120b02ca0b9f334ee59155e03610163a92427da3112f687bdf9708a402cd2f5"
ASTROPY_BASH = "55b89ab22bee4792a210f493a53fb066accd5d30b69837c28d98be5ff863efcf"
ASTROPY_CONTROLLER = "f1115a35d356202609efaeeed0bde6e5e410a72d75a5925385f5fdfaedb3467d"
GRADER_LOG_LIMIT = 128 << 20
GRADE_PREP_LIMIT = 2 << 30
GRADE_MEMBER_LIMIT = 100000
GRADE_SOURCE = "sources/astropy-19390.git"
GRADER_POLICY = hashlib.sha256(b"fleetd/offline-grader/astropy-v1").hexdigest()
GRADER_STAGES = ("hidden", "full")
GRADER_INIT = Path("/usr/libexec/podman/catatonit")
GRADER_LIMITS = {"cpu.max": "200000 100000", "memory.max": str(12 << 30), "pids.max": "2048"}
GRADER_ENV = ["NPY_AVAILABLE_MEM=12884901888b", "SCIPY_AVAILABLE_MEM=12884901888b"]


def require_grade(condition):
    if not condition:
        raise ValueError("Offline grader refused.")


def grade_json(data):
    def unique(items):
        obj = dict(items)
        require_grade(len(obj) == len(items))
        return obj

    return json.loads(data.decode("utf-8"), object_pairs_hook=unique)


def grade_base64(value):
    raw = base64.b64decode(value, validate=True)
    require_grade(base64.b64encode(raw).decode() == value)
    return raw


def grade_hash(data):
    return hashlib.sha256(data).hexdigest()


def grade_pin(value, maximum):
    require_grade(set(value) == {"sha256", "bytes"} and re.fullmatch("[0-9a-f]{64}", value["sha256"]))
    require_grade(type(value["bytes"]) is int and 0 < value["bytes"] <= maximum)


def grade_copy(source, target, maximum, check=None):
    size = 0
    digest = hashlib.sha256()
    while chunk := source.read(min(1 << 20, maximum + 1 - size)):
        if check:
            check()
        size += len(chunk)
        require_grade(size <= maximum)
        digest.update(chunk)
        if target is not None:
            target.write(chunk)
    return {"bytes": size, "sha256": digest.hexdigest()}


def grade_control(path):
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as stream:
        info = os.fstat(stream.fileno())
        require_grade(stat.S_ISREG(info.st_mode) and info.st_uid == os.geteuid() and not info.st_mode & 0o022)
        raw = stream.read(16385)
        require_grade(len(raw) <= 16384)
        return grade_json(raw)


class GraderTransfer:
    def __init__(self, job, deadline):
        self.binding = job["bench"]["binding"]
        manifest = job["bench"]["manifest"]
        require_grade(set(job["grader"]) == {"approval", "grant"})
        self.approval = approval = job["grader"]["approval"]
        self.grant = grant = job["grader"]["grant"]
        require_grade(set(approval) == {"binding", "descriptorSha256", "origin", "receiptKey", "expiresMs", "grantId"})
        require_grade(set(grant) == {"id", "token", "expiresMs"})
        require_grade(re.fullmatch(r"https://[a-z0-9.-]+(?::[0-9]{1,5})?", approval["origin"]))
        require_grade(re.fullmatch(r"[A-Za-z0-9_-]{1,128}", grant["id"]))
        require_grade(approval["grantId"] == grant["id"])
        require_grade(re.fullmatch(r"[A-Za-z0-9_-]{1,4096}", grant["token"]))
        require_grade(type(grant["expiresMs"]) is type(approval["expiresMs"]) is int and
                      time.time() * 1000 < job["deadlineMs"] <= grant["expiresMs"] <= approval["expiresMs"] <= 2**53 - 1)
        self.deadline = min(deadline, time.monotonic() + grant["expiresMs"] / 1000 - time.time())
        self.confirmation = None
        self.key = grade_base64(approval["receiptKey"])
        require_grade(len(self.key) == 32 and approval["binding"] == self.binding)
        require_grade(job["setup"] == "" and job["setupSha256"] == grade_hash(b"") and job["size"] == "8/16")
        require_grade(job["runtime"] == manifest["runtime"] == "podman")
        require_grade(not job.get("files") and "secretBase64" not in job and "setupSecretBase64" not in job)
        raw = job["command"].encode()
        require_grade(approval["descriptorSha256"] == grade_hash(raw) == manifest["commandSha256"])
        self.descriptor = descriptor = grade_json(raw)
        require_grade(set(descriptor) == {"profile", "archive", "prep", "plan"} and descriptor["profile"] == "astropy-v1")
        grade_pin(descriptor["archive"], ASTROPY_BYTES)
        require_grade(descriptor["archive"] == {"bytes": ASTROPY_BYTES, "sha256": ASTROPY_ARCHIVE})
        grade_pin(descriptor["prep"], 512 << 20)
        grade_pin(descriptor["plan"], 1 << 20)
        require_grade(descriptor["plan"]["sha256"] != "c06149e284c10bebaa62d466502ad7ad87ae21578185facc3f8fbfbd22726458")
        require_grade(manifest["mode"] == "lifecycle" and manifest["projects"] == [] and manifest["inputs"] == [])
        require_grade(manifest["integrity"] == {"imageSha256": descriptor["archive"]["sha256"],
                                               "entrypointSha256": descriptor["plan"]["sha256"],
                                               "networkSha256": GRADER_POLICY, "relayId": None})

    def confirm(self, journal, check):
        self.check = check
        self.spool = journal.directory
        self.live()
        require_grade(self.confirmation is None and journal.seq == 14 and journal.binding == self.binding)
        ack = grade_control(self.spool / "bench.ack")
        require_grade(ack == {"seq": 14, "digest": journal.digest} and type(ack["seq"]) is int)
        require_grade(not os.path.lexists(self.spool / "grader.confirm"))
        readback = {"phase": "readback", "runnerVersion": 8, "binding": self.binding,
                    "descriptorSha256": self.approval["descriptorSha256"], "grantId": self.grant["id"],
                    "seq": 14, "digest": journal.digest, "populated": 0, "nonce": os.urandom(16).hex()}
        raw = json.dumps(readback, ensure_ascii=False, separators=(",", ":")).encode()
        require_grade(len(raw) <= 16384)
        pending = self.spool / "grader.readback.tmp"
        with pending.open("xb") as stream:
            stream.write(raw)
        os.link(pending, self.spool / "grader.readback")
        pending.unlink()
        expected = {**readback, "phase": "confirmed"}
        until = min(self.deadline, time.monotonic() + 20)
        while True:
            self.live()
            if time.monotonic() >= until:
                raise TimeoutError()
            try:
                self.verify_confirmation(expected)
            except FileNotFoundError:
                time.sleep(.025)
                continue
            self.live()
            require_grade(time.monotonic() < until)
            self.confirmation = expected
            return

    def live(self):
        self.check()
        require_grade(time.monotonic() < self.deadline and time.time() * 1000 < self.grant["expiresMs"])

    def verify_confirmation(self, expected):
        actual = grade_control(self.spool / "grader.confirm")
        require_grade(actual == expected and all(type(actual[key]) is int for key in ("seq", "populated", "runnerVersion")))

    def check_send(self, connection):
        self.verify_confirmation(self.confirmation)
        self.live()
        remaining = self.deadline - time.monotonic()
        require_grade(remaining > 0)
        connection.sock.settimeout(min(20, remaining))

    def upload(self, connection, source):
        while chunk := source.read(connection.blocksize):
            self.check_send(connection)
            yield chunk
        self.check_send(connection)

    def request(self, slot, body=None, headers=None):
        if body is not None:
            require_grade(self.confirmation is not None and headers["X-Closure-SHA256"] == self.confirmation["digest"])
            self.verify_confirmation(self.confirmation)
            self.live()
        remaining = self.deadline - time.monotonic()
        require_grade(remaining > 0 and time.time() * 1000 < self.grant["expiresMs"])
        connection = http.client.HTTPSConnection(self.approval["origin"][8:], timeout=min(20, remaining))
        try:
            if body is not None:
                connection.connect()
                self.check_send(connection)
                body = self.upload(connection, body)
            connection.request("GET" if body is None else "PUT", f'/v1/grades/{self.grant["id"]}/{slot}', body,
                               {"Authorization": "Bearer " + self.grant["token"], **(headers or {})})
            with connection.getresponse() as response:
                require_grade(response.status == 200 and response.getheader("Transfer-Encoding") is None and
                              response.getheader("Content-Encoding", "identity") == "identity")
                if body is None:
                    expected = self.descriptor[slot]
                    require_grade(response.getheader("Content-Length") == str(expected["bytes"]))
                    with (self.root / slot).open("xb") as target:
                        require_grade(grade_copy(response, target, expected["bytes"], self.check) == expected)
                else:
                    data = response.read(16385)
                    require_grade(len(data) <= 16384 and response.getheader("Content-Length") == str(len(data)))
                    return grade_json(data)
        finally:
            connection.close()

    def download(self, root, check=None):
        self.root = root
        self.check = check
        for slot in ("archive", "prep"):
            if check:
                check()
            self.request(slot)

    def store(self, stage, log, code, closure):
        with (self.root / stage).open("rb") as source:
            require_grade(grade_copy(source, None, GRADER_LOG_LIMIT) == log)
            source.seek(0)
            signed = self.request(stage, source, {"Content-Type": "application/octet-stream",
                                                "Content-Length": str(log["bytes"]), "X-Content-SHA256": log["sha256"],
                                                "X-Exit-Code": str(code), "X-Closure-SHA256": closure})
        require_grade(set(signed) == {"body", "signature"})
        body = grade_base64(signed["body"])
        signature = grade_base64(signed["signature"])
        require_grade(len(signature) == 64)
        with tempfile.TemporaryDirectory(dir=self.root) as directory:
            path = Path(directory)
            (path / "key").write_bytes(bytes.fromhex("302a300506032b6570032100") + self.key)
            (path / "body").write_bytes(body)
            (path / "sig").write_bytes(signature)
            subprocess.run(["/usr/bin/openssl", "pkeyutl", "-verify", "-pubin", "-inkey", "key", "-keyform", "DER",
                            "-rawin", "-in", "body", "-sigfile", "sig"], cwd=path, check=True, timeout=3,
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        stored = grade_json(body)
        require_grade(type(stored["exitCode"]) is int and type(stored["log"]["bytes"]) is int)
        require_grade(stored == {"binding": self.binding, "descriptorSha256": self.approval["descriptorSha256"],
                                 "grantId": self.grant["id"], "stage": stage, "log": log, "exitCode": code,
                                 "closureSha256": closure} and time.monotonic() < self.deadline and
                      time.time() * 1000 < self.grant["expiresMs"])
        return signed


def grade_member(archive, name, maximum):
    entry = archive.getmember(name)
    require_grade(entry.isfile() and entry.size <= maximum)
    with archive.extractfile(entry) as source:
        return source.read()


def grade_blob(archive, descriptor, maximum):
    digest = descriptor["digest"]
    require_grade(re.fullmatch(r"sha256:[0-9a-f]{64}", digest))
    raw = grade_member(archive, "blobs/sha256/" + digest[7:], maximum)
    require_grade(len(raw) == descriptor["size"] and grade_hash(raw) == digest[7:])
    return grade_json(raw)


def verify_grade_image(path):
    with tarfile.open(path, "r:") as archive:
        names = set()
        for entry in archive:
            name = entry.name
            require_grade(len(names) < 4096 and name not in names and (entry.isfile() or entry.isdir()))
            require_grade(re.fullmatch(r"[a-zA-Z0-9_][a-zA-Z0-9._/-]*", name) and ".." not in name.split("/"))
            names.add(name)
        raw = grade_member(archive, "index.json", 1 << 20)
        require_grade(grade_hash(raw) == ASTROPY_INDEX)
        index = grade_json(raw)
        selected, = index["manifests"]
        manifest = grade_blob(archive, selected, 1 << 20)
        require_grade(selected["digest"] == ASTROPY_MANIFEST)
        require_grade(manifest["config"]["digest"] == "sha256:" + ASTROPY_CONFIG)
        config = grade_blob(archive, manifest["config"], 4 << 20)
        require_grade(config["os"] == "linux" and config["architecture"] == "amd64")
        settings = config["config"]
        require_grade(settings["User"] == "grader" and settings["WorkingDir"] == "/work" and
                      settings.get("Entrypoint") is None and settings.get("Cmd") == ["python3"] and
                      not settings.get("Volumes") and not settings.get("Healthcheck"))
        layers = manifest["layers"]
        require_grade(len(layers) == 15 and layers[11] == layers[14] and config["rootfs"]["type"] == "layers")
        require_grade(len({layer["digest"] for layer in layers}) == 14)
        diff_ids = config["rootfs"]["diff_ids"]
        docker, = grade_json(grade_member(archive, "manifest.json", 1 << 20))
        require_grade(docker["Config"] == "blobs/sha256/" + ASTROPY_CONFIG and not docker["RepoTags"] and
                      docker["Layers"] == ["blobs/sha256/" + layer["digest"][7:] for layer in layers])
        remaining = 16 << 30
        for layer, expected in zip(layers, diff_ids, strict=True):
            digest = layer["digest"]
            require_grade(re.fullmatch(r"sha256:[0-9a-f]{64}", digest))
            entry = archive.getmember("blobs/sha256/" + digest[7:])
            require_grade(entry.isfile() and entry.size == layer["size"])
            with archive.extractfile(entry) as source:
                pin = grade_copy(source, None, entry.size)
                require_grade(pin["sha256"] == digest[7:])
                require_grade(layer["mediaType"] == "application/vnd.oci.image.layer.v1.tar+gzip")
                source.seek(0)
                with gzip.GzipFile(fileobj=source) as decoded:
                    pin = grade_copy(decoded, None, remaining)
                require_grade(expected == "sha256:" + pin["sha256"])
                remaining -= pin["bytes"]
                require_grade(remaining >= 0)
        return settings, diff_ids


def grade_member_name(name, directory):
    fixed = {"plan.json", "task.json", "change", "public_grading.py", "images/astropy-19390"}
    if directory and name in (".", "images", "sources", GRADE_SOURCE):
        return
    if not directory and name in fixed:
        return
    require_grade(name.startswith(GRADE_SOURCE + "/"))
    suffix = name[len(GRADE_SOURCE) + 1:]
    if directory:
        require_grade(re.fullmatch(r"refs(/heads|/tags)?|objects(/info|/pack|/[a-f0-9]{2})?", suffix))
    else:
        require_grade(re.fullmatch(r"HEAD|config|shallow|index|objects/[a-f0-9]{2}/[a-f0-9]{38}|"
                                   r"objects/pack/pack-[a-f0-9]{40}\.(pack|idx|rev)", suffix))


def grade_unpack(prep, directory):
    directory.mkdir()
    members = {}
    names = set()
    with gzip.open(prep, "rb") as bundle:
        while True:
            block = bundle.read(512)
            require_grade(len(block) == 512 and bundle.tell() <= GRADE_PREP_LIMIT)
            if block == bytes(512):
                require_grade(bundle.read(512) == bytes(512))
                while padding := bundle.read(65536):
                    require_grade(not any(padding) and bundle.tell() <= GRADE_PREP_LIMIT)
                require_grade(bundle.tell() <= GRADE_PREP_LIMIT and bundle.tell() % 512 == 0)
                break
            require_grade(block[156:157] in (b"0", b"\x00", b"5"))
            entry = tarfile.TarInfo.frombuf(block, "ascii", "strict")
            require_grade(entry.type == block[156:157] and 0 <= entry.size <= GRADE_PREP_LIMIT - bundle.tell())
            name = entry.name.removeprefix("./")
            grade_member_name(name, entry.isdir())
            require_grade(name not in names and len(names) < GRADE_MEMBER_LIMIT)
            names.add(name)
            path = directory / name
            if entry.isdir():
                require_grade(entry.size == 0)
                path.mkdir(parents=True, exist_ok=True)
                continue
            path.parent.mkdir(parents=True, exist_ok=True)
            digest = hashlib.sha256()
            with path.open("xb") as target:
                left = entry.size
                while left:
                    data = bundle.read(min(left, 1 << 20))
                    require_grade(data)
                    target.write(data)
                    digest.update(data)
                    left -= len(data)
            require_grade(bundle.read(-entry.size % 512) == bytes(-entry.size % 512))
            members[name] = {"bytes": entry.size, "sha256": digest.hexdigest()}
            path.chmod(0o444)
    return members


def extract_grade_plan(prep, directory, pin):
    members = grade_unpack(prep, directory)
    require_grade(members.pop("plan.json") == pin)
    plan = grade_json((directory / "plan.json").read_bytes())
    require_grade(set(plan) == {"members", "stages"} and plan["members"] == members)
    require_grade(all(type(item["bytes"]) is int for item in plan["members"].values()))
    require_grade(members["public_grading.py"]["sha256"] == ASTROPY_CONTROLLER)
    task = grade_json((directory / "task.json").read_bytes())
    require_grade(task["id"] == "astropy-19390" and task["split"] == "dev" and re.fullmatch("[0-9a-f]{40}", task["base"]))
    require_grade((directory / "images/astropy-19390").read_text().strip() == "qa-public@" + ASTROPY_MANIFEST)
    repo = directory / GRADE_SOURCE
    require_grade((repo / "config").read_text().split() ==
                  "[core] repositoryformatversion = 0 filemode = true bare = true".split())
    require_grade((repo / "shallow").read_text().strip() == task["base"])
    require_grade(re.fullmatch(r"ref: refs/heads/(master|main)\n", (repo / "HEAD").read_text()))
    require_grade((repo / "refs").is_dir() and (repo / "objects").is_dir() and "change" in members)
    for path in directory.rglob("*"):
        if path.is_dir():
            path.chmod(0o555)
    directory.chmod(0o555)
    for stage, spec in zip(GRADER_STAGES, plan["stages"], strict=True):
        require_grade(set(spec) == {"stage", "expectedGitTree", "script"} and spec["stage"] == stage)
        require_grade(re.fullmatch("[0-9a-f]{40}", spec["expectedGitTree"]))
        grade_pin(spec["script"], 65536)
    return plan["stages"]


GRADE_PREPARE = r'''
import json, os, runpy, subprocess, sys
from pathlib import Path
root, stage, expected, image = sys.argv[1:]
root = Path(root)
task = json.loads((root / "task.json").read_bytes())
controller = runpy.run_path(str(root / "public_grading.py"))
if controller["image"](task) != "qa-public@" + image:
    raise ValueError()
hidden = stage == "hidden"
tree = Path.cwd() / stage
controller["prepare"](tree, task, (root / "change").read_bytes(), hidden)
git = controller["git"]
if git(tree, "rev-parse", "HEAD^{tree}").decode().strip() != expected:
    raise ValueError()
if git(tree, "status", "--porcelain", "--ignored", "--untracked-files=all"):
    raise ValueError()
steps = controller["commands"](task, hidden)
lines = ["set -euo pipefail", "tar xf -", "status=0"]
for name, step in steps.items():
    lines.append(f"echo ::start:{name}:$EPOCHREALTIME")
    if hidden or name == "build":
        lines += [step, f"echo ::end:{name}:$EPOCHREALTIME:0"]
    else:
        lines += ["code=0", f"( {step} ) || code=$?", "if ((code)); then status=$code; fi",
                  f"echo ::end:{name}:$EPOCHREALTIME:$code"]
lines.append('exit "$status"')
print("\n".join(lines), end="")
'''


def grade_ptrace(request, pid=0, data=0):
    if ctypes.CDLL(None, use_errno=True).ptrace(request, pid, 0, data) != 0:
        raise OSError(ctypes.get_errno(), "Offline observation failed.")


def grade_namespace(proc, name):
    return os.readlink(proc / "ns" / name)


def grade_argv(args):
    return b"".join(arg.encode() + b"\x00" for arg in args)


class GradeInput:
    def __init__(self, source, writer):
        self.source = source
        self.pin = grade_copy(source, None, 2 << 30)
        require_grade(self.pin["bytes"] > 0)
        source.seek(0)
        self.writer = writer
        os.set_blocking(writer.fileno(), False)
        self.pending = b""
        self.digest = hashlib.sha256()
        self.size = 0

    def send(self):
        if not self.pending:
            self.pending = self.source.read(65536)
            if not self.pending:
                require_grade(self.pin == {"bytes": self.size, "sha256": self.digest.hexdigest()})
                self.writer.close()
                return
        count = self.writer.write(self.pending)
        if count:
            self.size += count
            self.digest.update(self.pending[:count])
            self.pending = self.pending[count:]


class GradeWitness:
    def __init__(self, group, first, upper, env, script, stage, journal):
        self.group = group
        self.first = first
        self.upper = upper
        self.env = env
        self.argv = ["bash", "-c", script]
        self.stage = stage
        self.journal = journal
        self.seen = {}
        self.exits = {}

    def observe(self, pid):
        proc = Path("/proc", str(pid))
        status = dict(line.split(":", 1) for line in (proc / "status").read_text().splitlines())
        pids = status["NSpid"].split()
        if len(pids) == 1:
            return
        inner = int(pids[-1])
        role = "init" if inner == 1 else "grader"
        if pid in self.seen or role == "grader" and len(self.seen) == 2:
            return
        require_grade(len(pids) == 2 and len(self.seen) == (0 if role == "init" else 1))
        require_grade(status["NoNewPrivs"].strip() == "1" and int(status["CapEff"], 16) == int(status["CapBnd"], 16) == 0)
        for field in ("Uid", "Gid"):
            require_grade(status[field].split() == [str(self.first + 999)] * 4)
            require_grade((proc / (field.lower() + "_map")).read_text().split() ==
                          ["0", "65534", "1", "1", str(self.first), "65536"])
        namespaces = {name: grade_namespace(proc, name) for name in ("mnt", "net", "pid", "user")}
        require_grade(all(value != grade_namespace(Path("/proc/self"), name) for name, value in namespaces.items()))
        require_grade([line.split(":")[0].strip() for line in (proc / "net/dev").read_text().splitlines()[2:]] == ["lo"])
        group = str(self.group.relative_to("/sys/fs/cgroup"))
        require_grade((proc / "cgroup").read_text().strip() == "0::/" + group)
        require_grade(all((self.group / key).read_text().strip() == value for key, value in GRADER_LIMITS.items()))
        mounts = (proc / "mountinfo").read_text().splitlines()
        root_mount, = [line for line in mounts if line.split()[4] == "/"]
        require_grade("upperdir=" + self.upper in root_mount.split()[-1].split(","))
        require_grade(any(line.split()[4] == "/dev/shm" and "size=1048576k" in line for line in mounts))
        require_grade(not any(line.split()[4] in ("/run", "/var/run", "/tmp", "/work", "/opt/env") for line in mounts))
        require_grade(os.path.samefile(proc / "cwd", proc / "root/work"))
        actual = (proc / "cmdline").read_bytes()
        binary = proc / "exe"
        if role == "init":
            require_grade(os.path.samefile(binary, GRADER_INIT))
            require_grade(actual == grade_argv(["/run/podman-init", "--", *self.argv]))
        else:
            require_grade(int(status["PPid"]) in self.seen and namespaces == self.namespaces)
            require_grade(actual == grade_argv(self.argv) and os.path.samefile(binary, proc / "root/usr/bin/bash"))
        environ = (proc / "environ").read_bytes().split(b"\x00")
        require_grade(all(item.encode() in environ for item in self.env + GRADER_ENV))
        digest = grade_hash(binary.read_bytes())
        require_grade(digest == (grade_hash(GRADER_INIT.read_bytes()) if role == "init" else ASTROPY_BASH))
        self.namespaces = namespaces
        self.seen[pid] = role
        ticks = (proc / "stat").read_text().rsplit(")", 1)[1].split()[19]
        self.record(role, pid, inner, ticks, group, namespaces, digest, actual)

    def record(self, role, pid, inner, ticks, group, namespaces, digest, actual):
        self.journal.emit({"event": "exec", "stage": self.stage, "role": role, "pid": pid, "innerPid": inner,
                           "startTicks": ticks,
                           "parent": "/" + group.rsplit("/", 1)[0], "cgroup": "/" + group,
                           "network": grade_namespace(Path("/proc/self"), "net"), "namespaces": namespaces,
                           "imageSha256": ASTROPY_ARCHIVE, "executableSha256": digest, "argvSha256": grade_hash(actual)})

    def trace(self, child, target, maximum, check, delivery=None):
        options = 0x100000 | 2 | 4 | 8 | 16
        _, status = os.waitpid(child.pid, 0)
        require_grade(os.WIFSTOPPED(status) and os.WSTOPSIG(status) == signal.SIGTRAP)
        grade_ptrace(0x4200, child.pid, options)
        grade_ptrace(7, child.pid)
        stream = child.stdout.fileno()
        os.set_blocking(stream, False)
        eof = False
        while child.returncode is None or not eof:
            check()
            if delivery and not delivery.writer.closed:
                delivery.send()
            if not eof:
                try:
                    chunk = os.read(stream, 65536)
                    require_grade(target.tell() + len(chunk) <= maximum)
                    target.write(chunk)
                    eof = not chunk
                except BlockingIOError:
                    pass
            if child.returncode is not None:
                continue
            pid, status = os.waitpid(-1, os.WNOHANG | 0x40000000)
            if not pid:
                writable = [delivery.writer] if delivery and not delivery.writer.closed else []
                select.select([] if eof else [stream], writable, [], .002)
                continue
            if os.WIFSTOPPED(status):
                event = status >> 16
                if event == 4:
                    self.observe(pid)
                    if self.seen.get(pid) == "grader":
                        grade_ptrace(0x4200, pid, 0x100000)
                sig = os.WSTOPSIG(status)
                grade_ptrace(7, pid, 0 if event or sig == signal.SIGSTOP else sig)
            elif pid == child.pid:
                child.returncode = os.waitstatus_to_exitcode(status)
            elif pid in self.seen:
                self.exits[self.seen[pid]] = os.waitstatus_to_exitcode(status)
        code = child.returncode
        require_grade(0 <= code <= 255 and self.exits == {"init": code, "grader": code})
        return code


def grade_empty(group):
    return "populated 0" in (group / "cgroup.events").read_text().splitlines()


def drain_grade(group):
    (group / "cgroup.kill").write_text("1")
    limit = time.monotonic() + 2
    while not grade_empty(group):
        require_grade(time.monotonic() < limit)
        time.sleep(.005)


def grade_scope():
    name = Path("/proc/self/cgroup").read_text().strip().removeprefix("0::")
    scope = Path("/sys/fs/cgroup" + name)
    for key, value in {**GRADER_LIMITS, "cpu.max": "800000 100000", "memory.max": str(16 << 30)}.items():
        path = scope / key
        require_grade(path.stat().st_uid == 0 and not path.stat().st_mode & 0o022 and path.read_text().strip() == value)
    observer = scope / "observer"
    observer.mkdir()
    (observer / "cgroup.procs").write_text(str(os.getpid()))
    parent = scope / "grader"
    parent.mkdir()
    parent.chmod(0o755)
    for group in (scope, parent):
        (group / "cgroup.subtree_control").write_text("+cpu +memory +pids")
        for path in (group, group / "cgroup.procs", group / "cgroup.threads"):
            require_grade(path.stat().st_uid == 0 and not path.stat().st_mode & 0o022)
    require_grade((parent / "cgroup.kill").exists() and grade_empty(parent))
    return parent


def grade_preflight():
    require_grade(os.uname().machine == "x86_64" and os.geteuid() == 0)
    for process in Path("/proc").glob("[0-9]*"):
        try:
            require_grade(process.stat().st_uid not in (65533, 65534))
        except FileNotFoundError:
            continue
    require_grade("userns," in Path("/etc/apparmor.d/podman").read_text())
    require_grade(any("podman " in line for line in Path("/sys/kernel/security/apparmor/profiles").read_text().splitlines()))
    for tool in ("podman", "conmon", "crun", "newuidmap", "newgidmap", "tar", "git", "zstd", "python3", "openssl",
                 "cat", "/usr/sbin/usermod",
                 str(GRADER_INIT)):
        path = Path("/usr/bin", tool)
        require_grade(path.is_file() and path.stat().st_mode & 0o001)
        if tool in ("newuidmap", "newgidmap"):
            require_grade(path.stat().st_mode & 0o4000)
        for component in (*path.parents, path.resolve(), *path.resolve().parents):
            info = component.stat()
            require_grade(info.st_uid == 0 and not info.st_mode & 0o022)


def grade_lock():
    os.unshare(os.CLONE_NEWNET | os.CLONE_NEWNS | os.CLONE_NEWIPC)
    mount = ctypes.CDLL(None).mount
    require_grade(mount(None, b"/", None, 1 << 18 | 1 << 14, None) == 0)
    for directory in (b"/run", b"/tmp", b"/var/tmp"):
        require_grade(mount(b"tmpfs", directory, b"tmpfs", 6, b"mode=1777,size=2g") == 0)
    require_grade([line.split(":")[0].strip() for line in Path("/proc/net/dev").read_text().splitlines()[2:]] == ["lo"])


def grade_sockets():
    class Comparison(ctypes.Structure):
        _fields_ = [("arg", ctypes.c_uint), ("op", ctypes.c_uint), ("value", ctypes.c_uint64), ("other", ctypes.c_uint64)]

    lib = ctypes.CDLL("libseccomp.so.2")
    lib.seccomp_init.restype = ctypes.c_void_p
    ctx = ctypes.c_void_p(lib.seccomp_init(0x7fff0000))
    require_grade(ctx and lib.seccomp_attr_set(ctx, 3, 0) == 0)
    deny = 0x50000 | 97
    for family in range(17):
        if family not in (1, 16):
            require_grade(lib.seccomp_rule_add(ctx, deny, 41, 1, Comparison(0, 4, family, 0)) == 0)
    require_grade(lib.seccomp_rule_add(ctx, deny, 41, 1, Comparison(0, 5, 17, 0)) == 0)
    require_grade(lib.seccomp_rule_add(ctx, deny, 425, 0) == 0 and lib.seccomp_load(ctx) == 0)


class GradeStage:
    def __init__(self, parent, root, spec, first, journal, check):
        self.spec = spec
        self.name = spec["stage"]
        self.group = parent / self.name
        self.group.mkdir()
        self.group.chmod(0o755)
        for key, value in GRADER_LIMITS.items():
            (self.group / key).write_text(value)
            require_grade((self.group / key).read_text().strip() == value)
        self.root = root
        self.runtime = root / (self.name + "-runtime")
        self.runtime.mkdir(mode=0o700)
        os.chown(self.runtime, 65534, 65534)
        self.first = first
        self.journal = journal
        self.check = check
        self.env = {"PATH": "/usr/bin:/usr/sbin", "LANG": "C.UTF-8", "HOME": str(self.runtime), "USER": "nobody",
                    "XDG_RUNTIME_DIR": str(self.runtime), "XDG_DATA_HOME": str(self.runtime / "data"),
                    "XDG_CONFIG_HOME": str(self.runtime / "config"), "STORAGE_DRIVER": "overlay",
                    "CONTAINERS_CONF": str(root / "containers.conf")}

    def enter(self, uid, prime=False, trace=False):
        (self.group / "cgroup.procs").write_text(str(os.getpid()))
        grade_sockets()
        os.setgroups([])
        os.setgid(uid)
        os.setuid(uid)
        if not prime:
            require_grade(ctypes.CDLL(None).prctl(38, 1, 0, 0, 0) == 0)
        if trace:
            grade_ptrace(0)

    def command(self, args, uid, env, cwd, target=subprocess.PIPE, prime=False):
        self.check()
        child = subprocess.Popen(args, cwd=cwd, env=env, stdin=subprocess.DEVNULL, stdout=target,
                                 stderr=subprocess.DEVNULL, preexec_fn=lambda: self.enter(uid, prime))
        while True:
            try:
                output, _ = child.communicate(timeout=.5)
                break
            except subprocess.TimeoutExpired:
                self.check()
        require_grade(child.returncode == 0)
        return output

    def prepare(self):
        work = self.root / (self.name + "-build")
        work.mkdir(mode=0o700)
        os.chown(work, 65533, 65533)
        templates = work / "templates"
        templates.mkdir()
        templates.chmod(0o555)
        env = {"PATH": "/usr/bin", "LANG": "C.UTF-8", "HOME": str(work), "GIT_ALLOW_PROTOCOL": "file",
               "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_TEMPLATE_DIR": str(templates),
               "GIT_CONFIG_COUNT": "2", "GIT_CONFIG_KEY_0": "core.hooksPath", "GIT_CONFIG_VALUE_0": "/dev/null",
               "GIT_CONFIG_KEY_1": "safe.directory", "GIT_CONFIG_VALUE_1": "*"}
        script = self.command(["/usr/bin/python3", "-I", "-c", GRADE_PREPARE, self.root / "inputs", self.name,
                               self.spec["expectedGitTree"], ASTROPY_MANIFEST], 65533, env, work)
        require_grade(self.spec["script"] == {"sha256": grade_hash(script), "bytes": len(script)})
        with (self.root / (self.name + ".tar")).open("xb") as target:
            self.command(["/usr/bin/tar", "cf", "-", "."], 65533, env, work / self.name, target)
        require_grade(grade_empty(self.group))
        return script.decode()

    def podman(self, *args, prime=False):
        return self.command(["/usr/bin/podman", "--log-level=error", *args], 65534, self.env,
                            self.runtime, prime=prime).decode().strip()

    def create(self, script, diff_ids):
        maps = self.podman("unshare", "/usr/bin/cat", "/proc/self/uid_map", "/proc/self/gid_map", prime=True)
        require_grade(maps.split() == ["0", "65534", "1", "1", str(self.first), "65536"] * 2)
        self.podman("load", "--quiet", "-i", self.root / "image.tar")
        image, = grade_json(self.podman("image", "inspect", ASTROPY_CONFIG).encode())
        require_grade(image["Id"] == ASTROPY_CONFIG and image["Digest"] == ASTROPY_MANIFEST and
                      image["RootFS"]["Layers"] == diff_ids)
        container = self.podman("create", "--cgroups=disabled", "--init", "--init-path=" + str(GRADER_INIT),
                                "--network=none", "--pull=never", "--cap-drop=ALL", "--security-opt=no-new-privileges",
                                "--shm-size=1g", "-e", GRADER_ENV[0], "-e", GRADER_ENV[1], "--interactive",
                                ASTROPY_CONFIG, "bash", "-c", script)
        require_grade(re.fullmatch("[0-9a-f]{64}", container))
        info, = grade_json(self.podman("inspect", container).encode())
        upper = info["GraphDriver"]["Data"]["UpperDir"]
        require_grade(info["Image"] == ASTROPY_CONFIG and Path(upper).resolve().is_relative_to(self.runtime))
        return container, upper

    def run(self, settings, diff_ids, maximum):
        prep_start = time.monotonic_ns()
        script = self.prepare()
        prep_end = time.monotonic_ns()
        container, upper = self.create(script, diff_ids)
        witness = GradeWitness(self.group, self.first, upper, settings["Env"], script, self.name, self.journal)
        with (self.root / (self.name + ".tar")).open("rb") as source, (self.root / self.name).open("x+b") as target:
            reader, writer = os.pipe()
            with os.fdopen(reader, "rb", buffering=0) as pipe, os.fdopen(writer, "wb", buffering=0) as sink:
                delivery = GradeInput(source, sink)
                self.check()
                execution_start = time.monotonic_ns()
                child = subprocess.Popen(["/usr/bin/podman", "--log-level=error", "start", "--attach", "-i", container],
                                         cwd=self.runtime, env=self.env, stdin=pipe, stdout=subprocess.PIPE,
                                         stderr=subprocess.STDOUT, preexec_fn=lambda: self.enter(65534, trace=True))
                with child.stdout:
                    code = witness.trace(child, target, maximum, self.check, delivery)
                require_grade(sink.closed and pipe.read(1) == b"")
                execution_end = time.monotonic_ns()
            target.seek(0)
            log = grade_copy(target, None, maximum)
        self.intervals = ((prep_start, prep_end), (execution_start, execution_end))
        return self.finish(log, code, delivery.pin)

    def finish(self, log, code, stdin):
        self.journal.emit({"event": "graderExited", "stage": self.name, "log": log, "exitCode": code,
                           "stdin": stdin, "tree": self.spec["expectedGitTree"], "scriptSha256": self.spec["script"]["sha256"]})
        drain_grade(self.group)
        self.journal.emit({"event": "stageEmpty", "stage": self.name, "populated": 0})
        shutil.rmtree(self.runtime)
        return log, code


def grade_network(parent, trial):
    info = parent.stat()
    scope = {"bootId": Path("/proc/sys/kernel/random/boot_id").read_text().strip(),
             "parentDev": str(info.st_dev), "parentIno": str(info.st_ino),
             "netnsIno": str(Path("/proc/self/ns/net").stat().st_ino)}
    return {"trialId": trial, "mode": "lifecycle", "networkSha256": GRADER_POLICY, "scope": scope, "relayId": None}


def grade_barrier(journal, event, network, deadline, check, **fields):
    journal.emit({"event": event, **network, **fields})
    journal.wait(deadline, check)


def grade_offline(root, descriptor, trial, journal, check, deadline):
    grade_preflight()
    first = reserve_ids()
    require_grade(100000 <= first < 2**32 - 65536)
    parent = grade_scope()
    grade_lock()
    network = grade_network(parent, trial)
    grade_barrier(journal, "networkLocked", network, deadline, check)
    specs, settings, diff_ids = grade_inputs(root, descriptor)
    return grade_runs(root, parent, trial, network, first, specs, settings, diff_ids, journal, check, deadline)


def grade_inputs(root, descriptor):
    config = root / "containers.conf"
    config.write_text('[engine]\nruntime="crun"\ncgroup_manager="cgroupfs"\nevents_logger="file"\n')
    config.chmod(0o444)
    specs = extract_grade_plan(root / "prep", root / "inputs", descriptor["plan"])
    image = root / "image.tar"
    with image.open("xb") as target, subprocess.Popen(["/usr/bin/zstd", "-qdc", root / "archive"],
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as decoder:
        with decoder.stdout:
            require_grade(grade_copy(decoder.stdout, target, ASTROPY_TAR["bytes"]) == ASTROPY_TAR)
        require_grade(decoder.wait() == 0)
    image.chmod(0o444)
    settings, diff_ids = verify_grade_image(image)
    root.chmod(0o711)
    return specs, settings, diff_ids


def grade_runs(root, parent, trial, network, first, specs, settings, diff_ids, journal, check, deadline):
    remaining = GRADER_LOG_LIMIT
    results = []
    try:
        for spec in specs:
            check()
            stage = GradeStage(parent, root, spec, first, journal, check)
            log, code = stage.run(settings, diff_ids, remaining)
            remaining -= log["bytes"]
            results.append((stage.name, log, code, stage.intervals))
        journal.emit({"event": "fence", **network})
    finally:
        drain_grade(parent)
    check()
    journal.emit({"event": "stop", **network})
    require_grade(grade_empty(parent) and grade_network(parent, trial) == network)
    grade_barrier(journal, "empty", network, deadline, check, populated=0)
    require_grade(grade_empty(parent) and grade_network(parent, trial) == network)
    grade_barrier(journal, "networkDrained", network, deadline, check)
    require_grade(grade_empty(parent) and grade_network(parent, trial) == network)
    return results


def grade_timing(journal, results, start, budget):
    stages = []
    previous = start
    total = 0
    for name, (stage, _, _, intervals) in zip(GRADER_STAGES, results, strict=True):
        require_grade(stage == name)
        entry = {"stage": name}
        for field, (begin, end) in zip(("prep", "execution"), intervals, strict=True):
            require_grade(type(begin) is type(end) is int and previous <= begin < end <= start + budget)
            entry[field] = {"startNs": begin - start, "durationNs": end - begin}
            total += end - begin
            previous = end
        stages.append(entry)
    return {"binding": journal.binding, "closureSha256": journal.digest, "stages": stages, "chargeableNs": total}


class GradeWorkTimeout(TimeoutError):
    pass


def run_offline_grader(job, journal, deadline, check, start):
    transfer = GraderTransfer(job, deadline)

    def workload_check():
        check()
        if time.monotonic() >= deadline - 30:
            raise GradeWorkTimeout()

    with tempfile.TemporaryDirectory(prefix="offline-", dir="/var/lib") as directory:
        root = Path(directory)
        workload_check()
        transfer.download(root, workload_check)
        workload_check()
        journal.emit({"event": "setup", "outcome": "succeeded"})
        with open("/proc/self/ns/net", "rb") as net, open("/proc/self/ns/mnt", "rb") as mounts:
            trial = job["bench"]["manifest"]["trialId"]
            results = grade_offline(root, transfer.descriptor, trial, journal, workload_check, deadline)
            timing = grade_timing(journal, results, start, int(deadline * 1_000_000_000) - start)
            transfer.confirm(journal, check)
            os.setns(mounts.fileno())
            os.setns(net.fileno())
        return grade_export(transfer, results, journal, check), timing


def grade_export(transfer, results, journal, check):
    closure = journal.digest
    for stage, log, code, _ in results:
        check()
        receipt = transfer.store(stage, log, code, closure)
        journal.emit({"event": "graderStored", "receipt": receipt})
    return next((code for _, _, code, _ in results if code), 0)


def supervise_grader(job, deadline):
    start = time.monotonic_ns()
    journal = Journal(job["bench"]["binding"], "lifecycle")
    heartbeat_failed = False

    def check():
        if time.monotonic() >= deadline:
            raise TimeoutError()
        if Path("bench.stop").exists():
            raise InterruptedError()
        require_grade(not heartbeat_failed)

    def heartbeat(signum, frame):
        nonlocal heartbeat_failed
        try:
            Path("heartbeat").touch()
        except OSError:
            heartbeat_failed = True

    answer = result("failed", None, "Offline grader refused.")
    cause = "abort"
    previous = signal.signal(signal.SIGALRM, heartbeat)
    try:
        signal.setitimer(signal.ITIMER_REAL, 1, 1)
        code, timing = run_offline_grader(job, journal, deadline, check, start)
        check()
        answer = result("succeeded" if code == 0 else "failed", code, "")
        cause = "exit"
    except InterruptedError:
        cause = "cancel"
    except TimeoutError as error:
        if isinstance(error, GradeWorkTimeout) or time.monotonic() >= deadline:
            cause = "timeout"
            answer = result("timed_out", None, "")
    except Exception:
        pass
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0)
        signal.signal(signal.SIGALRM, previous)
    try:
        journal.seal(cause, "complete" if cause == "exit" else "unknown", deadline, check)
    except Exception:
        if cause == "exit":
            answer = result("failed", None, "Offline grader evidence incomplete.")
    answer["bench"] = journal.checkpoint()
    if cause == "exit" and answer["bench"]["sealed"]:
        answer["bench"]["graderTiming"] = timing
    return answer
