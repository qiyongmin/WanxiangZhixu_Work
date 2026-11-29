"""Verify exact public image allowlist, provenance and tamper rejection."""
from pathlib import Path
import json
import shutil
import sys
import tempfile
import unittest

ROOT=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(ROOT/"tools"))
from work_screenshot_assets import review, MANIFEST, SCENES

class ScreenshotAssetsTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root=Path(self.temp.name)
        shutil.copytree(ROOT/"docs/screenshots",self.root/"docs/screenshots")
        self.manifest=self.root/MANIFEST
        self.data=json.loads(self.manifest.read_text())
        self.paths=[MANIFEST]+["docs/screenshots/"+row["file"] for row in self.data["assets"]]

    def test_exact_reviewed_set(self):
        result=review(self.root,self.paths)
        self.assertTrue(result["pass"],result)
        self.assertEqual(len(result["approved"]),len(SCENES))

    def test_changed_bytes_fail(self):
        image=self.root/self.paths[1]
        image.write_bytes(image.read_bytes()+b"\n")
        self.assertFalse(review(self.root,self.paths)["pass"])

    def test_pending_or_missing_fails(self):
        self.data["assets"][0]["reviewStatus"]="pending"
        self.manifest.write_text(json.dumps(self.data))
        self.assertFalse(review(self.root,self.paths)["pass"])
        self.assertFalse(review(self.root,self.paths[:-1])["pass"])

    def test_unknown_asset_fails(self):
        self.assertFalse(review(self.root,self.paths+["docs/screenshots/unknown.bin"])["pass"])

    def test_external_svg_fails(self):
        image=self.root/self.paths[1]
        image.write_text('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')
        self.assertFalse(review(self.root,self.paths)["pass"])

if __name__=="__main__":
    unittest.main()
