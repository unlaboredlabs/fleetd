import base64
from contextlib import chdir
import gzip
from http.server import BaseHTTPRequestHandler, HTTPServer
import io
import json
import os
import signal
from pathlib import Path
import ssl
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parent / "../../src/node/jobs"))
import grader
from bench_journal import Journal
from run import result


def pin(data):
    return {"bytes": len(data), "sha256": grader.grade_hash(data)}


def encoded(data):
    return base64.b64encode(data).decode()


def confirm_gate(transfer, journal, changes=None, check=lambda: None):
    readback = journal.directory / "grader.readback"
    confirmation = journal.directory / "grader.confirm"

    def cloud():
        check()
        if readback.exists() and not confirmation.exists():
            value = json.loads(readback.read_bytes())
            assert value["phase"] == "readback"
            assert "token" not in value
            confirmation.write_text(json.dumps({**value, "phase": "confirmed", **(changes or {})}))

    transfer.confirm(journal, cloud)


def openssl(*args):
    return subprocess.check_output(["openssl", *args], stderr=subprocess.DEVNULL)


class StandIn(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def slot(self):
        assert self.headers["Authorization"] == "Bearer synthetic"
        assert self.path.startswith("/v1/grades/one/")
        slot = self.path.split("/")[-1]
        self.server.requests.append(slot)
        return slot

    def send(self, size):
        self.send_response(200)
        self.send_header("Content-Length", str(size))
        self.end_headers()

    def do_GET(self):
        path = self.server.root / self.slot()
        self.send(path.stat().st_size)
        with path.open("rb") as source:
            while data := source.read(1 << 20):
                self.wfile.write(data)

    def do_PUT(self):
        stage = self.slot()
        data = self.rfile.read(int(self.headers["Content-Length"]))
        assert self.headers["X-Content-SHA256"] == grader.grade_hash(data)
        (self.server.root / (stage + ".received")).write_bytes(data)
        stored = {"binding": self.server.binding, "descriptorSha256": self.server.digest, "grantId": "one",
                  "stage": stage, "log": pin(data), "exitCode": int(self.headers["X-Exit-Code"]),
                  "closureSha256": self.headers["X-Closure-SHA256"], **self.server.changes}
        body = json.dumps(stored).encode()
        path = self.server.root / "receipt"
        path.write_bytes(body)
        signature = openssl("pkeyutl", "-sign", "-inkey", self.server.root / "sign", "-rawin", "-in", path)
        result = json.dumps({"body": encoded(body), "signature": encoded(signature if self.server.valid else bytes(64))}).encode()
        self.send(len(result))
        self.wfile.write(result)


def endpoint(root, descriptor):
    cert = root / "cert"
    openssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=devbox", "-addext",
            "subjectAltName=IP:127.0.0.1", "-keyout", root / "key", "-out", cert, "-days", "1")
    openssl("genpkey", "-algorithm", "ED25519", "-out", root / "sign")
    key = openssl("pkey", "-in", root / "sign", "-pubout", "-outform", "DER")[-32:]
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(cert, root / "key")
    server = HTTPServer(("127.0.0.1", 0), StandIn)
    server.socket = context.wrap_socket(server.socket, server_side=True)
    server.requests = []
    server.root = root
    server.changes = {}
    server.valid = True
    command = json.dumps(descriptor)
    server.digest = grader.grade_hash(command.encode())
    manifest = {"mode": "lifecycle", "projects": [], "inputs": [], "size": "8/16", "runtime": "podman",
                "commandSha256": server.digest, "setupSha256": grader.grade_hash(b""), "timeoutSec": 600,
                "trialId": "trial", "integrity": {"imageSha256": descriptor["archive"]["sha256"],
                "entrypointSha256": descriptor["plan"]["sha256"], "networkSha256": grader.GRADER_POLICY, "relayId": None}}
    server.binding = {"workspaceId": "workspace", "botId": '["devbox","qa"]', "attemptRef": "attempt", "jobId": "one",
                      "allocationId": "guest", "manifestSha256": grader.grade_hash(json.dumps(manifest, separators=(',', ':')).encode())}
    deadline = int(time.time() * 1000) + 600000
    approval = {"binding": dict(server.binding), "descriptorSha256": server.digest, "expiresMs": deadline,
                "origin": f"https://127.0.0.1:{server.server_port}", "receiptKey": encoded(key), "grantId": "one"}
    job = {"command": command, "setup": "", "setupSha256": manifest["setupSha256"], "runtime": "podman", "size": "8/16",
           "timeoutSec": 600, "deadlineMs": deadline, "bench": {"binding": server.binding, "manifest": manifest},
           "grader": {"approval": approval, "grant": {"expiresMs": deadline, "id": "one", "token": "synthetic"}}}
    return server, job


class Transfer(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        folder = tempfile.TemporaryDirectory()
        cls.addClassCleanup(folder.cleanup)
        cls.root = Path(folder.name)
        (cls.root / "archive").write_bytes(b"archive")
        (cls.root / "prep").write_bytes(b"prep")
        cls.server, cls.job = endpoint(cls.root, {"profile": "astropy-v1", "archive": pin(b"archive"),
                                                  "prep": pin(b"prep"), "plan": pin(b"plan")})
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()
        cls.addClassCleanup(cls.server.server_close)
        cls.addClassCleanup(cls.server.shutdown)

    def setUp(self):
        self.server.requests.clear()
        self.server.valid = True
        self.server.changes = {}
        self.enterContext(patch.dict(os.environ, SSL_CERT_FILE=str(self.root / "cert")))
        self.enterContext(patch.multiple(grader, ASTROPY_ARCHIVE=grader.grade_hash(b"archive"), ASTROPY_BYTES=7))
        self.work = Path(self.enterContext(tempfile.TemporaryDirectory()))

    def closure(self, root):
        journal = Journal(self.job["bench"]["binding"], "lifecycle", root)
        journal.seq = 14
        journal.digest = "c" * 64
        (root / "bench.ack").write_text(json.dumps({"seq": journal.seq, "digest": journal.digest}))
        return journal

    def test_receipt_requires_signature_and_exact_body(self):
        transfer = grader.GraderTransfer(self.job, time.monotonic() + 10)
        transfer.download(self.work)
        self.assertEqual(self.server.requests, ["archive", "prep"])
        confirm_gate(transfer, self.closure(self.work))
        data = bytes(range(256)) * 150
        (self.work / "hidden").write_bytes(data)
        receipt = transfer.store("hidden", pin(data), 0, "c" * 64)
        self.assertEqual((self.root / "hidden.received").read_bytes(), data)
        self.assertEqual(json.loads(base64.b64decode(receipt["body"]))["log"], pin(data))
        for field in ("stage", "grantId", "descriptorSha256", "binding", "closureSha256", "exitCode", "log"):
            self.server.changes = {field: {} if field == "log" else "other"}
            with self.subTest(field=field), self.assertRaises((ValueError, KeyError)):
                transfer.store("hidden", pin(data), 0, "c" * 64)
        self.server.changes = {}
        self.server.valid = False
        with self.assertRaises(subprocess.CalledProcessError):
            transfer.store("hidden", pin(data), 0, "c" * 64)

    def test_gate_requires_exact_confirmed_fields(self):
        for field, wrong in (("phase", "readback"), ("binding", {**self.server.binding, "allocationId": "other"}),
                             ("seq", 13), ("runnerVersion", 6), ("digest", "d" * 64), ("grantId", "two"),
                             ("descriptorSha256", "a" * 64), ("nonce", "f" * 32), ("populated", False), ("extra", 0)):
            root = self.work / field
            root.mkdir()
            transfer = grader.GraderTransfer(self.job, time.monotonic() + 10)
            transfer.root = root
            with self.subTest(field=field), self.assertRaises(ValueError):
                confirm_gate(transfer, self.closure(root), {field: wrong})
            for stage in grader.GRADER_STAGES:
                (root / stage).write_bytes(b"output")
                with self.assertRaises(ValueError):
                    transfer.store(stage, pin(b"output"), 0, "c" * 64)
        self.assertEqual(self.server.requests, [])

    def test_missing_stale_or_cancelled_gate(self):
        journal = self.closure(self.work)
        transfer = grader.GraderTransfer(self.job, time.monotonic() + 60)
        marker = self.work / "grader.confirm"
        marker.write_text("{}")
        with self.assertRaises(ValueError):
            transfer.confirm(journal, lambda: None)
        marker.unlink()
        with self.assertRaises(InterruptedError):
            transfer.confirm(journal, lambda: (_ for _ in ()).throw(InterruptedError()))
        now = time.monotonic()
        with patch.object(time, "monotonic", side_effect=[now, now, now + 21, now + 21]), self.assertRaises(TimeoutError):
            transfer.confirm(journal, lambda: None)
        self.assertTrue((self.work / "grader.readback").exists())
        self.assertEqual(self.server.requests, [])

    def test_recheck_before_each_put_including_after_first_receipt(self):
        for stage in grader.GRADER_STAGES:
            for failure in ("stop", "expired", "missing", "changed", "deadline"):
                with self.subTest(stage=stage, failure=failure):
                    root = self.work / (stage + failure)
                    root.mkdir()
                    transfer = grader.GraderTransfer(self.job, time.monotonic() + 10)
                    transfer.root = root
                    journal = self.closure(root)
                    confirm_gate(transfer, journal)
                    transfer.check = lambda: None
                    if stage == "full":
                        (root / "hidden").write_bytes(b"ok")
                        transfer.store("hidden", pin(b"ok"), 0, journal.digest)
                    (root / stage).write_bytes(b"ok")
                    self.server.requests.clear()
                    if failure == "stop":
                        transfer.check = lambda: (_ for _ in ()).throw(InterruptedError())
                    elif failure == "expired":
                        transfer.grant = {**transfer.grant, "expiresMs": 0}
                    elif failure == "deadline":
                        transfer.deadline = 0
                    elif failure == "missing":
                        (root / "grader.confirm").unlink()
                    else:
                        (root / "grader.confirm").write_text("{}")
                    with self.assertRaises((InterruptedError, FileNotFoundError, ValueError)):
                        transfer.store(stage, pin(b"ok"), 0, journal.digest)
                    self.assertEqual(self.server.requests, [])

    def test_loss_during_tls_connect_sends_no_http_bytes(self):
        for stage in grader.GRADER_STAGES:
            for failure in ("stop", "expired", "withdrawn", "deadline"):
                with self.subTest(stage=stage, failure=failure):
                    root = self.work / (stage + failure)
                    root.mkdir()
                    transfer = grader.GraderTransfer(self.job, time.monotonic() + 10)
                    transfer.root = root
                    journal = self.closure(root)
                    confirm_gate(transfer, journal)
                    (root / stage).write_bytes(b"output")
                    transport = Mock()

                    def check():
                        if (root / "bench.stop").exists():
                            raise InterruptedError()

                    def revoke(connection):
                        connection.sock = transport
                        if failure == "stop":
                            (root / "bench.stop").touch()
                        elif failure == "expired":
                            transfer.grant = {**transfer.grant, "expiresMs": 0}
                        elif failure == "deadline":
                            transfer.deadline = 0
                        else:
                            (root / "grader.confirm").unlink()

                    transfer.check = check
                    with patch.object(grader.http.client.HTTPSConnection, "connect", revoke), \
                         patch.object(grader.http.client.HTTPSConnection, "getresponse", side_effect=EOFError), \
                         self.assertRaises((InterruptedError, FileNotFoundError, ValueError)):
                        transfer.store(stage, pin(b"output"), 0, journal.digest)
                    transport.sendall.assert_not_called()

    def test_progressing_put_stops_between_chunks(self):
        for failure in ("deadline", "stop"):
            with self.subTest(failure=failure):
                root = self.work / failure
                root.mkdir()
                transfer = grader.GraderTransfer(self.job, time.monotonic() + 60)
                transfer.root = root
                journal = self.closure(root)
                confirm_gate(transfer, journal)
                data = bytes(65536)
                (root / "hidden").write_bytes(data)
                transport = Mock()
                sent = []

                def check():
                    if (root / "bench.stop").exists():
                        raise InterruptedError()

                def send(chunk):
                    sent.append(len(chunk))
                    if failure == "stop" and len(sent) == 3:
                        (root / "bench.stop").touch()

                transport.sendall.side_effect = send
                transfer.check = check
                transfer.deadline = 103 if failure == "deadline" else 160
                with patch.object(time, "monotonic", lambda: 100 + len(sent)), \
                     patch.object(grader.http.client.HTTPSConnection, "connect", lambda conn: setattr(conn, "sock", transport)), \
                     patch.object(grader.http.client.HTTPSConnection, "getresponse", side_effect=EOFError), \
                     self.assertRaises(InterruptedError if failure == "stop" else ValueError):
                    transfer.store("hidden", pin(data), 0, journal.digest)
                self.assertEqual(len(sent), 3)
                self.assertLess(sum(sent[1:]), len(data))
                if failure == "deadline":
                    self.assertEqual([call.args[0] for call in transport.settimeout.call_args_list], [3, 2, 1])

    def test_partial_or_mismatched_download_never_retries(self):
        for index, wrong in enumerate((b"partial transfer", b"changed")):
            with self.subTest(index=index), self.assertRaises(ValueError):
                with patch.object(self.server, "root", self.work):
                    (self.work / "archive").write_bytes(wrong)
                    destination = self.work / str(index)
                    destination.mkdir()
                    grader.GraderTransfer(self.job, time.monotonic() + 10).download(destination)
        self.assertEqual(self.server.requests, ["archive", "archive"])

    def test_rejects_unbound_expired_or_online_before_transfer(self):
        for path, wrong in [("grader.approval.binding.allocationId", "other"), ("grader.grant.expiresMs", 1),
                            ("grader.approval.grantId", "two"), ("grader.approval.origin", "http://devbox"),
                            ("grader.approval.descriptorSha256", "0" * 64), ("setup", "true"), ("command", "bash"),
                            ("bench.manifest.integrity.relayId", "online"), ("bench.manifest.integrity.networkSha256", "bad"),
                            ("bench.manifest.integrity.imageSha256", "bad"), ("bench.manifest.integrity.entrypointSha256", "bad")]:
            case = json.loads(json.dumps(self.job))
            target = case
            *keys, field = path.split(".")
            for key in keys:
                target = target[key]
            target[field] = wrong
            with self.subTest(path=path), self.assertRaises(ValueError):
                grader.GraderTransfer(case, time.monotonic() + 10)
        self.assertEqual(self.server.requests, [])

    def test_static_only_plan_is_not_launchable_even_with_consistent_pins(self):
        job = json.loads(json.dumps(self.job))
        descriptor = json.loads(job["command"])
        descriptor["plan"] = {"sha256": "c06149e284c10bebaa62d466502ad7ad87ae21578185facc3f8fbfbd22726458", "bytes": 2300}
        job["command"] = json.dumps(descriptor)
        digest = grader.grade_hash(job["command"].encode())
        job["grader"]["approval"]["descriptorSha256"] = digest
        job["bench"]["manifest"]["commandSha256"] = digest
        job["bench"]["manifest"]["integrity"]["entrypointSha256"] = descriptor["plan"]["sha256"]
        with self.assertRaises(ValueError):
            grader.GraderTransfer(job, time.monotonic() + 10)
        self.assertEqual(self.server.requests, [])


def bundle(path, entries):
    with tarfile.open(path, "w:gz", format=tarfile.GNU_FORMAT) as archive:
        for name, kind, data in entries:
            member = tarfile.TarInfo(name)
            member.type = kind
            member.size = len(data)
            archive.addfile(member, io.BytesIO(data))


class Prep(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.prep = self.root / "prep"
        self.files = {"public_grading.py": b"controller", "change": b"",
                      "images/astropy-19390": ("qa-public@" + grader.ASTROPY_MANIFEST).encode(),
                      "task.json": json.dumps({"id": "astropy-19390", "split": "dev", "base": "a" * 40}).encode(),
                      grader.GRADE_SOURCE + "/config": b"[core]\nrepositoryformatversion = 0\nfilemode = true\nbare = true\n",
                      grader.GRADE_SOURCE + "/shallow": b"a" * 40 + b"\n",
                      grader.GRADE_SOURCE + "/HEAD": b"ref: refs/heads/main\n"}
        self.plan = {"members": {name: pin(data) for name, data in self.files.items()},
                     "stages": [{"stage": name, "expectedGitTree": "a" * 40, "script": pin(b"diagnostic")}
                                for name in ("hidden", "full")]}

    def write_bundle(self):
        plan = json.dumps(self.plan).encode()
        entries = [("./", tarfile.DIRTYPE, b""), ("./plan.json", tarfile.REGTYPE, plan)]
        entries.extend((grader.GRADE_SOURCE + "/" + name, tarfile.DIRTYPE, b"") for name in ("refs", "objects"))
        entries.extend(("./" + name, tarfile.REGTYPE, data) for name, data in self.files.items())
        bundle(self.prep, entries)
        return pin(plan)

    def extract(self):
        plan = self.write_bundle()
        with patch.object(grader, "ASTROPY_CONTROLLER", grader.grade_hash(b"controller")):
            return grader.extract_grade_plan(self.prep, self.root / "files", plan)

    def test_exact_layout(self):
        self.assertEqual(self.extract(), self.plan["stages"])

    def test_delivery_matches_sealed_bytes_through_eof(self):
        data = bytes(range(256)) * 512
        for changed in (False, True):
            reader, writer = os.pipe()
            with self.subTest(changed=changed), os.fdopen(reader, "rb", buffering=0) as pipe, \
                 os.fdopen(writer, "wb", buffering=0) as sink:
                source = io.BytesIO(data)
                delivery = grader.GradeInput(source, sink)
                self.assertEqual(delivery.pin, pin(data))
                if changed:
                    source.write(b"X")
                    source.seek(0)
                received = bytearray()
                while len(received) < len(data):
                    delivery.send()
                    received.extend(pipe.read(65536))
                if changed:
                    with self.assertRaises(ValueError):
                        delivery.send()
                else:
                    delivery.send()
                    self.assertEqual(pipe.read(1), b"")
                    self.assertEqual(received, data)

    def test_unpinned_member(self):
        self.files["change"] = b"different"
        with self.assertRaises(ValueError):
            self.extract()

    def test_untrusted_git_config(self):
        key = grader.GRADE_SOURCE + "/config"
        self.files[key] += b"[include]\npath=/other\n"
        self.plan["members"][key] = pin(self.files[key])
        with self.assertRaises(ValueError):
            self.extract()

    def test_reversed_stages(self):
        self.plan["stages"].reverse()
        with self.assertRaises(ValueError):
            self.extract()

    def test_header_types_and_paths(self):
        bad = [(name, tarfile.REGTYPE) for name in ("/change", "../change", "././change", "foo", "sources//index",
               grader.GRADE_SOURCE + "/objects/info/alternates", grader.GRADE_SOURCE + "/hooks/post-checkout",
               grader.GRADE_SOURCE + "/../index", grader.GRADE_SOURCE + "/refs/heads/main")]
        bad += [("task.json", kind) for kind in (b"1", b"2", b"3", b"4", b"6", b"7", b"S", b"x", b"g", b"L", b"K")]
        for index, (name, kind) in enumerate(bad):
            with self.subTest(name=name, kind=kind), self.assertRaises(ValueError):
                bundle(self.prep, [(name, kind, b"")])
                grader.grade_unpack(self.prep, self.root / str(index))
        bundle(self.prep, [("./change", b"0", b""), ("change", b"\0", b"")])
        with self.assertRaises(ValueError):
            grader.grade_unpack(self.prep, self.root / "duplicate")

    def test_expanded_and_member_limits_include_padding_and_directories(self):
        self.assertEqual((grader.GRADE_PREP_LIMIT, grader.GRADE_MEMBER_LIMIT), (2147483648, 100000))
        bundle(self.prep, [("images", b"5", b""), ("change", b"0", b"abc")])
        with patch.object(grader, "GRADE_MEMBER_LIMIT", 1), self.assertRaises(ValueError):
            grader.grade_unpack(self.prep, self.root / "count")
        with patch.object(grader, "GRADE_PREP_LIMIT", 10239), self.assertRaises(ValueError):
            grader.grade_unpack(self.prep, self.root / "expanded")
        with patch.object(grader, "GRADE_PREP_LIMIT", 10240), patch.object(grader, "GRADE_MEMBER_LIMIT", 2):
            self.assertEqual(grader.grade_unpack(self.prep, self.root / "allowed"), {"change": pin(b"abc")})


class Image(unittest.TestCase):
    def setUp(self):
        self.path = Path(self.enterContext(tempfile.TemporaryDirectory())) / "image.tar"
        self.data = {}
        self.diffs = []
        self.layers = []
        for index in range(14):
            raw = bytes([index]) * 1024
            self.diffs.append("sha256:" + grader.grade_hash(raw))
            self.layers.append(self.blob(gzip.compress(raw), "layer.v1.tar+gzip"))
        self.diffs.append(self.diffs[11])
        self.layers.append(self.layers[11])
        self.settings = {"WorkingDir": "/work", "User": "grader", "Cmd": ["python3"]}

    def blob(self, raw, media):
        digest = grader.grade_hash(raw)
        self.data["blobs/sha256/" + digest] = raw
        return {"digest": "sha256:" + digest, "size": len(raw), "mediaType": "application/vnd.oci.image." + media}

    def write_image(self, wrong=None):
        config = {"config": self.settings, "os": "linux", "architecture": "amd64",
                  "rootfs": {"type": "layers", "diff_ids": self.diffs}}
        cfg = self.blob(json.dumps(config).encode(), "config.v1+json")
        manifest = self.blob(json.dumps({"config": cfg, "layers": self.layers}).encode(), "manifest.v1+json")
        index = json.dumps({"manifests": [manifest]}).encode()
        self.data["index.json"] = index
        self.data["manifest.json"] = json.dumps({"not": "an array"} if wrong == "selector" else [{
            "Config": "blobs/sha256/" + cfg["digest"][7:], "RepoTags": None,
            "Layers": ["blobs/sha256/" + layer["digest"][7:] for layer in self.layers]}]).encode()
        if wrong == "layer":
            name = "blobs/sha256/" + self.layers[11]["digest"][7:]
            self.data[name] = bytes(len(self.data[name]))
        with tarfile.open(self.path, "w") as archive:
            for name, raw in self.data.items():
                member = tarfile.TarInfo(name)
                member.size = len(raw)
                archive.addfile(member, io.BytesIO(raw))
        pins = dict(ASTROPY_MANIFEST=manifest["digest"], ASTROPY_CONFIG=cfg["digest"][7:], ASTROPY_INDEX=grader.grade_hash(index))
        if wrong in pins:
            pins[wrong] = "0" * 64
        return pins

    def verify(self, wrong=None):
        pins = self.write_image(wrong)
        with patch.multiple(grader, **pins):
            return grader.verify_grade_image(self.path)

    def test_matching_archive_through_protected_gate_and_post_ack_loss(self):
        root = self.path.parent
        self.settings["Env"] = []
        pins = self.write_image()
        archive = subprocess.check_output(["/usr/bin/zstd", "-qc", self.path])
        (root / "archive").write_bytes(archive)
        self.enterContext(patch.multiple(grader, **pins, ASTROPY_ARCHIVE=grader.grade_hash(archive),
                                        ASTROPY_BYTES=len(archive), ASTROPY_TAR=pin(self.path.read_bytes()),
                                        ASTROPY_CONTROLLER=grader.grade_hash(b"controller")))
        prep = Prep()
        prep.setUp()
        self.addCleanup(prep.doCleanups)
        script = b"tar xOf -; exit 0"
        for stage in prep.plan["stages"]:
            stage["script"] = pin(script)
        plan = prep.write_bundle()
        payload = prep.prep.read_bytes()
        (root / "prep").write_bytes(payload)
        server, job = endpoint(root, {"profile": "astropy-v1", "archive": pin(archive), "prep": pin(payload), "plan": plan})
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        self.enterContext(patch.dict(os.environ, SSL_CERT_FILE=str(root / "cert")))
        popen, link, temporary = subprocess.Popen, os.link, tempfile.TemporaryDirectory

        class LocalStage(grader.GradeStage):
            def __init__(self, *args):
                super().__init__(*args)
                (self.group / "cgroup.events").write_text("populated 0\n")

            def command(self, args, uid, env, cwd, target=subprocess.PIPE, prime=False):
                if args[0] == "/usr/bin/python3":
                    tree = cwd / self.name
                    tree.mkdir()
                    (tree / "output").write_text(self.name)
                    return script
                return subprocess.run(args, cwd=cwd, stdout=target, check=True).stdout

            def create(self, approved, diff_ids):
                assert approved == script.decode() and diff_ids == expected_diffs
                return "synthetic", "upper"

        def launch(args, **options):
            if args[0] == "/usr/bin/podman":
                wrapper = ["/bin/sh", "-c", '"$@"; exit $?', "wrapper"]
                args = [*wrapper, *wrapper, "/bin/bash", "-c", script.decode()]
                options["preexec_fn"] = lambda: grader.grade_ptrace(0)
            return popen(args, **options)

        def observe(witness, pid):
            role = "grader" if witness.seen else "init"
            witness.seen[pid] = role
            witness.record(role, pid, len(witness.seen), "1", "synthetic/" + witness.stage, {},
                           grader.grade_hash(role.encode()), grader.grade_argv(witness.argv))

        class CloudJournal(Journal):
            def wait(self, deadline, check):
                raw = Path(f"bench.{self.seq}").read_bytes()
                Path("bench.ack").write_text(json.dumps({"seq": self.seq, "digest": grader.grade_hash(raw)}))
                super().wait(deadline, check)
                if self.seq == 14 and lose_empty:
                    (parent / "cgroup.events").write_text("populated 1\n")

        def publish(source, target):
            link(source, target)
            if target.name == "grader.readback":
                readback = json.loads(target.read_bytes())
                assert readback["digest"] == grader.grade_hash(Path("bench.14").read_bytes())
                assert readback["phase"] == "readback" and server.requests == ["archive", "prep"]
                Path("grader.confirm").write_text(json.dumps({**readback, "phase": "confirmed"}))

        expected_diffs = self.diffs
        self.enterContext(patch.multiple(grader, create=True, Journal=CloudJournal, result=result, GradeStage=LocalStage,
                                        grade_lock=Mock(), grade_preflight=Mock(), reserve_ids=lambda: 100000))
        self.enterContext(patch.object(grader.GradeWitness, "observe", observe))
        self.enterContext(patch.object(subprocess, "Popen", launch))
        self.enterContext(patch.object(tempfile, "TemporaryDirectory", lambda **kwargs: temporary(dir=root)))
        self.enterContext(patch.multiple(os, create=True, link=publish, chown=Mock(), setns=Mock()))
        for lose_empty in (False, True):
            spool = root / str(lose_empty)
            spool.mkdir()
            parent = spool / "parent"
            parent.mkdir()
            (parent / "cgroup.events").write_text("populated 0\n")
            server.requests.clear()
            with self.subTest(lose_empty=lose_empty), chdir(spool), patch.object(grader, "grade_scope", return_value=parent):
                answer = grader.supervise_grader(job, time.monotonic() + 60)
                checkpoint = answer["bench"]
                self.assertTrue(checkpoint["sealed"])
                if lose_empty:
                    self.assertEqual(checkpoint["coverage"], "unknown")
                    self.assertEqual(json.loads(Path("bench.14").read_bytes())["record"]["event"], "networkDrained")
                    self.assertFalse(Path("grader.readback").exists())
                    self.assertEqual(server.requests, ["archive", "prep"])
                else:
                    self.assertEqual(answer["state"], "succeeded")
                    self.assertEqual(checkpoint["seq"], 17)
                    self.assertEqual(checkpoint["coverage"], "complete")
                    self.assertGreater(checkpoint["graderTiming"]["chargeableNs"], 0)
                    self.assertEqual(server.requests, ["archive", "prep", "hidden", "full"])
                    for name in grader.GRADER_STAGES:
                        self.assertEqual((root / (name + ".received")).read_bytes(), name.encode())

    def test_exact_repeated_layer_and_all_pins(self):
        self.assertEqual(self.verify(), (self.settings, self.diffs))
        for wrong in ("ASTROPY_MANIFEST", "ASTROPY_CONFIG", "ASTROPY_INDEX", "selector", "layer"):
            with self.subTest(wrong=wrong), self.assertRaises((ValueError, TypeError)):
                self.verify(wrong)

    def test_wrong_uncompressed_digest(self):
        self.diffs[-1] = "sha256:" + "a" * 64
        with self.assertRaises(ValueError):
            self.verify()

    def test_reject_image_settings_and_host_mounts(self):
        for key, value in (("WorkingDir", "/"), ("User", "root"), ("Entrypoint", ["bash"]),
                           ("Cmd", ["sh"]), ("Volumes", {"/run": {}}), ("Healthcheck", {"Test": ["CMD"]})):
            with self.subTest(key=key), patch.dict(self.settings, {key: value}), self.assertRaises(ValueError):
                self.verify()

    def test_no_pull_or_network_or_host_mount(self):
        stage = grader.GradeStage.__new__(grader.GradeStage)
        stage.first, stage.runtime, stage.root = 100000, self.path.parent, self.path.parent
        image = {"Id": grader.ASTROPY_CONFIG, "Digest": grader.ASTROPY_MANIFEST, "RootFS": {"Layers": self.diffs}}
        info = {"Image": grader.ASTROPY_CONFIG, "GraphDriver": {"Data": {"UpperDir": str(stage.runtime / "upper")}}}
        with patch.object(stage, "podman", side_effect=["0 65534 1 1 100000 65536 " * 2, "", json.dumps([image]),
                                                       "a" * 64, json.dumps([info])]) as call:
            stage.create("--pull=always --network=host", self.diffs)
            args = call.call_args_list[3].args
            self.assertEqual(args[-4:], (grader.ASTROPY_CONFIG, "bash", "-c", "--pull=always --network=host"))
            self.assertIn("--network=none", args[:-4])
            self.assertIn("--pull=never", args[:-4])
            self.assertFalse(any(arg.startswith(("--mount", "--volume")) for arg in args))

    @unittest.skipUnless(os.uname().machine == "x86_64", "grader requires amd64")
    def test_workload_cannot_open_an_internet_socket(self):
        program = '''
import ctypes, errno, socket, sys
sys.path.insert(0, sys.argv[1])
import grader
assert ctypes.CDLL(None).prctl(38, 1, 0, 0, 0) == 0
grader.grade_sockets()
for family in (socket.AF_INET, socket.AF_INET6, socket.AF_PACKET):
    try:
        socket.socket(family)
    except OSError as error:
        assert error.errno == errno.EAFNOSUPPORT
    else:
        raise AssertionError('socket allowed')
'''
        subprocess.run([sys.executable, "-IB", "-c", program, Path(grader.__file__).parent], check=True, timeout=5)

    def test_forced_kill_and_overflow_never_pass(self):
        witness = grader.GradeWitness(None, 0, None, [], "", "hidden", None)
        for program, maximum in (("kill -KILL $$", 10), ("echo overflow", 1)):
            with self.subTest(program=program), subprocess.Popen(["/bin/sh", "-c", program], stdout=subprocess.PIPE,
                    preexec_fn=lambda: grader.grade_ptrace(0)) as child:
                deadline = time.monotonic() + 2
                with self.assertRaises(ValueError):
                    witness.trace(child, io.BytesIO(), maximum, lambda: self.assertLess(time.monotonic(), deadline))
                if maximum == 10:
                    self.assertEqual(child.returncode, -signal.SIGKILL)


class Replay(unittest.TestCase):
    def replay(self, reject=None):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        raw_vector = Path(__file__).with_name("grader-vector.json").read_bytes()
        self.assertEqual(grader.grade_hash(raw_vector), "d211258c3299464b54d412c07d6005da7d11e91c5bae756e5b376ea14d3c9a59")
        vector = json.loads(raw_vector)
        for field in ("preapproval", "approval"):
            signed = vector[field]
            (root / "pub").write_bytes(bytes.fromhex("302a300506032b6570032100") + grader.grade_base64(vector["approvalKey"]))
            (root / "body").write_bytes(grader.grade_base64(signed["body"]))
            (root / "signature").write_bytes(grader.grade_base64(signed["signature"]))
            openssl("pkeyutl", "-verify", "-pubin", "-inkey", root / "pub", "-keyform", "DER", "-rawin",
                    "-in", root / "body", "-sigfile", root / "signature")
        approval = json.loads(grader.grade_base64(vector["approval"]["body"]))
        binding = approval["binding"]
        self.assertEqual(binding["manifestSha256"], grader.grade_hash(vector["manifest"].encode()))
        self.assertEqual(vector["receiptKey"], approval["receiptKey"])
        job = {"bench": {"binding": binding, "manifest": json.loads(vector["manifest"])}, "runtime": "podman",
               "setup": "", "setupSha256": grader.grade_hash(b""), "size": "8/16", "deadlineMs": approval["expiresMs"],
               "command": vector["descriptor"], "grader": {"approval": approval,
               "grant": {"id": "example", "token": "test", "expiresMs": approval["expiresMs"]}}}
        deadline = time.monotonic() + 10
        transfer = grader.GraderTransfer(job, deadline)
        transfer.root = root
        chunks = vector["chunks"]
        records = [json.loads(chunk["line"])["record"] for chunk in chunks]
        barriers = []

        class Recorded(Journal):
            def wait(self, deadline, check):
                barriers.append(self.seq)
                cursor = {"seq": self.seq, "digest": "wrong" if self.seq == reject else chunks[self.seq - 1]["digest"]}
                (root / "bench.ack").write_text(json.dumps(cursor))
                super().wait(deadline, check)

        class Observed(grader.GradeStage):
            def __init__(self, parent, root, spec, first, journal, check):
                self.spec = spec
                self.name = spec["stage"]
                self.journal = journal
                self.group = self.runtime = root / (self.name + "-runtime")
                self.runtime.mkdir()

            def run(self, settings, diff_ids, maximum):
                stage = self.name
                bounds = ((1, 3), (8, 11)) if stage == "hidden" else ((12, 16), (20, 25))
                self.intervals = [(100 + begin * 10**9, 100 + end * 10**9) for begin, end in bounds]
                offset = 2 if stage == "hidden" else 6
                script = "dummy-" + stage
                witness = grader.GradeWitness(self.group, 100000, None, [], script, stage, self.journal)
                for index, role in enumerate(("init", "grader")):
                    record = records[offset + index]
                    args = ([] if index else ["/run/podman-init", "--"]) + ["bash", "-c", script]
                    witness.record(role, record["pid"], index + 1, record["startTicks"], "offline/grade/" + stage,
                                   record["namespaces"], grader.ASTROPY_BASH if index else grader.grade_hash(b"init"),
                                   grader.grade_argv(args))
                data = (stage + "-dummy").encode()
                (root / stage).write_bytes(data)
                return self.finish(pin(data), 7 if stage == "hidden" else 3, pin((stage + "-stdin").encode()))

        journal = Recorded(binding, "lifecycle", root)
        network = {key: value for key, value in records[1].items() if key != "event"}
        specs = [{"stage": name, "script": pin(("dummy-" + name).encode()), "expectedGitTree": str(index + 1) * 40}
                 for index, name in enumerate(grader.GRADER_STAGES)]
        check = lambda: None
        journal.emit({"event": "setup", "outcome": "succeeded"})
        with patch.object(grader, "grade_preflight"), patch.object(grader, "reserve_ids", return_value=100000, create=True), \
             patch.object(grader, "grade_scope", return_value=root), patch.object(grader, "grade_lock"), \
             patch.object(grader, "grade_network", return_value=network), patch.object(grader, "drain_grade"), \
             patch.object(grader, "grade_namespace", return_value="net:[4026533221]"), patch.object(grader, "GradeStage", Observed), \
             patch.object(grader, "grade_inputs", return_value=(specs, {}, [])), patch.object(grader, "grade_empty", return_value=True):
            results = grader.grade_offline(root, transfer.descriptor, "example", journal, check, deadline)
        timing = grader.grade_timing(journal, results, 100, 600 * 10**9)
        self.assertEqual(timing, {"binding": binding, "closureSha256": chunks[13]["digest"], "chargeableNs": 14 * 10**9,
            "stages": [{"stage": "hidden", "prep": {"startNs": 10**9, "durationNs": 2 * 10**9},
                        "execution": {"startNs": 8 * 10**9, "durationNs": 3 * 10**9}},
                       {"stage": "full", "prep": {"startNs": 12 * 10**9, "durationNs": 4 * 10**9},
                        "execution": {"startNs": 20 * 10**9, "durationNs": 5 * 10**9}}]})
        nonce = "00112233445566778899aabbccddeeff"
        with patch.object(os, "urandom", return_value=bytes.fromhex(nonce)):
            confirm_gate(transfer, journal)
        self.assertEqual(transfer.confirmation, {"phase": "confirmed", "runnerVersion": 8, "binding": binding,
            "descriptorSha256": approval["descriptorSha256"], "grantId": "example", "seq": 14,
            "digest": chunks[13]["digest"], "populated": 0, "nonce": nonce})
        with patch.object(transfer, "request", side_effect=[records[14]["receipt"], records[15]["receipt"]]):
            code = grader.grade_export(transfer, results, journal, check)
        journal.seal("exit", "complete", deadline, check)
        self.assertEqual(code, vector["result"]["exitCode"])
        self.assertEqual(barriers, [2, 13, 14, 17])
        self.assertEqual(journal.checkpoint(), vector["result"]["bench"])
        for seq, chunk in enumerate(chunks, 1):
            raw = (root / f"bench.{seq}").read_bytes()
            self.assertEqual(raw, chunk["line"].encode())
            self.assertEqual(grader.grade_hash(raw), chunk["digest"])

    def test_exact_offline_grader_vector(self):
        self.replay()

    def test_timing_rejects_overlap_missing_nonpositive_or_over_budget(self):
        journal = Journal({}, "lifecycle")
        hidden = ("hidden", {}, 0, [(0, 1), (2, 4)])
        full = ("full", {}, 0, [(4, 5), (5, 6)])
        for results in ([hidden], [full, hidden], [hidden, full],
                        [hidden, ("full", {}, 0, [(3, 4), (4, 5)])], [hidden, ("full", {}, 0, [(4, 4), (4, 5)])]):
            with self.assertRaises(ValueError):
                grader.grade_timing(journal, results, 0, 5)

    def test_changed_durable_cursor_stops_publication(self):
        for seq in (2, 13, 14, 17):
            with self.subTest(seq=seq), self.assertRaisesRegex(ValueError, "conflicting Bench checkpoint"):
                self.replay(seq)


if __name__ == "__main__":
    os.umask(0o077)
    unittest.main()
