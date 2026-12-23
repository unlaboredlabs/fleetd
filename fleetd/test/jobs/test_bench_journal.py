import hashlib
import json
from pathlib import Path
import sys
import tempfile
import time
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'src/node/jobs'))
from bench_journal import GateJournal, Journal, encoded


class JournalTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.journal = Journal({'jobId': 'devbox'}, 'native', self.root)
        self.channel = Mock()
        self.identity = dict(trialId='trial', repoId='repo', projectId='project', generation='generation',
                             sessionId='session', runId='run', path='/work', taskId=None, attempt=None, parentTaskId=None)
        self.gate = GateJournal(self.journal, {'project': dict(trialId='trial', repoId='repo')})

    def send(self, event, **detail):
        self.gate.accept(self.channel, dict(self.identity, event=event, **detail), time.monotonic() + 1, self.persist)

    def verified(self):
        self.send('intent')
        for reason in ('fresh', 'handoff'):
            self.send('check', request=dict(self.identity, reason=reason, head='abc'))
            self.send('verified', reason=reason, head='abc')

    def persist(self):
        digest = None
        for seq in range(1, self.journal.seq + 1):
            raw = (self.root / f'bench.{seq}').read_bytes()
            self.assertTrue(raw.endswith(b'\n'))
            line = json.loads(raw)
            self.assertEqual((line['seq'], line['previous'], line['binding']), (seq, digest, self.journal.binding))
            digest = hashlib.sha256(raw).hexdigest()
        self.assertEqual(digest, self.journal.digest)
        (self.root / 'bench.ack').write_text(json.dumps(dict(seq=self.journal.seq, digest=digest)))

    def test_durable_ready_and_final_checkpoint(self):
        self.verified()
        self.send('ready')
        self.assertEqual(self.channel.sendall.call_count, 6)
        self.assertFalse(self.gate.complete())
        self.send('removed')
        self.assertTrue(self.gate.complete())
        self.journal.seal('exit', 'complete', time.monotonic() + 1, self.persist)
        self.assertEqual(self.journal.checkpoint(), dict(seq=8, count=8, mode='native', coverage='complete',
                                                       digest=self.journal.digest, sealed=True))
        with self.assertRaises(ValueError):
            self.journal.emit({})

    def test_first_send_after_speculative_verification_checks_again(self):
        self.identity['runId'] = None
        self.send('intent')
        self.send('check', request=dict(self.identity, reason='fresh', head='abc'))
        self.send('verified', reason='fresh', head='abc')
        self.identity['runId'] = 'send'
        self.send('intent')
        for reason in ('reuse', 'handoff'):
            self.send('check', request=dict(self.identity, reason=reason, head='abc'))
            self.send('verified', reason=reason, head='abc')
        self.send('ready')
        self.assertEqual(json.loads((self.root / 'bench.ack').read_text())['seq'], 9)
        self.send('removed')
        self.assertTrue(self.gate.complete())

    def test_stalled_ack_never_authorizes_handoff(self):
        self.verified()
        self.persist()
        with patch('bench_journal.time.monotonic', side_effect=[0, 21]), self.assertRaises(TimeoutError):
            self.gate.accept(self.channel, dict(self.identity, event='ready'), 100, Mock())
        self.assertEqual(self.channel.sendall.call_count, 5)
        self.send('removed')
        self.assertFalse(self.gate.complete())

    def test_wrong_ack_or_cancel_during_export_leaves_unknown(self):
        self.verified()
        (self.root / 'bench.ack').write_text(json.dumps(dict(seq=6, digest='wrong')))
        with self.assertRaises(ValueError):
            self.gate.accept(self.channel, dict(self.identity, event='ready'), time.monotonic() + 1, Mock())
        self.assertEqual(self.channel.sendall.call_count, 5)
        with self.assertRaises(InterruptedError):
            self.journal.seal('exit', 'complete', time.monotonic() + 1, Mock(side_effect=InterruptedError))
        self.assertEqual(self.journal.checkpoint()['coverage'], 'unknown')
        self.assertFalse(self.journal.checkpoint()['sealed'])
        with self.assertRaises(ValueError):
            self.journal.emit({})

    def test_incomplete_check_or_changed_identity_cannot_authorize(self):
        self.send('intent')
        self.send('check', request=dict(reason='fresh', head='abc'))
        self.assertFalse(self.gate.complete())
        with self.assertRaises(ValueError):
            self.send('ready')
        with self.assertRaises(ValueError):
            self.send('intent', repoId='other')

    def test_overflow_preserves_prefix_and_cannot_seal(self):
        self.send('intent')
        with self.assertRaises(ValueError):
            self.journal.emit({'tooLarge': 'x' * 65536})
        with self.assertRaises(ValueError):
            self.journal.seal('exit', 'complete', 0, Mock())
        self.assertEqual(self.journal.seq, 1)
        self.assertEqual(self.journal.failure['kind'], 'lineBytes')
        self.persist()

    def test_each_limit_says_which_it_is_and_what_was_there(self):
        line = len(encoded(dict(binding=self.journal.binding, seq=2, previous='0' * 64, record={}))) + 1
        for kind, state, limit, observed in (('journalLines', dict(seq=4096), 4096, 4097),
                                             ('journalBytes', dict(seq=1, digest='0' * 64, size=4 << 20), 4 << 20, (4 << 20) + line)):
            with self.subTest(kind=kind):
                journal = Journal(self.journal.binding, 'native', self.journal.directory)
                vars(journal).update(state)
                with self.assertRaisesRegex(ValueError, 'overflow'):
                    journal.emit({})
                self.assertEqual(journal.failure, dict(kind=kind, limit=limit, observed=observed))


if __name__ == '__main__':
    unittest.main()
