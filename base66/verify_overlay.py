#!/usr/bin/env python3
"""Verify the published application files match the audited generated overlay."""
import pathlib
import sys
ROOT = pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'base66' / 'scripts'))
import globaleaks_digest_overlay as overlay
if len(sys.argv) != 2:
    raise SystemExit('usage: python3 base66/verify_overlay.py /path/to/exact/upstream/checkout')
upstream = pathlib.Path(sys.argv[1]) / 'backend' / 'globaleaks'
adapter = (ROOT / 'base66' / 'scripts' / 'globaleaks_digest.py').read_text()
files = {p: (upstream / p).read_bytes() for p in overlay.FILES}
patched = overlay.patch_sources(files, adapter)
for p, source in patched.items():
    expected = ROOT / 'backend' / 'globaleaks' / p
    if expected.read_bytes() != source.encode():
        raise SystemExit('Mismatch: ' + p)
    print('OK:', p)
