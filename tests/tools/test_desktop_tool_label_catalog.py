"""The desktop's committed tool-label catalog is exactly what Python's label code renders.

``apps/desktop/electron/tool-call-labels.ts`` labels bridged ``tool_call`` rows from it when the
desktop reads a transcript straight from SQLite, so a new tool emoji, curated verb, preview string or
Python-only previewer must reach that file: regenerate with
``python scripts/gen_desktop_tool_label_catalog.py``. The file is listed in
``scripts/ci/classify_changes.py::_PY_RELEVANT_CONTRACT_FILES`` so a TS-only edit still runs this.
"""

from __future__ import annotations

import subprocess
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
GEN = REPO / "scripts" / "gen_desktop_tool_label_catalog.py"
CATALOG = REPO / "apps" / "desktop" / "electron" / "tool-label-catalog.generated.ts"

# Tool modules register at import time and other tests add or drop registry entries in this
# process, so the catalog is rendered in a fresh interpreter, as the generator script runs.
_RENDER = (
    "import runpy, sys\n"
    "gen = runpy.run_path(sys.argv[1])\n"
    "sys.stdout.buffer.write(gen['render'](gen['build_catalog']()).encode('utf-8'))\n"
)


def test_committed_catalog_matches_python_labels():
    rendered = subprocess.run(
        [sys.executable, "-c", _RENDER, str(GEN)],
        capture_output=True, check=True, cwd=REPO,
    ).stdout.decode("utf-8")
    assert CATALOG.read_text(encoding="utf-8") == rendered, (
        "stale apps/desktop/electron/tool-label-catalog.generated.ts: run scripts/gen_desktop_tool_label_catalog.py")
