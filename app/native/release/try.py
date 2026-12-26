#!/usr/bin/env python3
"""Sees the updater work on real downloads, on Linux or macOS: try.py <old folder> <new folder> <private key, PEM>

Both folders hold what linux.sh or macos.sh made, from builds that trust that (made-up) key. Every scene installs the
old build in a folder of its own, gives it a feed on this machine, and opens it as a person would:

  new      the new build comes in; killed twice, the third start is the old build again, and the new one stays away
  cut      a download cut off half way changes nothing; whole again, it comes in
  signed   a feed signed with another key, and a file changed on the way, change nothing
  older    the new build, offered the old one with the right signature, stays
  dies     a build that shows no window is swapped back by itself
  falls    so is one that falls over right after its window
  hangs    and one that never shows any

Needs a screen (Linux: xvfb-run -a), dbus-daemon on Linux, and OpenSSL 3 as `openssl` or $OPENSSL.
"""
import concurrent.futures
import http.server
import os
import pathlib
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time

MAC = sys.platform == "darwin"
HERE = pathlib.Path(__file__).resolve().parent
OPENSSL = os.environ.get("OPENSSL", "openssl")
APP = "fleetd native.app" if MAC else "fleetd-native.AppImage"
OLD, NEW, KEY = (pathlib.Path(a).resolve() for a in sys.argv[1:4])
MACHINE = (NEW / "machine").read_text().strip()


def run(*args, **more):
    return subprocess.run([str(a) for a in args], check=True, stdout=subprocess.PIPE, text=True, **more).stdout


def program(app):
    return app / "Contents/MacOS/fleetd-native" if MAC else app


def clean():
    return {k: v for k, v in os.environ.items() if not k.startswith("FLEETD_NATIVE_") and k not in ("APPIMAGE", "APPDIR")}


def version(app):
    return run(program(app), "--fleetd-update", "try", env=clean()).split()[-1]


def app_of(folder):
    return folder / APP if MAC else next(folder.glob("*.AppImage"))


def copy(app, to):
    if to.is_dir():
        shutil.rmtree(to)
    to.unlink(missing_ok=True)
    run("cp", "-Rp", app, to)


def wait(what, said, within=30):
    until = time.monotonic() + within
    while time.monotonic() < until:
        got = what()
        if got:
            return got
        time.sleep(0.1)
    raise AssertionError(f"not within {within} s: {said}")


class Feed:
    """A folder on 127.0.0.1. `cut`: every file but the feed ends half way."""

    def __init__(self, folder):
        self.folder, self.cut, self.asked = folder, False, []
        feed = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                feed.asked.append(self.path)
                file = feed.folder / self.path[1:]
                if not file.is_file():
                    return self.send_error(404)
                data = file.read_bytes()
                self.send_response(200)
                self.send_header("content-length", str(len(data)))
                self.end_headers()
                self.wfile.write(data[: len(data) // 2] if feed.cut and self.path != "/latest" else data)

            def log_message(self, *_):
                pass

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server.server_port}/latest"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def offer(self, version, file, key):
        """The one build that is out from now on."""
        for old in self.folder.iterdir():
            old.unlink()
        ending = "tar.xz" if MAC else "AppImage"
        name = f"fleetd-native-{version}-{MACHINE}.{ending}"
        shutil.copy(file, self.folder / name)
        run(HERE / "feed.sh", version, self.folder, key, env={**os.environ, "OPENSSL": OPENSSL})
        return self.folder / name


class Scene:
    def __init__(self, name):
        self.name = name
        self.dir = pathlib.Path(tempfile.mkdtemp(prefix=f"fleetd-try-{name}-")).resolve()
        for sub in ("feed", "Apps", "share", "run"):
            (self.dir / sub).mkdir(mode=0o700)
        if MAC:
            # Nobody is here to answer whether the app should move to Applications.
            (self.dir / "data").mkdir(mode=0o700)
            (self.dir / "data/stays-outside-applications").touch()
        self.app = self.dir / "Apps" / APP
        self.update = self.dir / "data/update"
        self.feed = Feed(self.dir / "feed")
        self.starts = 0
        self.pids = set()
        if not MAC:
            # A login of its own: where a running app says it is the one, and a bus that ends with this scene, not another.
            self.session = {**clean(), "XDG_DATA_HOME": str(self.dir / "share"), "XDG_RUNTIME_DIR": str(self.dir / "run")}
            bus = f"unix:path={self.dir}/run/bus"
            subprocess.Popen(["dbus-daemon", "--session", "--nofork", f"--address={bus}"], env=self.session, stderr=subprocess.DEVNULL)
            self.session["DBUS_SESSION_BUS_ADDRESS"] = bus
        copy(app_of(OLD), self.app)
        assert version(self.app) == OLD_VERSION

    def say(self, text):
        print(f"{time.monotonic() - BEGAN:5.1f}s {self.name:7} {text}", flush=True)

    def open(self):
        """As a double click would. Returns the file that start writes to: it may only be there to swap builds."""
        self.starts += 1
        ready = self.dir / f"ready-{self.starts}"
        ours = {
            "FLEETD_NATIVE_HOME": self.dir / "data",
            "FLEETD_NATIVE_FEED": self.feed.url,
            "FLEETD_NATIVE_READY": ready,
        }
        if MAC:
            env = [a for k, v in ours.items() for a in ("--env", f"{k}={v}")]
            run("/usr/bin/open", "-n", *env, self.app)
        else:
            env = {**self.session, **{k: str(v) for k, v in ours.items()}}
            with open(self.dir / "log", "a") as log:
                subprocess.Popen([self.app], env=env, stdout=log, stderr=log, start_new_session=True)
        return ready

    def shows(self, ready, within=30):
        """That start shows a window; its process."""
        wait(lambda: ready.exists() and "ready" in ready.read_text().split("\n"), f"a window ({ready.name})", within)
        pid = int(ready.read_text().split()[1])
        self.pids.add(pid)
        return pid

    def alive(self, pid):
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return False
        stat = pathlib.Path(f"/proc/{pid}/stat")
        return MAC or stat.exists() and stat.read_text().rsplit(")", 1)[1].split()[0] != "Z"

    def kill(self, pid):
        os.kill(pid, signal.SIGKILL)
        wait(lambda: not self.alive(pid), "the app ends")

    def state(self):
        file = self.update / "state"
        return file.read_text() if file.exists() else ""

    def waiting(self):
        return (self.update / "next/feed").exists()

    def looked(self):
        """The app has asked for the feed once more, and is done with what it said."""
        before = self.feed.asked.count("/latest")

        def done():
            if self.feed.asked.count("/latest") > before and not (self.update / "part").exists():
                time.sleep(1)
                return not (self.update / "part").exists()

        return lambda: wait(done, "a look at the feed")

    def back(self):
        """The old build is in its place again, open, and knows which one to leave alone."""
        wait(lambda: f"back-from {NEW_VERSION}" in self.state(), "it goes back", 90)
        wait(lambda: version(self.app) == OLD_VERSION, "the old build is back")
        assert f"skip {NEW_VERSION}" in self.state(), self.state()
        wait(self.running, "the old build is open")

    def running(self):
        """Something holds the app's lock."""
        import fcntl

        with open(self.update / "lock") as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                return True
        return False

    def end(self):
        # Everything this scene started has its folder in its environment or on its command line.
        for _ in range(3):
            for pid in self.ours():
                try:
                    os.kill(pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
        self.feed.server.shutdown()
        for _ in range(20):
            shutil.rmtree(self.dir, ignore_errors=True)
            if not self.dir.exists():
                break
            time.sleep(0.1)

    def ours(self):
        mark = str(self.dir)
        if MAC:
            lines = run("ps", "-Ewwxo", "pid=,command=").splitlines()
            return [int(l.split()[0]) for l in lines if mark in l and int(l.split()[0]) != os.getpid()]
        found = []
        for proc in pathlib.Path("/proc").iterdir():
            try:
                if proc.name.isdigit() and int(proc.name) != os.getpid() and mark in (proc / "environ").read_text(errors="replace"):
                    found.append(int(proc.name))
            except OSError:
                pass
        return found


def goes_in(s):
    """The old build runs, gets the new one, and the next start opens it."""
    pid = s.shows(s.open())
    wait(s.waiting, "the update waits")
    assert version(s.app) == OLD_VERSION, "nothing changes under a running app"
    s.kill(pid)
    s.open()
    return s.shows(s.update / "ready")


def new(s):
    s.feed.offer(NEW_VERSION, UPDATE, KEY)
    pid = goes_in(s)
    assert version(s.app) == NEW_VERSION
    assert MAC or (s.dir / "data").stat().st_mode & 0o777 == 0o700, "what the app makes for itself is this user's alone"
    s.say(f"{OLD_VERSION} opened, was given {NEW_VERSION}, and the next start is {NEW_VERSION}")
    time.sleep(12)
    assert s.alive(pid) and "back-from" not in s.state(), s.state()
    s.kill(pid)
    pid = s.shows(s.open())
    assert version(s.app) == NEW_VERSION, "one bad run is forgiven"
    s.kill(pid)
    s.open()
    s.back()
    s.say(f"killed twice: the third start is {OLD_VERSION} again")
    s.looked()()
    assert not s.waiting(), "what didn't work is not downloaded again"
    s.say(f"{NEW_VERSION} is still in the feed and is left alone")


def cut(s):
    s.feed.offer(NEW_VERSION, UPDATE, KEY)
    s.feed.cut = True
    looked = s.looked()
    pid = s.shows(s.open())
    looked()
    assert not s.waiting() and s.alive(pid) and version(s.app) == OLD_VERSION
    s.say(f"cut off half way: {OLD_VERSION} runs on, nothing is kept")
    s.kill(pid)
    s.feed.cut = False
    goes_in(s)
    assert version(s.app) == NEW_VERSION
    s.say(f"whole: {NEW_VERSION} is in")


def signed(s):
    stranger = s.dir / "stranger.pem"
    run(OPENSSL, "genpkey", "-algorithm", "ed25519", "-out", stranger)
    s.feed.offer(NEW_VERSION, UPDATE, stranger)
    looked = s.looked()
    pid = s.shows(s.open())
    looked()
    assert not s.waiting() and s.alive(pid) and len(s.feed.asked) == 1, "nothing is downloaded on a stranger's word"
    s.say("a feed signed with another key: nothing is downloaded")
    s.kill(pid)
    file = s.feed.offer(NEW_VERSION, UPDATE, KEY)
    data = bytearray(file.read_bytes())
    data[len(data) // 2] ^= 1
    file.write_bytes(data)
    looked = s.looked()
    pid = s.shows(s.open())
    looked()
    assert len(s.feed.asked) == 3 and not s.waiting() and s.alive(pid) and version(s.app) == OLD_VERSION
    s.say(f"a file with one bit changed: thrown away, {OLD_VERSION} runs on")


def older(s):
    copy(app_of(NEW), s.app)
    s.feed.offer(OLD_VERSION, OLD_UPDATE, KEY)
    looked = s.looked()
    pid = s.shows(s.open())
    looked()
    assert not s.waiting() and s.alive(pid) and len(s.feed.asked) == 1, s.feed.asked
    s.kill(pid)
    s.shows(s.open())
    assert version(s.app) == NEW_VERSION
    s.say(f"{NEW_VERSION} is offered {OLD_VERSION}, signed with the right key: nothing is downloaded, {NEW_VERSION} runs on")


def bad(how):
    def scene(s):
        s.feed.offer(NEW_VERSION, bad_build(how, s.dir / "bad"), KEY)
        pid = s.shows(s.open())
        wait(s.waiting, "the update waits")
        s.kill(pid)
        began = time.monotonic()
        s.open()
        s.back()
        s.say(f"a build that {how}: {OLD_VERSION} is back by itself after {time.monotonic() - began:.0f} s")

    return scene


def bad_build(how, folder):
    """An update as ours are, with a program that doesn't work."""
    folder.mkdir()
    env = {**os.environ, "BAD_VERSION": NEW_VERSION, "BAD_HOW": how}
    run("rustc", "-O", "--edition=2024", HERE / "bad.rs", "-o", folder / "fleetd-native", env=env, cwd=HERE)
    (folder / "machine").write_text(MACHINE)
    (folder / "licences.txt").write_text("none\n")
    if MAC:
        run(HERE / "macos.sh", "app", NEW_VERSION, folder)
        run(HERE / "macos.sh", "update", NEW_VERSION, folder)
        return next(folder.glob("*.tar.xz"))
    runtime = next(NEW.glob("runtime-*"))
    run(HERE / "linux.sh", NEW_VERSION, folder, env={**os.environ, "FLEETD_NATIVE_RUNTIME": str(runtime)})
    return next(folder.glob("*.AppImage"))


SCENES = {
    "new": new, "cut": cut, "signed": signed, "older": older,
    "dies": bad("dies"), "falls": bad("falls"), "hangs": bad("hangs"),
}
BEGAN = time.monotonic()
OLD_VERSION, NEW_VERSION = version(app_of(OLD)), version(app_of(NEW))
OLD_UPDATE, UPDATE = (next(f.glob("*.tar.xz" if MAC else "*.AppImage")) for f in (OLD, NEW))


def play(name):
    s = Scene(name)
    try:
        SCENES[name](s)
        return None
    except Exception as e:
        log = s.dir / "log"
        s.say(f"FAILED: {e!r}\nstate: {s.state()!r}\nasked: {s.feed.asked}\n{log.read_text()[-2000:] if log.exists() else ''}")
        return name
    finally:
        s.end()


wanted = sys.argv[4:] or list(SCENES)
with concurrent.futures.ThreadPoolExecutor(3) as pool:
    failed = [name for name in pool.map(play, wanted) if name]
print("failed: " + ", ".join(failed) if failed else f"all {len(wanted)} scenes passed", f"({time.monotonic() - BEGAN:.0f} s)")
sys.exit(bool(failed))
