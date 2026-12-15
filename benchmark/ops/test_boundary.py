import asyncio
import hashlib
import io
import json
from pathlib import Path
import socket
import ssl
import subprocess
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import boundary


CONFIG = {"workspace": "https://example.fleetd.dev", "gateway": "100.64.0.10", "aliases": ["devbox.test"]}
JOIN = "curl -fsSL https://fleetd.sh | FLEETD_JOIN_CODE=sample sh -s -- --join https://example.fleetd.dev --machine-id devbox-bench"


class SetupTests(unittest.TestCase):
    def test_join_is_data_not_a_command_and_code_only_goes_to_stdin(self):
        config, code = boundary.join_data(JOIN + " --git-identity 'Example <dev@example.com>'")
        self.assertNotIn(code, json.dumps(config))
        with patch.object(boundary.subprocess, "run", return_value=subprocess.CompletedProcess([], 0)) as calls:
            boundary.enroll(config, code)
        for call in calls.call_args_list:
            self.assertNotIn(code, str(call.args))
            self.assertIn("--property=NetworkNamespacePath=/run/netns/fleetd-bench", call.args[0])
        self.assertEqual(calls.call_args.kwargs["input"], b"sample")
        for line in (JOIN.replace("devbox-bench", "devbox"), JOIN.replace(".dev", ".dev.invalid"),
                     JOIN.replace("https://example", "https://example@else"), "not a join line"):
            with self.assertRaises(SystemExit):
                boundary.join_data(line)

    def test_gateway_requires_a_single_local_tailnet_address(self):
        with tempfile.TemporaryDirectory() as temp:
            home = Path(temp)
            node = home / ".fleetd/node"
            (node / "claude-accounts").mkdir(parents=True)
            for name, host in (("claude-accounts/hub.json", CONFIG["gateway"]), ("openai-key.json", "devbox.test")):
                (node / name).write_text(json.dumps({"endpoint": f"http://{host}:8317/v1", "value": "unused"}))
            local = json.dumps([{"addr_info": [{"local": CONFIG["gateway"]}]}])
            address = [(None, None, None, None, (CONFIG["gateway"], 8317))]
            with patch.object(boundary, "run", return_value=subprocess.CompletedProcess([], 0, local)), \
                    patch.object(socket, "getaddrinfo", return_value=address) as lookup:
                self.assertEqual(boundary.gateway(home), {"gateway": CONFIG["gateway"], "aliases": ["devbox.test"]})
                lookup.side_effect = [address, [(None, None, None, None, ("100.64.0.11", 8317))]]
                with self.assertRaises(SystemExit):
                    boundary.gateway(home)

    def test_only_fixed_destinations_and_private_mounts(self):
        targets = boundary.destinations(CONFIG)
        self.assertEqual([(ip, port) for ip, port in targets if port != 443], [(CONFIG["gateway"], 8317)])
        self.assertIn("100.64.0.10 devbox.test\n", boundary.hosts_file(CONFIG))
        self.assertEqual(set(targets.values()), {*boundary.HTTPS, "example.fleetd.dev", CONFIG["gateway"]})
        units = boundary.units(CONFIG)
        self.assertIn("User=fleetd-bench", units["node.service"])
        self.assertIn("ProtectHome=tmpfs", units["node.service"])
        self.assertIn("TemporaryFileSystem=/run:ro", units["node.service"])
        self.assertIn("\nCPUQuota=800%\nMemoryMax=12G\n", units["node.service"])
        self.assertIn("NetworkNamespacePath=/run/netns/fleetd-bench", units["relay.socket"])
        self.assertNotIn("NetworkNamespacePath", units["relay.service"])
        with tempfile.TemporaryDirectory() as temp:
            paths = []
            for name, text in units.items():
                path = Path(temp) / f"fleetd-bench-{name}"
                path.write_text(text.replace(boundary.NODE, "/bin/true node"))
                paths.append(path)
            subprocess.run(["systemd-analyze", "verify", *paths], check=True)

    def test_check_requires_lane_limits_in_unit_and_live(self):
        model = {"gateway": CONFIG["gateway"], "aliases": CONFIG["aliases"]}
        live = "CPUQuotaPerSecUSec=8s\nMemoryMax=12884901888\n"
        with tempfile.TemporaryDirectory() as temp, patch("builtins.print") as shown:
            cgroup = Path(temp)
            (cgroup / "cgroup.controllers").write_text("cpuset cpu io memory pids\n")
            with patch.object(boundary, "CGROUP", cgroup), \
                    patch.object(boundary, "run", return_value=subprocess.CompletedProcess([], 0, live)) as calls:
                boundary.check_limits(model, False)
                calls.assert_not_called()
                boundary.check_limits(model, True)
                self.assertEqual(calls.call_args.args[:3], ("systemctl", "show", "fleetd-bench-node.service"))
                self.assertIn("OK lane limits CPUQuota=800% MemoryMax=12G enforced", str(shown.call_args))
                calls.return_value = subprocess.CompletedProcess([], 0, "CPUQuotaPerSecUSec=infinity\nMemoryMax=infinity\n")
                with self.assertRaises(SystemExit):
                    boundary.check_limits(model, True)
                boundary.check_limits(model, False)
                unlimited = {"node.service": "[Service]\nUser=fleetd-bench\nCPUQuota=800%\n"}
                with patch.object(boundary, "units", return_value=unlimited), self.assertRaises(SystemExit):
                    boundary.check_limits(model, False)
                (cgroup / "cgroup.controllers").write_text("cpuset io pids\n")
                with self.assertRaises(SystemExit):
                    boundary.check_limits(model, False)

    def test_refuses_a_network_with_an_external_interface(self):
        with patch.object(boundary, "run", return_value=subprocess.CompletedProcess([], 0, '[{"ifname":"eth0"}]')) as calls:
            with self.assertRaises(SystemExit):
                boundary.network(CONFIG)
        rules = calls.call_args_list[0].kwargs["input"]
        self.assertIn("meta skuid 46177 counter reject", rules)
        self.assertNotIn("flush ruleset", rules)

    def test_check_does_not_install_and_rerun_preserves_trial_and_enrollment(self):
        with patch.object(boundary, "preflight", return_value=({}, False)), patch.object(boundary, "apply") as apply, \
                patch.object(boundary, "check_limits") as limits, \
                patch.object(boundary.sys, "argv", ["boundary.py", "--check"]), patch.dict(boundary.os.environ):
            boundary.main()
            apply.assert_not_called()
            limits.assert_called_once_with({}, False)
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "enrolled").touch()
            (root / "config").write_text(json.dumps(CONFIG))
            trial = unittest.mock.Mock()
            trial.read_text.return_value = "2 acme/next\n"
            trial.stat.return_value = unittest.mock.Mock(st_uid=1000, st_mode=0o600)
            trial.lstat.return_value = unittest.mock.Mock(st_uid=1000, st_gid=0, st_mode=0o100640)
            with patch.multiple(boundary, BASE=root, UNITS=root, TRIAL=trial, REQUEST=trial, CONFIG=root / "config"), \
                    patch.object(boundary.os, "geteuid", return_value=0), patch.object(boundary, "install"), \
                    patch("builtins.print"), \
                    patch.object(boundary, "account_exists", return_value=True), patch.object(boundary, "enroll") as enroll, \
                    patch.object(boundary, "live_limits", return_value=True) as live, \
                    patch.object(boundary.subprocess, "run", return_value=subprocess.CompletedProcess([], 1)):
                boundary.apply(CONFIG, True, "1 acme/first")
                enroll.assert_not_called()
                trial.write_text.assert_not_called()
                live.assert_called_once_with()
                live.return_value = False
                with self.assertRaises(SystemExit):
                    boundary.apply(CONFIG, True, "1 acme/first")


class ExportTests(unittest.TestCase):
    def test_request_must_match_current_trial(self):
        trial = "42 acme/current\n"
        self.assertEqual(boundary.export_order("42 W7\n", trial), ("42", "W7"))
        for request in ("41 W7", "42 7", "42 W0", "42 W7\n42 W8", "42 ../../etc/passwd"):
            with self.assertRaises(SystemExit):
                boundary.export_order(request, trial)

    def test_transfer_requires_regular_files_and_fixed_names(self):
        with tempfile.TemporaryDirectory() as temp:
            stage = Path(temp)
            for name, file in ((b"../escape", __file__), (b"extra.json", __file__), (b"000001.jsonl", "/dev/null")):
                reader, writer = socket.socketpair(type=socket.SOCK_SEQPACKET)
                with reader, writer, open(file, "rb") as source:
                    socket.send_fds(writer, [name], [source.fileno()])
                    writer.close()
                    with self.assertRaises(SystemExit):
                        boundary.receive_files(reader, stage)
            self.assertEqual(list(stage.iterdir()), [])

    def test_owner_gets_exact_bytes_and_one_terminal_receipt(self):
        NO_LEAD = "no lead transcript of the order's bot names the order"

        class Gaps(Exception):
            pass

        def collect(node_home, order, destination):
            destination.mkdir(mode=0o700)
            if order == "W3":
                raise ValueError("never log this")
            # Contract v3: an order no lead transcript of its bot names is an order-wide gap.
            gaps = [{"sessionId": None, "reason": NO_LEAD}] if order == "W1" else []
            (destination / "manifest.json").write_text(json.dumps(dict(orderId=order, complete=not gaps, gaps=gaps)))
            (destination / "sessions.json").write_bytes(b"[]\n")
            if order == "W1":
                raise Gaps()
            (destination / "000001.jsonl").write_bytes(b'{"turn":1}\r\n')

        mapper = SimpleNamespace(collect=collect, Gaps=Gaps)
        with tempfile.TemporaryDirectory() as temp, patch.object(boundary, "LOGS", Path(temp)), \
                patch.object(boundary, "TRIAL", Path(temp) / "trial"), patch.object(boundary, "become"), \
                patch.dict(boundary.sys.modules, bench_sessions=mapper), patch("builtins.print"), \
                patch.object(boundary.os, "getuid", return_value=boundary.UID):
            for repo, order, code in ((39, "bad", "refused"), (40, "W3", "error"), (41, "W1", "gaps")):
                boundary.TRIAL.write_text(f"{repo} acme/current\n")
                with patch.object(boundary.sys, "stdin", io.StringIO(f"{repo} {order}\n")), self.assertRaisesRegex(SystemExit, code):
                    boundary.export()
                failed = boundary.LOGS / f"{repo}.FAILED.json"
                self.assertEqual(failed.stat().st_mode & 0o777, 0o600)
                self.assertEqual(json.loads(failed.read_bytes())["code"], code)
                self.assertNotIn("never log this", failed.read_text())
                self.assertFalse((boundary.LOGS / f"{repo}.DONE").exists())
            self.assertTrue((boundary.LOGS / "41.transcripts/manifest.json").exists())
            self.assertTrue((boundary.LOGS / "41.sessions.json").exists())
            self.assertEqual(json.loads(failed.read_bytes())["missing"], [{"sessionId": None, "reason": NO_LEAD}])
            boundary.TRIAL.write_text("42 acme/current\n")
            output = boundary.LOGS / "42.transcripts"
            with patch.object(boundary.sys, "stdin", io.StringIO("42 W2\n")):
                boundary.export()
            self.assertEqual(output.stat().st_mode & 0o777, 0o700)
            self.assertEqual((output / "000001.jsonl").read_bytes(), b'{"turn":1}\r\n')
            done = boundary.LOGS / "42.DONE"
            roster = boundary.LOGS / "42.sessions.json"
            manifest_hash = hashlib.sha256((output / "manifest.json").read_bytes()).hexdigest()
            roster_hash = hashlib.sha256(roster.read_bytes()).hexdigest()
            self.assertEqual(done.read_text(), f"sha256 {manifest_hash} sessions {roster_hash}\n")
            for path in (*output.iterdir(), done, roster):
                self.assertEqual(path.stat().st_mode & 0o777, 0o600)
            with patch.object(boundary.sys, "stdin", io.StringIO("42 W2\n")), self.assertRaisesRegex(SystemExit, "already"):
                boundary.export()
            self.assertFalse((boundary.LOGS / "42.FAILED.json").exists())


class RelayTests(unittest.IsolatedAsyncioTestCase):
    async def test_tls_passes_unchanged_only_for_named_host(self):
        output = ssl.MemoryBIO()
        client = ssl.create_default_context().wrap_bio(ssl.MemoryBIO(), output, server_hostname="github.com")
        with self.assertRaises(ssl.SSLWantReadError):
            client.do_handshake()
        greeting = output.read()
        for body, host in ((greeting, "github.com"), (greeting, "api.github.com"), (b"not TLS", "github.com")):
            stream = asyncio.StreamReader()
            stream.feed_data(body)
            stream.feed_eof()
            if body == greeting and host == "github.com":
                self.assertEqual(await boundary.client_hello(stream, host), greeting)
            else:
                with self.assertRaises(ValueError):
                    await boundary.client_hello(stream, host)

    async def test_connection_receipts_follow_trial_without_recording_payload(self):
        async def echo(reader, writer):
            while line := await reader.readline():
                writer.write(line)
                await writer.drain()
            writer.close()

        with tempfile.TemporaryDirectory() as temp, patch.object(boundary, "LOGS", Path(temp)), \
                patch.object(boundary, "TRIAL", Path(temp) / "trial"):
            async with await asyncio.start_server(echo, "127.0.0.1", 0) as remote:
                port = remote.sockets[0].getsockname()[1]
                targets = {("127.0.0.1", port): "127.0.0.1"}
                async with await asyncio.start_server(lambda reader, writer: boundary.forward(reader, writer, targets),
                                                      "127.0.0.2", port) as proxy:
                    targets[proxy.sockets[0].getsockname()] = "127.0.0.1"
                    boundary.TRIAL.write_text("1 acme/first\n")
                    response, client = await asyncio.open_connection("127.0.0.2", port)
                    for trial in (1, 2):
                        boundary.TRIAL.write_text(f"{trial} acme/repo\n")
                        client.write(b"private body\n")
                        self.assertEqual(await asyncio.wait_for(response.readline(), 2), b"private body\n")
                        text = (boundary.LOGS / f"{trial}.egress.log").read_text()
                        self.assertNotIn("private", text)
                        rows = [json.loads(line) for line in text.splitlines()]
                        self.assertEqual(sum(row["sent"] for row in rows), 13)
                        self.assertEqual(sum(row["received"] for row in rows), 13)
                    boundary.TRIAL.write_text("../bad acme/repo")
                    client.write(b"must not pass\n")
                    self.assertEqual(await asyncio.wait_for(response.read(), 2), b"")
                    client.close()
                    await client.wait_closed()


if __name__ == "__main__":
    unittest.main()
