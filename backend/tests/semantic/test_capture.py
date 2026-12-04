"""Regression against the frozen REAL provider capture, with no API credentials."""
import json
from pathlib import Path
import tempfile
import unittest
from curriculum.validation import ContentError
from scripts.evaluate_semantic import replay,frozen,LIVE


class CaptureTests(unittest.TestCase):
    def test_real_capture_replays_all_rankings_and_metrics(self):
        replay()

    def test_json_roundtrip_accepts_rank_tuples_but_not_changed_scores(self):
        row=json.loads((LIVE/'report.json').read_text())['methods']['dense']['rows'][0]
        with tempfile.TemporaryDirectory() as tmp:
            path=Path(tmp)/'row.json'
            frozen(path,row)
            row['ranks']=[tuple(pair) for pair in row['ranks']]
            frozen(path,row)
            row['ranks'][0]=(row['ranks'][0][0],-99)
            with self.assertRaises(ContentError):frozen(path,row)
