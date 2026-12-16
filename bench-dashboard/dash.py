#!/usr/bin/env python3
"""Redesigned live ADE bench dashboard. Read-only. Reuses server.py's sources and probes; adds per-arm burn series.
Never emits keys, raw session ids or user agents: keys appear only as the first 8 hex of their sha256, mapped to arm names."""
import json, sys, threading, time
from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import server as S  # noqa: E402
import feed

HERE = Path(__file__).resolve().parent
PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8794
BUCKET_MS = 300_000          # 5-minute buckets
SPAN_MS = 8 * 3_600_000      # last 8 hours
FONTS = {p.name: p.read_bytes() for p in (HERE / 'fonts').glob('*.woff2')}

snap = {'body': None, 'at': 0.0}
lock = threading.Lock()
# server.usage() ran 541 queries (about 18 s) per snapshot and the page reads none of its output; burn() below is what the page shows.
S.usage = lambda src, trials: {'arms': [], 'tagAny24h': None, 'proxy5m': None}


def arm_of(label, arms):
    for a in sorted(arms, key=len, reverse=True):
        if label == a or label.startswith(a + ' ') or label.startswith(a + ':') or label.startswith(a + ' ('):
            return a
    return None


def burn(src):
    """Input + output tokens per 5 minutes over the last 8 hours, per arm key (aggregates only)."""
    now = int(time.time() * 1000)
    end = now - now % BUCKET_MS + BUCKET_MS          # end of the current bucket
    start = end - SPAN_MS
    n = SPAN_MS // BUCKET_MS
    c = S.db()
    try:
        keys = {}
        for (k,) in c.execute('select distinct api_key from requests where ts>=?', (start,)):
            keys[k] = S.h8(k or '')
        per, last = {}, {}
        for k, b, t, r in c.execute('select api_key, (ts-?)/?, coalesce(sum(input_tokens),0)+coalesce(sum(output_tokens),0), count(*)'
                                    ' from requests where ts>=? group by 1, 2', (start, BUCKET_MS, start)):
            h = keys.get(k)
            if h is None or h == src['personalKeyHash']:
                continue
            label = src['keyLabels'].get(h)
            arm = arm_of(label, src['arms']) if label else None
            name = arm or 'QA relay, other keys'
            s = per.setdefault(name, {'tok': [0] * n, 'req': [0] * n})
            if 0 <= b < n:
                s['tok'][b] += t; s['req'][b] += r
        # last request per arm key, any age (7 days)
        for k, ts in c.execute('select api_key, max(ts) from requests where ts>? group by 1', (now - 7 * 86_400_000,)):
            h = S.h8(k or '')
            if h == src['personalKeyHash']:
                continue
            label = src['keyLabels'].get(h)
            arm = arm_of(label, src['arms']) if label else None
            if arm:
                last[arm] = max(last.get(arm, 0), ts)
        return {'start': start, 'bucketMs': BUCKET_MS, 'series': per, 'lastCall': last}
    finally:
        c.close()


def build(current, pending):
    src = S.load_sources()
    src['feed'], src['index']['rows'] = current
    src['artifacts'].pop('qa/bench-dev-dashboard', None)
    for item in src['containment']:
        if item['scope'] == 'Dev schedule':
            item['remaining'] = item['remaining'].split('. QA dev dashboard feed')[0]
    base = S.build(src)
    try:
        base['burn'] = burn(src)
    except Exception as e:
        base['burn'] = None
        base['errors'].append(f'usage.db burn: {e}'[:200])
    base['src']['events'] = src.get('events', [])
    base['src']['pending'] = pending
    base['src']['indexStale'] = src.get('indexStale')
    base['src']['feed'] = src.get('feed')
    base['armOrder'] = ['Bench', 'OpenCode', 'T3 Code', 'Zeron', 'bb', 'Orchestrator.inc', 'Synara', 'Orca', 'Diri',
                        'super.engineering', 'Capy']
    return base


def loop():
    current = feed.decode((HERE / 'dev1.json').read_bytes(), (feed.V1 + '\n').encode())
    while True:
        started = time.monotonic()
        try:
            current, pending = feed.refresh(current)
            body = json.dumps(build(current, pending), allow_nan=False).encode()
            with lock:
                snap['body'] = body
        except Exception as error:
            print('snapshot error', type(error).__name__, file=sys.stderr, flush=True)
        time.sleep(max(1, 30 - (time.monotonic() - started)))


def refresher():
    import subprocess
    while True:
        try:
            subprocess.run([sys.executable, '-I', HERE / 'benchbots.py'], stdout=subprocess.DEVNULL,
                           stderr=subprocess.DEVNULL, timeout=120)
        except (OSError, subprocess.TimeoutExpired):
            pass
        time.sleep(60)


class H(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def do_GET(self):
        p = self.path.split('?')[0]
        cache = 'no-store'
        if p == '/api/state':
            with lock:
                body = snap['body'] or b'{}'
            ctype = 'application/json'
        elif p in ('/', '/index.html'):
            body = (HERE / 'dash.html').read_bytes(); ctype = 'text/html; charset=utf-8'
        elif p.startswith('/fonts/') and p[7:] in FONTS:
            body = FONTS[p[7:]]; ctype = 'font/woff2'; cache = 'max-age=86400'
        else:
            self.send_error(404); return
        self.send_response(200)
        self.send_header('Content-Type', ctype)
        self.send_header('Cache-Control', cache)
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)


if __name__ == '__main__':
    threading.Thread(target=S.gh_loop, daemon=True).start()
    threading.Thread(target=loop, daemon=True).start()
    threading.Thread(target=refresher, daemon=True).start()
    ThreadingHTTPServer(('127.0.0.1', PORT), H).serve_forever()
