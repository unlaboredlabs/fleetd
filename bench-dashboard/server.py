#!/usr/bin/env python3
"""Temporary live ADE bench dashboard. Read-only. Never emits keys, raw session ids or user agents."""
import hashlib, json, os, re, shutil, sqlite3, subprocess, sys, threading, time
from datetime import datetime, timezone
from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler
from pathlib import Path

HERE = Path(__file__).resolve().parent
SOURCES = HERE / 'sources.json'
DB = 'file:/home/wynn/.cpa-console/usage.db?mode=ro'
PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8787
BURST_GAP_MS = 90_000

lock = threading.Lock()
state = {'gh': {'repos': [], 'at': None, 'error': None}, 'snap': None}


def h8(key):
    return hashlib.sha256(key.encode()).hexdigest()[:8]


def load_sources():
    return json.loads(SOURCES.read_text())


def iso(ms):
    return datetime.fromtimestamp(ms / 1000, timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ') if ms else None


def parse_iso(s):
    return int(datetime.fromisoformat(s.replace('Z', '+00:00')).timestamp() * 1000) if s else None


# ---------- GitHub (Bench arm trials) ----------
def gh(args):
    out = subprocess.run(['gh', *args], capture_output=True, text=True, timeout=60)
    if out.returncode:
        raise RuntimeError("GitHub query failed")
    return json.loads(out.stdout or 'null')


def gh_loop():
    archived_cache = {}
    while True:
        try:
            org = load_sources()['githubOrg']
            repos = gh(['repo', 'list', org, '--limit', '500', '--json', 'name,id,isArchived,createdAt,pushedAt'])
            repos = [r for r in repos if r['name'].startswith('bench-')]
            out = []
            for r in repos:
                if r['isArchived'] and r['name'] in archived_cache:
                    out.append(archived_cache[r['name']]); continue
                prs = gh(['pr', 'list', '-R', f"{org}/{r['name']}", '--state', 'all', '--limit', '50',
                          '--json', 'number,state,createdAt,mergedAt,closedAt'])
                item = dict(r, prs=prs)
                if r['isArchived']:
                    archived_cache[r['name']] = item
                out.append(item)
            with lock:
                state['gh'] = {'repos': out, 'at': int(time.time() * 1000), 'error': None}
        except Exception as e:  # keep last good data
            with lock:
                state['gh']['error'] = str(e)[:200]
        time.sleep(45)


def bench_trials(repos):
    trials = []
    scored_n = 0
    for r in sorted(repos, key=lambda r: r['createdAt']):
        name = r['name']
        diag = bool(re.search(r'fixture|dev\d|-r0$|rehears|pytest', name))
        prs = r['prs']
        merged = [p for p in prs if p['state'] == 'MERGED']
        open_ = [p for p in prs if p['state'] == 'OPEN']
        closed = [p for p in prs if p['state'] == 'CLOSED']
        if merged:
            st = 'done'
        elif open_:
            st = 'running'
        elif closed or r['isArchived']:
            st = 'failed' if closed or not diag else 'ended'
        else:
            st = 'queued'
        start = parse_iso(r['createdAt'])
        end = parse_iso(merged[0]['mergedAt']) if merged else (
            parse_iso(max(p['closedAt'] for p in closed)) if closed and not open_ else None)
        if not diag:
            scored_n += 1
        trials.append({
            # Only fixture/dev names are shown; scored slugs could identify a task, so they stay opaque.
            'label': name if diag else f'trial {scored_n}',
            'diag': diag, 'state': st, 'archived': r['isArchived'], 'prs': len(prs),
            'start': start, 'end': end,
        })
    return trials


# ---------- usage db ----------
def db():
    c = sqlite3.connect(DB, uri=True, timeout=5)
    c.execute('pragma query_only=1')
    return c


def forge():
    la = open('/proc/loadavg').read().split()
    mem = {}
    for line in open('/proc/meminfo'):
        k, v = line.split(':'); mem[k] = int(v.split()[0]) * 1024
    disks = []
    seen = set()
    for m in ('/', '/home'):
        key = os.stat(m).st_dev
        if key in seen: continue
        seen.add(key)
        du = shutil.disk_usage(m)
        disks.append({'mount': m, 'used': du.used, 'total': du.total, 'free': du.free})
    procs = {'opencode': 0, 'qa adapter': 0, 'claude': 0, 'codex': 0}
    for pid in os.listdir('/proc'):
        if not pid.isdigit(): continue
        try:
            argv = open(f'/proc/{pid}/cmdline', 'rb').read().split(b'\0')
        except OSError:
            continue
        exe = os.path.basename(argv[0].decode(errors='ignore')) if argv and argv[0] else ''
        rest = b' '.join(argv[1:3])
        if exe == 'opencode': procs['opencode'] += 1
        elif exe.startswith('python') and b'adapter.py' in rest: procs['qa adapter'] += 1
        elif exe == 'claude': procs['claude'] += 1
        elif exe == 'codex': procs['codex'] += 1
    users = [l.split(':')[0] for l in open('/etc/passwd') if 'bench' in l.split(':')[0]]
    return {'load': [float(x) for x in la[:3]], 'cores': os.cpu_count(), 'procsRunnable': la[3],
            'mem': {'total': mem['MemTotal'], 'avail': mem['MemAvailable'], 'swapTotal': mem['SwapTotal'], 'swapFree': mem['SwapFree']},
            'disks': disks, 'procs': procs, 'benchUsers': users}


# ---------- snapshot ----------
def build(src):
    with lock:
        ghs = json.loads(json.dumps(state['gh']))
    trials = bench_trials(ghs['repos'])
    errors = []
    try:
        u = usage(src, trials)
    except Exception as e:
        u = {'arms': [], 'tagAny24h': None, 'proxy5m': None}; errors.append(f'usage.db: {e}'[:200])
    f = forge()
    if ghs['error']:
        errors.append('GitHub: ' + ghs['error'])
    # live gate states
    holds_open = sum(1 for h in src['integrity']['holds'] if h['state'] != 'closed')
    fixtures = [t for t in trials if 'fixture' in t['label']]
    live = {
        'isolation': ('open', 'No Bench forge user exists' if not f['benchUsers'] else f"Forge users: {', '.join(f['benchUsers'])}; deny probe receipt still needed"),
        'tags': ('open' if not u['tagAny24h'] else 'partial',
                 f"{u['tagAny24h']} requests tagged fleetd-bot/* in 24h" if u['tagAny24h'] is not None else 'usage.db unreadable'),
        'fixture': ('done' if any(t['state'] == 'done' for t in fixtures) else 'open',
                    '; '.join(f"{t['label']}: {t['state']}, {t['prs']} PR" for t in fixtures) or 'No fixture repo'),
        'holds': ('open' if holds_open else 'done', f'{holds_open} of {len(src["integrity"]["holds"])} holds open'),
    }
    gates = []
    for g in src['gates']:
        st, note = live.get(g['key'], (g.get('state', 'open'), g.get('note', '')))
        gates.append({**g, 'state': st, 'note': note})
    # arm trial counts
    counts = {a: {'queued': 0, 'running': 0, 'done': 0, 'failed': 0, 'diag': 0} for a in src['arms']}
    for t in trials:
        if t['diag']:
            counts['Bench']['diag'] += 1
        elif t['state'] in counts['Bench']:
            counts['Bench'][t['state']] += 1
    for row in src['index']['rows']:
        a = row.get('arm')
        if a in counts and row.get('state') in counts[a]:
            counts[a][row['state']] += 1
    for d in src['index']['diagnostics']:
        if d['arm'] in counts: counts[d['arm']]['diag'] += 1
    return {'now': int(time.time() * 1000), 'src': {k: src[k] for k in ('artifacts', 'refreshedAt', 'index', 'integrity', 'containment', 'arms', 'benchQueue')},
            'benchBotId': src.get('benchBotId'), 'gh': {'at': ghs['at'], 'error': ghs['error']}, 'benchTrials': trials,
            'counts': counts, 'usage': u, 'forge': f, 'gates': gates, 'errors': errors}
