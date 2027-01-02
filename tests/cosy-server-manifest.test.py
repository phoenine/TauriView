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

    def load(self, item, allowed_roots=None):
        manifest = self.root / "manifest.json"
        manifest.write_text(json.dumps([item]), encoding="utf-8")
        roots = [str(self.voice_dir)] if allowed_roots is None else allowed_roots
        return cosy_server.load_manifest(manifest, roots)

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

    def test_rejects_tampered_ref_dir_outside_allowed_roots(self):
        secret = self.outside / "secret.wav"
        secret.write_bytes(b"RIFFsecret")
        tampered = self.item(secret, self.outside)
        # Even though ref_dir contains the reference, it is not under an allowed root.
        self.assertEqual(self.load(tampered), {})
        # Allowing the real app-known root still rejects a sibling outside it.
        self.assertEqual(self.load(tampered, [str(self.voice_dir)]), {})
        # Explicitly trusting a parent directory would accept it; roots are the boundary.
        self.assertIn("demo", self.load(tampered, [str(self.root)]))
        # No allowed roots means no trusted voices at all.
        self.assertEqual(self.load(self.item(self.ref), []), {})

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
        # A symlinked allowed root is ignored.
        self.assertEqual(self.load(self.item(self.ref), [str(link_dir)]), {})

    @unittest.skipUnless(hasattr(os, "symlink"), "symlink unsupported")
    def test_ancestor_symlink_is_fixed_once_and_then_rejected(self):
        real_parent = self.root / "real-parent"
        real_root = real_parent / "voices"
        real_root.mkdir(parents=True)
        nested = real_root / "reference.wav"
        nested.write_bytes(b"RIFFnested")
        link_parent = self.root / "link-parent"
        link_parent.symlink_to(real_parent)
        specs = cosy_server._prepare_allowed_roots([str(link_parent / "voices")])
        self.assertEqual(len(specs), 1)
        manifest = self.root / "manifest-snapshot.json"
        manifest.write_text(
            json.dumps([self.item(nested, real_root)]), encoding="utf-8"
        )
        self.assertIn(
            "demo",
            cosy_server.load_manifest(manifest, prepared_roots=specs),
        )
        # Swapping the previously trusted directory for a symlink after startup
        # must invalidate the snapshot instead of following the new target.
        moved = real_parent / "voices-real"
        real_root.rename(moved)
        real_root.symlink_to(self.outside)
        self.assertEqual(cosy_server._resolve_allowed_roots(specs), [])
        self.assertEqual(
            cosy_server.load_manifest(manifest, prepared_roots=specs), {}
        )

    @unittest.skipUnless(hasattr(os, "symlink"), "symlink unsupported")
    def test_future_allowed_root_is_derived_from_fixed_parent(self):
        appdata = self.root / "appdata"
        appdata.mkdir()
        future_root = appdata / "voices"
        manifest = self.root / "future-manifest.json"
        future_ref = future_root / "reference.wav"
        manifest.write_text(
            json.dumps([self.item(future_ref, future_root)]), encoding="utf-8"
        )
        specs = cosy_server._prepare_allowed_roots([str(future_root)])
        self.assertEqual(len(specs), 1)
        # Missing future directory stays unavailable until it really appears.
        self.assertEqual(
            cosy_server.load_manifest(manifest, prepared_roots=specs), {}
        )
        future_root.mkdir()
        future_ref.write_bytes(b"RIFFfuture")
        self.assertIn(
            "demo",
            cosy_server.load_manifest(manifest, prepared_roots=specs),
        )
        # Replacing the future directory with a symlink is rejected.
        future_root.rename(appdata / "voices-real")
        future_root.symlink_to(self.voice_dir)
        self.assertEqual(cosy_server._resolve_allowed_roots(specs), [])
        self.assertEqual(
            cosy_server.load_manifest(manifest, prepared_roots=specs), {}
        )


if __name__ == "__main__":
    unittest.main(verbosity=2)
