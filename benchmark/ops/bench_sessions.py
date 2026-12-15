#!/usr/bin/env python3
"""Copy every session transcript of one fleetd order verbatim out of a node home.

Usage: python3 -I bench_sessions.py NODE_HOME ORDER_ID DESTINATION [--project PROJECT_ID]

Where the node keeps what (fleetd/src/node):
- `<node home>/sessions.sqlite`, table `sessions` (sessions/store.ts): `id` is the fleetd thread id (the
  `fleetd-session` usage tag), `summary` JSON has `model`, `effort`, `leadModel`, `title` (a task's is
  "T<n>: <title>", hub/tasks/index.ts), `createdAt`, `updatedAt`; `local` JSON has `role`
  (lead|worker|assistant|plain), `orderId` (every task session: writers, reviewers, train reviewers, screen
  checks), `configDir` (the Claude config dir it runs in), `cwd`, `hosted`, `started`, `desktopStart`.
  Leads are bot-wide threads with no `orderId`.
- `<node home>/sessions/<id>/mcp-servers.json` `role`: writer, reviewer or lead (actions/mcp.ts).
- Claude Code: `<configDir>/projects/<cwd, non-alphanumerics as "-">/<id>.jsonl` (sessions/state.ts
  claudeSessionFile; the node passes its own session id as `--session-id`/`--resume`, runner/claude_spec.ts).
- Codex: CODEX_HOME is `<node home>/sessions/<id>/codex` (sessions/index.ts), rollouts under its
  `sessions/YYYY/MM/DD/rollout-<time>-<codex thread>.jsonl`; `<node home>/sessions/<id>/codex-thread`
  names the current thread (runner/host/session.ts). A session moved to another account starts a new
  thread, so every rollout in its home is copied.

Reads node_home only, never follows a symlink below it (or below a session's Claude config dir, which must
be a symlink-free directory of node_home's owner), needs no network and writes only inside DESTINATION,
which must not exist yet. A session whose transcript is missing is a gap: the manifest records it and the
CLI exits 3 (collect raises Gaps). No import side effects and nothing printed but counts.
"""

import datetime
import hashlib
import json
import os
import re
import shutil
import sqlite3
import stat
import sys
from pathlib import Path
from urllib.parse import quote

FORMAT = "fleetd-bench-sessions/1"
ORDER = re.compile(r"W[1-9][0-9]*")
SESSION = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{0,127}")
TASK = re.compile(r"(T[1-9][0-9]*): ")
DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
FILE_FLAGS = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC
CHUNK = 1 << 20


class Gaps(Exception):
    """Some session's transcript is missing; `manifest` (also written to the destination) lists each gap."""

    def __init__(self, manifest):
        super().__init__(f"{len(manifest['gaps'])} transcript gap(s)")
        self.manifest = manifest


class Root:
    """A directory opened once; everything below it is reached one component at a time without symlinks."""

    def __init__(self, path):
        self.path = path
        self.fd = os.open(path, DIR_FLAGS)

    def close(self):
        os.close(self.fd)

    def _dir(self, parts):
        fd = os.dup(self.fd)
        try:
            for part in parts:
                if part in ("", ".", "..") or "/" in part:
                    raise FileNotFoundError(part)
                child = os.open(part, DIR_FLAGS, dir_fd=fd)
                os.close(fd)
                fd = child
            return fd
        except BaseException:
            os.close(fd)
            raise

    def listdir(self, *parts):
        """[(name, is_dir, is_file)] of a directory below the root, without following symlinks; [] when absent."""
        try:
            fd = self._dir(parts)
        except (FileNotFoundError, NotADirectoryError, OSError):
            return []
        try:
            with os.scandir(fd) as entries:
                return sorted((e.name, e.is_dir(follow_symlinks=False), e.is_file(follow_symlinks=False)) for e in entries)
        finally:
            os.close(fd)

    def open(self, *parts):
        """A read fd of a regular file below the root, or None when absent; a symlink anywhere is absent."""
        try:
            parent = self._dir(parts[:-1])
        except OSError:
            return None
        try:
            fd = os.open(parts[-1], FILE_FLAGS, dir_fd=parent)
        except OSError:
            return None
        finally:
            os.close(parent)
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            os.close(fd)
            return None
        os.set_blocking(fd, True)
        return fd

    def text(self, *parts):
        fd = self.open(*parts)
        if fd is None:
            return None
        with os.fdopen(fd, "rb") as stream:
            return stream.read(1 << 16).decode("utf-8", "replace")


def _rows(home, destination):
    """The sessions table, read-only. A WAL the read-only open can't use (a read-only filesystem without a
    usable -shm) is read from a copy in destination/.store, removed afterwards."""
    for name in ("sessions.sqlite", "sessions.sqlite-wal"):
        try:
            mode = os.lstat(os.path.join(home.path, name)).st_mode
        except FileNotFoundError:
            if name == "sessions.sqlite":
                raise
            continue
        if not stat.S_ISREG(mode):
            raise ValueError(name + " is not a regular file")
    query = "SELECT id, project_id, summary, local FROM sessions ORDER BY id"
    try:
        db = sqlite3.connect("file:" + quote(os.path.join(home.path, "sessions.sqlite")) + "?mode=ro", uri=True)
        try:
            return db.execute(query).fetchall()
        finally:
            db.close()
    except sqlite3.Error:
        if destination is None:
            raise
    store = os.path.join(destination, ".store")
    os.mkdir(store, 0o700)
    try:
        for name in ("sessions.sqlite", "sessions.sqlite-wal"):
            fd = home.open(name)
            if fd is None:
                continue
            out = os.open(os.path.join(store, name), os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
            with os.fdopen(fd, "rb") as src, os.fdopen(out, "wb") as dst:
                shutil.copyfileobj(src, dst, CHUNK)
        db = sqlite3.connect("file:" + quote(os.path.join(store, "sessions.sqlite")), uri=True)
        try:
            return db.execute(query).fetchall()
        finally:
            db.close()
    finally:
        shutil.rmtree(store)


def _config_root(path, owner):
    """A session's Claude config dir, only when absolute, symlink-free and owned by node_home's owner."""
    if not isinstance(path, str) or not os.path.isabs(path) or os.path.realpath(path) != os.path.normpath(path):
        return None
    try:
        info = os.lstat(path)
    except OSError:
        return None
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != owner:
        return None
    return Root(os.path.normpath(path))


def _kind(home, sid, local):
    role = local.get("role") or "plain"
    if role != "worker":
        return role
    if local.get("desktopStart"):
        return "screens"
    try:
        mcp_role = json.loads(home.text("sessions", sid, "mcp-servers.json") or "{}").get("role")
    except ValueError:
        mcp_role = None
    return mcp_role if mcp_role in ("writer", "reviewer") else "worker"


def _claude_files(root, sid):
    """Its transcript in any projects/<dir>/, and the subagent transcripts beside it."""
    found = []
    for name, is_dir, _ in root.listdir("projects"):
        if not is_dir:
            continue
        for entry, _, is_file in root.listdir("projects", name):
            if entry == sid + ".jsonl" and is_file:
                found.append(dict(kind="claude", parts=("projects", name, entry), primary=True))
        for entry, _, is_file in root.listdir("projects", name, sid, "subagents"):
            if entry.endswith(".jsonl") and is_file:
                found.append(dict(kind="claude-subagent", parts=("projects", name, sid, "subagents", entry)))
    return found


def _codex_files(home, sid):
    thread = (home.text("sessions", sid, "codex-thread") or "").strip()
    found = []

    def walk(parts):
        for name, is_dir, is_file in home.listdir(*parts):
            if is_dir:
                walk(parts + (name,))
            elif is_file and name.startswith("rollout-") and name.endswith(".jsonl"):
                found.append(dict(kind="codex-rollout", parts=parts + (name,),
                                  primary=bool(thread) and name.endswith("-" + thread + ".jsonl")))

    for top in ("sessions", "archived_sessions"):
        walk(("sessions", sid, "codex", top))
    return thread, found


def _source(root, parts):
    return os.path.join(root.path, *parts)


def plan(node_home, order_id, project_id=None, *, _destination=None):
    """What collect would copy, without copying: (sessions, gaps, meta). Each session's `files` hold
    `source` paths; each is opened again by collect without following symlinks."""
    if not isinstance(order_id, str) or not ORDER.fullmatch(order_id):
        raise ValueError("order_id must match W[1-9][0-9]*")
    home = Root(os.path.realpath(node_home))
    roots = {}
    try:
        owner = os.fstat(home.fd).st_uid
        rows = []
        for sid, pid, summary, local in _rows(home, _destination):
            summary, local = json.loads(summary), json.loads(local)
            if project_id is not None and pid != project_id:
                continue
            rows.append((sid, pid, summary, local))
        order = [r for r in rows if r[3].get("orderId") == order_id]
        gaps = []
        meta = dict(orderId=order_id, projectId=project_id, nodeHome=home.path)
        if not order:
            gaps.append(dict(sessionId=None, reason="no session of this order on this node"))
            return [], gaps, dict(meta, window=None, lead=None)
        window = dict(start=min(r[2]["createdAt"] for r in order), end=max(r[2]["updatedAt"] for r in order))
        projects = {r[1] for r in order}
        leads = [r for r in rows if r[3].get("role") == "lead" and r[1] in projects
                 and r[2]["createdAt"] <= window["end"] and r[2]["updatedAt"] >= window["start"]]
        meta.update(window=window, lead=(
            "Leads are bot-wide threads with no order id on the node. Each lead session of the order's projects "
            "that overlaps the window (earliest createdAt to latest updatedAt of the order's sessions) is copied "
            "whole, plus a lead-window file of its lines time-stamped inside the window."))
        if not leads:
            gaps.append(dict(sessionId=None, reason="no lead session of the order's projects overlaps its window"))
        sessions = []
        for (sid, pid, summary, local), scope in [(r, "order") for r in order] + [(r, "bot-wide-lead") for r in leads]:
            if not SESSION.fullmatch(sid):
                gaps.append(dict(sessionId=sid, reason="session id is not a plain name"))
                continue
            title = summary.get("title") or ""
            task = TASK.match(title)
            record = dict(sessionId=sid, projectId=pid, scope=scope, role=_kind(home, sid, local),
                          nodeRole=local.get("role") or "plain", taskId=task[1] if task else None, title=title,
                          model=summary.get("model"), effort=summary.get("effort"), leadModel=summary.get("leadModel"),
                          profile=local.get("profile"), status=summary.get("status"),
                          createdAt=summary.get("createdAt"), updatedAt=summary.get("updatedAt"), files=[])
            sessions.append(record)
            if local.get("hosted"):
                gaps.append(dict(sessionId=sid, reason="ran on a hosted computer; its transcript is not on this node"))
                continue
            thread, codex = _codex_files(home, sid)
            for f in codex:
                record["files"].append(dict(f, source=_source(home, f["parts"]), root="node"))
            if thread:
                record["codexThread"] = thread
            claude = []
            config = local.get("configDir")
            if config not in roots:
                roots[config] = _config_root(config, owner)
            if roots[config] is not None:
                claude = _claude_files(roots[config], sid)
                for f in claude:
                    record["files"].append(dict(f, source=_source(roots[config], f["parts"]), root=config))
            codex_home = any(n == "codex" and d for n, d, _ in home.listdir("sessions", sid))
            acp = home.open("sessions", sid, "agy-session")
            if acp is not None:
                os.close(acp)
            model = str(summary.get("model") or "")
            claude_expected = model.startswith("claude") or not (codex_home or acp is not None)
            record["runner"] = "codex" if codex_home and not claude else "acp" if acp is not None and not claude else "claude"
            if not record["files"] and not local.get("started"):
                record["note"] = "never started: no transcript expected"
                continue
            if codex_home and thread and not any(f.get("primary") for f in codex):
                gaps.append(dict(sessionId=sid, reason="codex thread named in codex-thread has no rollout file",
                                 source=_source(home, ("sessions", sid, "codex", "sessions"))))
            if codex_home and not codex:
                gaps.append(dict(sessionId=sid, reason="codex home holds no rollout file",
                                 source=_source(home, ("sessions", sid, "codex"))))
            if acp is not None and not codex and not claude:
                gaps.append(dict(sessionId=sid, reason="ACP runner: no local transcript mapping"))
            if claude_expected and not claude:
                gaps.append(dict(sessionId=sid, reason="claude transcript not found" + (
                    "" if roots[config] else " (config dir missing, symlinked or not the node owner's)"),
                    source=os.path.join(str(config), "projects", "*", sid + ".jsonl")))
        return sessions, gaps, meta
    finally:
        home.close()
        for root in roots.values():
            if root is not None:
                root.close()


def _open_source(f, node_home):
    root = Root(os.path.realpath(node_home) if f["root"] == "node" else f["root"])
    try:
        return root.open(*f["parts"])
    finally:
        root.close()


def _create(dest_fd, name):
    fd = os.open(name, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600, dir_fd=dest_fd)
    os.fchmod(fd, 0o600)
    return os.fdopen(fd, "wb")


def _in_window(line, window, last):
    try:
        at = json.loads(line).get("timestamp")
    except (ValueError, AttributeError):
        at = None
    if not isinstance(at, str):
        return last
    at = _instant(at)
    return at is not None and _instant(window["start"]) <= at <= _instant(window["end"])


def _instant(text):
    try:
        at = datetime.datetime.fromisoformat(text.replace("Z", "+00:00"))
    except (TypeError, ValueError):
        return None
    return at if at.tzinfo else at.replace(tzinfo=datetime.timezone.utc)


def collect(node_home, order_id, destination, project_id=None):
    """Copy every transcript of order_id's sessions (and its bot-wide lead's) into destination, a new 0700
    directory: 000001.jsonl… (0600) and manifest.json. Returns the manifest; raises Gaps after writing it
    when any session's transcript is missing."""
    if not isinstance(order_id, str) or not ORDER.fullmatch(order_id):
        raise ValueError("order_id must match W[1-9][0-9]*")
    destination = os.path.abspath(destination)
    os.mkdir(destination, 0o700)
    os.chmod(destination, 0o700)
    dest_fd = os.open(destination, DIR_FLAGS)
    try:
        sessions, gaps, meta = plan(node_home, order_id, project_id, _destination=destination)
        number = 0
        for record in sessions:
            files = record.pop("files")
            record["files"] = []
            for f in files:
                fd = _open_source(f, node_home)
                if fd is None:
                    gaps.append(dict(sessionId=record["sessionId"], reason="transcript vanished or became a symlink",
                                     source=f["source"]))
                    continue
                number += 1
                name = f"{number:06d}.jsonl"
                digest, size, window_lines = hashlib.sha256(), 0, []
                keep = record["scope"] == "bot-wide-lead" and f.get("primary")
                last = False
                with os.fdopen(fd, "rb") as src, _create(dest_fd, name) as dst:
                    for line in src:
                        dst.write(line)
                        digest.update(line)
                        size += len(line)
                        if keep:
                            last = _in_window(line, meta["window"], last)
                            if last:
                                window_lines.append(line)
                    dst.flush()
                    os.fsync(dst.fileno())
                entry = dict(file=name, kind=f["kind"], source=f["source"], sha256=digest.hexdigest(), bytes=size)
                if f.get("primary"):
                    entry["primary"] = True
                record["files"].append(entry)
                if keep:
                    number += 1
                    excerpt = f"{number:06d}.jsonl"
                    with _create(dest_fd, excerpt) as dst:
                        dst.writelines(window_lines)
                        dst.flush()
                        os.fsync(dst.fileno())
                    joined = b"".join(window_lines)
                    record["files"].append(dict(file=excerpt, kind="lead-window", of=name, window=meta["window"],
                                                sha256=hashlib.sha256(joined).hexdigest(), bytes=len(joined)))
        manifest = dict(format=FORMAT, **meta, collectedAt=datetime.datetime.now(datetime.timezone.utc).isoformat(),
                        complete=not gaps, sessions=sessions, gaps=gaps)
        with _create(dest_fd, "manifest.json") as out:
            out.write(json.dumps(manifest, indent=2, ensure_ascii=False).encode("utf-8") + b"\n")
            out.flush()
            os.fsync(out.fileno())
        os.fsync(dest_fd)
    finally:
        os.close(dest_fd)
    if gaps:
        raise Gaps(manifest)
    return manifest


def main(argv=None):
    args = list(sys.argv[1:] if argv is None else argv)
    project = None
    if "--project" in args:
        at = args.index("--project")
        project = args[at + 1] if at + 1 < len(args) else ""
        del args[at:at + 2]
    if len(args) != 3 or project == "":
        print("usage: bench_sessions.py NODE_HOME ORDER_ID DESTINATION [--project PROJECT_ID]", file=sys.stderr)
        return 2
    node_home, order_id, destination = args
    try:
        manifest = collect(Path(node_home), order_id, Path(destination), project)
    except Gaps as gaps:
        m = gaps.manifest
        print(f"copied {sum(len(s['files']) for s in m['sessions'])} files of {len(m['sessions'])} sessions; "
              f"{len(m['gaps'])} gaps (see manifest.json)", file=sys.stderr)
        return 3
    except (OSError, ValueError, sqlite3.Error) as error:
        print(f"failed: {type(error).__name__}", file=sys.stderr)
        return 1
    print(f"copied {sum(len(s['files']) for s in manifest['sessions'])} files of {len(manifest['sessions'])} sessions")
    return 0


if __name__ == "__main__":
    sys.exit(main())
