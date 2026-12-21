import gzip
import io
import json
import tarfile
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import prepare
from prepare import stage


def archive(entries):
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w") as tar:
        for name, kind, value in entries:
            item = tarfile.TarInfo(name)
            item.type = kind
            item.size = len(value)
            tar.addfile(item, io.BytesIO(value))
    return gzip.compress(buffer.getvalue())


class PrepareTest(unittest.TestCase):
    config = ("app.config.json", tarfile.REGTYPE, json.dumps({"app": "sample"}).encode())

    def test_only_server_controls_dockerfile_and_runtime(self):
        source = archive([self.config, ("package-lock.json", tarfile.REGTYPE, b"{}"),
                          ("Dockerfile", tarfile.REGTYPE, b"untrusted"),
                          (".dockerignore", tarfile.REGTYPE, b"*")])
        with tempfile.TemporaryDirectory() as work:
            root = Path(work) / "ctx"
            stage(source, root, "sample")
            self.assertTrue((root / "app" / "app.config.json").is_file())
            self.assertFalse((root / "app" / "Dockerfile").exists())
            self.assertFalse((root / ".dockerignore").exists())
            self.assertIn("COPY app/", (root / "Dockerfile").read_text())
            self.assertIn("/app/sample/", (root / "default.conf").read_text())
            self.assertIn("/app/sample-stage/assets/", (root / "default.conf").read_text())
            self.assertIn("/app/sample-stage/index.html", (root / "default.conf").read_text())
            self.assertIn("/app/sample-stage/", (root / "Dockerfile").read_text())

    def test_rejects_nonregular_or_ambiguous_names_and_wrong_app(self):
        for extra in [("../other", tarfile.REGTYPE, b""), ("a/link", tarfile.SYMTYPE, b""),
                      self.config, ("a\\b", tarfile.REGTYPE, b"")]:
            with self.subTest(extra=extra), tempfile.TemporaryDirectory() as work:
                with self.assertRaises(ValueError):
                    stage(archive([self.config, extra]), Path(work) / "ctx", "sample")
        with tempfile.TemporaryDirectory() as work, self.assertRaises(ValueError):
            stage(archive([self.config]), Path(work) / "ctx", "different")

    def test_inflated_stream_and_file_count_are_bounded(self):
        with patch.object(prepare, "MIB", 1024), tempfile.TemporaryDirectory() as work:
            data = archive([self.config, ("large", tarfile.REGTYPE, bytes(130 * 1024))])
            with self.assertRaisesRegex(ValueError, "Inflated source"):
                stage(data, Path(work) / "ctx", "sample")
        # Excluded entries still count; ignored files must not bypass the limit.
        entries = [(f".git/{n}", tarfile.REGTYPE, b"") for n in range(5000)]
        with tempfile.TemporaryDirectory() as work, self.assertRaisesRegex(ValueError, "Too many files"):
            stage(archive([self.config, *entries]), Path(work) / "ctx", "sample")
