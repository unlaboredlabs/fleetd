"""One disposable Bench machine. Run with python3 -I on Linux (Python 3.11+).

Supervisor: pair once, then mint, wait-online and teardown (or unlink).
Guest: install, link from the private mint file on stdin, wipe. Never copy
the supervisor's paired device into a guest.
"""

import argparse
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import select
import shutil
import signal
import subprocess
import sys
import tempfile
import time
from urllib.parse import urlsplit


HOME = Path.home() / ".bench-vm-node"
CLI = HOME / ".fleetd/bin/fleetd"
CONFIG = HOME / ".fleetd/node/node.json"
PID = HOME / "node.pid"
DEVICE = Path.home() / ".config/bench/device.json"
GUEST_SCRIPT = "/opt/bench/vm_node.py"
TRIAL_MACHINE = re.compile(r"bench-[a-z0-9-]{1,26}")
QUIET = {"stdout": subprocess.DEVNULL, "stderr": subprocess.DEVNULL}


class Stop(Exception):
    pass


def require(ok, message):
    if not ok:
        raise Stop(message)


def workspace(url):
    url = url.rstrip("/")
    require(re.fullmatch(r"https://[a-z0-9-]+\.fleetd\.dev|http://127\.0\.0\.1:[0-9]+", url),
            "expected a cloud workspace address or a loopback test workspace")
    return url


def private_file(path, data):
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=path.parent) as temp:
        file = Path(temp) / "data"
        file.write_text(json.dumps(data))
        file.chmod(0o600)
        file.replace(path)


def post(url, path, body, headers=None):
    target = urlsplit(url)
    client = http.client.HTTPSConnection if target.scheme == "https" else http.client.HTTPConnection
    conn = client(target.hostname, target.port, timeout=30)
    try:
        conn.request("POST", path, json.dumps(body), {"Content-Type": "application/json",
                     "Accept": "application/json, text/event-stream", **(headers or {})})
        response = conn.getresponse()
        require(response.status in (200, 202), f"workspace refused {path} (HTTP {response.status})")
        data = response.read()
        return (json.loads(data) if data else None), response.headers
    finally:
        conn.close()


def pair(url):
    if DEVICE.exists():
        require(json.loads(DEVICE.read_text())["hubUrl"] == url, "device already paired elsewhere")
        return
    require(not sys.stdin.isatty(), "supply the pairing code on private stdin")
    code = sys.stdin.read().strip()
    require(code, "missing pairing code")
    answer, _ = post(url, "/pair", {"code": code, "deviceName": "Bench supervisor"})
    require(answer["hubUrl"] == url and answer["key"], "invalid pairing response")
    private_file(DEVICE, {"hubUrl": url, "key": answer["key"]})


class Supervisor:
    def __init__(self):
        device = json.loads(DEVICE.read_text())
        self.url = workspace(device["hubUrl"])
        require(device["key"], "missing supervisor key")
        self.headers = {"Authorization": "Bearer " + device["key"]}
        reply, headers = self.rpc("initialize", {"protocolVersion": "2025-06-18", "capabilities": {},
                                                 "clientInfo": {"name": "bench", "version": "1"}})
        self.headers["MCP-Session-Id"] = headers["MCP-Session-Id"]
        self.headers["MCP-Protocol-Version"] = reply["result"]["protocolVersion"]
        self.rpc("notifications/initialized", {}, notify=True)

    def rpc(self, method, params, notify=False):
        body = {"jsonrpc": "2.0", "method": method, "params": params}
        if not notify:
            body["id"] = 1
        return post(self.url, "/mcp", body, self.headers)

    def call(self, name, **args):
        reply, _ = self.rpc("tools/call", {"name": name, "arguments": args})
        result = reply.get("result", {})
        require(not result.get("isError") and "structuredContent" in result, f"workspace refused {name}")
        return result["structuredContent"]

    def machine(self, name):
        status = self.call("fleetd_status")
        require(all(row.get("runner") or TRIAL_MACHINE.fullmatch(row["machineId"]) for row in status["machines"]),
                "unexpected non-Bench machine in workspace")
        own = [row for row in status["machines"] if row["machineId"] == name]
        require(not own or (len(own) == 1 and not own[0].get("runner")), "expected a unique trial machine")
        require(all(bot["machineId"] != name for bot in status["projects"]), "remove this trial's bot first")
        if status.get("truncated"):
            require(not self.call("project_get", machineId=name)["projects"], "remove this trial's bot first")
        return own[0] if own else None

    def mint(self, name, output):
        """Refresh until registered: removal can revoke an unexpired code."""
        registered = self.machine(name)
        if output.exists():
            previous = json.loads(output.read_text())
            require(previous.get("hubUrl") == self.url and previous.get("machineId") == name and previous.get("code"),
                    "output belongs to another trial")
            if registered:
                return
        require(not registered, "machine already registered; reuse its join file or unlink first")
        join = self.call("machine_join", machineId=name)
        require(join["hubUrl"] == self.url and join["machineId"] == name and join["code"], "invalid join response")
        private_file(output, {key: join[key] for key in ("hubUrl", "machineId", "code", "expiresAt")})

    def wait_online(self, name, version):
        while True:
            machine = self.machine(name)
            if machine and machine["status"] == "online":
                require(machine["nodeVersion"].split("+")[0] == version, "online with wrong node version")
                if self.url.startswith("https:"):
                    settings = self.call("sandbox_where_set", linux="ours_only")
                    require(settings.get("provided") and settings.get("linux") == "ours_only",
                            "could not confirm Your machines only")
                return
            time.sleep(1)

    def unlink(self, name):
        """Remove even before first link: machine_remove also revokes unused codes."""
        self.machine(name)
        self.call("machine_remove", machineId=name)
        require(not self.machine(name), "machine still registered")


def env():
    return {"HOME": str(HOME), "PATH": f"{CLI.parent}:{HOME}/.local/bin:/usr/local/bin:/usr/bin:/bin",
            "LANG": "C.UTF-8"}


def install(version, digest):
    require(os.uname().machine == "x86_64" and sys.platform == "linux", "need Linux x86-64")
    require(re.fullmatch(r"[0-9a-f]{64}", digest), "expected release SHA-256")
    CLI.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    if not CLI.exists():
        url = f"https://github.com/unlaboredlabs/fleetd/releases/download/build-{version}/fleetd-bun-linux-x64-{digest[:16]}"
        with tempfile.TemporaryDirectory(dir=CLI.parent) as temp:
            binary = Path(temp) / "fleetd"
            subprocess.run(["curl", "-q", "-fsSL", "--proto", "=https", "--max-time", "180", "-o", binary, url],
                           check=True, **QUIET)
            verify(binary, digest)
            binary.chmod(0o700)
            binary.replace(CLI)
    else:
        verify(CLI, digest)
    line = subprocess.check_output([CLI, "version"], env=env(), stderr=subprocess.DEVNULL, timeout=15)
    require(line.startswith(f"fleetd {version} ".encode()), "installed build differs from pin")


def verify(binary, digest):
    with binary.open("rb") as file:
        require(hashlib.file_digest(file, "sha256").hexdigest() == digest, "node checksum mismatch")


def running():
    if not PID.exists():
        return None
    pid = int(PID.read_text())
    try:
        if Path(f"/proc/{pid}/exe").readlink() == CLI and os.getsid(pid) == pid:
            return pid
    except (FileNotFoundError, ProcessLookupError):
        pass
    return None


def link(name):
    require(CLI.is_file(), "install the pinned build first")
    require(not sys.stdin.isatty(), "supply the join file on private stdin")
    join = json.load(sys.stdin)
    url = workspace(join["hubUrl"])
    require(join["machineId"] == name and join["code"], "missing or mismatched join credential")
    config = json.loads(CONFIG.read_text()) if CONFIG.exists() else {}
    if config:
        require(config["machineId"] == name and config["hub"] == url, "guest belongs to a different trial")
        require(not config.get("removed"), "guest was unlinked; use a fresh VM")
    if not config.get("enrolled"):
        subprocess.run([CLI, "node", "join", "--workspace", url, "--machine", name, "--token-file", "-", "--enroll-only"],
                       input=join["code"].encode(), cwd=HOME, env=env(), timeout=75, check=True, **QUIET)
        require(json.loads(CONFIG.read_text())["enrolled"], "node did not save enrollment")
    if not running():
        node = subprocess.Popen([CLI, "node", "run"], cwd=HOME, env=env(), start_new_session=True,
                                stdin=subprocess.DEVNULL, **QUIET)
        try:
            PID.write_text(str(node.pid))
        except OSError:
            node.kill()
            raise
        require(node.poll() is None, "node exited on startup")


def wipe(name):
    if CONFIG.exists():
        require(json.loads(CONFIG.read_text())["machineId"] == name, "refusing to wipe another trial")
    pid = running()
    if pid:
        try:
            fd = os.pidfd_open(pid)
            try:
                if running() == pid:
                    signal.pidfd_send_signal(fd, signal.SIGTERM)
                if not select.select([fd], [], [], 15)[0]:
                    signal.pidfd_send_signal(fd, signal.SIGKILL)
                    require(select.select([fd], [], [], 5)[0], "node did not stop")
            finally:
                os.close(fd)
        except ProcessLookupError:
            pass
    if HOME.exists():
        shutil.rmtree(HOME)


def timed_out(signum, frame):
    raise Stop("timed out waiting for machine online")


def main(args):
    if args.step == "pair":
        return pair(workspace(os.environ.get("BENCH_WORKSPACE", "")))
    if hasattr(args, "version"):
        require(re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", args.version), "expected a pinned build number")
    if args.step == "install":
        return install(args.version, args.sha256)
    name = args.machine
    require(TRIAL_MACHINE.fullmatch(name), "expected a unique bench- machine name (max 32 characters)")
    if args.step == "link":
        return link(name)
    if args.step == "wipe":
        return wipe(name)
    if args.step == "mint":
        return Supervisor().mint(name, args.out)
    if args.step == "wait-online":
        require(0 < args.timeout <= 3600, "timeout must be 1 to 3600 seconds")
        signal.signal(signal.SIGALRM, timed_out)
        signal.alarm(args.timeout)
        try:
            return Supervisor().wait_online(name, args.version)
        finally:
            signal.alarm(0)
    if args.step == "unlink":
        return Supervisor().unlink(name)
    require(args.transport, "supply the VM transport, e.g. ssh devbox")
    failure = None
    try:
        Supervisor().unlink(name)
    except Exception:
        failure = "workspace removal failed; retry unlink after removing this trial's bot and checking connectivity"
    try:
        subprocess.run([*args.transport, "python3", "-I", GUEST_SCRIPT, "wipe", name],
                       stdin=subprocess.DEVNULL, timeout=60, check=True, **QUIET)
    except (OSError, subprocess.SubprocessError):
        failure = (failure + "; " if failure else "") + "guest wipe failed; retry or destroy the VM"
    if failure:
        raise Stop(failure)


def parse():
    parser = argparse.ArgumentParser(description=__doc__)
    steps = parser.add_subparsers(dest="step", required=True)
    steps.add_parser("pair", help="supervisor: BENCH_WORKSPACE and pairing code on stdin")
    build = steps.add_parser("install", help="guest: verified Linux release")
    build.add_argument("version")
    build.add_argument("sha256")
    for step in ("mint", "link", "wait-online", "unlink", "wipe", "teardown"):
        command = steps.add_parser(step)
        command.add_argument("machine")
        if step == "mint":
            command.add_argument("out", type=Path)
        if step == "wait-online":
            command.add_argument("version")
            command.add_argument("--timeout", type=int, default=120)
        if step == "teardown":
            command.add_argument("transport", nargs=argparse.REMAINDER, help="e.g. ssh devbox")
    return parser.parse_args()


def run(options):
    try:
        main(options)
    except Stop as error:
        sys.exit(f"{options.step}: {error}")
    except subprocess.SubprocessError:
        sys.exit(f"{options.step}: command failed; check the release pin or join file and network access")
    except (http.client.HTTPException, ConnectionError, TimeoutError):
        sys.exit(f"{options.step}: workspace connection failed")
    except Exception:
        sys.exit(f"{options.step}: failed; check inputs, connectivity and permissions")
    print(f"{options.step}: ok")


if __name__ == "__main__":
    os.umask(0o077)
    run(parse())
