import hashlib
import json
import os
import stat
from collections import Counter
from datetime import datetime
from pathlib import Path

DIRECTORY = Path('/tmp/ade-bench-feed')
V1 = '513d2cb9b4f689f6946ab49f470943309ead4cb3a1c3a21883fee3c321c7ace6'
ARMS = {'fleetd': 'Bench', 'opencode': 'OpenCode', 't3': 'T3 Code', 'zeron': 'Zeron', 'bb': 'bb',
        'ao': 'Orchestrator.inc', 'synara': 'Synara', 'orca': 'Orca', 'diri': 'Diri',
        'super': 'super.engineering', 'capy': 'Capy'}
STATES = {'running', 'passed', 'failed', 'voided', 'retired', 'queued', 'deferred'}


def cutoff(value):
    stamp = datetime.fromisoformat(value.replace('Z', '+00:00'))
    if stamp.tzinfo is None:
        raise ValueError
    return stamp


def attempt(row):
    matched = row.get('usage_matched') is True
    integrity = row.get('integrity')
    notes = [row.get('reason'), 'integrity: ' + integrity if integrity else None,
             None if matched else 'arm tokens not matched']
    kind = 'slot' if row['state'] in ('queued', 'deferred') else 'attempt'
    return dict(kind=kind, slot=row['slot'], attempt=row.get('attempt') if kind == 'slot' else row['attempt'], arm=ARMS[row['arm']],
                task=row.get('task'), state='done' if row['state'] == 'passed' else row['state'],
                start=row.get('start'), end=row.get('end'), otmS=row.get('order_to_merge_s'),
                otpS=row.get('order_to_pass_s'), tokIn=row.get('tokens_in') if matched else None,
                tokOut=row.get('tokens_out') if matched else None, tokCache=row.get('tokens_cached') if matched else None,
                matched=matched, rounds=row.get('rounds'), hidden=row.get('hidden'), integrity=integrity,
                reason=row.get('reason'), note='; '.join(note for note in notes if note))


def decode(raw, checksum, previous=None):
    digest = hashlib.sha256(raw).hexdigest()
    if checksum != (digest + '\n').encode():
        raise RuntimeError('SHA-256 mismatch')
    data = json.loads(raw)
    rows, totals = data['rows'], data['totals']
    counts = Counter(row['state'] for row in rows)
    if (not isinstance(rows, list) or set(totals) != STATES or counts.keys() - STATES or
            any(type(totals[state]) is not int or counts[state] != totals[state] for state in STATES)):
        raise RuntimeError('Rows do not match totals')
    stamp = cutoff(data['cutoff'])
    if previous and stamp < cutoff(previous['cutoff']):
        raise RuntimeError('Cutoff older than the displayed snapshot')
    metadata = dict(name='QA verified snapshot', bytes=len(raw), sha256=digest, cutoff=data['cutoff'],
                    generatedAt=data.get('generated_at'), totals=totals, notice=data.get('notice'), clock=data.get('clock'))
    return metadata, [attempt(row) for row in rows]


def refresh(current, directory=DIRECTORY):
    try:
        for path, mode in [(directory, stat.S_IFDIR | 0o700), (directory / 'feed.json', stat.S_IFREG | 0o600),
                           (directory / 'feed.json.sha256', stat.S_IFREG | 0o600)]:
            info = path.lstat()
            if info.st_uid != os.getuid() or info.st_mode != mode:
                raise RuntimeError('Unexpected feed ownership or permissions')
        raw = (directory / 'feed.json').read_bytes()
        checksum = (directory / 'feed.json.sha256').read_bytes()
        return decode(raw, checksum, current[0]), None
    except FileNotFoundError:
        return current, 'Feed or checksum missing'
    except OSError:
        return current, 'Feed or checksum unreadable'
    except RuntimeError as error:
        return current, str(error)
    except (ValueError, KeyError, TypeError, AttributeError, OverflowError):
        return current, 'Invalid JSON or snapshot format'
