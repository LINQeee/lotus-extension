import json
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path
from zipfile import ZipFile


class ReleaseValidationTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        (self.root / 'scripts').mkdir()
        (self.root / 'releases').mkdir()
        (self.root / 'src').mkdir()
        (self.root / 'src/extension.js').write_text('original')
        (self.root / 'language-configuration.json').write_text('{}')
        self.manifest = {'name': 'lotus-extension', 'displayName': 'Lotus Language', 'publisher': 'LINQe', 'version': '0.1.1'}
        (self.root / 'package.json').write_text(json.dumps(self.manifest))
        shutil.copy(Path(__file__).resolve().parents[1] / 'scripts/validate-vsix.py', self.root / 'scripts')

    def validate(self, publisher='LINQe', source='original', nested=False):
        with ZipFile(self.root / 'releases/lotus-extension-0.1.1.vsix', 'w') as archive:
            archive.writestr('extension/package.json', json.dumps({**self.manifest, 'publisher': publisher}))
            archive.writestr('extension/src/extension.js', source)
            archive.writestr('extension/language-configuration.json', '{}')
            if nested:
                archive.writestr('extension/dist/old.vsix', 'old')
        return subprocess.run(['python3', 'scripts/validate-vsix.py'], cwd=self.root, capture_output=True).returncode

    def test_matching_package(self):
        self.assertEqual(self.validate(), 0)

    def test_wrong_publisher(self):
        self.assertNotEqual(self.validate(publisher='other'), 0)

    def test_stale_source(self):
        self.assertNotEqual(self.validate(source='stale'), 0)

    def test_nested_build(self):
        self.assertNotEqual(self.validate(nested=True), 0)
