"""Stand-in node homes for bench_sessions. Run: cd benchmark/ops && python3 -m unittest test_bench_sessions"""

import hashlib
import io
import json
import os
from pathlib import Path
import sqlite3
import stat
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from unittest.mock import patch

import bench_sessions

HERE = Path(__file__).resolve().parent
PROJECT = "proj-1"


def line(at, text):
    return (json.dumps({"timestamp": at, "type": "assistant", "message": text}) + "\n").encode()


def api(rid, at, model):
    return (json.dumps({"type": "api-request", "id": rid, "timestamp": at, "params": {"model": model}}) + "\n").encode()


def assistant(mid, at, model="claude-opus-5-5"):
    return (json.dumps({"type": "assistant", "timestamp": at, "message": {"id": mid, "model": model}}) + "\n").encode()


def system(subtype, at):
    return (json.dumps({"type": "system", "subtype": subtype, "timestamp": at}) + "\n").encode()


def codex_usage(rid, at, model="gpt-6.3-astra"):
    return (json.dumps({"timestamp": at, "type": "token_usage_record", "payload": {"response_id": rid, "model": model}}) + "\n").encode()


def codex_event(kind, at, **payload):
    return (json.dumps({"timestamp": at, "type": "event_msg", "payload": {"type": kind, **payload}}) + "\n").encode()


class NodeHome:
    """A node home laid out as fleetd/src/node keeps it, with a Claude config dir beside it."""

    def __init__(self, base):
        self.base = Path(base)
        self.home = self.base / "node"
        self.claude = self.base / "claude"
        (self.home / "sessions").mkdir(parents=True)
        (self.claude / "projects").mkdir(parents=True)
        self.db = sqlite3.connect(self.home / "sessions.sqlite")
        self.db.execute("PRAGMA journal_mode = WAL")
        self.db.execute("CREATE TABLE sessions (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, summary TEXT NOT NULL, local TEXT NOT NULL)")

    def session(self, sid, *, project=PROJECT, title="", model="claude-opus-5-5", role="worker", order=None,
                created="2026-12-15T10:00:00.000Z", updated="2026-12-15T11:00:00.000Z", mcp=None, started=True, **local):
        summary = dict(sessionId=sid, projectId=project, title=title, status="idle", model=model, effort="high",
                       runtimeMode="full-access", createdAt=created, updatedAt=updated)
        local = dict(cwd=f"/work/{sid}", addDirs=[], configDir=str(self.claude), workspaceRoot="/work", started=started,
                     role=role, profile="high", **({"orderId": order} if order else {}), **local)
        self.db.execute("INSERT INTO sessions VALUES (?, ?, ?, ?)", (sid, project, json.dumps(summary), json.dumps(local)))
        self.db.commit()
        folder = self.home / "sessions" / sid
        folder.mkdir()
        if mcp:
            (folder / "mcp-servers.json").write_text(json.dumps({"role": mcp, "config": {}}))
        return folder

    def claude_file(self, sid, data, cwd=None):
        folder = self.claude / "projects" / (cwd or f"-work-{sid}")
        folder.mkdir(exist_ok=True)
        (folder / f"{sid}.jsonl").write_bytes(data)
        return folder / f"{sid}.jsonl"

    def codex_file(self, sid, thread, data):
        folder = self.home / "sessions" / sid / "codex" / "sessions" / "2026" / "12" / "15"
        folder.mkdir(parents=True)
        (self.home / "sessions" / sid / "codex-thread").write_text(thread + "\n")
        path = folder / f"rollout-2026-12-15T10-00-00-{thread}.jsonl"
        path.write_bytes(data)
        return path


WRITER = line("2026-12-15T10:01:00Z", "writes ünïcode\ttabs  ") + b'{"no newline at end": true}'
SUBAGENT = line("2026-12-15T10:02:00Z", "subagent")
REVIEW = line("2026-12-15T10:30:00.123Z", "codex review") + line("2026-12-15T10:31:00Z", "fetched https://example.com/x")
SCREENS = line("2026-12-15T10:40:00Z", "screenshot")
LEAD_BEFORE = line("2026-12-15T09:00:00Z", "earlier order")
LEAD_IN = line("2026-12-15T10:15:00Z", "W7: dispatch T10") + b'{"untimed": "follows the line before"}\n'
LEAD_AFTER = line("2026-12-15T12:00:00Z", "later order")
LEAD = LEAD_BEFORE + LEAD_IN + LEAD_AFTER


def standard(node):
    node.session("writer-1", title="T10: Build it", order="W7", mcp="writer")
    node.claude_file("writer-1", WRITER)
    (node.claude / "projects" / "-work-writer-1" / "writer-1" / "subagents").mkdir(parents=True)
    (node.claude / "projects" / "-work-writer-1" / "writer-1" / "subagents" / "agent-a.jsonl").write_bytes(SUBAGENT)
    node.session("review-1", title="T11: Review #5", model="gpt-6.3-astra", order="W7", mcp="reviewer",
                 created="2026-12-15T10:20:00.000Z")
    node.codex_file("review-1", "0199-thread", REVIEW)
    node.session("screens-1", title="T12: Check screens", order="W7", desktopStart="app", mcp="reviewer")
    node.claude_file("screens-1", SCREENS)
    node.session("other-order", title="T13: Elsewhere", order="W8", mcp="writer")
    node.claude_file("other-order", b"{}\n")
    node.session("lead-1", title="Lead", role="lead", mcp="lead", created="2026-12-14T00:00:00.000Z",
                 updated="2026-12-15T12:00:00.000Z")
    node.claude_file("lead-1", LEAD)
    node.session("lead-old", role="lead", mcp="lead", created="2026-12-01T00:00:00.000Z", updated="2026-12-02T00:00:00.000Z")
    node.claude_file("lead-old", b"{}\n")


class CollectTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.node = NodeHome(self.tmp.name)
        self.out = Path(self.tmp.name) / "out"

    def tearDown(self):
        self.node.db.close()
        self.tmp.cleanup()

    def files(self, manifest):
        return {(s["sessionId"], f["kind"]): f for s in manifest["sessions"] for f in s["files"]}

    def test_copies_every_session_of_the_order_verbatim_with_a_manifest(self):
        standard(self.node)
        self.node.session("never", title="T14: Queued", order="W7", mcp="writer", started=False)
        manifest = bench_sessions.collect(self.node.home, "W7", self.out)
        self.assertTrue(manifest["complete"])
        self.assertEqual(manifest["gaps"], [])
        self.assertEqual(json.loads((self.out / "manifest.json").read_text()), manifest)
        by = {s["sessionId"]: s for s in manifest["sessions"]}
        self.assertEqual(set(by), {"writer-1", "review-1", "screens-1", "never", "lead-1"})
        self.assertEqual({k: (by[k]["role"], by[k]["taskId"], by[k]["scope"]) for k in by}, {
            "writer-1": ("writer", "T10", "order"), "review-1": ("reviewer", "T11", "order"),
            "screens-1": ("screen", "T12", "order"), "never": ("writer", "T14", "order"),
            "lead-1": ("lead", None, "bot-wide-lead")})
        self.assertEqual(by["review-1"]["model"], "gpt-6.3-astra")
        self.assertEqual(by["review-1"]["runner"], "codex")
        self.assertEqual(by["review-1"]["codexThread"], "0199-thread")
        self.assertEqual(by["never"]["files"], [])
        self.assertIn("never started", by["never"]["note"])
        files = self.files(manifest)
        expected = {("writer-1", "claude"): WRITER, ("writer-1", "claude-subagent"): SUBAGENT,
                    ("review-1", "codex-rollout"): REVIEW, ("screens-1", "claude"): SCREENS, ("lead-1", "claude"): LEAD,
                    ("lead-1", "lead-window"): LEAD_IN}
        self.assertEqual(set(files), set(expected))
        for key, data in expected.items():
            entry = files[key]
            path = self.out / entry["file"]
            self.assertEqual(path.read_bytes(), data, key)
            self.assertEqual(entry["sha256"], hashlib.sha256(data).hexdigest())
            self.assertEqual(entry["bytes"], len(data))
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
        self.assertEqual(files[("review-1", "codex-rollout")]["source"],
                         str(self.node.home / "sessions/review-1/codex/sessions/2026/12/15/rollout-2026-12-15T10-00-00-0199-thread.jsonl"))
        self.assertTrue(files[("review-1", "codex-rollout")]["primary"])
        self.assertEqual(files[("lead-1", "lead-window")]["of"], files[("lead-1", "claude")]["file"])
        self.assertEqual(manifest["window"], {"start": "2026-12-15T10:00:00.000Z", "end": "2026-12-15T11:00:00.000Z"})
        self.assertIn("bot-wide", manifest["lead"])
        names = sorted(p.name for p in self.out.iterdir())
        self.assertEqual(names, [f"{n:06d}.jsonl" for n in range(1, 7)] + ["manifest.json", "sessions.json"])
        self.assertEqual(stat.S_IMODE(self.out.stat().st_mode), 0o700)
        self.assertEqual(stat.S_IMODE((self.out / "manifest.json").stat().st_mode), 0o600)
        self.assertEqual(stat.S_IMODE((self.out / "sessions.json").stat().st_mode), 0o600)

    def test_a_missing_transcript_is_a_gap_and_a_nonzero_exit(self):
        standard(self.node)
        self.node.session("writer-2", title="T15: Lost", order="W7", mcp="writer")
        with self.assertRaises(bench_sessions.Gaps) as caught:
            bench_sessions.collect(self.node.home, "W7", self.out)
        gaps = json.loads((self.out / "manifest.json").read_text())["gaps"]
        self.assertEqual(gaps, caught.exception.manifest["gaps"])
        self.assertEqual([(g["sessionId"], g["reason"]) for g in gaps], [("writer-2", "claude transcript not found")])
        self.assertFalse(caught.exception.manifest["complete"])
        err = io.StringIO()
        with redirect_stderr(err), redirect_stdout(io.StringIO()):
            code = bench_sessions.main([str(self.node.home), "W7", str(self.out) + "-cli"])
        self.assertEqual(code, 3)
        self.assertIn("1 gaps", err.getvalue())

    def test_a_missing_main_claude_transcript_is_a_gap_even_beside_subagent_files(self):
        standard(self.node)
        (self.node.claude / "projects" / "-work-writer-1" / "writer-1.jsonl").unlink()
        with self.assertRaises(bench_sessions.Gaps) as caught:
            bench_sessions.collect(self.node.home, "W7", self.out)
        self.assertEqual([(g["sessionId"], g["reason"]) for g in caught.exception.manifest["gaps"]],
                         [("writer-1", "claude transcript not found")])
        roster = json.loads((self.out / "sessions.json").read_text())
        self.assertIsNone(next(s for s in roster["sessions"] if s["sessionId"] == "writer-1")["requests"])

    def test_a_codex_thread_without_its_rollout_is_a_gap(self):
        standard(self.node)
        self.node.session("review-2", title="T16: Review", model="gpt-6.3-astra", order="W7", mcp="reviewer")
        (self.node.home / "sessions" / "review-2" / "codex").mkdir()
        (self.node.home / "sessions" / "review-2" / "codex-thread").write_text("gone")
        with self.assertRaises(bench_sessions.Gaps) as caught:
            bench_sessions.collect(self.node.home, "W7", self.out)
        self.assertEqual({g["reason"] for g in caught.exception.manifest["gaps"]},
                         {"codex thread named in codex-thread has no rollout file", "codex home holds no rollout file"})

    def test_no_lead_in_the_window_is_a_gap(self):
        self.node.session("writer-1", title="T10: Build it", order="W7", mcp="writer")
        self.node.claude_file("writer-1", WRITER)
        with self.assertRaises(bench_sessions.Gaps) as caught:
            bench_sessions.collect(self.node.home, "W7", self.out)
        self.assertEqual([g["sessionId"] for g in caught.exception.manifest["gaps"]], [None])
        self.assertIn("no lead", caught.exception.manifest["gaps"][0]["reason"])

    def test_a_lead_overlapping_the_window_without_naming_the_order_is_still_a_gap(self):
        self.node.session("writer-1", title="T10: Build it", order="W7", mcp="writer")
        self.node.claude_file("writer-1", WRITER)
        self.node.session("lead-1", role="lead", mcp="lead", created="2026-12-15T09:00:00.000Z")
        self.node.claude_file("lead-1", line("2026-12-15T10:15:00Z", "W70: another order"))
        _, gaps, _ = bench_sessions.plan(self.node.home, "W7")
        self.assertEqual(gaps, [dict(sessionId=None, reason="no lead transcript of the order's bot names the order")])

    def test_finds_the_bots_lead_when_the_tasks_run_in_an_added_repo(self):
        self.node.session("writer", project="trial-checkout", order="W7", mcp="writer", usageBotId="bench")
        self.node.claude_file("writer", WRITER)
        self.node.session("lead", project="bench", role="lead", mcp="lead", usageBotId="bench")
        self.node.claude_file("lead", LEAD_IN)
        self.node.session("other-lead", project="other-bot", role="lead", mcp="lead", usageBotId="other-bot")
        self.node.claude_file("other-lead", LEAD_IN)
        for project in (None, "trial-checkout"):
            sessions, gaps, _ = bench_sessions.plan(self.node.home, "W7", project)
            self.assertEqual(([r["sessionId"] for r in sessions], gaps), (["writer", "lead"], []), project)

    def test_a_fresh_lead_naming_the_order_after_its_last_task_is_copied(self):
        self.node.session("planner", role="lead", mcp="lead", created="2026-12-15T09:00:00.000Z",
                          updated="2026-12-15T09:03:00.000Z")
        self.node.claude_file("planner", line("2026-12-15T09:01:00Z", "W7: queue T10"))
        self.node.session("writer", order="W7", mcp="writer", title="T10: build it", created="2026-12-15T09:03:00.000Z",
                          updated="2026-12-15T10:05:00.000Z")
        self.node.claude_file("writer", line("2026-12-15T10:05:00Z", "T10 finished"))
        self.node.session("successor", role="lead", mcp="lead", created="2026-12-15T10:05:01.000Z")
        self.node.claude_file("successor", line("2026-12-15T10:05:02Z", "- W7 open: T10 finished. Check PR before merge."))
        result = bench_sessions.collect(self.node.home, "W7", self.out)
        self.assertEqual(([r["sessionId"] for r in result["sessions"]], result["gaps"]), (["writer", "planner", "successor"], []))

    def test_a_lead_that_queued_the_order_before_any_task_started_is_copied(self):
        self.node.session("planner", role="lead", mcp="lead", created="2026-12-15T09:00:00.000Z",
                          updated="2026-12-15T09:03:00.000Z")
        self.node.claude_file("planner", line("2026-12-15T09:00:30Z", "plan") + line("2026-12-15T09:01:00Z", "W7: queue T10"))
        self.node.session("writer", order="W7", mcp="writer", title="T10: build it", created="2026-12-15T10:05:00.000Z")
        self.node.claude_file("writer", line("2026-12-15T10:06:00Z", "T10 started"))
        self.node.session("successor", role="lead", mcp="lead", created="2026-12-15T10:20:00.000Z")
        self.node.claude_file("successor", line("2026-12-15T10:21:00Z", "W7: check T10"))
        result = bench_sessions.collect(self.node.home, "W7", self.out)
        self.assertEqual(([r["sessionId"] for r in result["sessions"]], result["gaps"]), (["writer", "planner", "successor"], []))
        self.assertEqual(result["window"]["start"], "2026-12-15T09:01:00.000Z")

    def test_hosted_sessions_are_gaps(self):
        standard(self.node)
        self.node.session("hosted-1", title="T17: Boxed", order="W7", mcp="writer", hosted="cloud")
        with self.assertRaises(bench_sessions.Gaps) as caught:
            bench_sessions.collect(self.node.home, "W7", self.out)
        self.assertEqual([g["sessionId"] for g in caught.exception.manifest["gaps"]], ["hosted-1"])

    def test_never_follows_symlinks_out(self):
        standard(self.node)
        secret = Path(self.tmp.name) / "secret.jsonl"
        secret.write_bytes(b'{"secret": true}\n')
        # The transcript itself a symlink, a project dir a symlink, a codex dir a symlink.
        self.node.session("link-file", title="T20: x", order="W7", mcp="writer")
        (self.node.claude / "projects" / "-work-link-file").mkdir()
        (self.node.claude / "projects" / "-work-link-file" / "link-file.jsonl").symlink_to(secret)
        self.node.session("link-dir", title="T21: x", order="W7", mcp="writer")
        elsewhere = Path(self.tmp.name) / "elsewhere"
        elsewhere.mkdir()
        (elsewhere / "link-dir.jsonl").write_bytes(b'{"secret": true}\n')
        (self.node.claude / "projects" / "-work-link-dir").symlink_to(elsewhere)
        self.node.session("link-codex", title="T22: x", model="gpt-6.3-astra", order="W7", mcp="writer")
        codex = Path(self.tmp.name) / "codex"
        (codex / "sessions").mkdir(parents=True)
        (codex / "sessions" / "rollout-x-t.jsonl").write_bytes(b'{"secret": true}\n')
        (self.node.home / "sessions" / "link-codex" / "codex").symlink_to(codex)
        with self.assertRaises(bench_sessions.Gaps) as caught:
            bench_sessions.collect(self.node.home, "W7", self.out)
        self.assertEqual(sorted(g["sessionId"] for g in caught.exception.manifest["gaps"]), ["link-codex", "link-dir", "link-file"])
        for path in self.out.iterdir():
            self.assertNotIn(b"secret", path.read_bytes(), path.name)

    def test_a_config_dir_that_is_a_symlink_is_refused(self):
        real = Path(self.tmp.name) / "real-claude"
        self.node.claude.rename(real)
        self.node.claude.symlink_to(real)
        standard(self.node)
        with self.assertRaises(bench_sessions.Gaps) as caught:
            bench_sessions.collect(self.node.home, "W7", self.out)
        reasons = {g["reason"] for g in caught.exception.manifest["gaps"]}
        self.assertIn("claude transcript not found (config dir missing, symlinked or not the node owner's)", reasons)

    def test_never_overwrites(self):
        standard(self.node)
        self.out.mkdir()
        (self.out / "keep").write_text("mine")
        with self.assertRaises(FileExistsError):
            bench_sessions.collect(self.node.home, "W7", self.out)
        self.assertEqual([p.name for p in self.out.iterdir()], ["keep"])

    def test_refuses_a_bad_order_id_before_creating_anything(self):
        for order in ("W0", "w7", "W7 ", "W7/..", "T7", 7, "W1" + "0" * 19):
            with self.assertRaises(ValueError):
                bench_sessions.collect(self.node.home, order, self.out)
            self.assertFalse(self.out.exists())

    def test_project_is_only_a_filter(self):
        standard(self.node)
        self.node.session("writer-p2", project="proj-2", title="T30: Other checkout", order="W7", mcp="writer")
        self.node.claude_file("writer-p2", WRITER)
        everything, _, _ = bench_sessions.plan(self.node.home, "W7")
        self.assertIn("writer-p2", {s["sessionId"] for s in everything})
        only, gaps, _ = bench_sessions.plan(self.node.home, "W7", PROJECT)
        self.assertNotIn("writer-p2", {s["sessionId"] for s in only})
        self.assertEqual(gaps, [])

    def test_plan_lists_sources_without_writing(self):
        standard(self.node)
        before = sorted(str(p) for p in Path(self.tmp.name).rglob("*"))
        sessions, gaps, meta = bench_sessions.plan(self.node.home, "W7")
        self.assertEqual(gaps, [])
        self.assertEqual(meta["orderId"], "W7")
        self.assertTrue(all(os.path.isabs(f["source"]) for s in sessions for f in s["files"]))
        self.assertEqual(sorted(str(p) for p in Path(self.tmp.name).rglob("*")), before)

    def test_reads_a_store_it_cannot_open_in_place_from_a_private_copy(self):
        standard(self.node)
        real = sqlite3.connect

        def refuse_in_place(target, *args, **kwargs):
            if str(target).endswith("?mode=ro"):
                raise sqlite3.OperationalError("unable to open database file")
            return real(target, *args, **kwargs)

        with patch.object(bench_sessions.sqlite3, "connect", side_effect=refuse_in_place):
            manifest = bench_sessions.collect(self.node.home, "W7", self.out)
        self.assertTrue(manifest["complete"])
        self.assertFalse((self.out / ".store").exists())

    def test_the_roster_counts_each_sessions_requests_from_its_transcript(self):
        writer = (api("r1", "2026-12-15T10:01:00Z", "claude-opus-5-5") + assistant("msg_1", "2026-12-15T10:01:05Z")
                  + assistant("msg_1", "2026-12-15T10:01:06Z") + api("r2", "2026-12-15T10:02:00Z", "claude-opus-5-5")
                  + api("r2", "2026-12-15T10:02:00Z", "claude-opus-5-5") + api("r3", "2026-12-15T10:03:00Z", "claude-opus-5-5")
                  + system("api_error", "2026-12-15T10:03:01Z"))
        self.node.session("writer-1", title="T10: Build it", order="W7", mcp="writer")
        self.node.claude_file("writer-1", writer)
        sub = self.node.claude / "projects" / "-work-writer-1" / "writer-1" / "subagents"
        sub.mkdir(parents=True)
        (sub / "agent-a.jsonl").write_bytes(api("s1", "2026-12-15T10:04:00Z", "claude-haiku-5-5"))
        # An older Claude Code: assistant message ids, api errors and compactions.
        old = (assistant("msg_a", "2026-12-15T10:05:00Z") + assistant("msg_a", "2026-12-15T10:05:01Z")
               + assistant("msg_b", "2026-12-15T10:06:00Z") + assistant("syn", "2026-12-15T10:06:30Z", "<synthetic>")
               + system("api_error", "2026-12-15T10:06:10Z") + system("compact_boundary", "2026-12-15T10:07:00Z"))
        self.node.session("helper-1", title="T18: Look", order="W7", mcp="reviewer", allowedOnly=True)
        self.node.claude_file("helper-1", old)
        review = (codex_usage("resp_1", "2026-12-15T10:30:00Z") + codex_event("token_count", "2026-12-15T10:30:00Z", info={"total_token_usage": {"x": 1}})
                  + codex_usage("resp_1", "2026-12-15T10:30:01Z") + codex_usage("resp_2", "2026-12-15T10:31:00Z")
                  + codex_event("stream_error", "2026-12-15T10:31:30Z") + codex_event("error", "2026-12-15T10:32:00Z")
                  + (json.dumps({"timestamp": "2026-12-15T10:33:00Z", "type": "compacted", "payload": {}}) + "\n").encode())
        self.node.session("review-1", title="T11: Review", model="gpt-6.3-astra", order="W7", mcp="reviewer")
        self.node.codex_file("review-1", "0199-thread", review)
        old_codex = b"".join(codex_event("token_count", f"2026-12-15T10:4{n}:00Z", info=info) for n, info in
                             enumerate([None, {"total_token_usage": {"x": 1}}, {"total_token_usage": {"x": 1}}, {"total_token_usage": {"x": 2}}]))
        self.node.session("review-2", title="T19: Review", model="gpt-6.3-astra", order="W7", mcp="reviewer")
        self.node.codex_file("review-2", "0200-thread", old_codex)
        named = b'{"timestamp": "2026-12-15T10:14:00Z", "type": "user", "message": "W7 queued"}\n'
        lead = (api("l0", "2026-12-15T09:00:00Z", "claude-opus-5-5") + named + api("l1", "2026-12-15T10:15:00Z", "claude-opus-5-5")
                + api("l2", "2026-12-15T12:00:00Z", "claude-opus-5-5"))
        self.node.session("lead-1", role="lead", mcp="lead", created="2026-12-14T00:00:00.000Z", updated="2026-12-15T12:00:00.000Z")
        self.node.claude_file("lead-1", lead)
        bench_sessions.collect(self.node.home, "W7", self.out)
        roster = json.loads((self.out / "sessions.json").read_text())
        self.assertEqual(roster["format"], "fleetd-bench-roster/1")
        self.assertTrue(roster["complete"])
        self.assertIn("api-request", roster["counting"])
        by = {s["sessionId"]: s for s in roster["sessions"]}
        self.assertEqual({k: (v["role"], v["requests"], v["requestsInWindow"]) for k, v in by.items()}, {
            "writer-1": ("writer", 4, 4), "helper-1": ("auxiliary", 4, 4), "review-1": ("reviewer", 5, 5),
            "review-2": ("reviewer", 2, 2), "lead-1": ("lead", 3, 1)})
        self.assertEqual(by["writer-1"]["requestsByModel"], {"claude-haiku-5-5": 1, "claude-opus-5-5": 3})
        self.assertEqual(by["writer-1"]["components"], {"claudeApiRequests": 4})
        self.assertEqual(by["helper-1"]["components"], {"claudeResponses": 2, "claudeApiErrors": 1, "claudeCompactions": 1})
        self.assertEqual(by["review-1"]["components"], {"codexResponses": 2, "codexErrors": 2, "codexCompactions": 1})
        self.assertEqual(by["review-1"]["requestsByModel"], {"gpt-6.3-astra": 2})
        self.assertEqual(by["review-2"]["components"], {"codexTokenCounts": 2, "codexErrors": 0, "codexCompactions": 0})
        self.assertEqual(by["review-1"]["usageTag"], "fleetd-session/review-1")
        self.assertEqual(by["review-1"]["codexThread"], "0199-thread")
        self.assertEqual((by["review-1"]["model"], by["review-1"]["effort"]), ("gpt-6.3-astra", "high"))
        manifest = json.loads((self.out / "manifest.json").read_text())
        self.assertEqual(manifest["counting"], roster["counting"])
        self.assertEqual(set(manifest["roles"]), {"lead", "writer", "reviewer", "screen", "auxiliary", "assistant", "plain"})

    def test_the_roster_is_written_on_gaps_with_no_count_for_a_gapped_session(self):
        standard(self.node)
        self.node.session("writer-2", title="T15: Lost", order="W7", mcp="writer")
        with self.assertRaises(bench_sessions.Gaps):
            bench_sessions.collect(self.node.home, "W7", self.out)
        roster = json.loads((self.out / "sessions.json").read_text())
        self.assertFalse(roster["complete"])
        by = {s["sessionId"]: s for s in roster["sessions"]}
        self.assertIsNone(by["writer-2"]["requests"])
        self.assertIsNone(by["writer-2"]["requestsInWindow"])
        self.assertEqual(by["writer-1"]["requests"], 0)

    def test_cli_and_import_print_nothing_secret(self):
        standard(self.node)
        imported = subprocess.run([sys.executable, "-I", "-c", "import sys; sys.path.insert(0, sys.argv[1]); import bench_sessions",
                                   str(HERE)], capture_output=True, text=True, check=True)
        self.assertEqual((imported.stdout, imported.stderr), ("", ""))
        run = subprocess.run([sys.executable, "-I", str(HERE / "bench_sessions.py"), str(self.node.home), "W7", str(self.out)],
                             capture_output=True, text=True)
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertEqual(run.stdout, "copied 6 files of 4 sessions\n")
        self.assertNotIn("dispatch", run.stdout + run.stderr)


if __name__ == "__main__":
    unittest.main()
