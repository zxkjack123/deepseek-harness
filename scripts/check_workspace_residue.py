#!/usr/bin/env python3
"""Snapshot/check new untracked paths; baseline must live outside the workspace.

Run snapshot before work and check before closeout, with the same --workspace and
--baseline. Exit 0: no new paths; 1: new untracked paths; 2: check unavailable.
Ignored files, empty directories and tracked edits are outside this check.
Untracked nested Git repositories are unverifiable: snapshot/check exit 2.
"""
import argparse
import json
import os
from pathlib import Path
import subprocess


def git(workspace, *args):
    """Read Git state without refreshing the index or invoking a shell."""
    result = subprocess.run(['git', '--no-optional-locks', '-C', str(workspace), *args],
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=60)
    if result.returncode:
        raise ValueError(os.fsdecode(result.stderr).strip())
    return result.stdout


def snapshot(workspace):
    """Return repository identity and every non-ignored untracked path."""
    root = Path(os.fsdecode(git(workspace, 'rev-parse', '--show-toplevel')).rstrip('\n')).resolve()
    raw = git(root, 'ls-files', '--others', '--exclude-standard', '-z')
    nested = [os.fsdecode(path) for path in raw.split(b'\0')
              if path and (root / os.fsdecode(path) / '.git').exists()]
    if nested:
        raise ValueError('unverifiable nested Git repositories: ' + repr(nested))
    return {'version': 1, 'workspace': str(root),
            'untracked': sorted(os.fsdecode(path) for path in raw.split(b'\0') if path)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('mode', choices=['snapshot', 'check'])
    parser.add_argument('--workspace', required=True, type=Path)
    parser.add_argument('--baseline', required=True, type=Path)
    args = parser.parse_args()
    try:
        current = snapshot(args.workspace)
        baseline_path = args.baseline.resolve()
        if baseline_path.is_relative_to(Path(current['workspace'])):
            raise ValueError('baseline must be outside the workspace')
        if args.mode == 'snapshot':
            with baseline_path.open('x', encoding='utf-8') as stream:
                json.dump(current, stream, ensure_ascii=True, indent=2)
                stream.write('\n')
            print(json.dumps({'baseline': str(baseline_path), 'untracked_count': len(current['untracked'])}))
            return 0
        baseline = json.loads(baseline_path.read_text(encoding='utf-8'))
        if (not isinstance(baseline, dict) or baseline.get('version') != 1
                or baseline.get('workspace') != current['workspace']
                or not isinstance(baseline.get('untracked'), list)
                or not all(isinstance(path, str) for path in baseline['untracked'])):
            raise ValueError('invalid baseline or workspace mismatch')
        new_paths = sorted(set(current['untracked']) - set(baseline['untracked']))
        print(json.dumps({'rule': 'new-untracked-residue', 'new_untracked': new_paths,
                          'before_count': len(baseline['untracked']),
                          'after_count': len(current['untracked'])}, ensure_ascii=True))
        return 1 if new_paths else 0
    except (OSError, ValueError, subprocess.TimeoutExpired) as error:
        print(json.dumps({'error': str(error)}, ensure_ascii=True))
        return 2


if __name__ == '__main__':
    raise SystemExit(main())
