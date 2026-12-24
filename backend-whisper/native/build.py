"""Build the local Python extension with the same interpreter used by the backend."""

import os
import shutil
import subprocess
import sys
from pathlib import Path
from tempfile import TemporaryDirectory

native = Path(__file__).resolve().parent
target = native / "target"
subprocess.run(
    ["cargo", "build", "--locked", "--release", "--target-dir", str(target)],
    cwd=native,
    env={**os.environ, "PYO3_PYTHON": sys.executable},
    check=True,
)
if sys.platform == "win32":
    library = "subsmelt_segmenter.dll"
    module = "_segmenter.pyd"
else:
    library = "libsubsmelt_segmenter.dylib" if sys.platform == "darwin" else "libsubsmelt_segmenter.so"
    module = "_segmenter.so"
# Validate before publishing and never overwrite a loaded library in place.
app = native.parent / "app"
with TemporaryDirectory(dir=app) as staging:
    candidate = Path(staging) / module
    shutil.copy2(target / "release" / library, candidate)
    subprocess.run(
        [sys.executable, "-c", "from _segmenter import align_words, split_words"],
        cwd=staging,
        check=True,
    )
    candidate.replace(app / module)
