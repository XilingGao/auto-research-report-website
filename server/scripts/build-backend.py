"""Build a clean, standalone website wheel with an immutable release receipt."""

import argparse
import hashlib
import json
import stat
import subprocess
import tomllib
import zipfile
from pathlib import Path, PurePosixPath


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    repo = Path(__file__).resolve().parents[2]
    output = args.output
    if (
        not output.is_absolute()
        or output.exists()
        or output.is_relative_to(repo)
        or repo.is_relative_to(output)
        or any(p.is_symlink() for p in [output, *output.parents])
    ):
        parser.error("new explicit artifact directory outside the checkout required")
    commit = subprocess.check_output(
        ["git", "-C", str(repo), "rev-parse", "HEAD"], text=True
    ).strip()
    if subprocess.check_output(
        ["git", "-C", str(repo), "status", "--porcelain"], text=True
    ).strip():
        parser.error("reviewed clean source required")
    output.mkdir(mode=0o750, parents=True)
    subprocess.run(
        ["uv", "build", "--wheel", "--out-dir", str(output)], cwd=repo / "server", check=True
    )
    wheels = list(output.glob("*.whl"))
    if len(wheels) != 1:
        raise ValueError("exactly one backend wheel required")
    wheel = wheels[0]
    with zipfile.ZipFile(wheel) as archive:
        for item in archive.infolist():
            path = PurePosixPath(item.filename)
            if (
                path.is_absolute()
                or ".." in path.parts
                or stat.S_ISLNK(item.external_attr >> 16)
                or path.suffix.lower()
                in {".sqlite", ".sqlite3", ".db", ".pem", ".key", ".env", ".pyc"}
                or any(
                    part in {"__pycache__", "state", "revocations", ".venv"} for part in path.parts
                )
            ):
                raise ValueError("runtime/private data cannot be in a backend wheel")
        metadata = next(name for name in archive.namelist() if name.endswith(".dist-info/METADATA"))
        requirements = [
            line
            for line in archive.read(metadata).decode().splitlines()
            if line.startswith("Requires-Dist:")
        ]
        if any("isage" in line.lower() or "sage-vllm" in line.lower() for line in requirements):
            raise ValueError("website wheel must not depend on upstream/SAGE")
        provenance = json.loads(archive.read("research_workbench/_build-provenance.json"))
        if provenance != {"format": "research-workbench-build-v1", "sourceCommit": commit}:
            raise ValueError("wheel provenance must match the reviewed source commit")
    project = tomllib.loads((repo / "server/pyproject.toml").read_text())["project"]
    modules = {
        str(path.relative_to(repo)): sha(path)
        for path in sorted((repo / "server/src").rglob("*.py"))
    }
    receipt = {
        "format": "research-workbench-backend-v1",
        "sourceCommit": commit,
        "package": project["name"],
        "requiresPython": project["requires-python"],
        "dependencies": project["dependencies"],
        "internalProtocolVersion": 1,
        "role": "website-permissions-and-owned-research",
        "engineCodeBundled": False,
        "wheel": wheel.name,
        "wheelSha256": sha(wheel),
        "modules": modules,
    }
    receipt_file = output / "workbench-backend-release.json"
    with receipt_file.open("x") as stream:
        json.dump(receipt, stream, indent=2)
        stream.write("\n")
    print(
        json.dumps(
            {
                "wheel": str(wheel),
                "receipt": str(receipt_file),
                "sourceCommit": commit,
                "wheelSha256": receipt["wheelSha256"],
            }
        )
    )


if __name__ == "__main__":
    main()
