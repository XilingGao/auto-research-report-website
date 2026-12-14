"""Stamp the wheel without writing generated metadata into the source checkout."""

import json
import re
import subprocess
from pathlib import Path

from setuptools import setup
from setuptools.command.build_py import build_py


class BuildPy(build_py):
    def run(self):
        super().run()
        repo = str(Path(__file__).resolve().parent.parent)
        try:
            commit = subprocess.check_output(
                ["git", "-C", repo, "rev-parse", "HEAD"],
                stderr=subprocess.DEVNULL,
                text=True,
                timeout=10,
            ).strip()
            if subprocess.check_output(
                ["git", "-C", repo, "status", "--porcelain"],
                stderr=subprocess.DEVNULL,
                timeout=10,
            ).strip():
                commit = None
        except (OSError, subprocess.SubprocessError):
            commit = None
        if commit is not None and re.fullmatch(r"[0-9a-f]{40}", commit) is None:
            commit = None
        destination = Path(self.build_lib) / "research_workbench/_build-provenance.json"
        destination.parent.mkdir(parents=True, exist_ok=True)
        destination.write_text(
            json.dumps({"format": "research-workbench-build-v1", "sourceCommit": commit}) + "\n",
            encoding="utf-8",
        )


setup(cmdclass={"build_py": BuildPy})
