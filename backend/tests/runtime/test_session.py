"""Real filesystem/process boundary tests. Student dialogue is synthetic.

The context and content hash are derived from the repository's actual question.
No provider, learner state, or production tool is involved.
"""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import patch

from agent_runtime import (CorruptJournal, JournalError, Session, SessionBusy,
                           SessionHeader, TornTail)
from agent_runtime.contracts import encode

BACKEND = Path(__file__).resolve().parents[2]
ROOT = BACKEND.parent


class SessionTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path = Path(self.tmp.name) / "session.jsonl"
        bank = json.loads((ROOT / "Student-Backend/prisma/question-bank-electric-fields-foundation.v1.json").read_text())
        self.question = next(q for s in bank["exerciseSets"] for q in s["questions"]
                             if q["id"] == "drill-ef-direction-02")
        keys = ("id", "type", "content", "options", "correctIndex", "knowledgeNodeId")
        digest = hashlib.sha256(encode({k: self.question[k] for k in keys}).encode()).hexdigest()
        self.header = SessionHeader(session_id="test-runtime", actor_id="student-A",
                                    episode_id="episode-A", question_id=self.question["id"],
                                    content_version=digest)

    def create(self):
        session = Session.create(self.path, self.header)
        self.addCleanup(session.close)
        return session

    def reopen(self):
        session = Session.open(self.path, self.header)
        self.addCleanup(session.close)
        return session

    def declare(self, session):
        session.append("user/message", {"content": "为什么不是向右？"})
        session.append("assistant/message", {"content": "", "tool_calls": [
            {"call_id": "a", "name": "read_knowledge", "arguments": {"node": self.question["knowledgeNodeId"]}},
            {"call_id": "b", "name": "read_learner_state", "arguments": {}},
        ]})

    def child(self, source, *args):
        env = {**os.environ, "PYTHONPATH": str(BACKEND)}
        return subprocess.run([sys.executable, "-c", source, str(self.path),
                               self.header.model_dump_json(), *map(str, args)],
                              env=env, capture_output=True, text=True, timeout=15)

    def test_real_question_fingerprint(self):
        self.assertEqual(self.header.content_version,
                         "d5804a9966311dc7d760a51f6725815f966ee9987f2d087794d78df35974b890")

    def test_incremental_flush_and_reopen(self):
        s = self.create()
        s.append("user/message", {"content": self.question["content"]})
        s.flush()
        prefix = self.path.read_bytes()
        s.flush()
        self.assertEqual(prefix, self.path.read_bytes())
        s.append("assistant/message", {"content": "请说明你的理由"})
        s.flush()
        self.assertTrue(self.path.read_bytes().startswith(prefix))
        s.close()
        self.assertEqual([e.seq for e in self.reopen().events], [0, 1])

    def test_detached_nested_payload(self):
        s = self.create()
        data = {"content": "", "tool_calls": [{"call_id": "a", "name": "read", "arguments": {"ids": [1]}}]}
        event = s.append("assistant/message", data)
        data["tool_calls"][0]["arguments"]["ids"].append(2)
        event.data["tool_calls"][0]["arguments"]["ids"].append(3)
        s.flush(); s.close()
        self.assertEqual(self.reopen().events[0].data["tool_calls"][0]["arguments"], {"ids": [1]})

    def test_recovery_is_durable_and_idempotent(self):
        s = self.create(); self.declare(s)
        s.append("tool/call", {"call_id": "a"}); s.flush(); s.close()
        s = self.reopen()
        self.assertEqual([e.data["outcome"] for e in s.recover()],
                         ["TOOL_OUTCOME_UNKNOWN", "TOOL_NOT_STARTED"])
        s.close(); s = self.reopen()
        self.assertEqual(s.recover(), ())
        self.assertEqual(len(s.events), 5)

    def test_out_of_order_results_have_ordered_projection(self):
        s = self.create(); self.declare(s)
        for cid in ("a", "b"):
            s.append("tool/call", {"call_id": cid})
        for cid in ("b", "a"):
            s.append("tool/result", {"call_id": cid, "outcome": "success", "content": cid})
        s.flush(); s.close(); s = self.reopen()
        self.assertEqual([e.data["call_id"] for e in s.events[-2:]], ["b", "a"])
        self.assertEqual([e.data["call_id"] for e in s.results_in_declaration_order()], ["a", "b"])
        self.assertEqual(s.recover(), ())

    def test_partial_recovery_survives_another_restart(self):
        s = self.create(); self.declare(s)
        s.append("tool/result", {"call_id": "a", "outcome": "TOOL_NOT_STARTED", "content": "recovery"})
        s.flush(); s.close()
        self.assertEqual([e.data["call_id"] for e in self.reopen().recover()], ["b"])

    def test_protocol_validation_does_not_mutate_history(self):
        s = self.create(); self.declare(s)
        invalid = [
            ("user/message", {"content": "too early"}),
            ("tool/call", {"call_id": "missing"}),
            ("tool/result", {"call_id": "a", "outcome": "success", "content": "not started"}),
            ("tool/call", {"call_id": "a", "extra": 1}),
        ]
        for kind, data in invalid:
            with self.subTest(kind=kind, data=data), self.assertRaises(ValueError):
                s.append(kind, data)
        self.assertEqual(len(s.events), 2)
        s.recover()
        with self.assertRaises(ValueError):
            s.append("assistant/message", {"content": "", "tool_calls": [
                {"call_id": "a", "name": "again", "arguments": {}}]})

    def test_corrupt_complete_lines_fail_closed(self):
        s = self.create(); s.close()
        header = self.path.read_bytes()
        bad = [b'{bad}\n', b'{"seq":2,"type":"user/message","data":{"content":"x"}}\n',
               b'{"seq":0,"seq":0,"type":"user/message","data":{"content":"x"}}\n',
               b'{"seq":0,"type":"tool/call","data":{"call_id":"absent"}}\n']
        for raw in bad:
            self.path.write_bytes(header + raw)
            with self.subTest(raw=raw), self.assertRaises(CorruptJournal):
                self.reopen()

    def test_tail_is_explicitly_quarantined(self):
        s = self.create(); s.append("user/message", {"content": "valid"}); s.flush(); s.close()
        prefix = self.path.read_bytes()
        tail = b'{"seq":1}'  # Even parseable JSON without newline is not committed.
        with self.path.open("ab") as f: f.write(tail)
        s = self.reopen()
        self.assertEqual(s.tail_offset, len(prefix))
        with self.assertRaises(TornTail): s.flush()
        quarantine = s.repair_tail()
        self.assertEqual(quarantine.read_bytes(), tail)
        self.assertEqual(self.path.read_bytes(), prefix)
        self.assertIsNone(s.repair_tail())
        s.append("assistant/message", {"content": "ok"}); s.flush()

    def test_identity_and_version_rejected(self):
        self.create().close()
        for field in ("actor_id", "episode_id", "question_id", "content_version", "session_id"):
            expected = self.header.model_copy(update={field: "different"})
            with self.subTest(field=field), self.assertRaises(CorruptJournal):
                Session.open(self.path, expected)
        raw = self.path.read_text().replace('"format_version":1', '"format_version":2')
        self.path.write_text(raw)
        with self.assertRaises(CorruptJournal): self.reopen()

    def test_duplicate_and_invalid_event_shapes(self):
        s = self.create()
        s.append("user/message", {"content": "x"}); s.flush(); s.close()
        original = self.path.read_bytes()
        line = original.splitlines(keepends=True)[1]
        for broken in (original + line, original.replace(b'"seq":0', b'"seq":true'),
                       original.replace(b'"format_version":1', b'"format_version":true'),
                       original.replace(b'user/message', b'unknown/event')):
            self.path.write_bytes(broken)
            with self.subTest(broken=broken), self.assertRaises(CorruptJournal): self.reopen()

    def test_sync_failure_poisoned_and_no_side_effect(self):
        s = self.create(); s.append("user/message", {"content": "x"})
        side_effect = []
        with patch("agent_runtime.session.os.fsync", side_effect=OSError("disk failure")):
            with self.assertRaises(OSError):
                s.flush()
                side_effect.append("executed")
        self.assertEqual(side_effect, [])
        self.assertEqual(s.durable_count, 0)
        with self.assertRaises(JournalError): s.flush()
        with self.assertRaises(JournalError): s.append("user/message", {"content": "no"})
        s.close()
        self.assertEqual(len(self.reopen().events), 1)  # Bytes may exist despite lost ack.

    def test_partial_write_failure_reopens_as_torn_tail(self):
        s = self.create(); s.append("user/message", {"content": "x"})
        real_write = os.write
        def fail(fd, raw):
            real_write(fd, raw[:8])
            raise OSError("partial write")
        with patch("agent_runtime.session.os.write", side_effect=fail):
            with self.assertRaises(OSError): s.flush()
        s.close(); s = self.reopen()
        self.assertIsNotNone(s.tail_offset)
        s.repair_tail()
        self.assertEqual(s.events, ())

    def test_short_writes_are_completed(self):
        s = self.create(); s.append("user/message", {"content": "你好"})
        real_write = os.write
        with patch("agent_runtime.session.os.write", side_effect=lambda fd, raw: real_write(fd, raw[:3])):
            s.flush()
        s.close(); self.assertEqual(self.reopen().events[0].data["content"], "你好")

    def test_threads_serialize_append(self):
        s = self.create()
        with ThreadPoolExecutor(max_workers=4) as pool:
            list(pool.map(lambda i: s.append("user/message", {"content": str(i)}), range(50)))
        s.flush(); s.close()
        self.assertEqual([e.seq for e in self.reopen().events], list(range(50)))

    def test_competing_process_lock(self):
        s = self.create()
        script = '''
import sys
from pathlib import Path
from agent_runtime import Session, SessionHeader, SessionBusy
try:
    Session.open(Path(sys.argv[1]), SessionHeader.model_validate_json(sys.argv[2])).close()
except SessionBusy:
    sys.exit(23)
'''
        self.assertEqual(self.child(script).returncode, 23)
        s.close()
        result = self.child(script)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_process_dies_after_external_effect(self):
        counter = self.path.with_name("effect.txt")
        script = '''
import os, sys, signal
from pathlib import Path
from agent_runtime import Session, SessionHeader
s = Session.create(Path(sys.argv[1]), SessionHeader.model_validate_json(sys.argv[2]))
s.append("user/message", {"content":"为什么不是向右？"})
s.append("assistant/message", {"content":"", "tool_calls":[
 {"call_id":"a", "name":"increment_test_counter", "arguments":{}},
 {"call_id":"b", "name":"read_knowledge", "arguments":{}}]})
s.append("tool/call", {"call_id":"a"})
s.flush()
with open(sys.argv[3], "w") as f:
 f.write("1"); f.flush(); os.fsync(f.fileno())
os.kill(os.getpid(), signal.SIGKILL)
'''
        result = self.child(script, counter)
        self.assertEqual(result.returncode, -9, result.stderr)
        s = self.reopen()
        self.assertEqual([e.data["outcome"] for e in s.recover()],
                         ["TOOL_OUTCOME_UNKNOWN", "TOOL_NOT_STARTED"])
        self.assertEqual(counter.read_text(), "1")

    def test_close_does_not_commit_pending_data(self):
        s = self.create(); s.append("user/message", {"content": "pending"}); s.close()
        self.assertEqual(self.reopen().events, ())

    def test_existing_file_and_symlink_not_overwritten(self):
        self.create().close()
        before = self.path.read_bytes()
        with self.assertRaises(FileExistsError): Session.create(self.path, self.header)
        alias = self.path.with_name("alias")
        alias.symlink_to(self.path)
        with self.assertRaises(OSError): Session.open(alias, self.header)
        self.assertEqual(self.path.read_bytes(), before)


if __name__ == "__main__":
    unittest.main()
