"""Showcase creation in a disposable new directory, never in the live workspace."""
import os
from pathlib import Path
import sqlite3
import tempfile
import unittest
import sys
from unittest.mock import patch

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/"tools"))
import work_demo_showcase as demo

class ShowcaseTests(unittest.TestCase):
    def test_isolated_showcase(self):
        with tempfile.TemporaryDirectory(prefix="kbw-showcase-test-") as name:
            root=Path(name)/"demo"
            result=demo.create_showcase(root)
            self.assertEqual(result["dataset"],"synthetic-demo-v2")
            self.assertGreaterEqual(result["projectCount"],7)
            self.assertGreaterEqual(result["taskCount"],30)
            self.assertGreaterEqual(result["pageCount"],15)
            self.assertGreaterEqual(result["eventCount"],12)
            self.assertGreaterEqual(result["materialCount"],8)
            self.assertFalse((root/".git").exists())
            with sqlite3.connect(root/"content/work-hub/work.sqlite3") as db:
                self.assertEqual(db.execute("PRAGMA integrity_check").fetchone()[0],"ok")
                self.assertEqual(db.execute("SELECT COUNT(*) FROM records WHERE kind='task'").fetchone()[0],result["taskCount"])
                self.assertEqual(db.execute("SELECT COUNT(*) FROM work_note_events").fetchone()[0],result["eventCount"])
            with sqlite3.connect(root/"content/ai-resources/registry.sqlite3") as db:
                self.assertEqual(db.execute("SELECT COUNT(*) FROM resources").fetchone()[0],8)
            with self.assertRaises((ValueError,FileExistsError)):
                demo.create_showcase(root)

    def test_refuse_live_destination_and_strip_data_redirects(self):
        with self.assertRaises(ValueError):
            demo.create_showcase(demo.ROOT)
        with patch.dict(os.environ, {"KB_WORK_DATA_ROOT":"/example", "KB_FILE_HUB_LIBRARY":"/example", "PYTHONPATH":"/example"}):
            self.assertFalse(any(k.startswith("KB_") for k in demo.isolated_env()))
            self.assertNotIn("PYTHONPATH",demo.isolated_env())

if __name__=="__main__":
    unittest.main()
