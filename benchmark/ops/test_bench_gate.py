import json
import os
from pathlib import Path
import socket
import tempfile
import threading
import unittest
from unittest.mock import Mock

import bench_gate


@unittest.skipUnless(hasattr(socket, 'SO_PEERCRED'), 'Linux peer credentials')
class Gate(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.journal = self.root / 'launch.jsonl'
        self.node = Mock(pid=os.getpid())
        self.node.poll.return_value = None

    def exchange(self, event, executable=None):
        with self.client(event, executable) as client:
            return json.loads(client.recv(4096))

    def client(self, event, executable):
        client, server = socket.socketpair()
        self.addCleanup(client.close)
        client.sendall(json.dumps(event).encode() + b'\n')
        bench_gate.serve(server, self.node, self.journal, executable)
        return client

    def test_only_the_live_child_can_record_or_invoke(self):
        self.node.pid += 1
        self.client({'event': 'intent'}, None)
        self.node.pid = os.getpid()
        self.node.poll.return_value = 0
        self.client({'event': 'check', 'request': {}}, None)
        self.assertFalse(self.journal.exists())

    def test_saturated_pool_never_queues_a_verifier(self):
        workers = Mock()
        available = threading.BoundedSemaphore(1)
        bench_gate.admit(workers, available, Mock(), self.node)
        refused = Mock()
        bench_gate.admit(workers, available, refused, self.node)
        refused.close.assert_called_once()
        workers.submit.assert_called_once()
        workers.submit.return_value.add_done_callback.call_args.args[0](None)
        bench_gate.admit(workers, available, Mock(), self.node)
        self.assertEqual(workers.submit.call_count, 2)

    def test_persistent_intent_and_precheck_before_verifier(self):
        self.assertEqual(self.exchange({'event': 'intent'}), {'ok': True})
        script = self.root / 'verify'
        script.write_text(f'#!/bin/sh\ntest "$(wc -l < {self.journal})" = 2 || exit 1\ncat\n')
        script.chmod(0o700)
        request = {'head': 'actual', 'attempt': None}
        self.assertEqual(self.exchange({'event': 'check', 'request': request}, script), request)
        self.assertEqual([json.loads(line)['event'] for line in self.journal.read_text().splitlines()], ['intent', 'check'])

    def test_exit_failure_and_timeout_refuse(self):
        self.assertEqual(bench_gate.verify({}, '/bin/false'), {'ok': False})
        self.assertEqual(bench_gate.verify({}, '/bin/cat', timeout=0), {'ok': False})
