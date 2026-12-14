"""Read installed wheel identity; never run Git in the application process."""

import re
from pathlib import Path

from .report_release import ReleaseValidationError, SafeDirectory, strict_json_loads


def read_build_commit(package_dir=None):
    # The interpreter may have loaded this trusted wheel through the release's
    # current symlink. Resolve our own location once, then anchor metadata reads.
    directory = Path(__file__).resolve().parent if package_dir is None else package_dir
    with SafeDirectory(directory) as root:
        try:
            raw = root.read("_build-provenance.json", limit=1024)
        except FileNotFoundError:
            return None  # Editable/source installations attest no deployed wheel.
    value = strict_json_loads(raw)
    if (
        type(value) is not dict
        or set(value) != {"format", "sourceCommit"}
        or value["format"] != "research-workbench-build-v1"
        or (
            value["sourceCommit"] is not None
            and (
                type(value["sourceCommit"]) is not str
                or re.fullmatch(r"[0-9a-f]{40}", value["sourceCommit"]) is None
            )
        )
    ):
        raise ReleaseValidationError("build_provenance")
    return value["sourceCommit"]
