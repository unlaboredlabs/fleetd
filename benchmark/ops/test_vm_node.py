"""Run: cd benchmark/ops && python3 -m unittest test_vm_node"""

import argparse
import io
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import Mock, call, patch

import vm_node


URL = "https://example.fleetd.dev"
NAME = "bench-smoke"
JOIN = {"hubUrl": URL, "machineId": NAME, "code": "fixture", "expiresAt": "2100-01-01T00:00:00Z"}
ONLINE = {"machineId": NAME, "nodeVersion": "0.9.526+20261215.abc1234", "status": "online"}


class Trial(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.supervisor = vm_node.Supervisor.__new__(vm_node.Supervisor)
        self.supervisor.url = URL
        self.supervisor.call = Mock()
        self.enterContext(patch("time.sleep", side_effect=AssertionError("unexpected wait")))
        self.status = {"projects": [], "machines": [{"machineId": "hosted", "runner": True}]}

    def test_workspace_address(self):
        self.assertEqual(vm_node.workspace(URL + "/"), URL)
        for bad in ("", "http://example.fleetd.dev", URL + "/mcp", URL + "@other.test", URL + ".example.org"):
            with self.assertRaises(vm_node.Stop):
                vm_node.workspace(bad)

    def test_pair_once_and_mint_only_the_single_use_credential(self):
        device = self.root / "device"
        with patch.object(vm_node, "DEVICE", device), patch("sys.stdin", io.StringIO("sample")), \
                patch.object(vm_node, "post", return_value=({"hubUrl": URL, "key": "admin"}, {})) as post:
            vm_node.pair(URL)
            vm_node.pair(URL)
            post.assert_called_once()
            self.assertEqual(device.stat().st_mode & 0o777, 0o600)
            with self.assertRaises(vm_node.Stop):
                vm_node.pair("https://different.fleetd.dev")
        output = self.root / "join"
        registered = {"projects": [], "machines": [ONLINE]}
        self.supervisor.call.side_effect = [self.status, {**JOIN, "line": "unused"}, registered]
        self.supervisor.mint(NAME, output)
        self.supervisor.mint(NAME, output)
        self.assertEqual(self.supervisor.call.call_args_list, [call("fleetd_status"), call("machine_join", machineId=NAME),
                                                               call("fleetd_status")])
        self.assertEqual(output.stat().st_mode & 0o777, 0o600)
        self.assertEqual(json.loads(output.read_text()), JOIN)

    def test_two_trials_share_a_workspace_without_touching_each_other(self):
        other = "bench-second"
        kept = {**ONLINE, "machineId": "bench-kept", "status": "offline"}
        self.status["machines"].append(kept)
        self.status["projects"].append({"machineId": "bench-kept"})
        first_bot = {"machineId": NAME}
        second_bot = {"machineId": other}

        def workspace_call(tool, **args):
            if tool == "fleetd_status":
                return self.status
            if tool == "sandbox_where_set":
                return {"provided": True, **args}
            machine = {**ONLINE, "machineId": args["machineId"]}
            if tool == "machine_join":
                self.status["machines"].append(machine)
                return {**JOIN, "machineId": args["machineId"]}
            self.assertEqual(tool, "machine_remove")
            self.status["machines"].remove(machine)

        self.supervisor.call.side_effect = workspace_call
        self.supervisor.mint(NAME, self.root / NAME)
        self.supervisor.wait_online(NAME, "0.9.526")
        self.status["projects"].append(first_bot)
        self.supervisor.mint(other, self.root / other)
        self.supervisor.wait_online(other, "0.9.526")
        self.status["projects"].append(second_bot)
        self.status["projects"].remove(first_bot)
        self.supervisor.unlink(NAME)
        self.assertIn(second_bot, self.status["projects"])
        self.assertIn({**ONLINE, "machineId": other}, self.status["machines"])
        self.status["projects"].remove(second_bot)
        self.supervisor.unlink(other)
        self.assertIn(kept, self.status["machines"])
        self.assertEqual(self.status["projects"], [{"machineId": "bench-kept"}])

    def test_refuse_other_machines_and_live_bots(self):
        for status in ({"machines": [{"machineId": "other"}], "projects": []},
                       {"machines": [ONLINE], "projects": [{"machineId": NAME}]}):
            self.supervisor.call.return_value = status
            with self.assertRaises(vm_node.Stop):
                self.supervisor.unlink(NAME)
            self.supervisor.call.assert_called_once_with("fleetd_status")
            self.supervisor.call.reset_mock()

    def test_refuse_ambiguous_machine_runner_or_own_bot_before_any_change(self):
        for machines, projects in (([ONLINE, ONLINE], []), ([{**ONLINE, "runner": True}], []),
                                   ([], [{"machineId": NAME}])):
            self.supervisor.call.return_value = {"machines": machines, "projects": projects}
            for operation, args in ((self.supervisor.mint, (self.root / NAME,)),
                                    (self.supervisor.wait_online, ("0.9.526",)), (self.supervisor.unlink, ())):
                with self.assertRaises(vm_node.Stop):
                    operation(NAME, *args)
                self.supervisor.call.assert_called_once_with("fleetd_status")
                self.supervisor.call.reset_mock()

    def test_truncated_status_checks_for_bots_on_this_machine(self):
        self.supervisor.call.side_effect = [{**self.status, "truncated": True}, {"projects": [{"machineId": NAME}]}]
        with self.assertRaises(vm_node.Stop):
            self.supervisor.unlink(NAME)
        self.supervisor.call.assert_called_with("project_get", machineId=NAME)

    def test_mint_after_unlink_replaces_revoked_code_before_expiry(self):
        output = self.root / "join"
        replacement = {**JOIN, "code": "replacement"}
        self.supervisor.call.side_effect = [self.status, JOIN, self.status, {}, self.status, self.status, replacement]
        self.supervisor.mint(NAME, output)
        self.supervisor.unlink(NAME)
        self.supervisor.mint(NAME, output)
        self.assertEqual(json.loads(output.read_text()), replacement)

    def test_unlink_revokes_even_an_unused_code_and_checks_removal(self):
        self.supervisor.call.side_effect = [self.status, {}, self.status]
        self.supervisor.unlink(NAME)
        self.assertEqual(self.supervisor.call.call_args_list, [call("fleetd_status"), call("machine_remove", machineId=NAME),
                                                               call("fleetd_status")])
        self.status["machines"].append(ONLINE)
        self.supervisor.call.side_effect = [self.status, {}, self.status]
        with self.assertRaises(vm_node.Stop):
            self.supervisor.unlink(NAME)

    def test_wait_requires_exact_pin_and_own_only_not_own_first(self):
        self.status["machines"].append(ONLINE)
        self.supervisor.call.side_effect = [self.status, {"provided": True, "linux": "ours_only"}]
        self.supervisor.wait_online(NAME, "0.9.526")
        self.supervisor.call.assert_called_with("sandbox_where_set", linux="ours_only")
        for settings in ({"provided": True, "linux": "ours_first"}, {}, {"linux": "ours_only"}):
            self.supervisor.call.side_effect = [self.status, settings]
            with self.assertRaises(vm_node.Stop):
                self.supervisor.wait_online(NAME, "0.9.526")
        self.supervisor.call.side_effect = [self.status]
        with self.assertRaises(vm_node.Stop):
            self.supervisor.wait_online(NAME, "0.9.52")

    def test_degraded_is_not_online(self):
        self.status["machines"].append({**ONLINE, "status": "degraded"})
        self.supervisor.call.return_value = self.status
        with patch("time.sleep", side_effect=lambda seconds: vm_node.timed_out(None, None)):
            with self.assertRaisesRegex(vm_node.Stop, "timed out"):
                self.supervisor.wait_online(NAME, "0.9.526")

    def test_wait_for_cloud_to_clear_claude_login_before_setting_placement(self):
        degraded = {**ONLINE, "status": "degraded", "degradedCause": "claude_login"}
        self.supervisor.call.side_effect = [
            {"projects": [], "machines": [degraded]},
            {"projects": [], "machines": [ONLINE]},
            {"provided": True, "linux": "ours_only"},
        ]
        with patch("time.sleep"):
            self.supervisor.wait_online(NAME, "0.9.526")
        self.assertEqual(self.supervisor.call.call_args_list, [
            call("fleetd_status"), call("fleetd_status"), call("sandbox_where_set", linux="ours_only"),
        ])

    def test_pin_and_checksum_before_execution(self):
        binary = self.root / "fleetd"
        binary.write_bytes(b"not the pinned build")
        with patch.object(vm_node, "CLI", binary), patch("subprocess.check_output") as check:
            for version in ("latest", "0.9.526"):
                with self.assertRaises(vm_node.Stop):
                    vm_node.main(argparse.Namespace(step="install", version=version, sha256="0" * 64))
            check.assert_not_called()

    def test_join_only_on_stdin_then_reuse_the_enrollment(self):
        config = self.root / "node.json"
        binary = self.root / "fleetd"
        binary.touch()

        def enroll(*args, **kwargs):
            config.write_text(json.dumps({"hub": URL, "machineId": NAME, "enrolled": True}))

        with patch.object(vm_node, "CLI", binary), patch.object(vm_node, "CONFIG", config), \
                patch.object(vm_node, "running", return_value=12), patch("subprocess.run", side_effect=enroll) as run:
            for attempt in range(2):
                with patch("sys.stdin", io.StringIO(json.dumps(JOIN))):
                    vm_node.link(NAME)
            run.assert_called_once()
            self.assertEqual(run.call_args.kwargs["input"], JOIN["code"].encode())
            self.assertNotIn(JOIN["code"], str(run.call_args.args))
            self.assertNotIn(JOIN["code"], str(run.call_args.kwargs["env"]))
            with patch("sys.stdin", io.StringIO(json.dumps({**JOIN, "hubUrl": "https://other.fleetd.dev"}))):
                with self.assertRaises(vm_node.Stop):
                    vm_node.link(NAME)

    def test_teardown_attempts_both_steps_and_redacts_errors(self):
        options = argparse.Namespace(step="teardown", machine=NAME, transport=["ssh", "devbox"])
        with patch.object(vm_node, "Supervisor", side_effect=ValueError("private data")), \
                patch("subprocess.run", side_effect=subprocess.CalledProcessError(1, "private data")) as wipe:
            with self.assertRaises(SystemExit) as failure:
                vm_node.run(options)
            wipe.assert_called_once()
            self.assertIn("workspace removal failed", str(failure.exception))
            self.assertIn("guest wipe failed", str(failure.exception))
            self.assertNotIn("private data", str(failure.exception))
