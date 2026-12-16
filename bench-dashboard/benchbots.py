# Groups Bench's exclusive key's requests by fleetd-bot id (aggregates only, never key values)
# and sets benchBotId: QA-named id if sources has benchBotFromQA, else the newest bot on that key.
import sqlite3, hashlib, re, json, os, fcntl, time, sys
D = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.join(D, 'sources.json')
lk = open(os.path.join(D, '.lock'), 'w'); fcntl.flock(lk, fcntl.LOCK_EX)
src = json.load(open(SRC))
bench_hashes = {h for h, l in src['keyLabels'].items() if l.startswith('Bench')}  # Bench's exclusive key plus its matched per-attempt keys
c = sqlite3.connect('file:/home/wynn/.cpa-console/usage.db?mode=ro', uri=True); c.execute('pragma query_only=1')
now = int(time.time() * 1000)
keys = [k for (k,) in c.execute('select distinct api_key from requests where ts>?', (now - 7 * 86_400_000,))
        if hashlib.sha256((k or '').encode()).hexdigest()[:8] in bench_hashes]
g = {}
for k in keys:
    for ts, ua, m, sc, i, o, ca, t in c.execute(
            'select ts,user_agent,model,status_code,input_tokens,output_tokens,cached_tokens,total_tokens from requests where api_key=? and ts>?',
            (k, now - 7 * 86_400_000)):
        mm = re.search(r'fleetd-bot/([0-9a-f-]{36})', ua or '')
        b = mm.group(1) if mm else None
        r = g.setdefault(b, {'bot': b, 'requests': 0, 'tokens': 0, 'input': 0, 'output': 0, 'cached': 0, 'non200': 0, 'models': {}, 'first': ts, 'last': ts})
        r['requests'] += 1; r['tokens'] += t or 0; r['input'] += i or 0; r['output'] += o or 0; r['cached'] += ca or 0
        r['non200'] += sc != 200; r['models'][m] = r['models'].get(m, 0) + 1
        r['first'] = min(r['first'], ts); r['last'] = max(r['last'], ts)
bots = sorted(g.values(), key=lambda r: r['first'], reverse=True)
tagged = [r for r in bots if r['bot']]
newest = tagged[0]['bot'] if tagged else None
qa = src.get('benchBotFromQA')
bot_id = qa or newest or src.get('benchBotId')
how = ('named by QA: ' + src.get('benchBotFromQASource', '')) if qa else (
    'newest fleetd-bot tag on Bench\'s keys (QA names none)' if newest else 'no tagged request on Bench\'s key yet; last known id')
bb = {'bots': bots, 'newest': newest, 'how': how}
if src.get('benchBotId') != bot_id or src['index'].get('benchBots') != bb:
    src['benchBotId'] = bot_id; src['index']['benchBots'] = bb
    json.dump(src, open(SRC + '.bb', 'w'), indent=1); os.replace(SRC + '.bb', SRC)
