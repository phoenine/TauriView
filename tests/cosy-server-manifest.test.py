"""Security tests for resources/tts/cosy_server.py manifest reference resolution.

Run: python3 tests/cosy-server-manifest.test.py
Uses only the Python standard library (create_app is not imported).
"""
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "resources" / "tts"))
import cosy_server  # noqa: E402


class ManifestRefTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="cosy-manifest-test-")
        self.root = Path(self.tmp.name)
        self.outside = self.root / "outside"
        self.outside.mkdir()
        self.outside_ref = self.outside / "outside.wav"
        self.outside_ref.write_bytes(b"RIFFoutside")
        self.voice_dir = self.root / "voice"
        self.voice_dir.mkdir()
        self.ref = self.voice_dir / "reference.wav"
        self.ref.write_bytes(b"RIFFinside")

    def tearDown(self):
        self.tmp.cleanup()

    def load(self, item):
        manifest = self.root / "manifest.json"
        manifest.write_text(json.dumps([item]), encoding="utf-8")
        return cosy_server.load_manifest(manifest)

    def item(self, ref, ref_dir=None):
        return {
            "id": "demo",
            "name": "Demo",
            "ref_path": str(ref),
            "ref_dir": str(self.voice_dir if ref_dir is None else ref_dir),
            "ref_text": "",
            "tempo": 1.0,
        }

    def test_accepts_reference_inside_directory(self):
        voices = self.load(self.item(self.ref))
        self.assertIn("demo", voices)
        self.assertEqual(Path(voices["demo"]["ref_path"]), self.ref.resolve())

    def test_accepts_nested_reference(self):
        nested_dir = self.voice_dir / "audio"
        nested_dir.mkdir()
        nested = nested_dir / "reference.wav"
        nested.write_bytes(b"RIFFnested")
        voices = self.load(self.item(nested))
        self.assertIn("demo", voices)
        self.assertEqual(Path(voices["demo"]["ref_path"]), nested.resolve())

    def test_rejects_parent_traversal(self):
        traversal = str(self.voice_dir / "../outside/outside.wav")
        self.assertEqual(self.load(self.item(traversal)), {})

    def test_rejects_absolute_outside_and_missing_ref_dir(self):
        self.assertEqual(self.load(self.item(self.outside_ref)), {})
        item = self.item(self.ref)
        item.pop("ref_dir")
        self.assertEqual(self.load(item), {})

    @unittest.skipUnless(hasattr(os, "symlink"), "symlink unsupported")
    def test_rejects_symlinks(self):
        link = self.voice_dir / "link.wav"
        link.symlink_to(self.outside_ref)
        self.assertEqual(self.load(self.item(link)), {})
        link_dir = self.root / "voice-link"
        link_dir.symlink_to(self.voice_dir)
        self.assertEqual(self.load(self.item(link_dir / "reference.wav", link_dir)), {})
        manifest_link = self.voice_dir / "manifest-ref.wav"
        manifest_link.symlink_to(self.outside_ref)
        self.assertEqual(self.load(self.item(manifest_link)), {})


if __name__ == "__main__":
    unittest.main(verbosity=2)
