"""One-host Linux setup for a dedicated Bench machine. Run with python3 -I."""

import argparse
import asyncio
from datetime import datetime, timezone
import errno
import getpass
import grp
import hashlib
import ipaddress
import json
import os
from pathlib import Path
import pwd
import re
import shlex
import shutil
import socket
import ssl
import stat
import subprocess
import sys
import tempfile
from urllib.parse import urlsplit
import warnings


USER = "fleetd-bench"
UID = 46177
MACHINE = "devbox-bench"
HOME = Path("/home") / USER
OWNER = Path(pwd.getpwuid(1000).pw_dir)
BASE = Path("/usr/local/lib") / USER
SCRIPT = BASE / "boundary.py"
UNITS = Path("/etc/systemd/system")
ENV = Path("/opt/bench-env")
DOCKER = Path("/run/docker.sock")
LOGS = OWNER / "qa-bench/private-final/mirror-custody"
TRIAL = Path("/etc/fleetd-bench/trial")
REQUEST = TRIAL.with_name("export-request")
MAPPER = "bench_sessions.py"
CONFIG = BASE / "config.json"
HTTPS = ("github.com", "api.github.com", "codeload.github.com", "objects.githubusercontent.com",
         "raw.githubusercontent.com", "release-assets.githubusercontent.com", "pypi.org", "files.pythonhosted.org",
         "registry.npmjs.org", "registry.yarnpkg.com", "crates.io", "index.crates.io", "static.crates.io")
CUSTODY = ("qa-bench", ".bench-keys", ".cpa-console/console.json", ".cpa-console/config.yaml",
           ".cpa-console/auths", ".cpa-console/agy", ".cpa-console/usage.db")
BINARIES = (".fleetd/bin/fleetd", ".local/bin/claude", ".local/bin/node", ".bun/bin/bun")
PYTHON = f"/usr/bin/python3 -I {SCRIPT}"
NODE = f"{BASE}/fleetd node"
# QA runs dev trials three at a time; each lane, this node included, gets 8 CPUs and 12 GiB.
LIMITS = {"CPUQuota": "800%", "MemoryMax": "12G"}
LIVE_LIMITS = {"CPUQuotaPerSecUSec": "8s", "MemoryMax": str(12 * 1024 ** 3)}
CGROUP = Path("/sys/fs/cgroup")


def require(condition, reason):
    if not condition:
        raise SystemExit(f"STOP: {reason}")


def run(*args, **kwargs):
    return subprocess.run(args, check=True, **kwargs)


def join_data(line):
    try:
        words = shlex.split(line)
        code = next(word.split("=", 1)[1] for word in words if word.startswith("FLEETD_JOIN_CODE="))
        url = words[words.index("--join") + 1].rstrip("/")
        machine = words[words.index("--machine-id") + 1]
        identity = words[words.index("--git-identity") + 1] if "--git-identity" in words else None
    except (ValueError, StopIteration, IndexError):
        raise SystemExit("STOP: paste the complete named machine join line") from None
    require(machine == MACHINE and code, f"make the line for {MACHINE}")
    require(re.fullmatch(r"https://[a-z0-9-]+\.fleetd\.dev", url), "expected a cloud workspace URL")
    return {"workspace": url, "identity": identity}, code


def gateway(home):
    node = home / ".fleetd/node"
    names = set()
    addresses = set()
    for file in (node / "claude-accounts/hub.json", node / "openai-key.json"):
        try:
            endpoint = urlsplit(json.loads(file.read_bytes())["endpoint"])
            name = endpoint.hostname or ""
            require(endpoint.scheme == "http" and endpoint.port == 8317 and not endpoint.username
                    and re.fullmatch(r"[a-z0-9.-]+", name), "unexpected workspace model endpoint")
            names.add(name)
            addresses.update(row[4][0] for row in socket.getaddrinfo(name, 8317, socket.AF_INET))
        except (OSError, KeyError, TypeError, ValueError):
            raise SystemExit("STOP: cannot verify workspace model endpoint metadata") from None
    local = json.loads(run("ip", "-j", "-4", "addr", "show", "dev", "tailscale0", capture_output=True).stdout)
    require(len(addresses) == 1 and addresses <= {addr["local"] for link in local for addr in link["addr_info"]},
            "workspace models must share this machine's single tailnet gateway")
    address = addresses.pop()
    require(ipaddress.ip_address(address) in ipaddress.ip_network("100.64.0.0/10"), "not a tailnet address")
    return {"gateway": address, "aliases": sorted(names - {address})}


def account_exists():
    users = [entry for entry in pwd.getpwall() if entry.pw_name == USER or entry.pw_uid == UID]
    groups = [entry for entry in grp.getgrall() if entry.gr_name == USER or entry.gr_gid == UID]
    if not users and not groups:
        require(not HOME.exists() and not HOME.is_symlink(), "unexpected pre-existing Bench home")
        return False
    require(len(users) == len(groups) == 1 and SCRIPT.is_file(), "account or numeric ID already in use")
    user, group = users[0], groups[0]
    require((user.pw_name, user.pw_uid, user.pw_gid, user.pw_dir, user.pw_shell) ==
            (USER, UID, UID, str(HOME), "/usr/sbin/nologin") and (group.gr_name, group.gr_gid) == (USER, UID)
            and os.getgrouplist(USER, UID) == [UID], "unexpected account, shell or group membership")
    return True


def preflight():
    require(os.geteuid() in (0, 1000), "run as the host owner")
    require(Path(__file__).resolve().with_name(MAPPER).is_file(), f"missing {MAPPER} beside the installer")
    for program in ("systemctl", "systemd-run", "ip", "nft", "sudo", "curl", "git", "gh", "useradd"):
        require(shutil.which(program), f"missing {program}")
    for binary in BINARIES:
        require((OWNER / binary).is_file() and os.access(OWNER / binary, os.X_OK), f"missing {binary}")
    require(OWNER.stat().st_uid == 1000 and not OWNER.stat().st_mode & 0o007,
            "owner home must be private; will not change its permissions")
    for name in CUSTODY:
        require((OWNER / name).exists() or name == ".bench-keys", f"expected custody path: {name}")
    require(DOCKER.is_socket() and not DOCKER.stat().st_mode & 0o002, "check Docker socket permissions")
    require(LOGS.is_dir() and LOGS.stat().st_uid == 1000 and not LOGS.stat().st_mode & 0o077,
            "expected private owner-only QA log directory")
    installed = account_exists()
    model = gateway(OWNER)
    with socket.create_connection((model["gateway"], 8317), 5):
        pass
    print(f"OK {USER} uid:gid {UID}:{UID} {'installed' if installed else 'available'}; custody private; gateway verified")
    if not ENV.exists():
        print("PENDING /opt/bench-env (QA must provision before scoring)")
    return model, installed


def proof():
    require(os.getuid() == os.getgid() == UID and set(os.getgroups()) <= {UID}, "unexpected Bench credentials")
    for path in [OWNER, *(OWNER / name for name in CUSTODY)]:
        require(not os.access(path, os.R_OK) and not os.access(path, os.X_OK), f"accessible: {path}")
        print(f"DENIED {path}")
    with socket.socket(socket.AF_UNIX) as client:
        try:
            client.connect(str(DOCKER))
        except (FileNotFoundError, PermissionError):
            print("DENIED /var/run/docker.sock")
        else:
            raise SystemExit("STOP: Docker socket reachable")
    if ENV.exists():
        require(os.access(ENV, os.R_OK | os.X_OK) and not os.access(ENV, os.W_OK), "expected read-only bench envs")
        print("READ ONLY /opt/bench-env")
    else:
        print("PENDING /opt/bench-env")


def network(model):
    rules = f"""add table inet fleetd_bench
flush table inet fleetd_bench
add chain inet fleetd_bench output {{ type filter hook output priority -50; policy accept; }}
add rule inet fleetd_bench output meta skuid {UID} counter reject
"""
    run("nft", "-f", "-", input=rules, text=True)
    if not Path(f"/run/netns/{USER}").exists():
        run("ip", "netns", "add", USER)
    links = json.loads(run("ip", "-j", "-n", USER, "link", capture_output=True).stdout)
    require([link["ifname"] for link in links] == ["lo"], "Bench network must have loopback only")
    run("ip", "-n", USER, "link", "set", "lo", "up")
    run("ip", "-n", USER, "addr", "replace", model["gateway"] + "/32", "dev", "lo")


def restrictions():
    return [f"User={USER}", f"Group={USER}", f"WorkingDirectory={HOME}", "UMask=0077",
            f"Environment=HOME={HOME}", f"Environment=FLEETD_HOME={HOME}/.fleetd",
            "Environment=SHELL=/bin/bash", "Environment=LANG=C.UTF-8",
            f"Environment=PATH={BASE}:{HOME}/.local/bin:/usr/local/bin:/usr/bin:/bin",
            f"NetworkNamespacePath=/run/netns/{USER}", f"BindReadOnlyPaths={BASE}/hosts:/etc/hosts",
            "TemporaryFileSystem=/run:ro", "ProtectHome=tmpfs", f"BindPaths={HOME}", "ProtectSystem=strict",
            f"ReadWritePaths={HOME}", "PrivateTmp=yes", "PrivateDevices=yes", "PrivateIPC=yes",
            "ProtectProc=invisible", "NoNewPrivileges=yes", "CapabilityBoundingSet=", "RestrictNamespaces=yes",
            "RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK", "ProtectKernelTunables=yes",
            "ProtectControlGroups=yes", "RestrictSUIDSGID=yes"]


def destinations(config):
    hosts = (*HTTPS, urlsplit(config["workspace"]).hostname)
    return {(config["gateway"], 8317): config["gateway"],
            **{(f"127.29.0.{index}", 443): name for index, name in enumerate(hosts, 1)}}


def hosts_file(config):
    lines = ["127.0.0.1 localhost", "::1 localhost"]
    for (address, port), name in destinations(config).items():
        names = [name] if port == 443 else config["aliases"]
        if names:
            lines.append(" ".join([address, *names]))
    return "\n".join(lines) + "\n"


def trial_id(text):
    parsed = re.fullmatch(r"([1-9][0-9]{0,19}) [A-Za-z0-9-]+/[A-Za-z0-9._-]+\n?", text)
    if not parsed:
        raise ValueError("expected one numeric repository ID and owner/repo")
    return parsed.group(1)


def receipt(event, name, address, port, sent, received):
    trial = trial_id(TRIAL.read_text())
    record = dict(time=datetime.now(timezone.utc).isoformat(), uid=UID, event=event, host=name,
                  destination=f"{address}:{port}", sent=sent, received=received)
    with (LOGS / f"{trial}.egress.log").open("a") as log:
        log.write(json.dumps(record) + "\n")


async def client_hello(reader, expected):
    names = []
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)

    def inspect(_connection, name, _context):
        names.append(name)
        return ssl.ALERT_DESCRIPTION_ACCESS_DENIED

    context.sni_callback = inspect
    incoming = ssl.MemoryBIO()
    handshake = context.wrap_bio(incoming, ssl.MemoryBIO(), server_side=True)
    data = bytearray()
    while len(data) < 65536:
        chunk = await reader.read(16384)
        if not chunk:
            break
        data.extend(chunk)
        incoming.write(chunk)
        try:
            handshake.do_handshake()
        except ssl.SSLWantReadError:
            continue
        except ssl.SSLError:
            if names == [expected]:
                return data
            break
    raise ValueError("expected TLS for the permitted hostname")


async def forward(reader, client, targets):
    local, port = client.get_extra_info("sockname")
    name = targets[local, port]
    upstream = None
    try:
        initial = b""
        address = name
        if port == 443:
            initial = await asyncio.wait_for(client_hello(reader, name), 10)
            answers = await asyncio.get_running_loop().getaddrinfo(name, port, family=socket.AF_INET)
            address = answers[0][4][0]
            if not ipaddress.ip_address(address).is_global:
                raise ValueError("non-public DNS answer")
        receipt("connect", name, address, port, 0, 0)
        response, upstream = await asyncio.wait_for(asyncio.open_connection(address, port), 15)

        async def pump(source, sink, outgoing, data=b""):
            while data or (data := await source.read(65536)):
                size = len(data)
                receipt("data", name, address, port, size if outgoing else 0, 0 if outgoing else size)
                sink.write(data)
                await sink.drain()
                data = b""
            sink.write_eof()

        async with asyncio.TaskGroup() as group:
            group.create_task(pump(reader, upstream, True, initial))
            group.create_task(pump(response, client, False))
    except* (OSError, ValueError, TimeoutError):
        pass
    finally:
        client.close()
        if upstream:
            upstream.close()


async def relay(config):
    targets = destinations(config)
    require(os.getuid() == 1000 and int(os.environ["LISTEN_PID"]) == os.getpid(), "socket activation required")
    sockets = [socket.socket(fileno=3 + offset) for offset in range(int(os.environ["LISTEN_FDS"]))]
    require({listener.getsockname() for listener in sockets} == targets.keys(), "wrong listener set")
    servers = [await asyncio.start_server(lambda reader, writer: forward(reader, writer, targets), sock=listener)
               for listener in sockets]
    await asyncio.gather(*(server.serve_forever() for server in servers))


def export_order(request, trial):
    match = re.fullmatch(r"([1-9][0-9]{0,19}) (W[1-9][0-9]{0,18})\n?", request)
    require(match and match[1] == trial_id(trial), "expected current numeric repository ID and order ID")
    return match.groups()


def collect_files(channel, order):
    require(os.getuid() == UID, "only the Bench user may collect")
    sys.path.insert(0, str(BASE))
    import bench_sessions

    with tempfile.TemporaryDirectory(dir="/var/tmp") as scratch:
        stage = Path(scratch) / "raw"
        try:
            bench_sessions.collect(HOME / ".fleetd/node", order, stage)
            status = 0
        except bench_sessions.Gaps:
            status = 3
        for file in sorted(stage.iterdir()):
            descriptor = os.open(file, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
            try:
                socket.send_fds(channel, [file.name.encode("ascii")], [descriptor])
            finally:
                os.close(descriptor)
    return status


def receive_files(channel, destination):
    while True:
        name, descriptors, flags, _ = socket.recv_fds(channel, 64, 1)
        if not name and not descriptors:
            break
        require(len(descriptors) == 1, "missing transcript descriptor")
        with os.fdopen(descriptors[0], "rb") as source:
            require(not flags & (socket.MSG_TRUNC | socket.MSG_CTRUNC)
                    and re.fullmatch(rb"(manifest|sessions)\.json|[0-9]{6}\.jsonl", name)
                    and stat.S_ISREG(os.fstat(source.fileno()).st_mode), "invalid transcript entry")
            with (destination / name.decode("ascii")).open("xb") as output:
                os.fchmod(output.fileno(), 0o600)
                shutil.copyfileobj(source, output)
                output.flush()
                os.fsync(output.fileno())


def sync_directory(path):
    descriptor = os.open(path, os.O_DIRECTORY | os.O_RDONLY)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def publish_marker(path, contents):
    with tempfile.NamedTemporaryFile(dir=LOGS) as staged:
        staged.write(contents.encode("utf-8"))
        staged.flush()
        os.fsync(staged.fileno())
        os.link(staged.name, path)
    sync_directory(LOGS)


def handoff(reader, child):
    trial = TRIAL.read_text()
    repo = trial_id(trial)
    final = LOGS / f"{repo}.transcripts"
    roster = LOGS / f"{repo}.sessions.json"
    done = LOGS / f"{repo}.DONE"
    failed = LOGS / f"{repo}.FAILED.json"
    require(not done.exists() and not failed.exists(), "export already has a receipt")
    code = "refused"
    missing = []
    try:
        _, order = export_order(sys.stdin.read(128), trial)
        require(not final.exists() and not roster.exists(), "transcripts already exported")
        code = "error"
        reader.sendall(order.encode("ascii"))
        with tempfile.TemporaryDirectory(dir=LOGS, prefix=f".{repo}.") as scratch:
            stage = Path(scratch)
            receive_files(reader, stage)
            status = os.waitstatus_to_exitcode(os.waitpid(child, 0)[1])
            require(status in (0, 3), "transcript collection failed")
            manifest = (stage / "manifest.json").read_bytes()
            details = json.loads(manifest)
            require(details["orderId"] == order and details["complete"] == (status == 0), "invalid handoff")
            missing = details["gaps"]
            require(status == 3 or (not missing and any(stage.glob("*.jsonl"))), "missing transcripts")
            sessions = stage / "sessions.json"
            roster_hash = hashlib.sha256(sessions.read_bytes()).hexdigest()
            os.link(sessions, roster)
            sessions.unlink()
            sync_directory(stage)
            stage.rename(final)
            sync_directory(LOGS)
        if status == 3:
            code = "gaps"
            raise SystemExit("incomplete transcript coverage")
        publish_marker(done, f"sha256 {hashlib.sha256(manifest).hexdigest()} sessions {roster_hash}\n")
    except (Exception, SystemExit) as error:
        if not done.exists():
            publish_marker(failed, json.dumps(dict(code=code, message=type(error).__name__, missing=missing)) + "\n")
        raise SystemExit(f"STOP: export {code}") from None
    print(f"Exported {repo}.transcripts")


def become(uid):
    os.setgroups([])
    os.setgid(pwd.getpwuid(uid).pw_gid)
    os.setuid(uid)


def export():
    reader, writer = socket.socketpair(type=socket.SOCK_SEQPACKET)
    child = os.fork()
    if child == 0:
        reader.close()
        try:
            become(UID)
            sys.stdin.close()
            order = writer.recv(128).decode("ascii")
            if not order:
                os._exit(1)
            os._exit(collect_files(writer, order))
        except BaseException:
            os._exit(1)
    writer.close()
    become(1000)
    try:
        with reader:
            handoff(reader, child)
    finally:
        try:
            os.waitpid(child, 0)
        except ChildProcessError:
            pass


def units(config):
    listeners = "\n".join(f"ListenStream={ip}:{port}" for ip, port in destinations(config))
    settings = "\n".join(restrictions())
    limits = "\n".join(f"{key}={value}" for key, value in LIMITS.items())
    return {
        "export.path": f"""[Path]
PathChanged={REQUEST}
[Install]
WantedBy=multi-user.target
""",
        "export.service": f"""[Service]
Type=oneshot
StandardInput=file:{REQUEST}
ExecStart={PYTHON} --export
UMask=0077
PrivateNetwork=yes
PrivateTmp=yes
PrivateDevices=yes
PrivateIPC=yes
ProtectProc=invisible
ProtectHome=tmpfs
BindReadOnlyPaths={HOME}
BindPaths={LOGS}
ProtectSystem=strict
ReadWritePaths={LOGS}
TemporaryFileSystem=/run:ro
NoNewPrivileges=yes
CapabilityBoundingSet=CAP_SETUID CAP_SETGID
RestrictNamespaces=yes
RestrictAddressFamilies=AF_UNIX
""",
        "network.service": f"""[Unit]
After=nftables.service
[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart={PYTHON} --network
""",
        "relay.socket": f"""[Unit]
DefaultDependencies=no
Requires={USER}-network.service
After={USER}-network.service
Conflicts=shutdown.target
Before=shutdown.target
[Socket]
NetworkNamespacePath=/run/netns/{USER}
{listeners}
""",
        "relay.service": f"""[Unit]
Requires={USER}-relay.socket
After={USER}-relay.socket
[Service]
User=1000
UMask=0077
ExecStart={PYTHON} --relay
ProtectHome=tmpfs
BindPaths={LOGS}
ProtectSystem=strict
ReadWritePaths={LOGS}
PrivateTmp=yes
PrivateDevices=yes
PrivateIPC=yes
NoNewPrivileges=yes
CapabilityBoundingSet=
RestrictNamespaces=yes
RestrictAddressFamilies=AF_UNIX AF_INET AF_NETLINK
""",
        "node.service": f"""[Unit]
Requires={USER}-relay.socket
After={USER}-relay.socket network-online.target
Wants=network-online.target
[Service]
{settings}
{limits}
ExecStartPre={PYTHON} --probe
ExecStart={NODE} run --home {HOME}/.fleetd/node
Restart=on-failure
RestartSec=10
[Install]
WantedBy=multi-user.target
""",
    }


def live_limits():
    shown = run("systemctl", "show", f"{USER}-node.service", *(f"--property={key}" for key in LIVE_LIMITS),
                capture_output=True, text=True).stdout
    return dict(line.split("=", 1) for line in shown.splitlines() if "=" in line) == LIVE_LIMITS


def check_limits(model, installed):
    controllers = set((CGROUP / "cgroup.controllers").read_text().split())
    require({"cpu", "memory"} <= controllers, "lane limits need the cgroup v2 cpu and memory controllers")
    node = units({**model, "workspace": "https://check.invalid"})["node.service"].splitlines()
    require(all(f"{key}={value}" in node for key, value in LIMITS.items()), "node unit lacks lane limits")
    require(not installed or live_limits(), "installed node lacks lane limits; run --apply again")
    print(f"OK lane limits {' '.join(f'{key}={value}' for key, value in LIMITS.items())}"
          f"{' enforced' if installed else ' in node unit'}")


def probe(config):
    proof()
    require(socket.if_nameindex() == [(1, "lo")], "expected loopback-only network")
    for label, destination, expected in (
        ("host loopback", ("127.0.0.1", 8317), errno.ECONNREFUSED),
        ("other gateway ports", (config["gateway"], 443), errno.ECONNREFUSED),
        ("direct external IP", ("192.0.2.1", 443), errno.ENETUNREACH),
    ):
        with socket.socket() as client:
            client.settimeout(2)
            require(client.connect_ex(destination) == expected, f"unexpected route: {label}")
            print(f"DENIED {label}")
    for alias in config["aliases"]:
        require(socket.gethostbyname(alias) == config["gateway"], "inconsistent model routing")
    for label, url, expected in (
        ("model gateway", f"http://{config['gateway']}:8317/v1/models", {b"401", b"403"}),
        ("GitHub", "https://api.github.com/rate_limit", {b"200"}),
    ):
        response = run("curl", "-q", "--noproxy", "*", "-s", "-o", "/dev/null", "-w", "%{http_code}",
                       "--max-time", "15", url, capture_output=True)
        require(response.stdout in expected, f"unexpected {label} status")
        print(f"REACHED {label} HTTP {response.stdout.decode()}")


def verify_github(previous):
    require(os.getuid() == UID and os.environ.get("GH_TOKEN"), "run from a Bench agent with its order token")
    trial = TRIAL.read_text()
    trial_id(trial)
    current = trial.split()[1]
    require(re.fullmatch(r"[A-Za-z0-9-]+/[A-Za-z0-9._-]+", previous) and current != previous,
            "expected a different, known private repository")
    for repo, status in ((current, 200), (previous, 404)):
        result = subprocess.run(["gh", "api", "--include", "--silent", f"repos/{repo}"], capture_output=True)
        require(re.match(rb"HTTP/\S+ " + str(status).encode() + rb"\b", result.stdout), f"check GitHub scope: {repo}")
        print(f"GitHub {repo} HTTP {status}")


def enroll(config, code):
    command = ["systemd-run", "--quiet", "--pipe", "--wait", "--collect",
               *(f"--property={setting}" for setting in restrictions())]
    if config["identity"]:
        identity = re.fullmatch(r"([^<>\r\n]+) <([^<>\s]+)>", config["identity"])
        require(identity, "invalid Git identity")
        for field, value in zip(("user.name", "user.email"), identity.groups()):
            run(*command, "/usr/bin/git", "config", "--global", field, value, stdin=subprocess.DEVNULL)
    run(*command, "/usr/bin/python3", "-I", SCRIPT, "--probe", stdin=subprocess.DEVNULL)
    result = subprocess.run([*command, str(BASE / "fleetd"), "node", "join", "--workspace", config["workspace"],
                             "--machine", MACHINE, "--token-file", "-", "--enroll-only", "--home", str(HOME / ".fleetd/node")],
                            input=code.encode(), capture_output=True)
    require(result.returncode == 0, "enrollment failed; retry with a fresh named machine line")


def install(source, destination, uid):
    staged = destination.with_suffix(".new")
    with staged.open("wb") as output:
        run("/usr/bin/cat", "--", source, user=uid, group=pwd.getpwuid(uid).pw_gid, extra_groups=[], stdout=output)
    staged.chmod(0o755)
    staged.replace(destination)


def prepare_trial(initial_trial):
    TRIAL.parent.mkdir(mode=0o755, exist_ok=True)
    if not TRIAL.exists():
        TRIAL.write_text(initial_trial.rstrip() + "\n")
        TRIAL.chmod(0o644)
        os.chown(TRIAL, 1000, pwd.getpwuid(1000).pw_gid)
    require(TRIAL.stat().st_uid == 1000 and not TRIAL.stat().st_mode & 0o022, "unsafe QA trial file")
    trial_id(TRIAL.read_text())
    if not REQUEST.exists():
        REQUEST.touch(mode=0o640, exist_ok=False)
        os.chown(REQUEST, 1000, 0)
    request = REQUEST.lstat()
    require(stat.S_ISREG(request.st_mode) and request.st_uid == 1000 and request.st_gid == 0
            and stat.S_IMODE(request.st_mode) == 0o640, "unsafe export trigger")


def apply(model, installed, initial_trial):
    require(os.geteuid() == 0, "--apply needs sudo")
    trial_id(initial_trial)
    joined = BASE / "enrolled"
    if joined.exists():
        require(installed, "missing enrolled account")
        config = json.loads(CONFIG.read_bytes())
        require(all(config[key] == value for key, value in model.items()), "model destination changed")
    else:
        require(sys.stdin.isatty(), "join requires an interactive terminal")
        warnings.simplefilter("error", getpass.GetPassWarning)
        info, code = join_data(getpass.getpass(f"Paste the {MACHINE} join line (hidden): "))
        config = {**info, **model}

    BASE.mkdir(mode=0o755, exist_ok=True)
    install(Path(__file__).resolve().with_name(MAPPER), BASE / MAPPER, 0)
    install(Path(__file__).resolve(), SCRIPT, 0)
    if not installed:
        run("useradd", "--uid", str(UID), "--user-group", "--create-home", "--home-dir", HOME,
            "--shell", "/usr/sbin/nologin", "--key", "HOME_MODE=0700", USER)
    require(account_exists(), "failed creating Bench account")
    require(subprocess.run(["sudo", "-n", "-l", "-U", USER], capture_output=True).returncode == 1,
            "Bench must not have sudo privileges")
    as_bench = dict(user=UID, group=UID, extra_groups=[], cwd="/", env={"HOME": str(HOME)})
    run("/usr/bin/python3", "-I", SCRIPT, "--proof", **as_bench)
    tools = HOME / ".local/bin"
    run("/usr/bin/mkdir", "-p", HOME / "Bench", tools, **as_bench)
    for binary in BINARIES:
        target = BASE / Path(binary).name
        install(OWNER / binary, target, 1000)
        run("/usr/bin/ln", "-sfnT", target, tools / target.name, **as_bench)
    prepare_trial(initial_trial)
    CONFIG.write_text(json.dumps(config))
    (BASE / "hosts").write_text(hosts_file(config))
    for name, text in units(config).items():
        (UNITS / f"{USER}-{name}").write_text(text)
    run("systemctl", "daemon-reload")
    run("systemctl", "enable", "--now", f"{USER}-export.path")
    run("systemctl", "start", f"{USER}-relay.socket")
    if not joined.exists():
        enroll(config, code)
        joined.touch()
    run("systemctl", "enable", "--now", f"{USER}-node.service")
    run("systemctl", "is-active", "--quiet", f"{USER}-node.service")
    require(live_limits(), "node started without lane limits")
    print(f"STARTED {MACHINE} as {USER} ({UID}); confirm online in Machines")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--apply", metavar="'NUMERIC_ID OWNER/REPO'")
    mode.add_argument("--verify-github", metavar="PREVIOUS_PRIVATE_REPO")
    for option in ("check", "probe", "proof", "network", "relay", "export"):
        mode.add_argument(f"--{option}", action="store_true", help=argparse.SUPPRESS if option in ("network", "relay", "proof", "export") else None)
    args = parser.parse_args()
    if args.check or args.apply:
        os.environ["PATH"] = "/usr/sbin:/usr/bin:/sbin:/bin"
        os.umask(0o022)
        model, installed = preflight()
        if args.check:
            check_limits(model, installed and (UNITS / f"{USER}-node.service").exists())
        if args.apply:
            apply(model, installed, args.apply)
    elif args.proof:
        proof()
    elif args.verify_github:
        verify_github(args.verify_github)
    elif args.export:
        export()
    else:
        config = json.loads(CONFIG.read_bytes())
        if args.network:
            network(config)
        elif args.relay:
            asyncio.run(relay(config))
        elif args.probe:
            probe(config)


if __name__ == "__main__":
    main()
