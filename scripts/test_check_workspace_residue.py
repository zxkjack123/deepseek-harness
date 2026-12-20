"""Exercise the closeout CLI against isolated Git workspaces (no commits)."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

CHECKER = Path(os.environ.get('RESIDUE_CHECKER', Path(__file__).with_name('check_workspace_residue.py')))


class CloseoutTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='residue-', dir=os.environ.get('RESIDUE_TEST_TMPDIR') or None)
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.repo = self.root / 'repo'
        self.repo.mkdir()
        subprocess.run(['git', 'init', '-q', str(self.repo)], check=True)
        self.baseline = self.root / 'baseline.json'
        (self.repo / 'existing.txt').write_text('preexisting')
        result = self.run_check('snapshot')
        self.assertEqual(result.returncode, 0, result.stderr)

    def run_check(self, mode):
        result = subprocess.run([sys.executable, str(CHECKER), mode, '--workspace', str(self.repo),
                                 '--baseline', str(self.baseline)], capture_output=True, text=True)
        print(json.dumps({'case': self.id(), 'mode': mode, 'rc': result.returncode,
                          'stdout': result.stdout, 'stderr': result.stderr}))
        return result

    def test_clean_dirty_baseline_is_not_reported(self):
        result = self.run_check('check')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout)['new_untracked'], [])

    def test_new_residue_fails_with_exact_path(self):
        (self.repo / 'scratch').mkdir()
        (self.repo / 'scratch' / 'left over.txt').write_text('residue')
        result = self.run_check('check')
        self.assertEqual(result.returncode, 1, result.stdout)
        self.assertEqual(json.loads(result.stdout)['new_untracked'], ['scratch/left over.txt'])

    def test_equal_count_replacement_is_detected(self):
        (self.repo / 'existing.txt').rename(self.repo / 'replacement.txt')
        result = self.run_check('check')
        self.assertEqual(result.returncode, 1, result.stdout)
        self.assertEqual(json.loads(result.stdout)['new_untracked'], ['replacement.txt'])

    def test_existing_directory_does_not_hide_newline_name(self):
        (self.repo / 'dir').mkdir()
        (self.repo / 'dir' / 'old').write_text('old')
        self.baseline.unlink()
        self.assertEqual(self.run_check('snapshot').returncode, 0)
        (self.repo / 'dir' / 'new\n中文').write_text('new')
        result = self.run_check('check')
        self.assertEqual(result.returncode, 1)
        self.assertEqual(json.loads(result.stdout)['new_untracked'], ['dir/new\n中文'])

    def test_nested_repository_is_unverifiable(self):
        nested = self.repo / 'nested'
        subprocess.run(['git', 'init', '-q', str(nested)], check=True)
        (nested / 'old').write_text('existing')
        # Simulate a baseline captured before this safety check was introduced.
        data = json.loads(self.baseline.read_text())
        data['untracked'].append('nested/')
        self.baseline.write_text(json.dumps(data))
        (nested / 'residue').write_text('new')
        result = self.run_check('check')
        self.assertEqual(result.returncode, 2, result.stdout)
        self.assertIn('nested/', json.loads(result.stdout)['error'])

    def test_missing_baseline_fails_closed(self):
        self.baseline.unlink()
        result = self.run_check('check')
        self.assertEqual(result.returncode, 2)
        self.assertIn('error', json.loads(result.stdout))

    def test_snapshot_cannot_overwrite_baseline(self):
        result = self.run_check('snapshot')
        self.assertEqual(result.returncode, 2)
        self.assertIn('error', json.loads(result.stdout))

    def test_baseline_inside_workspace_is_rejected(self):
        self.baseline = self.repo / 'baseline.json'
        result = self.run_check('snapshot')
        self.assertEqual(result.returncode, 2)
        self.assertFalse(self.baseline.exists())

    def test_wrong_workspace_baseline_is_rejected(self):
        data = json.loads(self.baseline.read_text())
        data['workspace'] = str(self.root)
        self.baseline.write_text(json.dumps(data))
        result = self.run_check('check')
        self.assertEqual(result.returncode, 2)
        self.assertIn('workspace mismatch', json.loads(result.stdout)['error'])

    def test_malformed_baseline_is_rejected(self):
        self.baseline.write_text('[]')
        result = self.run_check('check')
        self.assertEqual(result.returncode, 2)
        self.assertIn('invalid baseline', json.loads(result.stdout)['error'])


if __name__ == '__main__':
    unittest.main()
